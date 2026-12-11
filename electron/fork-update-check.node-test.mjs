import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { forkPaths } from "./fork-build.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fork-update.mjs");
const GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** An official repo, a fork that tracks it as `upstream`, and a data folder whose fork.json names the fork. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omb-fork-check-"));
  const data = join(root, "data");
  mkdirSync(data);
  git(root, "init", "-q", "-b", "main", "up");
  git(join(root, "up"), "commit", "-q", "--allow-empty", "-m", "first official");
  git(root, "clone", "-q", join(root, "up"), "fork");
  const fork = join(root, "fork");
  git(fork, "checkout", "-q", "-b", "fork/main");
  git(fork, "remote", "add", "upstream", join(root, "up"));
  writeFileSync(join(data, "fork.json"), JSON.stringify({ version: 1, updates: { nightly: true, fixConflicts: true, repo: fork } }));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV, OMB_DATA_DIR: data } });
  const status = () => JSON.parse(readFileSync(forkPaths(data).status, "utf8"));
  const commands = () => [...readFileSync(forkPaths(data).log, "utf8").matchAll(/^\[[^\]]+\] \$ (\S+)/gm)].map((match) => match[1]);
  const official = (message) => git(join(root, "up"), "commit", "-q", "--allow-empty", "-m", message);
  return { root, data, fork, run, status, commands, official, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("a check runs git alone and says whether an official update is ready to be prepared", () => {
  const f = fixture();
  try {
    assert.equal(f.run("check").status, 0);
    assert.equal(f.status().state, "current");
    f.official("second official");
    assert.equal(f.run("check").status, 0);
    assert.deepEqual({ state: f.status().state, behind: f.status().behind, upstreamSubject: f.status().upstreamSubject }, { state: "available", behind: 1, upstreamSubject: "second official" });
    assert.equal(f.run("prepare").status, 0, "an older build's Check for updates");
    assert.equal(f.run("prepare", "--nightly").status, 0, "an older build's launchd job");
    assert.equal(f.status().state, "available");
    assert.deepEqual([...new Set(f.commands())], ["git"], "no merge tool, pnpm, build or claude ran");
    assert.equal(existsSync(forkPaths(f.data).work), false, "no update worktree");
    assert.equal(git(f.fork, "rev-list", "--count", "fork/main"), "1", "fork/main did not move");
  } finally {
    f.done();
  }
});

test("a check after an install whose branch move is pending says current", () => {
  const f = fixture();
  try {
    f.official("second official");
    git(f.fork, "fetch", "-q", "upstream", "main");
    git(f.fork, "checkout", "-q", "-b", "fork/update");
    git(f.fork, "merge", "-q", "--no-ff", "-m", "Merge upstream", "upstream/main");
    const installed = git(f.fork, "rev-parse", "HEAD");
    git(f.fork, "checkout", "-q", "fork/main");
    mkdirSync(forkPaths(f.data).updates, { recursive: true });
    writeFileSync(forkPaths(f.data).installed, JSON.stringify({ version: "1.0.0", commit: installed, appName: "OpenMausBot+.app" }));
    assert.equal(f.run("check").status, 0);
    assert.equal(f.status().state, "current");
    assert.match(f.status().notice, /git merge --ff-only fork\/update/);
  } finally {
    f.done();
  }
});

test("an action that finds the lock held by another stops, and a refused prepare leaves a notice", () => {
  const f = fixture();
  try {
    const paths = forkPaths(f.data);
    mkdirSync(paths.lock, { recursive: true });
    writeFileSync(join(paths.lock, "action"), "install");
    writeFileSync(join(paths.lock, "pid"), String(process.pid));
    writeFileSync(paths.status, JSON.stringify({ state: "installing", pid: process.pid }));
    assert.equal(f.run("check").status, 0);
    assert.equal(f.status().notice, undefined, "a check stops quietly");
    assert.equal(f.run("prepare-update").status, 0);
    assert.deepEqual({ state: f.status().state, pid: f.status().pid }, { state: "installing", pid: process.pid });
    assert.match(f.status().notice, /Another update action \(install\) was running/);
    assert.deepEqual(f.commands(), [], "nothing ran");
    assert.equal(readFileSync(join(paths.lock, "pid"), "utf8"), String(process.pid), "the owner keeps its lock");
  } finally {
    f.done();
  }
});

test("a stale lock is cleared and the action runs", () => {
  const f = fixture();
  try {
    const paths = forkPaths(f.data);
    mkdirSync(paths.lock, { recursive: true });
    writeFileSync(join(paths.lock, "action"), "check");
    writeFileSync(join(paths.lock, "pid"), "99999999");
    assert.equal(f.run("check").status, 0);
    assert.equal(f.status().state, "current");
    assert.equal(existsSync(paths.lock), false, "the check let go of the lock");
  } finally {
    f.done();
  }
});
