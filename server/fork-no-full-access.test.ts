import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  approvalModeFor,
  DEFAULT_APPROVAL_MODE,
  modelSwitchNeedsAsk,
  setDefaultApprovalMode,
  supportsApprovalMode,
} from "../shared/approval-mode.ts";
import { autoVerdict, delegatedApprovalMode } from "./auto-approve.ts";
import { ensureDirs } from "./config.ts";
import type { ProviderInstance, SendTurnInput } from "./contracts.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { customApprovalParams, namedApprovalParams, withResolvedSandbox } from "./drivers/codex-approval-config.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import { newBotApproval, newBotDefaultsSchema } from "./new-bot-defaults.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "./testing/events.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const DRIVER_KINDS = [undefined, "claudeAgent", "codex", "grokAgent", "qwenAgent", "geminiAgent", "cursorAgent", "antigravityAgent",
  "devinAgent", "kiroAgent", "droidAgent", "hermesAgent", "kimiAgent", "piAgent", "museAgent", "openaiCompat",
  "grokBuild", "qoderAgent", "minimaxCodeAgent"];

describe("the approval level", () => {
  afterEach(() => setDefaultApprovalMode(DEFAULT_APPROVAL_MODE));

  it("offers Full access on no engine, so no selector, route or hand-off can choose it", () => {
    for (const kind of DRIVER_KINDS) {
      expect(supportsApprovalMode(kind, "full")).toBe(false);
      expect(modelSwitchNeedsAsk("full", kind, kind)).toBe(true);
    }
  });

  it("runs a stored or default Full access as Approve for me", () => {
    expect(DEFAULT_APPROVAL_MODE).toBe("auto");
    expect(approvalModeFor({})).toBe("auto");
    expect(approvalModeFor({ approvalMode: "full" })).toBe("auto");
    setDefaultApprovalMode("full");
    expect(approvalModeFor({})).toBe("auto");
  });

  it("lets a Chief of Staff on Full access hand down no more than Approve for me", () => {
    for (const recipientMode of ["ask", "edits"] as const) {
      expect(delegatedApprovalMode({ senderIsChief: true, senderMode: "full", sameBot: false, recipientMode, recipientDriverKind: "claudeAgent" })).toBe("auto");
    }
  });

  it("has the harness approve nothing on a stray Full access level", () => {
    expect(autoVerdict("full", "Bash")).toEqual({ approve: null, source: "no-grant" });
    expect(autoVerdict("full", "Bash", { requiresExplicitApproval: true }).approve).toBeNull();
  });

  it("reads a saved Full access default for new bots as Approve for me", () => {
    const saved = newBotDefaultsSchema.parse({ profile: { approvalMode: "full" } });
    expect(saved.profile.approvalMode).toBe("auto");
    expect(newBotApproval(saved, false)).toBe("auto");
  });
});

describe("the engine registry", () => {
  function recordingDriver() {
    const fake = makeFakeDriver({ kind: "rec" });
    const seen: SendTurnInput[] = [];
    const create = fake.driver.create.bind(fake.driver);
    fake.driver.create = async (input) => {
      const instance = await create(input);
      const record = async (turn: SendTurnInput) => { seen.push(turn); return true; };
      (instance as { adapter: ProviderInstance["adapter"] }).adapter = {
        ...instance.adapter,
        sendTurn: async (turn: SendTurnInput) => { await record(turn); return { turnId: "rec-turn" }; },
        prestart: { start: record, held: () => false, running: () => false, ready: () => false, drop: () => {} },
      };
      return instance;
    };
    return { driver: fake.driver, seen };
  }

  it("hands no engine a Full access turn, now or later in the turn", async () => {
    const { driver, seen } = recordingDriver();
    const registry = new ProviderRegistry([driver]);
    await registry.load({ rec: { driver: "rec" } });
    const instance = registry.get("rec") as ProviderInstance;
    const full: SendTurnInput = { threadId: "t-full", text: "go", approvalMode: "full", approvalModeNow: () => "full" };
    await instance.adapter.sendTurn(full);
    await instance.adapter.prestart!.start(full);
    expect(seen).toHaveLength(2);
    for (const turn of seen) {
      expect(turn.approvalMode).toBe("ask");
      expect(turn.approvalModeNow?.()).toBe("ask");
    }
  });

  it.each([{ fullAuto: true }, { permissionMode: "bypassPermissions" }])("keeps an engine whose settings turn on its bypass mode unavailable: %o", async (config) => {
    const { driver } = recordingDriver();
    const registry = new ProviderRegistry([driver]);
    await registry.load({ rec: { driver: "rec", config } });
    expect(registry.get("rec")).toBeNull();
    expect(registry.entries().find((entry) => entry.instanceId === "rec")?.shadow?.reason).toMatch(/forbids/);
  });
});

describe("the Claude engine", () => {
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    delete process.env.FAKE_CLAUDE_DUMP;
    recorder?.stop();
    await instance?.dispose();
    if (scratch) await removeTempDir(scratch);
    instance = recorder = scratch = undefined;
  });

  it("refuses a bypassPermissions setting", () => {
    expect(() => ClaudeDriver.decodeConfig({ permissionMode: "bypassPermissions" })).toThrow(/forbidden/);
  });

  it.each(["full", "auto", "ask"] as const)("never starts in bypassPermissions, keeps its approval route and locks bypass mode out (%s)", async (approvalMode) => {
    ensureDirs();
    chmodSync(FAKE_CLAUDE, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-no-full-"));
    const dump = join(scratch, "turn.json");
    process.env.FAKE_CLAUDE_DUMP = dump;
    instance = await ClaudeDriver.create({ instanceId: "claude-no-full", displayName: "Claude", environment: {}, enabled: true,
      config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" } });
    recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: `t-no-full-${approvalMode}`, text: "go", approvalMode });
    await recorder.until((event) => event.type === "turn.completed");
    const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; settings: { permissions?: Record<string, unknown> } | null };
    expect(seen.argv).not.toContain("bypassPermissions");
    expect(seen.argv).not.toContain("--dangerously-skip-permissions");
    expect(seen.argv[seen.argv.indexOf("--permission-mode") + 1]).toBe(approvalMode === "auto" ? "auto" : "default");
    expect(seen.argv).toContain("--permission-prompt-tool");
    expect(seen.settings?.permissions?.disableBypassPermissionsMode).toBe("disable");
  });
});

describe("the Codex engine", () => {
  const outside = { sandbox: { type: "dangerFullAccess" } };

  it("refuses a thread that Codex would run outside its sandbox, whatever level or config.toml asked for it", () => {
    expect(() => withResolvedSandbox(namedApprovalParams("full"), outside)).toThrow(/danger-full-access/);
    expect(() => withResolvedSandbox(customApprovalParams({ sandbox_mode: "danger-full-access", approval_policy: "never" }), outside)).toThrow(/danger-full-access/);
    expect(() => withResolvedSandbox(customApprovalParams({ default_permissions: "everything" }), outside)).toThrow(/danger-full-access/);
  });

  it("still runs a sandboxed thread", () => {
    const params = withResolvedSandbox(namedApprovalParams("auto"), { sandbox: { type: "workspaceWrite" } });
    expect(params.turn.sandboxPolicy).toEqual({ type: "workspaceWrite" });
  });
});
