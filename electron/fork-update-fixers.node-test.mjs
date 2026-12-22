import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

const fixer = (instanceId, engine, cli, home = {}, model = null) => ({ instanceId, engine, name: instanceId, cli, home, model, effort: null });

/** Each fake AI tells its three tasks apart by the prompt: the merge conflict, the held host and the failed typecheck. */
const TASK = { conflict: '*"stopped with conflicts"*', held: '*"has not reviewed"*', check: '*"check fails"*' };
const conflictPrompt = 'echo "$*" | grep -q "stopped with conflicts" || echo "$*" | grep -q "are unmerged"';
const reviewPrompt = 'echo "$*" | grep -q omb-conflict-review';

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
    `if ${reviewPrompt}; then`,
    '  grep -q "^<<<<<<<" a.txt && exit 3',
    '  grep -q "^resolved" a.txt || grep -q "^official" a.txt || exit 3',
    "  echo ok > .omb-conflict-review",
    `elif ${conflictPrompt}; then`,
    '  grep -q "^<<<<<<<" a.txt || { echo "the conflict markers are gone" >&2; exit 3; }',
    '  printf "resolved\\n" > a.txt',
    `elif case "$*" in ${TASK.held}) true;; *) false;; esac; then`,
    "  echo kept > held-fix.txt",
    `elif case "$*" in ${TASK.check}) true;; *) false;; esac; then`,
    "  [ -e fixed.txt ] && exit 3",
    "  echo ok > fixed.txt",
    "fi",
  ].join("\n"));
  const broken = program("broken", 'echo half > a.txt\necho "unexpected crash" >&2\nexit 2');
  const markers = program("markers", [
    `if ${reviewPrompt}; then`,
    "  echo ok > .omb-conflict-review",
    `elif ${conflictPrompt}; then`,
    '  if [ -f .conflict-pass ]; then printf "resolved\\n" > a.txt; exit 0; fi',
    "  touch .conflict-pass",
    `  printf '<<<<<<< HEAD\\nhalf\\n=======\\nofficial\\n>>>>>>> upstream\\n' > a.txt`,
    `elif case "$*" in ${TASK.held}) true;; *) false;; esac; then`,
    "  echo kept > held-fix.txt",
    `elif case "$*" in ${TASK.check}) true;; *) false;; esac; then`,
    "  [ -e fixed.txt ] || echo ok > fixed.txt",
    "fi",
    "exit 0",
  ].join("\n"));
  const slow = program("slow", [
    `if ${reviewPrompt}; then`,
    '  grep -q "^<<<<<<<" a.txt && exit 3',
    "  echo ok > .omb-conflict-review",
    `elif ${conflictPrompt}; then`,
    "  sleep 1",
    '  printf "resolved\\n" > a.txt',
    "  git add a.txt",
    "  sleep 3",
    `elif case "$*" in ${TASK.held}) true;; *) false;; esac; then`,
    "  echo kept > held-fix.txt",
    `elif case "$*" in ${TASK.check}) true;; *) false;; esac; then`,
    "  [ -e fixed.txt ] || echo ok > fixed.txt",
    "fi",
  ].join("\n"));
  const unstaged = program("unstaged", [
    `if ${reviewPrompt}; then`,
    '  grep -q "^<<<<<<<" a.txt && exit 3',
    "  echo ok > .omb-conflict-review",
    `elif ${conflictPrompt}; then`,
    '  printf "resolved\\n" > a.txt',
    "  sleep 3",
    `elif case "$*" in ${TASK.held}) true;; *) false;; esac; then`,
    "  echo kept > held-fix.txt",
    `elif case "$*" in ${TASK.check}) true;; *) false;; esac; then`,
    "  [ -e fixed.txt ] || echo ok > fixed.txt",
    "fi",
  ].join("\n"));
  const stubborn = program("stubborn", [
    `if ${reviewPrompt}; then`,
    '  grep -q "^resolved" a.txt || exit 3',
    "  echo ok > .omb-conflict-review",
    `elif ${conflictPrompt}; then`,
    "  n=0; [ -f .pass-count ] && n=$(cat .pass-count)",
    "  n=$((n+1)); echo $n > .pass-count",
    '  [ $n -ge 3 ] && printf "resolved\\n" > a.txt && exit 0',
    `  printf '<<<<<<< HEAD\\nx\\n=======\\ny\\n>>>>>>> upstream\\n' > a.txt`,
    `elif case "$*" in ${TASK.held}) true;; *) false;; esac; then`,
    "  :",
    `elif case "$*" in ${TASK.check}) true;; *) false;; esac; then`,
    "  [ -e fixed.txt ] || echo ok > fixed.txt",
    "fi",
    'echo "done for now" >&2',
    "exit 0",
  ].join("\n"));

  const settings = (updates) => writeFileSync(join(data, "fork.json"), JSON.stringify({ version: 1, updates: { fixConflicts: true, repo: fork, ...updates } }));
  const run = () => spawnSync(process.execPath, [SCRIPT, "prepare-update"], {
    encoding: "utf8", env: { ...process.env, ...GIT_ENV, PATH: `${bin}:${process.env.PATH}`, OMB_DATA_DIR: data },
  });
  const status = () => JSON.parse(readFileSync(forkPaths(data).status, "utf8"));
  const asked = () => (existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8").trim().split("\n").map((line) => line.split("/").pop()) : [])
    .filter((name) => name !== "pnpm");
  const log = () => readFileSync(forkPaths(data).log, "utf8");
  const work = forkPaths(data).work;
  return { root, data, fork, work, bin, out, resolves, broken, markers, stubborn, slow, unstaged, settings, run, status, asked, log, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("only the chosen AI fixes conflicts, even when another AI is in fixerBackups", () => {
  const f = fixture();
  try {
    f.settings({
      fixer: fixer("resolves", "claude", f.resolves, { CLAUDE_CONFIG_DIR: "/x" }),
      fixerBackups: [fixer("used-up", "codex", f.out), fixer("grok", "grok", f.out, { GROK_HOME: "/g" })],
    });
    f.run();
    assert.deepEqual(f.asked(), ["resolves", "resolves", "resolves", "resolves"], "no backup AI runs");
    assert.equal(f.status().state, "ready");
    assert.equal(f.status().fixedBy, "resolves");
  } finally {
    f.done();
  }
});

test("when the chosen AI's usage runs out, the update stops and the status says why", () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("codex", "codex", f.out), fixerBackups: [fixer("claude", "claude", f.resolves, { CLAUDE_CONFIG_DIR: "/x" })] });
    f.run();
    assert.deepEqual(f.asked(), ["used-up"]);
    assert.equal(f.status().state, "conflict");
    assert.match(f.status().message, /codex could not fix conflicts because its usage, credit or rate limit ran out/);
    assert.match(f.status().message, /usage, credit or rate limit ran out \(You've hit your usage limit/i);
    assert.equal(git(f.work, "status", "--porcelain"), "", "the merge was aborted");
  } finally {
    f.done();
  }
});

test("a custom command fixes the update while no AI is chosen, and does not hand on to backups", () => {
  const f = fixture();
  try {
    f.settings({ fixer: null, fixerCommand: `${f.resolves} --headless`, fixerBackups: [fixer("used-up", "codex", f.out)] });
    f.run();
    assert.deepEqual(f.asked().map((name) => name.split(" ")[0]), ["resolves", "resolves", "resolves", "resolves"]);
    assert.equal(f.status().state, "ready");
  } finally {
    f.done();
  }
});

test("when usage runs out on a custom command, the status names it and quotes the CLI", () => {
  const f = fixture();
  try {
    f.settings({ fixer: null, fixerCommand: `${f.out} --headless`, fixerBackups: [fixer("claude", "claude", f.resolves, { CLAUDE_CONFIG_DIR: "/x" })] });
    f.run();
    assert.deepEqual(f.asked().map((name) => name.split(" ")[0]), ["used-up"]);
    assert.equal(f.status().state, "conflict");
    assert.match(f.status().message, /usage, credit or rate limit ran out \(You've hit your usage limit/i);
  } finally {
    f.done();
  }
});

test("after the first fix pass, the next AI session reports a turn past 1", async () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("slow", "codex", f.slow) });
    const child = spawn(process.execPath, [SCRIPT, "prepare-update"], {
      env: { ...process.env, ...GIT_ENV, PATH: `${f.bin}:${process.env.PATH}`, OMB_DATA_DIR: f.data },
    });
    const closed = new Promise((resolve) => child.on("close", resolve));
    const seen = [];
    const started = Date.now();
    while (child.exitCode === null && child.signalCode === null && Date.now() - started < 90_000) {
      try { seen.push(f.status()); } catch {}
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const code = await closed;
    assert.equal(code, 0, f.log());
    assert.equal(f.status().state, "ready");
    assert.ok(seen.some((status) => status.conflictPhase === "reviewing" && status.conflictTurn > 1), "review after the first fix reports turn > 1");
    const live = seen.filter((status) => status.state === "running" && status.conflictPhase === "fixing");
    const before = live.find((status) => (status.conflicts?.length ?? 0) > 0);
    const afterDrop = live.find((status) => before && status.updatedAt !== before.updatedAt && (status.conflicts?.length ?? 0) < (before.conflicts?.length ?? 0));
    assert.ok(before, "fixing starts with conflicted files");
    assert.ok(afterDrop, "status.json changes remaining files while the fixer is still running");
    assert.ok((afterDrop.prepareProgress ?? 0) > (before.prepareProgress ?? 0), "progress moves when remaining files drop");
    const fetchProgress = seen.find((status) => status.step === "fetch")?.prepareProgress;
    const laterProgress = seen.find((status) => status.step === "conflicts" || String(status.step ?? "").startsWith("conflicts"))?.prepareProgress;
    if (typeof fetchProgress === "number" && typeof laterProgress === "number") assert.ok(laterProgress > fetchProgress);
    else assert.ok(seen.some((status) => (status.prepareProgress ?? 0) > (seen.find((each) => typeof each.prepareProgress === "number")?.prepareProgress ?? 0)));
  } finally {
    f.done();
  }
});

test("an unmerged file with no conflict markers still counts as remaining", async () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("unstaged", "codex", f.unstaged) });
    const child = spawn(process.execPath, [SCRIPT, "prepare-update"], {
      env: { ...process.env, ...GIT_ENV, PATH: `${f.bin}:${process.env.PATH}`, OMB_DATA_DIR: f.data },
    });
    const closed = new Promise((resolve) => child.on("close", resolve));
    let sawUnmergedClean = false;
    const started = Date.now();
    while (child.exitCode === null && child.signalCode === null && Date.now() - started < 90_000) {
      let status;
      try { status = f.status(); } catch { status = null; }
      if (status?.conflictPhase === "fixing" && existsSync(join(f.work, "a.txt"))) {
        const text = readFileSync(join(f.work, "a.txt"), "utf8");
        let unmerged = "";
        try { unmerged = git(f.work, "diff", "--name-only", "--diff-filter=U"); } catch { unmerged = ""; }
        if (text && !text.includes("<<<<<<<") && unmerged.split("\n").includes("a.txt")) {
          assert.ok(status.conflicts?.includes("a.txt"), "live status still lists unmerged a.txt after markers are gone");
          sawUnmergedClean = true;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const code = await closed;
    assert.equal(code, 0, f.log());
    assert.ok(sawUnmergedClean, "the fixer left a.txt unmerged with no markers while it was still running");
    assert.equal(f.status().state, "ready");
  } finally {
    f.done();
  }
});

test("when markers remain after a pass, the updater keeps asking the same fixer until they are gone, then certifies", () => {
  const f = fixture();
  try {
    f.settings({ fixer: fixer("stubborn", "codex", f.stubborn) });
    f.run();
    assert.match(f.log(), /conflict-fix pass 2 /, "the updater asks the same fixer again while markers remain");
    assert.equal(f.status().state, "ready");
    assert.match(f.log(), /conflict review 1: certifying/);
    assert.ok(f.asked().filter((name) => name === "stubborn").length >= 4, "fix passes plus a review pass");
  } finally {
    f.done();
  }
});

test("a clean merge is reviewed so every fork feature is certified before the build", () => {
  const f = fixture({ conflict: false });
  try {
    f.settings({ fixer: fixer("resolves", "claude", f.resolves, { CLAUDE_CONFIG_DIR: "/x" }) });
    f.run();
    assert.deepEqual(f.asked(), ["resolves", "resolves", "resolves"], "review, held host, then the failed check");
    assert.match(f.log(), /merge review 1: certifying every fork feature/);
    assert.equal(f.status().state, "ready");
    assert.equal(f.status().fixedBy, "resolves");
  } finally {
    f.done();
  }
});

test("when the chosen AI's usage runs out after a clean merge, the review stops the update", () => {
  const f = fixture({ conflict: false });
  try {
    f.settings({ fixer: fixer("codex", "codex", f.out), fixerBackups: [] });
    f.run();
    assert.deepEqual(f.asked(), ["used-up"], "the clean-merge review is the first ask");
    assert.equal(f.status().state, "failed");
    assert.match(f.status().message, /Merge review stopped before certification finished.*codex could not fix conflicts because its usage/i);
    assert.equal(git(f.work, "status", "--porcelain"), "", "the half-done edits are gone");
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
    assert.match(f.status().message, /codex stopped before it finished: exit 2: unexpected crash/);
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