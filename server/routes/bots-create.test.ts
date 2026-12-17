// Where a new bot works when nothing names a place: the route takes the place newBotComputer gives (This computer on the
// desktop app), while a request, the New bot defaults, Approve for me, or a server without it keep their own.
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { WireBot } from "../../shared/wire.ts";
import { OwnedFile } from "../atomic.ts";
import { DATA_DIR, type AppConfig } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { createForkHomes, homeForCreatedBot } from "../fork-homes.ts";
import { BOTS_FILE } from "../registry-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord } from "../store.ts";
import { createBotCreateRoutes, type BotCreateRouteDeps } from "./bots-create.ts";
import { PASS, type RouteContext } from "./table.ts";

const sonnet: ModelSelection = { instanceId: "claude", model: "claude-sonnet-5" };

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
});

const adminAuth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;

function fixture(options: { newBotComputer?: BotCreateRouteDeps["newBotComputer"]; cfg?: Partial<AppConfig>; memberHomes?: BotCreateRouteDeps["memberHomes"]; botCreated?: BotCreateRouteDeps["botCreated"] } = {}) {
  const store = new Store(() => sonnet);
  const asked: ModelSelection[] = [];
  const deps = {
    store,
    cfg: { ...options.cfg } as AppConfig,
    memberHomes: options.memberHomes,
    botCreated: options.botCreated,
    presetStore: { resolve: () => null },
    orgInstallStatuses: () => new Map(),
    hostedWorkspace: false,
    hostedFullAccessRefusal: "",
    desktopManaged: true,
    maxWorkspaceBots: 100,
    paused: () => false,
    cloudOwnerKey: null,
    hostedModels: null,
    cloudRoutineAuthors: null,
    routines: () => null,
    storedAvatarExists: () => false,
    defaultSelection: async () => sonnet,
    checkedModelSelection: (raw: unknown) => ({ ok: true, selection: raw as ModelSelection }),
    cloudOwnerSession: () => false,
    wireBot: (record: BotRecord) => record as unknown as WireBot,
    ...(options.newBotComputer ? { newBotComputer: (selection: ModelSelection) => { asked.push(selection); return options.newBotComputer!(selection); } } : {}),
  } as unknown as BotCreateRouteDeps;
  const handler = createBotCreateRoutes(deps);
  const post = async (body: Record<string, unknown>, auth: RequestAuth = adminAuth) => {
    const sent: Array<{ status: number; body: any }> = [];
    const out = await handler({
      req: { headers: {} } as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL("http://localhost/api/bots"),
      path: "/api/bots",
      method: "POST",
      auth,
      json: ((_res: ServerResponse, status: number, response: unknown) => { sent.push({ status, body: response }); }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    return { out, sent };
  };
  const create = async (body: Record<string, unknown>) => {
    const { sent } = await post(body);
    expect(sent[0]?.status, JSON.stringify(sent[0]?.body)).toBe(201);
    return store.bot(sent[0]!.body.bot.id)!;
  };
  return { create, post, asked, store };
}

describe("where a new bot works", () => {
  it("is This computer on the desktop app when nothing names a place, asked for the bot's own model", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada" })).computer).toBe("local");
    const other: ModelSelection = { instanceId: "openai-compat", model: "fixture-model" };
    expect((await fx.create({ name: "Bea", modelSelection: other })).computer).toBe("local");
    expect(fx.asked).toEqual([sonnet, other]);
  });

  it("keeps the place a request or the New bot defaults name, Auto included", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { computer: "vm" } })).computer).toBe("vm");
    expect((await fx.create({ name: "Bea", useDefaults: false, settings: { computer: null } })).computer).toBeUndefined();
    const saved = fixture({ newBotComputer: () => "local", cfg: { newBotDefaults: { profile: { computer: "browser" }, memory: {}, skills: [], routines: [] } } as Partial<AppConfig> });
    expect((await saved.create({ name: "Cy" })).computer).toBe("browser");
  });

  it("stays Auto with Approve for me, and wherever newBotComputer names no place (a Cloud, a server, Linux)", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { approvalMode: "auto" } })).computer).toBeUndefined();
    expect((await fixture({ newBotComputer: () => undefined }).create({ name: "Bea" })).computer).toBeUndefined();
    expect((await fixture().create({ name: "Cy" })).computer).toBeUndefined();
  });
});

describe("a new bot's MCP servers", () => {
  const names = (count: number) => Array.from({ length: count }, (_, i) => `server${i}`);

  it("keeps more than 20, up to as many as the install holds", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { mcpServers: names(30) } })).mcpServers).toHaveLength(30);
    await expect(fx.post({ name: "Bea", useDefaults: false, settings: { mcpServers: names(101) } })).rejects.toThrow("mcpServers is not valid");
  });
});

describe("a homes member creating a bot", () => {
  it("lands in that member's home when the route names only them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-member-create-"));
    const homes = createForkHomes(dir);
    const email = "ada@example.com";
    const auth = { kind: "session", scopes: ["client"], session: { id: "s", email } } as unknown as RequestAuth;
    const fx = fixture({
      memberHomes: () => true,
      botCreated: (bot, who) => {
        if (who.kind !== "session" || !who.session.email) return;
        const decided = homeForCreatedBot(bot.visibility, { userId: who.session.email, serverAdmin: who.scopes.includes("admin") });
        if (!decided.ok) throw Object.assign(new Error(decided.reason), { status: 400 });
        homes.homeAgent(bot.id, who.session.email.trim().toLowerCase(), decided.home, bot.name);
      },
    });
    const { out, sent } = await fx.post({ name: "Ada" }, auth);
    expect(out).not.toBe(PASS);
    expect(sent[0]?.status, JSON.stringify(sent[0]?.body)).toBe(201);
    const bot = fx.store.bot(sent[0]!.body.bot.id)!;
    expect(bot.visibility).toEqual({ people: [email] });
    expect(homes.agentHome(bot.id)).toEqual({ kind: "user", userId: email });
    const wider = await fx.post({ name: "Listed", visibility: { people: [email, "bob@example.com"] } }, { ...auth, scopes: ["admin"] } as unknown as RequestAuth).catch((error: unknown) => error);
    expect(wider).toMatchObject({ status: 400 });
    expect(fx.store.bots.some((one) => one.name === "Listed")).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("saving a new bot", () => {
  const botsFileWrites = async (run: () => unknown) => {
    const write = vi.spyOn(OwnedFile.prototype, "write");
    try {
      await run();
      return write.mock.results.filter((result, call) => result.value === true && (write.mock.contexts[call] as OwnedFile).path === BOTS_FILE).length;
    } finally {
      write.mockRestore();
    }
  };

  it("writes bots.json once for the POST and not again for a PATCH that changes nothing", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    await fx.create({ name: "Warm" });
    let bot = await fx.create({ name: "Other" });
    expect(await botsFileWrites(async () => { bot = await fx.create({ name: "Ada", modelSelection: sonnet, requireAvailableModel: true, useDefaults: false }); })).toBe(1);
    expect(await botsFileWrites(() => fx.store.patchBot(bot.id, { name: bot.name, notifications: bot.notifications }))).toBe(0);
    expect(new Store(() => sonnet).bot(bot.id)!.tasks).toEqual(fx.store.bot(bot.id)!.tasks!.map(({ busy: _busy, activity: _activity, ...task }) => expect.objectContaining(task)));
  });


  it("writes bots.json once, with the request's settings already in it", async () => {
    const fx = fixture({ newBotComputer: () => "local" });
    await fx.create({ name: "Warm" });
    const write = vi.spyOn(OwnedFile.prototype, "write");
    try {
      const bot = await fx.create({ name: "Ada", useDefaults: false, settings: { soul: "Be brief.", approvalMode: "auto", browser: false } });
      const written = write.mock.results.flatMap((result, call) => result.value === true && (write.mock.contexts[call] as OwnedFile).path === BOTS_FILE ? [write.mock.calls[call]![0]] : []);
      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!)[0]).toMatchObject({ id: bot.id, name: "Ada", soul: "Be brief.", autoApprove: true, browser: false });
    } finally {
      write.mockRestore();
    }
  });
});

describe("a new bot's finish", () => {
  it("is Matte when neither the request nor the New bot defaults name one", async () => {
    expect((await fixture().create({ name: "Ada" })).mascotMaterial).toBe("matte");
  });

  it("keeps the finish a request or the New bot defaults name, Flat included", async () => {
    const fx = fixture();
    expect((await fx.create({ name: "Ada", useDefaults: false, settings: { mascotMaterial: "fluffy" } })).mascotMaterial).toBe("fluffy");
    expect((await fx.create({ name: "Bea", useDefaults: false, settings: { mascotMaterial: null } })).mascotMaterial ?? null).toBeNull();
    const flatTemplate = fixture({ cfg: { newBotDefaults: { profile: { mascotMaterial: null }, memory: {}, skills: [], routines: [] } } });
    expect((await flatTemplate.create({ name: "Cy" })).mascotMaterial ?? null).toBeNull();
  });
});
