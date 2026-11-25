import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

const owner = randomBytes(32).toString("base64url");
let fixture: VerificationServer;

vi.mock("@/state/api", () => ({
  api: async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      ...init, headers: { "content-type": "application/json", "x-openmausbot-desktop-owner": owner, origin: fixture.info.url },
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${response.status}`);
    return body;
  },
}));

/** The UI module, loaded by path: the server project has no `@/` alias for its imports. */
type ExportFile = { files: Record<string, string>; setup: { agents: Array<{ name: string; profile: Record<string, unknown>; settings: Record<string, unknown>; permissions: Record<string, unknown>; model?: { engine: string } }> } };
interface TransferModule {
  buildExport(target: { department: string }): Promise<{ file: ExportFile; fileName: string }>;
  describeExport(file: ExportFile): { bots: Array<{ name: string; permissions: string[] }> };
  importExport(file: ExportFile, options: { permissions: boolean; routines: boolean }): Promise<{ bots: number; applied: string[]; skipped: string[] }>;
  parseExport(text: string): ExportFile | string;
}
const TRANSFER_MODULE = "../src/fork/transfer.ts";
const { buildExport, describeExport, importExport, parseExport } = await import(TRANSFER_MODULE) as TransferModule;

describe("export and import of a department through one file", () => {
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", "x-openmausbot-desktop-owner": owner, origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };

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

  it("carries role, instructions, settings and, when asked, permissions", async () => {
    const ids: string[] = [];
    for (const name of ["Ana Analyst", "Rui Reviewer"]) {
      const made = await call("POST", "/api/bots", { name, useDefaults: false, requireAvailableModel: false });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      ids.push(made.body.bot.id);
    }
    for (const [index, id] of ids.entries()) {
      expect((await call("PATCH", `/api/bots/${id}`, { section: "Research" })).status).toBe(200);
      const profile = await call("PATCH", `/api/bots/${id}/profile`, {
        title: index ? "Reviewer" : "Analyst", soul: `SOUL_MARK_${index} Check every number twice.`, replyStyle: "conversational", voice: "calm and short",
      });
      expect(profile.status, JSON.stringify(profile.body)).toBe(200);
      const settings = await call("PATCH", `/api/bots/${id}`, { voiceNotes: true, parkDirectMessages: true });
      expect(settings.status, JSON.stringify(settings.body)).toBe(200);
      const permission = await call("PATCH", `/api/bots/${id}`, { approvalMode: "auto" });
      expect(permission.status, JSON.stringify(permission.body)).toBe(200);
    }

    const { file, fileName } = await buildExport({ department: "Research" });
    expect(fileName).toBe("Research.ombot.json");
    expect(Object.keys(file.files)).toContain("team.md");
    expect(file.setup.agents.map((agent) => agent.name).sort()).toEqual(["Ana Analyst", "Rui Reviewer"]);
    const ana = file.setup.agents.find((agent) => agent.name === "Ana Analyst")!;
    expect(ana.profile).toMatchObject({ replyStyle: "conversational", voice: "calm and short" });
    expect(ana.settings).toMatchObject({ voiceNotes: true, parkDirectMessages: true });
    expect(ana.permissions).toMatchObject({ approvalMode: "auto" });
    expect(ana.model?.engine).toBeTruthy();
    const text = JSON.stringify(file);
    expect(text).toContain("SOUL_MARK_0");
    expect(text).not.toContain(fixture.info.dataDir);
    expect(text).not.toMatch(/"(?:apiKey|token|password|secret)"\s*:/i);

    const parsed = parseExport(text);
    if (typeof parsed === "string") throw new Error(parsed);
    expect(describeExport(parsed).bots.find((bot) => bot.name === "Ana Analyst")?.permissions).toContain("approvalMode");

    const before = new Set((await call("GET", "/api/bots")).body.bots.map((bot: { id: string }) => bot.id));
    const withPermissions = await importExport(parsed, { permissions: true, routines: false });
    expect(withPermissions.bots).toBe(2);
    expect(withPermissions.skipped.filter((line) => !line.includes("model"))).toEqual([]);
    const afterFirst = (await call("GET", "/api/bots")).body.bots as Array<Record<string, any>>;
    const imported = afterFirst.filter((bot) => !before.has(bot.id));
    expect(imported).toHaveLength(2);
    const copy = imported.find((bot) => bot.name.startsWith("Ana Analyst"))!;
    expect(copy.soul).toContain("SOUL_MARK_0");
    expect(copy.title).toBe("Analyst");
    expect(copy).toMatchObject({ replyStyle: "conversational", voice: "calm and short", voiceNotes: true, parkDirectMessages: true, approvalMode: "auto" });
    expect(copy.section).toBeTruthy();
    expect(copy.section).not.toBe("Research");

    const known = new Set(afterFirst.map((bot) => bot.id));
    const withoutPermissions = await importExport(parsed, { permissions: false, routines: false });
    expect(withoutPermissions.skipped.some((line) => line.includes("you chose not to apply them"))).toBe(true);
    const second = ((await call("GET", "/api/bots")).body.bots as Array<Record<string, any>>).filter((bot) => !known.has(bot.id));
    const safeCopy = second.find((bot) => bot.name.startsWith("Ana Analyst"))!;
    expect(safeCopy).toMatchObject({ replyStyle: "conversational", voiceNotes: true });
    expect(safeCopy.approvalMode).not.toBe("auto");
  }, 120_000);

  it("refuses a file that is not an export", () => {
    expect(parseExport("{}")).toBe("This file is not an OpenMausBot export.");
    expect(parseExport("not json")).toBe("This file is not an OpenMausBot export.");
    expect(parseExport(JSON.stringify({ format: "openmaus.fork-export", version: 9 }))).toMatch(/different version/);
  });
});
