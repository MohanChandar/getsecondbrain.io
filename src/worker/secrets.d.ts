// Secrets are not in wrangler.jsonc, so `wrangler types` does not know them.
interface Env {
  /** Long random string that allows creating a passkey. Without it, only existing passkeys work. */
  SETUP_TOKEN?: string;
  /** 32 random bytes, base64: seals the tokens of connected sources such as Granola. */
  SOURCES_KEY?: string;
}
