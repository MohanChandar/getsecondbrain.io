import { createExecutionContext, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../../src/worker/index";

const ORIGIN = "https://one.test";
const shared = { ...env, APP_ORIGIN: ORIGIN, MCP_RESOURCE: `${ORIGIN}/mcp`, SITE_ORIGIN: ORIGIN } as unknown as Env;
const get = (path: string, init?: RequestInit) =>
  worker.fetch!(new Request(`${ORIGIN}${path}`, init) as Request<unknown, IncomingRequestCfProperties>, shared, createExecutionContext());

describe("app and MCP on one hostname", () => {
  it("challenges MCP requests without a token and publishes both metadata documents", async () => {
    const mcp = await get("/mcp", { method: "POST" });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(await (await get("/.well-known/oauth-protected-resource/mcp")).json()).toMatchObject({ resource: `${ORIGIN}/mcp` });
    expect(await (await get("/.well-known/oauth-authorization-server")).json()).toMatchObject({ issuer: ORIGIN });
  });

  it("serves no public landing page", async () => {
    const home = await get("/");
    expect(home.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(await home.text()).toContain('id="root"');
  });

  it("still serves the app", async () => {
    expect((await get("/health")).status).toBe(200);
    expect((await get("/api/me")).status).toBe(401);
  });
});
