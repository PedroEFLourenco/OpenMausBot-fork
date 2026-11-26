import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createForkReader, handoffDepth, noteHandoffCreated, routineChoice, setRoutineChoice, withHandoffDepth, withHandoffModel } from "./fork-handoffs.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-fork-handoffs-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const bot = { id: "lead", name: "Lead", threadId: "t-lead", modelSelection: { instanceId: "claude", model: "claude-opus-5-5", effort: "xhigh" as const } };
const offersAll = () => true;

describe("routine and deep hand-offs", () => {
  it("records the depth of the call that created a hand-off, and deep when none was chosen", async () => {
    await withHandoffDepth("routine", async () => { await Promise.resolve(); noteHandoffCreated("a1"); });
    withHandoffDepth("deep", () => noteHandoffCreated("a2"));
    withHandoffDepth(undefined, () => noteHandoffCreated("a3"));
    noteHandoffCreated("a4");
    expect([handoffDepth("a1"), handoffDepth("a2"), handoffDepth("a3"), handoffDepth("a4"), handoffDepth(undefined)]).toEqual(["routine", "deep", "deep", "deep", "deep"]);
  });

  it("runs a routine hand-off on the bot's routine model and effort, on the same engine", () => {
    withHandoffDepth("routine", () => noteHandoffCreated("r1"));
    expect(withHandoffModel(bot, "r1", dir, offersAll)).toBe(bot);
    setRoutineChoice(dir, "lead", { model: "claude-sonnet-5-5", effort: "medium" });
    expect(withHandoffModel(bot, "r1", dir, offersAll)?.modelSelection).toEqual({ instanceId: "claude", model: "claude-sonnet-5-5", effort: "medium" });
    expect(withHandoffModel(bot, undefined, dir, offersAll)).toBe(bot);
    expect(withHandoffModel(bot, "r1", dir, () => false), "a model the engine no longer offers is skipped").toBe(bot);
    setRoutineChoice(dir, "lead", null);
    expect(routineChoice(dir, "lead")).toBeNull();
  });

  it("has an effort-only routine for an engine with one model", () => {
    withHandoffDepth("routine", () => noteHandoffCreated("r2"));
    setRoutineChoice(dir, "lead", { model: "claude-opus-5-5", effort: "low" });
    expect(withHandoffModel(bot, "r2", dir, offersAll)?.modelSelection).toEqual({ instanceId: "claude", model: "claude-opus-5-5", effort: "low" });
  });

  it("reads on the routine model, books the usage, and says when the engine has no one-shot call", async () => {
    const booked: Array<Record<string, unknown>> = [];
    const calls: Array<{ model?: string }> = [];
    const instance = {
      instanceId: "claude", driverKind: "claude",
      generateText: async (_prompt: string, options?: { model?: string; onUsage?: (usage: { model: string; input?: number; output?: number }) => void }) => {
        calls.push({ model: options?.model });
        options?.onUsage?.({ model: options?.model ?? "small", input: 100, output: 10 });
        return "notes.md:1-1\nquoted";
      },
    };
    const reader = createForkReader({ dataDir: dir, bot: () => bot, instance: () => instance, book: (row) => booked.push(row), assertWithinBudget: () => {} });
    setRoutineChoice(dir, "lead", { model: "claude-haiku-5-5" });
    expect(await reader.read("lead", "prompt")).toEqual({ text: "notes.md:1-1\nquoted" });
    expect(calls).toEqual([{ model: "claude-haiku-5-5" }]);
    expect(booked[0]).toMatchObject({ botId: "lead", model: "claude-haiku-5-5", input: 100, output: 10 });
    const noOneShot = createForkReader({ dataDir: dir, bot: () => bot, instance: () => ({ instanceId: "acp", driverKind: "acp" }), book: () => {}, assertWithinBudget: () => {} });
    expect(await noOneShot.read("lead", "prompt")).toMatchObject({ error: expect.stringMatching(/not available/) });
    const overBudget = createForkReader({ dataDir: dir, bot: () => bot, instance: () => instance, book: () => {}, assertWithinBudget: () => { throw new Error("spend limit reached"); } });
    expect(await overBudget.read("lead", "prompt")).toEqual({ error: "spend limit reached" });
  });
});
