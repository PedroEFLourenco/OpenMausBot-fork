import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forkPaths, readForkSettings } from "../../electron/fork-build.mjs";
import { startUpdateAction, syncNightlyJob } from "../../electron/fork-update-control.mjs";
import type { RequestAuth } from "../request-auth.ts";
import { createForkRoutes } from "./fork.ts";
import { PASS, type RouteContext } from "./table.ts";

vi.mock("../../electron/fork-egress-policy.mjs", async (original) => ({
  ...(await original<object>()),
  HELD_HOSTS: [{ host: "relay1.openmausbot.com", heldAt: "2026-11-26", upstream: "448582770" }],
}));

vi.mock("../../electron/fork-update-control.mjs", async (original) => {
  const real = await original<typeof import("../../electron/fork-update-control.mjs")>();
  return { ...real, syncNightlyJob: vi.fn(async () => "off"), startUpdateAction: vi.fn(real.startUpdateAction) };
});

const owner: RequestAuth = { kind: "loopback", scopes: ["admin"] };
const botShell: RequestAuth = { kind: "loopback", scopes: [], trust: "service" };
let dir = "";

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-fork-routes-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const routineStore: Record<string, { model: string; effort?: string }> = {};
const routines = {
  list: () => ({ ...routineStore }),
  set: (botId: string, choice: { model: string; effort?: string } | null) => { if (choice) routineStore[botId] = choice; else delete routineStore[botId]; },
  offers: (botId: string, model: string, effort?: string) => botId === "gone" ? "no-bot" as const : model.startsWith("claude-") && (!effort || ["low", "medium", "high"].includes(effort)),
};

async function call(path: string, method: string, body?: unknown, auth = owner, desktop = true) {
  const sent: { status?: number; body?: any } = {};
  const ctx = {
    req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://x${path}`), path, method, auth,
    json: (_res: unknown, status: number, value: unknown) => { sent.status = status; sent.body = value; },
    readBody: async () => body,
  } as unknown as RouteContext;
  const out = await createForkRoutes({ dataDir: dir, desktop, routines })(ctx);
  return out === PASS ? null : sent;
}

describe("fork routes", () => {
  it("answers the guard on a server, and keeps the Mac updater on the desktop", async () => {
    expect(await call("/api/other", "GET")).toBeNull();
    expect((await call("/api/fork", "GET", undefined, owner, false))?.status).toBe(200);
    expect((await call("/api/fork/update/install", "POST", undefined, owner, false))?.status).toBe(404);
    expect((await call("/api/fork", "GET", undefined, botShell))?.status).toBe(403);
    const view = await call("/api/fork", "GET");
    expect(view?.status).toBe(200);
    expect(view?.body).toMatchObject({ build: true, effectiveMode: "log", update: { state: "idle" } });
  });

  it("refuses a nightly switch on a server before it writes", async () => {
    expect((await call("/api/fork/settings", "PUT", { egress: { mode: "block" } }, owner, false))?.status).toBe(200);
    expect((await call("/api/fork/settings", "PUT", { egress: { mode: "log" }, updates: { nightly: true } }, owner, false))?.status).toBe(400);
    expect(readForkSettings(dir).egress.mode).toBe("block");
  });

  it("change the guard mode and the update switches, never the source folder", async () => {
    expect((await call("/api/fork/settings", "PUT", { egress: { mode: "block" }, updates: { fixConflicts: false } }))?.status).toBe(200);
    expect(readForkSettings(dir)).toMatchObject({ egress: { mode: "block" }, updates: { fixConflicts: false } });
    expect((await call("/api/fork/settings", "PUT", { updates: { repo: "/tmp/elsewhere" } }))?.status).toBe(400);
    expect((await call("/api/fork/settings", "PUT", { egress: { mode: "everything" } }))?.status).toBe(400);
    expect(readForkSettings(dir).updates.repo).toBeNull();
  });

  it("turn the nightly check on and off, and refuse the old nightly switch", async () => {
    expect((await call("/api/fork/settings", "PUT", { updates: { nightlyCheck: false } }))?.body.settings.updates.nightlyCheck).toBe(false);
    expect(syncNightlyJob).toHaveBeenCalledWith(dir);
    expect((await call("/api/fork/settings", "PUT", { updates: { nightly: true } }))?.status).toBe(400);
    expect(readForkSettings(dir).updates.nightlyCheck).toBe(false);
  });

  it("approve and remove a host, but never one on the block list", async () => {
    expect((await call("/api/fork/hosts", "POST", { host: "MCP.MyCompany.dev", allow: true }))?.status).toBe(200);
    expect(readForkSettings(dir).egress.allowed).toEqual(["mcp.mycompany.dev"]);
    expect((await call("/api/fork/hosts", "POST", { host: "us.i.posthog.com", allow: true }))?.status).toBe(409);
    expect((await call("/api/fork/hosts", "POST", { host: "not a host", allow: true }))?.status).toBe(400);
    expect((await call("/api/fork/hosts", "POST", { host: "mcp.mycompany.dev", allow: false }))?.status).toBe(200);
    expect(readForkSettings(dir).egress.allowed).toEqual([]);
  });

  it("list the hosts an official update held, and unblock and block one again", async () => {
    expect((await call("/api/fork", "GET"))?.body.held).toEqual([{ host: "relay1.openmausbot.com", heldAt: "2026-11-26", upstream: "448582770", unblocked: false }]);
    expect((await call("/api/fork/hosts", "POST", { host: "relay1.openmausbot.com", allow: true }))?.body.held[0].unblocked).toBe(true);
    expect((await call("/api/fork/hosts", "POST", { host: "relay1.openmausbot.com", allow: false }))?.body.held[0].unblocked).toBe(false);
  });

  it("install only a prepared update, and start nothing without the source folder", async () => {
    expect((await call("/api/fork/update/install", "POST"))?.status).toBe(409);
    for (const action of ["check", "prepare"]) {
      const started = await call(`/api/fork/update/${action}`, "POST");
      expect(started?.status).toBe(409);
      expect(started?.body.error).toMatch(/source folder is not set/);
    }
  });

  it("send the verb that prepares only for Prepare update", async () => {
    vi.mocked(startUpdateAction).mockClear();
    await call("/api/fork/update/check", "POST");
    await call("/api/fork/update/prepare", "POST");
    expect((await call("/api/fork/update/prepare-update", "POST"))?.status).toBe(404);
    expect((await call("/api/fork/update/toString", "POST"))?.status).toBe(404);
    expect(vi.mocked(startUpdateAction).mock.calls.map((each) => each[1])).toEqual(["check", "prepare-update"]);
  });

  it("show the updater's status alone, and start no check or prepare while one runs", async () => {
    expect((await call("/api/fork/update", "GET"))?.body).toEqual({ update: { state: "idle" } });
    expect((await call("/api/fork/update", "GET", undefined, botShell))?.status).toBe(403);
    mkdirSync(forkPaths(dir).updates, { recursive: true });
    writeFileSync(forkPaths(dir).status, JSON.stringify({ state: "running", pid: process.pid }));
    for (const action of ["check", "prepare"]) expect((await call(`/api/fork/update/${action}`, "POST"))?.body.error).toBe("An update is already running.");
    writeFileSync(forkPaths(dir).status, JSON.stringify({ state: "available", behind: 3 }));
    expect((await call("/api/fork/update", "GET"))?.body.update).toMatchObject({ state: "available", behind: 3 });
  });

  it("set a bot's routine model and effort only to what its engine offers", async () => {
    expect((await call("/api/fork/bots/lead/routine", "PUT", { model: "claude-sonnet-5-5", effort: "medium" }))?.body.routines).toEqual({ lead: { model: "claude-sonnet-5-5", effort: "medium" } });
    expect((await call("/api/fork/bots/lead/routine", "PUT", { model: "gpt-9" }))?.status).toBe(400);
    expect((await call("/api/fork/bots/lead/routine", "PUT", { model: "claude-sonnet-5-5", effort: "ultra" }))?.status).toBe(400);
    expect((await call("/api/fork/bots/gone/routine", "PUT", { model: "claude-sonnet-5-5" }))?.status).toBe(404);
    expect((await call("/api/fork/bots/lead/routine", "PUT", { model: "claude-sonnet-5-5" }, botShell))?.status).toBe(403);
    expect((await call("/api/fork/routines", "GET"))?.body.routines).toEqual({ lead: { model: "claude-sonnet-5-5", effort: "medium" } });
    expect((await call("/api/fork/bots/lead/routine", "PUT", { model: null }))?.body.routines).toEqual({});
  });
});
