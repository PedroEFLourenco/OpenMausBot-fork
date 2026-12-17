import { describe, expect, it } from "vitest";

import type { InstanceConfig } from "./contracts.ts";
import { createForkFixers, type FixerEngineFacts } from "./fork-fixers.ts";

const models = (ids: string[], extra: Record<string, object> = {}) => ({ default: ids[0]!, options: ids.map((id) => ({ id, label: id.toUpperCase(), ...extra[id] })) });

function engine(instanceId: string, driverKind: string, more: Partial<FixerEngineFacts> = {}): FixerEngineFacts {
  return { instanceId, driverKind, displayName: undefined, enabled: true, models: models(["m1"]), snapshot: { state: "available", authenticated: true }, cli: null, ...more };
}

const ENGINES: FixerEngineFacts[] = [
  engine("claude", "claudeAgent", { models: models(["opus", "haiku", "ollama::qwen3:8b"], { haiku: { effortLevels: ["low"] } }), capabilities: { effortLevels: ["low", "high", "max"] } }),
  engine("work", "claudeAgent", { displayName: "Claude (work)" }),
  engine("claudeApi", "claudeAgent"),
  engine("codex", "codex", { capabilities: { effortLevels: ["low", "medium", "high"] } }),
  engine("chatgpt", "codex"),
  engine("gemini", "geminiAgent", { capabilities: { effortLevels: ["low"] } }),
  engine("grok", "grokAgent", { snapshot: { state: "available", authenticated: false } }),
  engine("opencodeGo", "opencodeGo", { models: { default: "zen/a", options: [{ id: "zen/a", label: "A", variants: [{ id: "high", label: "High" }] }] } }),
  engine("opencodeAuth", "opencodeGo"),
  engine("hidden", "codex"),
  engine("off", "codex", { enabled: false }),
  engine("groq", "groq"),
];

const CONFIGS: Record<string, InstanceConfig> = {
  claude: { driver: "claudeAgent" },
  work: { driver: "claudeAgent", config: { configDir: "/Users/me/.claude-work" } },
  claudeApi: { driver: "claudeAgent", access: "api" },
  codex: { driver: "codex", environment: { CODEX_HOME: "/Users/me/.codex-two" } },
  chatgpt: { driver: "codex", config: { authMode: "chatgpt-plan" } },
  gemini: { driver: "geminiAgent", environment: { GEMINI_API_KEY: "secret" } },
  grok: { driver: "grokAgent" },
  opencodeGo: { driver: "opencodeGo" },
  hidden: { driver: "codex", hidden: true },
  opencodeAuth: { driver: "opencodeGo", environment: { OPENCODE_AUTH_CONTENT: "{}" } },
  cursor: { driver: "cursorAgent", config: { cli: "/opt/grok/cursor-agent" } },
  cursorKey: { driver: "cursorAgent", environment: { CURSOR_API_KEY: "secret" } },
};

const fixers = (found = (cli: string) => (cli === "gemini" ? null : cli.startsWith("/") ? cli : `/bin/${cli}`)) => createForkFixers({
  engines: () => ENGINES, configs: () => CONFIGS, findCli: found, cursorModels: () => models(["auto", "composer-2.5"]),
});

describe("the AIs that can fix an update's conflicts", () => {
  it("lists every enabled, shown engine the updater can run, and says why one cannot fix conflicts", () => {
    const listed = Object.fromEntries(fixers().choices().map((choice) => [choice.instanceId, choice.reason ?? "ok"]));
    expect(listed).toEqual({
      claude: "ok",
      work: "ok",
      claudeApi: "Its sign-in is kept by the app, which the updater cannot use.",
      codex: "ok",
      chatgpt: "Its sign-in is kept by the app, which the updater cannot use.",
      gemini: "Its sign-in is kept by the app, which the updater cannot use.",
      grok: "It is not signed in.",
      opencodeGo: "ok",
      opencodeAuth: "Its sign-in is kept by the app, which the updater cannot use.",
      cursor: "ok",
      cursorKey: "Its sign-in is kept by the app, which the updater cannot use.",
    });
  });

  it("offers each model's efforts as its CLI takes them", () => {
    const choices = Object.fromEntries(fixers().choices().map((choice) => [choice.instanceId, choice]));
    expect(choices.claude!.efforts).toEqual(["low", "high", "max"]);
    expect(choices.claude!.models).toEqual([{ id: "opus", label: "OPUS", efforts: ["low", "high", "max"] }, { id: "haiku", label: "HAIKU", efforts: ["low"] }]);
    expect(fixers().resolve({ instanceId: "claude", model: "ollama::qwen3:8b", effort: null })).toEqual({ error: "Claude Code does not offer that model." });
    expect(choices.gemini!.models[0]!.efforts).toEqual([]);
    expect(choices.opencodeGo!.efforts).toEqual([]);
    expect(choices.opencodeGo!.models[0]!.efforts).toEqual(["high"]);
    expect(choices.cursor!.models.map((model) => model.id)).toEqual(["auto", "composer-2.5"]);
  });

  it("says when a program is not on this Mac", () => {
    const choices = fixers(() => null).choices();
    expect(choices.find((choice) => choice.instanceId === "codex")!.reason).toBe("Its program is not installed on this Mac.");
    expect(choices.find((choice) => choice.instanceId === "cursor")!.reason).toBe("Its program is not installed on this Mac.");
  });

  it("stores the program and the account's own sign-in folder, never a key", () => {
    expect(fixers().resolve({ instanceId: "work", model: null, effort: null })).toEqual({
      instanceId: "work", engine: "claude", name: "Claude (work)", cli: "/bin/claude", home: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" }, model: null, effort: null,
    });
    expect(fixers().resolve({ instanceId: "codex", model: "m1", effort: "high" })).toEqual({
      instanceId: "codex", engine: "codex", name: "Codex", cli: "/bin/codex", home: { CODEX_HOME: "/Users/me/.codex-two" }, model: "m1", effort: "high",
    });
  });

  it("runs a saved Cursor entry's own program", () => {
    expect(fixers().resolve({ instanceId: "cursor", model: "composer-2.5", effort: null })).toMatchObject({ engine: "cursor", cli: "/opt/grok/cursor-agent", model: "composer-2.5" });
  });

  it("offers every AI that can fix conflicts as a backup, on its default model and effort", () => {
    expect(fixers().backups().map((fixer) => [fixer.instanceId, fixer.model, fixer.effort])).toEqual([
      ["claude", null, null], ["work", null, null], ["codex", null, null], ["opencodeGo", null, null], ["cursor", null, null],
    ]);
  });

  it("refuses an engine that cannot fix conflicts, and a model or effort it does not offer", () => {
    const resolve = fixers().resolve;
    expect(resolve({ instanceId: "nope", model: null, effort: null })).toEqual({ error: "That AI is not set up in this app, or cannot fix conflicts." });
    expect(resolve({ instanceId: "chatgpt", model: null, effort: null })).toHaveProperty("error");
    expect(resolve({ instanceId: "hidden", model: null, effort: null })).toHaveProperty("error");
    expect(resolve({ instanceId: "claude", model: "sonnet", effort: null })).toEqual({ error: "Claude Code does not offer that model." });
    expect(resolve({ instanceId: "claude", model: "haiku", effort: "high" })).toEqual({ error: "That model does not offer the high effort." });
    expect(resolve({ instanceId: "claude", model: null, effort: "max" })).toMatchObject({ model: null, effort: "max" });
  });
});
