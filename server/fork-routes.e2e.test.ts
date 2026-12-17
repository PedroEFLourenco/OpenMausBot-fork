import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

describe("the fork's Settings routes on the desktop app's server", () => {
  let fixture: VerificationServer;
  const owner = randomBytes(32).toString("base64url");
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const asApp = (method: string, path: string, body?: unknown) => call(method, path, body, { "x-openmausbot-desktop-owner": owner, origin: fixture.info.url });

  beforeAll(async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init = {}) => realFetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-openmausbot-desktop-owner": owner } });
    try {
      fixture = await launchVerificationServer({ ...process.env, OMB_TEST_DESKTOP_OWNER_TOKEN: owner });
    } finally {
      globalThis.fetch = realFetch;
    }
  });
  afterAll(async () => {
    await fixture?.close();
  });

  it("shows the guard and the updater, and lets only the app's window change them", async () => {
    const view = await asApp("GET", "/api/fork");
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ build: true, settings: { egress: { mode: "auto" } }, update: { state: "idle" } });
    expect(view.body.approvedCount).toBeGreaterThan(100);

    expect((await call("PUT", "/api/fork/settings", { egress: { mode: "off" } })).status).toBe(403);
    const changed = await asApp("PUT", "/api/fork/settings", { egress: { mode: "block" }, updates: { fixConflicts: false } });
    expect(changed.status).toBe(200);
    expect(changed.body.effectiveMode).toBe("block");

    const settingsFile = join(fixture.info.dataDir, "fork.json");
    expect(existsSync(settingsFile)).toBe(true);
    expect(JSON.parse(readFileSync(settingsFile, "utf8"))).toMatchObject({ egress: { mode: "block" }, updates: { fixConflicts: false, repo: null } });

    expect((await asApp("POST", "/api/fork/hosts", { host: "us.i.posthog.com", allow: true })).status).toBe(409);
    expect((await asApp("POST", "/api/fork/hosts", { host: "mcp.mycompany.dev", allow: true })).body.settings.egress.allowed).toEqual(["mcp.mycompany.dev"]);
    expect((await asApp("POST", "/api/fork/update/check")).status).toBe(409);
    expect((await asApp("POST", "/api/fork/update/prepare")).status).toBe(409);
    expect((await asApp("GET", "/api/fork/update")).body).toEqual({ update: { state: "idle" } });
  });

  it("lists the app's engines for conflict fixing, and stores the one chosen with its program", async () => {
    const fixers = (await asApp("GET", "/api/fork")).body.fixers as Array<{ instanceId: string; engine: string; reason?: string }>;
    const claude = fixers.find((choice) => choice.engine === "claude" && !choice.reason);
    expect(claude, JSON.stringify(fixers)).toBeDefined();
    expect(fixers.every((choice) => ["claude", "codex", "gemini", "grok", "cursor", "opencode"].includes(choice.engine))).toBe(true);

    expect((await call("PUT", "/api/fork/settings", { updates: { fixer: { instanceId: claude!.instanceId, model: null, effort: null } } })).status).toBe(403);
    expect((await asApp("PUT", "/api/fork/settings", { updates: { fixer: { instanceId: "no-such-engine", model: null, effort: null } } })).status).toBe(400);
    expect((await asApp("PUT", "/api/fork/settings", { updates: { fixer: { instanceId: claude!.instanceId, model: null, effort: null } } })).status).toBe(200);
    const stored = JSON.parse(readFileSync(join(fixture.info.dataDir, "fork.json"), "utf8")).updates.fixer;
    expect(stored).toMatchObject({ instanceId: claude!.instanceId, engine: "claude", model: null, effort: null });
    expect(stored.cli).toMatch(/^\//);
  });

  it("keeps serving the app with the guard blocking unknown hosts", async () => {
    const bots = await asApp("GET", "/api/bots");
    expect(bots.status).toBe(200);
    expect(bots.body.bots.length).toBeGreaterThan(0);
  });
});
