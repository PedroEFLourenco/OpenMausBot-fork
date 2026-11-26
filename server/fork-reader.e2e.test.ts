import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-omb.ts";

describe("ask_document on the bot's routine model", () => {
  let fixture: VerificationServer;
  const scratch = mkdtempSync(join(tmpdir(), "omb-fork-reader-"));
  const toolCalls = join(scratch, "tool-calls.json");
  const textRoutes = join(scratch, "text-routes.json");
  const textDump = join(scratch, "text-dump.json");
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };

  beforeAll(async () => {
    writeFileSync(toolCalls, "{}");
    writeFileSync(textRoutes, JSON.stringify({ "You read a document for another agent.": "notes.md:7-7\nLine 7: the export runs nightly.\n(the schedule)" }));
    fixture = await launchVerificationServer({
      ...process.env, FAKE_CLAUDE_TOOL_CALLS_FILE: toolCalls, FAKE_CLAUDE_TEXT_ROUTES: textRoutes, FAKE_CLAUDE_TEXT_DUMP: textDump,
    });
  });
  afterAll(async () => {
    await fixture?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it("answers with the passages, reads on the routine model, and refuses a file outside the bot's folders", async () => {
    const bot = (await call("GET", "/api/bots")).body.bots[0];
    const models = ((await call("GET", "/api/instances")).body.instances as Array<{ instanceId: string; models: { options: Array<{ id: string }> } }>)
      .find((instance) => instance.instanceId === bot.modelSelection.instanceId)!.models.options.map((option) => option.id);
    const routine = models.find((model) => model !== bot.modelSelection.model) ?? models[0]!;
    writeFileSync(join(fixture.info.dataDir, "fork-bots.json"), JSON.stringify({ [bot.id]: { routine: { model: routine } } }));
    const folder = join(fixture.info.dataDir, "workspaces", bot.id);
    mkdirSync(folder, { recursive: true });
    const document = join(folder, "notes.md");
    writeFileSync(document, Array.from({ length: 400 }, (_, index) => `Line ${index + 1}: ${index === 6 ? "the export runs nightly." : "filler"}`).join("\n"));
    const outside = join(scratch, "secret.md");
    writeFileSync(outside, "not yours");
    writeFileSync(toolCalls, JSON.stringify({
      READ_THE_NOTES: [
        { server: "agents", name: "ask_document", input: { path: document, question: "When does the export run?" } },
        { server: "agents", name: "ask_document", input: { path: outside, question: "What does it say?" } },
      ],
    }));

    expect((await call("POST", `/api/bots/${bot.id}/messages`, { text: "READ_THE_NOTES please", threadId: bot.threadId })).status).toBeLessThan(300);
    await expect.poll(async () => JSON.stringify((await call("GET", `/api/threads/${bot.threadId}/messages`)).body.messages ?? []).includes("Only files in your own folders"),
      { timeout: 60_000 }).toBe(true);
    const messages = JSON.stringify((await call("GET", `/api/threads/${bot.threadId}/messages`)).body.messages);
    expect(messages).toContain("Line 7: the export runs nightly.");
    expect(messages).toContain("Read by a cheaper model");
    expect(existsSync(textDump)).toBe(true);
    const dump = JSON.parse(readFileSync(textDump, "utf8")) as { argv?: string[] };
    expect(dump.argv?.[dump.argv.indexOf("--model") + 1]).toBe(routine);
  }, 120_000);
});
