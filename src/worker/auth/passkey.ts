import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { createSession, findOrCreateUser } from "../control/accounts";
import { hosts } from "../config";
import { ulid } from "../lib/ids";
import { hostCookie, SESSION_COOKIE } from "./cookies";

const FLOW_TTL = 5 * 60 * 1000;

type Flow =
  | { kind: "signin"; challenge: string }
  | { kind: "register"; challenge: string; userId: string; email: string; name: string; replace: boolean };

/**
 * A path on our own site to return to after sign-in. Anything else becomes "/".
 * Backslashes and control characters are refused outright: browsers turn "\" into "/" and drop
 * tabs and newlines from a Location value, so "/\evil" or "/<tab>/evil" would leave the site.
 */
export function safeNext(next: unknown): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(next)) return "/";
  return next;
}

const refuse = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

async function saveFlow(db: D1Database, flow: Flow): Promise<string> {
  const id = crypto.randomUUID();
  await db.batch([
    db.prepare("DELETE FROM passkey_flows WHERE expires_at <= ?").bind(Date.now()),
    db.prepare("INSERT INTO passkey_flows (id, data, expires_at) VALUES (?, ?, ?)").bind(id, JSON.stringify(flow), Date.now() + FLOW_TTL),
  ]);
  return id;
}

async function takeFlow(db: D1Database, id: unknown): Promise<Flow | null> {
  if (typeof id !== "string") return null;
  const data = await db.prepare("DELETE FROM passkey_flows WHERE id = ? AND expires_at > ? RETURNING data").bind(id, Date.now()).first<string>("data");
  return data ? (JSON.parse(data) as Flow) : null;
}

/** Compares hashes, so the time taken says nothing about the token. */
async function tokenMatches(given: unknown, expected: string): Promise<boolean> {
  if (typeof given !== "string") return false;
  const hash = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [a, b] = await Promise.all([hash(given), hash(expected)]);
  return a.reduce((diff, byte, i) => diff | (byte ^ b[i]!), 0) === 0;
}

/** POST /auth/passkey/options: starts a sign-in, or (with the setup token) adds a passkey. */
async function options(body: Record<string, unknown>, env: Env): Promise<Response> {
  const rpID = new URL(hosts(env).appOrigin).hostname;
  if (body.mode !== "register") {
    const made = await generateAuthenticationOptions({ rpID, userVerification: "required" });
    return Response.json({ flow: await saveFlow(env.DB, { kind: "signin", challenge: made.challenge }), options: made });
  }

  if (!env.SETUP_TOKEN) return refuse(503, "Passkey setup is turned off.");
  if (!(await tokenMatches(body.setupToken, env.SETUP_TOKEN))) return refuse(403, "That setup token is not right.");
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 254) return refuse(400, "Enter an email address.");
  const name = email.split("@")[0]!;

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first<string>("id");
  const userId = existing ?? ulid(Date.now());
  const { results } = await env.DB.prepare("SELECT credential_id FROM passkeys WHERE user_id = ?").bind(userId).all<{ credential_id: string }>();
  const replace = body.replace === true;
  const made = await generateRegistrationOptions({
    rpName: "Second Brain",
    rpID,
    userID: new Uint8Array(new TextEncoder().encode(userId)),
    userName: email,
    userDisplayName: name,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    excludeCredentials: replace ? [] : results.map((row) => ({ id: row.credential_id })),
  });
  const flow = await saveFlow(env.DB, { kind: "register", challenge: made.challenge, userId, email, name, replace });
  return Response.json({ flow, options: made });
}

async function register(flow: Extract<Flow, { kind: "register" }>, response: RegistrationResponseJSON, env: Env): Promise<string | null> {
  const { appOrigin } = hosts(env);
  const result = await verifyRegistrationResponse({
    response,
    expectedChallenge: flow.challenge,
    expectedOrigin: appOrigin,
    expectedRPID: new URL(appOrigin).hostname,
    requireUserVerification: true,
  });
  if (!result.verified) return null;
  const user = await findOrCreateUser(env.DB, { id: flow.userId, email: flow.email, name: flow.name });
  const { credential } = result.registrationInfo;
  // A lost device: drop the old passkeys and sign every browser out.
  const revoke = flow.replace
    ? [env.DB.prepare("DELETE FROM passkeys WHERE user_id = ?").bind(user.id), env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id)]
    : [];
  await env.DB.batch([
    ...revoke,
    env.DB.prepare("INSERT INTO passkeys (credential_id, user_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(credential.id, user.id, isoBase64URL.fromBuffer(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), Date.now()),
  ]);
  return user.id;
}

async function signIn(flow: Flow, response: AuthenticationResponseJSON, env: Env): Promise<string | null> {
  const stored = await env.DB.prepare("SELECT user_id, public_key, counter, transports FROM passkeys WHERE credential_id = ?")
    .bind(response.id)
    .first<{ user_id: string; public_key: string; counter: number; transports: string }>();
  if (!stored) return null;
  const { appOrigin } = hosts(env);
  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: flow.challenge,
    expectedOrigin: appOrigin,
    expectedRPID: new URL(appOrigin).hostname,
    requireUserVerification: true,
    credential: {
      id: response.id,
      publicKey: isoBase64URL.toBuffer(stored.public_key),
      counter: stored.counter,
      transports: JSON.parse(stored.transports) as AuthenticatorTransport[],
    },
  });
  if (!result.verified) return null;
  await env.DB.prepare("UPDATE passkeys SET counter = ? WHERE credential_id = ?").bind(result.authenticationInfo.newCounter, response.id).run();
  return stored.user_id;
}

/** POST /auth/passkey/verify: checks the authenticator's answer and starts a session. */
async function verify(body: Record<string, unknown>, env: Env): Promise<Response> {
  const flow = await takeFlow(env.DB, body.flow);
  if (!flow) return refuse(400, "This sign-in expired. Try again.");
  let userId: string | null = null;
  try {
    userId =
      flow.kind === "register"
        ? await register(flow, body.response as RegistrationResponseJSON, env)
        : await signIn(flow, body.response as AuthenticationResponseJSON, env);
  } catch (error) {
    console.warn("passkey: verification failed", error instanceof Error ? error.message : error);
  }
  if (!userId) return refuse(401, "That passkey was not accepted.");
  const session = await createSession(env.DB, userId);
  return Response.json(
    { next: safeNext(body.next) },
    { headers: { "set-cookie": hostCookie(SESSION_COOKIE, session.token, session.maxAge), "cache-control": "no-store" } },
  );
}

export async function handlePasskey(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("origin") !== hosts(env).appOrigin) return refuse(403, "Cross-site request refused");
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return refuse(400, "Bad request");
  const path = new URL(request.url).pathname;
  if (path === "/auth/passkey/options") {
    // Only setup is limited: it is the one step where something could be guessed.
    if (body.mode === "register") {
      const { success } = await env.REGISTER_LIMIT.limit({ key: `passkey:${request.headers.get("cf-connecting-ip") ?? "unknown"}` });
      if (!success) return refuse(429, "Too many attempts. Try again in a minute.");
    }
    return options(body, env);
  }
  if (path === "/auth/passkey/verify") return verify(body, env);
  return refuse(404, "Not found");
}
