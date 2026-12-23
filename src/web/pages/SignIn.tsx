import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { type FormEvent, useState } from "react";

async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await response.json()) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? "Sign-in failed.");
  return data;
}

/** Where to go afterwards. The server checks it again before it is used. */
const target = () =>
  location.pathname === "/auth/login" ? (new URLSearchParams(location.search).get("next") ?? "/") : location.pathname + location.search;

/** The signed-out screen: sign in with a passkey, or add one with the setup token. */
export function SignIn() {
  const [adding, setAdding] = useState(false);
  const [email, setEmail] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const start = await post<{ flow: string; options: never }>(
        "/auth/passkey/options",
        adding ? { mode: "register", email, setupToken, replace } : { mode: "signin" },
      );
      const response = adding ? await startRegistration({ optionsJSON: start.options }) : await startAuthentication({ optionsJSON: start.options });
      const done = await post<{ next: string }>("/auth/passkey/verify", { flow: start.flow, response, next: target() });
      location.assign(done.next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Sign-in failed.");
      setBusy(false);
    }
  }

  return (
    <main className="signin-screen">
      <div className="signin-glow" aria-hidden="true" />
      <div className="signin-panel">
        <div className="signin-mark">
          <img src="/logo.svg" alt="" width="56" height="56" />
        </div>
        <p className="signin-wordmark">
          Second Brain <span className="beta-tag">Beta</span>
        </p>
        <h1>Sign in to your Second Brain</h1>
        <form className="signin-form" onSubmit={run}>
          {adding && (
            <>
              <input type="email" required placeholder="Email" aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} />
              <input type="password" required placeholder="Setup token" aria-label="Setup token" value={setupToken} onChange={(e) => setSetupToken(e.target.value)} />
              <label>
                <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Remove my other passkeys
              </label>
            </>
          )}
          <button className="signin-google" type="submit" disabled={busy}>
            {adding ? "Create passkey" : "Sign in with a passkey"}
          </button>
        </form>
        {error && <p className="signin-note" role="alert">{error}</p>}
        <button type="button" className="signin-switch" onClick={() => { setAdding(!adding); setError(""); }}>
          {adding ? "Back to sign in" : "Set up a new passkey"}
        </button>
      </div>
    </main>
  );
}
