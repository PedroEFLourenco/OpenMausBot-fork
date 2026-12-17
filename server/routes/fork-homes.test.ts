import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createForkHomes, type ForkHomes } from "../fork-homes.ts";
import type { Person } from "../fork-scopes.ts";
import { createForkHomesRoutes } from "./fork-homes.ts";
import { PASS, type RouteContext } from "./table.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-homes-routes-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const admin: Person = { userId: "owner@example.com", serverAdmin: true, groups: [] };
const bea: Person = { userId: "bea@example.com", groups: [] };
const cy: Person = { userId: "cy@example.com", groups: [] };

async function call(homes: ForkHomes, person: Person, path: string, method: string, body?: unknown, bots = new Map<string, { createdBy?: string }>()) {
  const sent: { status?: number; body?: unknown } = {};
  const installed: Array<{ botId: string; source: string }> = [];
  const ctx = {
    req: { headers: {}, socket: {} } as IncomingMessage,
    res: { setHeader() {} } as unknown as ServerResponse,
    url: new URL(`http://x${path}`), path, method, auth: { kind: "session", scopes: [] },
    json: (_res: unknown, status: number, value: unknown) => { sent.status = status; sent.body = value; },
    readBody: async () => body,
  } as unknown as RouteContext;
  const out = await createForkHomesRoutes({
    homes,
    person: () => person,
    serverAdmin: () => person.serverAdmin === true,
    publicOrigin: () => null,
    bot: (id) => bots.get(id) ?? null,
    installSkill: (botId, source) => { installed.push({ botId, source }); return { name: "cite", enabled: false }; },
  })(ctx);
  return out === PASS ? null : { ...sent, installed };
}

describe("homes routes", () => {
  it("refuses a first home the caller does not own, and applies a template onto a bot they can edit", async () => {
    const homes = createForkHomes(dir);
    const bots = new Map<string, { createdBy?: string }>([["alpha", {}]]);
    const stranger = await call(homes, bea, "/api/homes/agents", "POST", { id: "alpha" }, bots);
    expect(stranger?.status).toBe(403);
    expect(stranger?.body).toMatchObject({ error: "Only a server admin can give an existing bot a home." });
    const missing = await call(homes, admin, "/api/homes/agents", "POST", { id: "gone" }, bots);
    expect(missing?.status).toBe(403);
    expect(missing?.body).toMatchObject({ error: "That bot does not exist." });

    bots.set("alpha", { createdBy: "bea@example.com" });
    const claimed = await call(homes, bea, "/api/homes/agents", "POST", { id: "alpha" }, bots);
    expect(claimed?.status).toBe(201);
    const template = homes.putTemplate({
      name: "Researcher", slug: "researcher", home: { kind: "server" },
      files: { "skills/cite/SKILL.md": "---\nname: cite\ndescription: Cite.\n---\n\nCite.\n" },
    }, admin);
    expect(template.ok).toBe(true);
    if (!template.ok) return;
    const applied = await call(homes, bea, "/api/homes/templates/apply", "POST", { templateId: template.resource.id, botId: "alpha" }, bots);
    expect(applied?.status).toBe(201);
    expect(applied?.installed).toEqual([{ botId: "alpha", source: "package:researcher" }]);
    const other = await call(homes, cy, "/api/homes/templates/apply", "POST", { templateId: template.resource.id, botId: "alpha" }, bots);
    expect(other?.status).toBe(403);
    expect(other?.body).toMatchObject({ error: "You can't edit that bot." });
  });

  it("refuses to make an engine instance private", async () => {
    const homes = createForkHomes(dir);
    homes.ensureServerInstance("claude");
    const made = await call(homes, admin, "/api/homes/private", "POST", { id: "claude" });
    expect(made?.status).toBe(403);
    expect(made?.body).toMatchObject({ error: "An engine instance's home is set by a server admin." });
    expect(homes.modelSelectionAllowed("anyone", { instanceId: "claude", model: "sonnet" })).toBe(true);
  });
});
