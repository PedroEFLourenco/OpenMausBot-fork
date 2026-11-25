import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { APP_EVENTS_OFF } from "./app-triggers.ts";

// App events on a real server (temporary home, scripted engine) with no app-event service: the app and the bot both
// hear that app events are off, and nothing is made.
let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, { scripted: true });
}, 60_000);

afterAll(async () => {
  console.info(JSON.stringify({ logPath: fixture?.info.logPath }));
  await fixture?.close();
  vi.restoreAllMocks();
});

it("reports app events off to the app and to the bot, and makes no automation", async () => {
  const planPath = join(fixture.info.dataDir, "room-plan.json");
  const turns = () => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean)
      .map((line) => JSON.parse(line) as { evidence: Array<{ step?: { tool: string }; response: any }> })
    : [];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", fixture.info.url]) as Promise<any>;
  const { bot } = await cli("new-bot", "--name", "Scout");
  const threadId = bot.activeTaskId as string;

  expect(await api("GET", "/api/app-triggers")).toMatchObject({ status: 200, body: { triggers: [], service: { available: false, reason: "off" } } });
  expect(await api("POST", "/api/app-triggers", { botId: bot.id, name: "Acme replies", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" }))
    .toEqual({ status: 409, body: { error: APP_EVENTS_OFF } });

  writeFileSync(planPath, JSON.stringify({ [bot.id]: { steps: [{ tool: "list_trigger_events", arguments: { app: "gmail" } }], reply: "Done." } }));
  await cli("send", "--bot", bot.id, "--task", threadId, "--text", "When I get an email from Acme, draft a reply.");
  await expect.poll(() => turns().length, { timeout: 20_000 }).toBe(1);
  await cli("wait", "--bot", bot.id, "--task", threadId, "--timeout", "20");
  const listed = turns()[0]!.evidence.find((entry) => entry.step?.tool === "list_trigger_events")!;
  expect(listed.response.result.content[0].text).toBe(APP_EVENTS_OFF);
  expect((await api("GET", "/api/app-triggers")).body.triggers).toEqual([]);
}, 120_000);
