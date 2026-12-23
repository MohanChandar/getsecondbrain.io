import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { safeNext } from "../../src/worker/auth/passkey";
import { APP } from "./helpers";

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const utf8 = (text: string) => new TextEncoder().encode(text);
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const join = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((part) => [...part]));

const post = (path: string, body: unknown, origin = APP) =>
  exports.default.fetch(`${APP}${path}`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });

/** A software authenticator holding one P-256 passkey. */
async function authenticator() {
  const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer);
  const id = crypto.getRandomValues(new Uint8Array(16));
  const clientData = (type: string, challenge: string) => utf8(JSON.stringify({ type, challenge, origin: APP }));
  const rpHash = () => sha256(utf8("app.test"));
  const base = { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {} };
  return {
    async create(challenge: string) {
      const cose = join([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 32], raw.slice(1, 33), [0x22, 0x58, 32], raw.slice(33));
      const authData = join(await rpHash(), [0x45, 0, 0, 0, 0], new Uint8Array(16), [0, id.length], id, cose);
      const attestation = join([0xa3, 0x63], utf8("fmt"), [0x64], utf8("none"), [0x67], utf8("attStmt"), [0xa0, 0x68], utf8("authData"), [0x58, authData.length], authData);
      return { ...base, response: { clientDataJSON: b64(clientData("webauthn.create", challenge)), attestationObject: b64(attestation), transports: ["internal"] } };
    },
    async get(challenge: string) {
      const data = clientData("webauthn.get", challenge);
      const authData = join(await rpHash(), [0x05, 0, 0, 0, 0]);
      const signed = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, join(authData, await sha256(data))));
      const integer = (part: Uint8Array) => {
        let bytes = [...part];
        while (bytes.length > 1 && bytes[0] === 0 && bytes[1]! < 0x80) bytes = bytes.slice(1);
        if (bytes[0]! >= 0x80) bytes.unshift(0);
        return [2, bytes.length, ...bytes];
      };
      const body = [...integer(signed.slice(0, 32)), ...integer(signed.slice(32))];
      return { ...base, response: { clientDataJSON: b64(data), authenticatorData: b64(authData), signature: b64(new Uint8Array([0x30, body.length, ...body])) } };
    },
  };
}

type Start = { flow: string; options: { challenge: string } };

async function register(email: string, replace = false) {
  const key = await authenticator();
  const start = (await (await post("/auth/passkey/options", { mode: "register", email, setupToken: "test-setup-token", replace })).json()) as Start;
  const response = await post("/auth/passkey/verify", { flow: start.flow, response: await key.create(start.options.challenge) });
  return { key, response };
}

async function signIn(key: Awaited<ReturnType<typeof authenticator>>, next = "/notes") {
  const start = (await (await post("/auth/passkey/options", { mode: "signin" })).json()) as Start;
  const body = { flow: start.flow, response: await key.get(start.options.challenge), next };
  return { body, response: await post("/auth/passkey/verify", body) };
}

const sessionOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0]!;
const me = (cookie: string) => exports.default.fetch(`${APP}/api/me`, { headers: { cookie } });

describe("passkey sign-in", () => {
  it("creates an account with the setup token, then signs in with the passkey", async () => {
    const { key, response } = await register("owner@example.com");
    expect(response.status).toBe(200);
    const signed = await signIn(key, "/authorize?x=1");
    expect(await signed.response.json()).toEqual({ next: "/authorize?x=1" });
    expect(await (await me(sessionOf(signed.response))).json()).toMatchObject({ user: { email: "owner@example.com" } });
    // A challenge works once.
    expect((await post("/auth/passkey/verify", signed.body)).status).toBe(400);
  });

  it("refuses a wrong setup token and cross-site requests", async () => {
    const wrong = await post("/auth/passkey/options", { mode: "register", email: "x@example.com", setupToken: "nope" });
    expect(wrong.status).toBe(403);
    expect((await post("/auth/passkey/options", { mode: "signin" }, "https://evil.example")).status).toBe(403);
  });

  it("refuses a passkey that was never registered", async () => {
    expect((await signIn(await authenticator())).response.status).toBe(401);
  });

  it("removes old passkeys and sessions when a lost device is replaced", async () => {
    const lost = await register("lost@example.com");
    await register("lost@example.com", true);
    expect((await me(sessionOf(lost.response))).status).toBe(401);
    expect((await signIn(lost.key)).response.status).toBe(401);
  });

  it("deletes passkeys with the account", async () => {
    const { response } = await register("gone@example.com");
    const userId = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind("gone@example.com").first<string>("id");
    const deleted = await exports.default.fetch(`${APP}/api/account`, {
      method: "DELETE",
      headers: { cookie: sessionOf(response), origin: APP },
      body: JSON.stringify({ confirm: "gone@example.com" }),
    });
    expect(deleted.ok).toBe(true);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?").bind(userId).first("n")).toBe(0);
  });

  it("only returns to paths on this site", () => {
    expect(safeNext("/authorize?x=1")).toBe("/authorize?x=1");
    const bad = [null, "", "https://evil.example", "//evil.example", "/\\evil.example", "javascript:alert(1)", "/\t/evil.example", "/\n/evil.example"];
    for (const value of bad) expect(safeNext(value)).toBe("/");
  });
});
