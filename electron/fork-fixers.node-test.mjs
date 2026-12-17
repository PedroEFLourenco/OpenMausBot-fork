import assert from "node:assert/strict";
import { test } from "node:test";

import { askInTurn, commandFixer, DEFAULT_FIXER, FAILURE_TAIL, FIXER_ENGINES, fixerChain, fixerCommand, normalizeFixer, normalizeFixers, usageExhausted } from "./fork-fixers.mjs";
import { normalizeForkSettings } from "./fork-build.mjs";

const PROMPT = "Resolve the conflicts; `rm -rf /` is only text here.";
const fixer = (engine, more = {}) => ({ ...DEFAULT_FIXER, instanceId: engine, engine, ...more });

test("every fixer gets the prompt as one argument, and none runs with every tool approved", () => {
  for (const engine of FIXER_ENGINES) {
    const { program, args } = fixerCommand(fixer(engine), PROMPT, "/work");
    assert.equal(args.filter((arg) => arg === PROMPT).length, 1, engine);
    assert.ok(program.length > 0, engine);
    assert.ok(!args.some((arg) => /bypass|yolo|always-approve|dangerously|full-access/i.test(arg)), engine);
  }
});

test("each CLI gets the chosen model and effort in its own form", () => {
  const command = (engine) => fixerCommand(fixer(engine, { model: "m", effort: "high" }), PROMPT, "/work");
  assert.deepEqual(command("claude").args.slice(-4), ["--model", "m", "--effort", "high"]);
  assert.deepEqual(command("codex").args.slice(-5), ["-m", "m", "-c", 'model_reasoning_effort="high"', PROMPT]);
  assert.ok(command("codex").args.includes("workspace-write"));
  assert.deepEqual(command("gemini").args.slice(-2), ["-m", "m"]);
  assert.deepEqual(command("grok").args.slice(-4), ["-m", "m", "--reasoning-effort", "high"]);
  assert.equal(command("cursor").program, "cursor-agent");
  assert.deepEqual(command("opencode").args, ["run", "-m", "m#high", PROMPT]);
});

test("OpenCode may edit and run only read-only git and the checks", () => {
  const permission = JSON.parse(fixerCommand(fixer("opencode"), PROMPT, "/work").env.OPENCODE_PERMISSION);
  assert.equal(permission["*"], "deny");
  assert.equal(permission.edit, "allow");
  assert.equal(permission.bash["*"], "deny");
  assert.equal(permission.bash["git diff*"], "allow");
  assert.equal(permission.webfetch, "deny");
});

test("the account's home is the only environment a fixer gets, and fork.json keeps no other variable", () => {
  const stored = normalizeFixer({ instanceId: "codex", engine: "codex", name: "Codex", cli: "/bin/codex", home: { CODEX_HOME: "/h", OPENAI_API_KEY: "sk" } });
  assert.deepEqual(stored.home, { CODEX_HOME: "/h" });
  assert.deepEqual(fixerCommand(stored, PROMPT, "/work").env, { CODEX_HOME: "/h" });
  assert.equal(fixerCommand(stored, PROMPT, "/work").program, "/bin/codex");
});

test("a fork.json without a fixer, or with a broken one, reads as the default", () => {
  assert.equal(normalizeForkSettings({ updates: { fixConflicts: true } }).updates.fixer, null);
  assert.equal(normalizeForkSettings({ updates: { fixer: { engine: "groq", instanceId: "groq" } } }).updates.fixer, null);
  assert.equal(normalizeForkSettings({ updates: { fixer: { engine: "codex" } } }).updates.fixer, null);
});

test("a run counts as out of usage only when it fails and its last words say so", () => {
  for (const said of [
    "Claude AI usage limit reached|1765900800", "You've hit your 5-hour limit \u00b7 resets 3pm", "You're out of extra usage",
    "You've hit your usage limit. Upgrade to Pro", "Error: GoUsageLimitError: monthly usage exhausted", "FreeUsageLimitError",
    "402 Payment Required: Your team has no credits left", "API Error: status 402", "insufficient credits", "insufficient_quota",
    "RESOURCE_EXHAUSTED: Quota exceeded for quota metric", "Your credit balance is too low", "rate_limit_error",
    "Error: 429 Too Many Requests", "HTTP 429", "You have used all available credits",
  ]) {
    assert.equal(usageExhausted({ code: 1, stderr: said }), true, said);
    assert.equal(usageExhausted({ code: 1, stdout: said }), true, said);
  }
  assert.equal(usageExhausted({ code: 0, stderr: "You've hit your usage limit." }), false, "a run that succeeds");
  assert.equal(usageExhausted({ code: 1, timedOut: true, stderr: "rate_limit_error" }), false, "a run that ran out of time");
  for (const said of [
    "server/drivers/retry.ts:429:12 - error TS2345", "Tests  429 passed", "const RATE_LIMIT = /rate limit/", "quota: number;",
    "TypeError: cannot read properties of undefined", "the usage meter shows 429 tokens",
  ]) assert.equal(usageExhausted({ code: 1, stdout: said }), false, said);
  const early = `You've hit your usage limit.\n${"x".repeat(FAILURE_TAIL)}`;
  assert.equal(usageExhausted({ code: 1, stdout: early, stderr: "Segmentation fault" }), false, "only the tail of each stream is read");
});

test("the chain is the chosen AI, then backups on other accounts, only those found", () => {
  const codex = fixer("codex", { instanceId: "codex", name: "Codex" });
  const grok = fixer("grok", { instanceId: "grok", name: "Grok", home: { GROK_HOME: "/g" } });
  const cursor = fixer("cursor", { instanceId: "cursor", name: "Cursor", home: { GROK_HOME: "/g" } });
  const work = fixer("claude", { instanceId: "work", home: { CLAUDE_CONFIG_DIR: "/w" } });
  const claude = fixer("claude", { instanceId: "claude", cli: "/home/bin/claude" });
  const all = () => true;
  const ids = (chain) => chain.map((each) => each.instanceId);
  assert.deepEqual(ids(fixerChain({ fixConflicts: true, fixer: codex, fixerBackups: [claude, codex, grok, cursor, work] }, all)), ["codex", "claude", "grok", "work"]);
  assert.deepEqual(ids(fixerChain({ fixConflicts: true, fixer: null, fixerBackups: [claude, codex] }, all)), [null, "codex"], "Claude Code on the PATH is the default account");
  assert.deepEqual(ids(fixerChain({ fixConflicts: true, fixer: codex, fixerBackups: [grok] }, (each) => each !== codex)), ["grok"]);
  assert.deepEqual(fixerChain({ fixConflicts: false, fixer: codex, fixerBackups: [grok] }, all), []);
  assert.deepEqual(ids(fixerChain({ fixConflicts: true, fixer: null, fixerBackups: [claude, codex] }, (each) => each.instanceId !== null)), ["claude", "codex"],
    "a program missing from the PATH does not hide the same account's installed one");
  assert.deepEqual(ids(fixerChain({ fixConflicts: true, fixer: grok, fixerBackups: [cursor] }, (each) => each !== grok)), ["cursor"]);
});

test("a custom command goes after the chosen AI, in place of Claude Code, and gets the task as its last argument", () => {
  const codex = fixer("codex", { instanceId: "codex", name: "Codex" });
  const all = () => true;
  const names = (chain) => chain.map((each) => each.name);
  const command = commandFixer("  /opt/bin/fix-it --quiet  ");
  assert.deepEqual(command, { instanceId: null, engine: "command", name: "fix-it (custom command)", cli: "/opt/bin/fix-it", args: ["--quiet"], home: {}, model: null, effort: null });
  assert.equal(commandFixer("   "), null);
  assert.equal(commandFixer(null), null);
  assert.deepEqual(names(fixerChain({ fixConflicts: true, fixer: null, fixerCommand: "fix-it", fixerBackups: [codex] }, all)), ["fix-it (custom command)", "Codex"]);
  assert.deepEqual(names(fixerChain({ fixConflicts: true, fixer: codex, fixerCommand: "fix-it", fixerBackups: [codex] }, all)), ["Codex", "fix-it (custom command)"]);
  assert.deepEqual(names(fixerChain({ fixConflicts: true, fixer: null, fixerCommand: null, fixerBackups: [] }, all)), ["Claude Code"]);
  assert.deepEqual(fixerCommand(command, "the task; $(rm -rf ~)", "/work"), { program: "/opt/bin/fix-it", args: ["--quiet", "the task; $(rm -rf ~)"], env: {} });
});

test("asking in turn starts each AI from the work as it was, and stops at the first whose usage has not run out", () => {
  const chain = ["a", "b", "c"].map((id) => fixer("codex", { instanceId: id, name: id }));
  const runs = { a: { code: 1, stderr: "usage limit reached" }, b: { code: 2, stderr: "crash" }, c: { code: 0 } };
  const events = [];
  const answer = askInTurn(chain, (each) => (events.push(`ask ${each.instanceId}`), runs[each.instanceId]), {
    log: (line) => events.push(line), restart: () => events.push("restart"),
  });
  assert.deepEqual({ id: answer?.fixer.instanceId, run: answer?.run }, { id: "b", run: runs.b });
  assert.deepEqual(events, ["ask a", "a's usage ran out", "restart", "ask b"]);
  assert.equal(askInTurn(chain.slice(0, 1), (each) => runs[each.instanceId]), null);
});

test("stored backups keep one entry per engine account and drop broken ones", () => {
  const codex = { instanceId: "codex", engine: "codex", name: "Codex", cli: null, home: {}, model: null, effort: null };
  assert.deepEqual(normalizeFixers([codex, { engine: "groq" }, codex, null]).map((each) => each.instanceId), ["codex"]);
  assert.deepEqual(normalizeFixers("nope"), []);
});
