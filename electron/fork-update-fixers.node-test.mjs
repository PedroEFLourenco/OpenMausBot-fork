import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { forkPaths } from "./fork-build.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fork-update.mjs");
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const NEW_HOST = "new-host.example.test";

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

const fixer = (instanceId, engine, cli, home = {}) => ({ instanceId, engine, name: instanceId, cli, home, model: null, effort: null });

/** Each fake AI tells its three tasks apart by the prompt: the merge conflict, the held host and the failed typecheck. */
const TASK = { conflict: '*"stopped with conflicts"*', held: '*"has not reviewed"*', check: '*"check fails"*' };

/** A fork and an official repo, a fake pnpm whose typecheck passes only once fixed.txt says ok, and fake AI programs:
 * one that leaves half-done edits and then runs out of usage, one that does each task (and refuses to start from
 * another AI's leftovers), and one that crashes. Upstream adds a host nobody reviewed. */
function fixture({ conflict = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "omb-fork-fixers-"));
  const data = join(root, "data");
  const bin = join(root, "bin");
  mkdirSync(data);
  mkdirSync(bin);
  const up = join(root, "up");
  git(root, "init", "-q", "-b", "main", "up");
  const write = (dir, file, text) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  write(up, "a.txt", "base\n");
  write(up, ".gitignore", "release/\n");
  write(up, "package.json", JSON.stringify({ name: "fixture", version: "1.2.3", scripts: { "package:mac": "electron-builder --mac" } }));
  write(up, "electron/fork-ok.node-test.mjs", 'import { test } from "node:test";\ntest("ok", () => {});\n');
  write(up, "scripts/fork/scan-hosts.mjs", "export const scanHosts = () => new Map();\n");
  git(up, "add", "-A");
  git(up, "commit", "-q", "-m", "first official");
  git(root, "clone", "-q", up, "fork");
  const fork = join(root, "fork");
  git(fork, "checkout", "-q", "-b", "fork/main");
  git(fork, "remote", "add", "upstream", up);
  write(fork, conflict ? "a.txt" : "b.txt", "fork\n");
  git(fork, "add", "-A");
  git(fork, "commit", "-q", "-m", "fork change");
  write(up, "a.txt", "official\n");
  write(up, "scripts/fork/scan-hosts.mjs", `export const scanHosts = () => new Map([[${JSON.stringify(NEW_HOST)}, []]]);\n`);
  git(up, "commit", "-q", "-am", "official change");

  const program = (name, body) => {
    write(bin, name, `#!/bin/sh\necho "$0" >> "${join(root, "asked")}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
    return join(bin, name);
  };
  program("pnpm", [
    'case "$1" in',
    '  typecheck) [ "$(cat fixed.txt 2>/dev/null)" = ok ] && exit 0; echo "a.ts:429:3 - error TS2304: Cannot find name rate_limit_error"; exit 1;;',
    '  exec) [ "$2" = /bin/zsh ] || exit 0',
    "    app=release/mac-arm64/OpenMausBot.app/Contents",
    '    mkdir -p "$app/MacOS" && cp /usr/bin/true "$app/MacOS/OpenMausBot"',
    "    printf '<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleExecutable</key><string>OpenMausBot</string><key>CFBundleIdentifier</key><string>test.omb</string></dict></plist>' > \"$app/Info.plist\";;",
    "esac",
  ].join("\n"));
  const out = program("used-up", [
    `case "$*" in ${TASK.conflict}) echo half > a.txt;; ${TASK.held}) echo half > half.txt;; ${TASK.check}) echo half > half.txt; echo bad > fixed.txt;; esac`,
    'echo "You\'ve hit your usage limit. Try again later." >&2',
    "exit 1",
  ].join("\n"));
  const resolves = program("resolves", [
    '[ -e half.txt ] && { echo "started from another AI\'s leftovers" >&2; exit 3; }',
    `case "$*" in`,
    `  ${TASK.conflict}) grep -q "^<<<<<<<" a.txt || { echo "the conflict markers are gone" >&2; exit 3; }; printf "resolved\\n" > a.txt;;`,
    `  ${TASK.held}) echo kept > held-fix.txt;;`,
    `  ${TASK.check}) [ -e fixed.txt ] && exit 3; echo ok > fixed.txt;;`,
    "esac",
  ].join("\n"));
  const broken = program("broken", 'echo half > a.txt\necho "unexpected crash" >&2\nexit 2');

  const settings = (updates) => writeFileSync(join(data, "fork.json"), JSON.stringify({ version: 1, updates: { fixConflicts: true, repo: fork, ...updates } }));
  const run = () => spawnSync(process.execPath, [SCRIPT, "prepare-update"], {
    encoding: "utf8", env: { ...process.env, ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, OMB_DATA_DIR: data },
  });
  const status = () => JSON.parse(readFileSync(forkPaths(data).status, "utf8"));
  const asked = () => (existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8").trim().split("\n").map((line) => line.split("/").pop()) : [])
    .filter((name) => name !== "pnpm");
  const log = () => readFileSync(forkPaths(data).log, "utf8");
  const work = forkPaths(data).work;
  return { root, data, fork, work, out, resolves, broken, settings, run, status, asked, log, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("when the chosen AI's usage runs out in each task, the next one starts from clean work and the update is ready", () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("codex", "codex", f.out), fixerBackups: [fixer("codex", "codex", f.out), fixer("claude", "claude", f.resolves, { CLAUDE_CONFIG_DIR: "/x" })] });
    f.run();
    assert.deepEqual(f.asked(), ["used-up", "resolves", "used-up", "resolves", "used-up", "resolves"], "the same account is not asked twice");
    assert.equal(f.log().match(/codex's usage ran out; the next AI takes over/g)?.length, 3);
    assert.deepEqual({ state: f.status().state, fixedBy: f.status().fixedBy, heldHosts: f.status().heldHosts }, { state: "ready", fixedBy: "claude", heldHosts: [NEW_HOST] });
    assert.deepEqual(git(f.work, "log", "--format=%s", "fork/main..HEAD", "--first-parent").split("\n"), [
      "Keep the fork's guarantees after the upstream merge (typecheck)",
      `Keep the app working without held hosts: ${NEW_HOST}`,
      `Hold new upstream hosts blocked: ${NEW_HOST}`,
      git(f.work, "log", "-1", "--format=%s", "HEAD~3"),
    ]);
    assert.equal(git(f.work, "rev-list", "--parents", "-n", "1", "HEAD~3").split(" ").length, 3, "the first commit is the merge");
    assert.deepEqual(["a.txt", "held-fix.txt", "fixed.txt"].map((file) => git(f.work, "show", `HEAD:${file}`)), ["resolved", "kept", "ok"]);
    assert.equal(git(f.work, "ls-files", "half.txt"), "", "no leftover of the AI whose usage ran out");
  } finally {
    f.done();
  }
});

test("a custom command fixes the update while no AI is chosen, and hands on to the backups when its usage runs out", () => {
  const f = fixture();
  try {
    f.settings({ fixer: null, fixerCommand: `${f.out} --headless`, fixerBackups: [fixer("claude", "claude", f.resolves, { CLAUDE_CONFIG_DIR: "/x" })] });
    f.run();
    assert.deepEqual(f.asked(), ["used-up", "resolves", "used-up", "resolves", "used-up", "resolves"]);
    assert.match(f.log(), /used-up \(custom command\)'s usage ran out; the next AI takes over/);
    assert.match(f.log(), /used-up --headless You are updating a fork/, "the task is the command's last argument");
    assert.deepEqual({ state: f.status().state, fixedBy: f.status().fixedBy }, { state: "ready", fixedBy: "claude" });
  } finally {
    f.done();
  }
});

test("when every AI's usage runs out at a conflict, the merge is undone and the status names them", () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("codex", "codex", f.out), fixerBackups: [fixer("grok", "grok", f.out, { GROK_HOME: "/g" })] });
    f.run();
    assert.deepEqual(f.asked(), ["used-up", "used-up"]);
    assert.equal(f.status().state, "conflict");
    assert.match(f.status().message, /every AI's usage ran out \(codex, grok\)/);
    assert.equal(git(f.work, "status", "--porcelain"), "", "the merge was aborted");
  } finally {
    f.done();
  }
});

test("when every AI's usage runs out after the merge, the held host stays blocked, the failed check stops the update, and no edit is left", () => {
  const f = fixture({ conflict: false });
  try {
    f.settings({ fixer: fixer("codex", "codex", f.out), fixerBackups: [] });
    f.run();
    assert.deepEqual(f.asked(), ["used-up", "used-up"], "one ask for the held host, one for the check");
    assert.match(f.log(), /every AI's usage ran out \(codex\): the held hosts stay blocked with no code change/);
    assert.equal(f.status().state, "failed");
    assert.match(f.status().message, /The typecheck check failed, and every AI's usage ran out \(codex\)/);
    assert.equal(git(f.work, "status", "--porcelain"), "", "the half-done edits are gone");
    assert.equal(git(f.work, "log", "-1", "--format=%s"), `Hold new upstream hosts blocked: ${NEW_HOST}`);
  } finally {
    f.done();
  }
});

test("an AI that fails for another reason does not hand the task on, and its edits are dropped", () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("codex", "codex", f.broken), fixerBackups: [fixer("claude", "claude", f.resolves)] });
    f.run();
    assert.deepEqual(f.asked(), ["broken"]);
    assert.equal(f.status().state, "conflict");
    assert.match(f.status().message, /codex stopped before it finished \(exit 2\)/);
    assert.equal(git(f.work, "status", "--porcelain"), "");
  } finally {
    f.done();
  }
});

test("with conflict fixing off, or no AI program on this Mac, no AI is asked", () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("codex", "codex", join(f.root, "bin", "missing")), fixerBackups: [] });
    f.run();
    assert.equal(f.status().state, "conflict");
    assert.match(f.status().message, /codex was not found on this computer/);
    f.settings({ fixConflicts: false, fixer: fixer("claude", "claude", f.resolves) });
    f.run();
    assert.match(f.status().message, /Turn on conflict fixing/);
    assert.deepEqual(f.asked(), [], "no AI program ran");
  } finally {
    f.done();
  }
});
