import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { forkPaths } from "./fork-build.mjs";
import { brokenVersions, listVersions, needsHandOff, RUN_JOB_ENV, RUN_LABEL, runJobPlist } from "./fork-update-control.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "fork-update.mjs");
/** Every system command the install path runs. Each stub records its call, so no real app, launchd job or signing
 * identity is touched. */
const STUBS = ["osascript", "pgrep", "ps", "pkill", "open", "launchctl", "codesign", "plutil", "security"];

test("install, rollback and resume leave the app's coalition unless they already run in the launchd job", () => {
  assert.equal(needsHandOff("install", [], {}, "darwin"), true);
  assert.equal(needsHandOff("rollback", ["v1"], {}, "darwin"), true);
  assert.equal(needsHandOff("resume", [], { XPC_SERVICE_NAME: "com.openmausbot.fork-update" }, "darwin"), true, "the nightly job is not the run job");
  assert.equal(needsHandOff("install", [], { [RUN_JOB_ENV]: RUN_LABEL }, "darwin"), false);
  assert.equal(needsHandOff("install", ["--here"], {}, "darwin"), false);
  for (const action of ["check", "prepare-update", "build", "setup", "status"]) assert.equal(needsHandOff(action, [], {}, "darwin"), false, action);
  assert.equal(needsHandOff("install", [], {}, "linux"), false);
});

test("the run job runs once, marks itself, and is not kept alive", () => {
  const plist = runJobPlist({ node: "/opt/node", script: "/src/fork/scripts/fork-update.mjs", args: ["install"], cwd: "/src/fork", env: { PATH: "/opt/bin:/usr/bin", OMB_DATA_DIR: "/d", EMPTY: undefined }, log: "/d/update.log" });
  assert.match(plist, /<key>Label<\/key><string>com\.openmausbot\.fork-update\.run<\/string>/);
  assert.match(plist, /<array><string>\/opt\/node<\/string><string>\/src\/fork\/scripts\/fork-update\.mjs<\/string><string>install<\/string><\/array>/);
  assert.match(plist, /<key>OMB_FORK_UPDATE_JOB<\/key><string>com\.openmausbot\.fork-update\.run<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.doesNotMatch(plist, /KeepAlive|EMPTY/);
});

/** A data folder, a fake Applications folder, a home and stubs, all in one temp folder. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omb-fork-install-"));
  const at = (...parts) => join(root, ...parts);
  for (const dir of ["data/fork-update", "Applications", "home", "bin"]) mkdirSync(at(dir), { recursive: true });
  for (const name of STUBS) {
    const body = {
      pgrep: `[ -f "${at("pids")}" ] || exit 1\ncat "${at("pids")}"`,
      ps: `cat "${at("comm")}" 2>/dev/null`,
      osascript: `rm -f "${at("pids")}"`,
      plutil: 'cat "$4"',
    }[name] ?? "exit 0";
    writeFileSync(at("bin", name), `#!/bin/sh\necho "${name} $*" >> "${at("calls.log")}"\n${body}\n`);
    chmodSync(at("bin", name), 0o755);
  }
  const paths = forkPaths(at("data"));
  const app = (dir, version, name = "OpenMausBot+.app") => {
    mkdirSync(join(dir, name, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(dir, name, "Contents", "Info.plist"), version);
    writeFileSync(join(dir, name, "Contents", "MacOS", "build"), version);
  };
  const saved = (id, version, { meta = true } = {}) => {
    app(join(paths.versions, id), version);
    if (meta) writeFileSync(join(paths.versions, id, "version.json"), JSON.stringify({ id, version, commit: null, label: null, appName: "OpenMausBot+.app", savedAt: id.slice(0, 10), installedAt: null }));
  };
  const running = (path = f_versionsApp()) => {
    writeFileSync(at("pids"), "424242\n");
    writeFileSync(at("comm"), `${path}/Contents/MacOS/OpenMausBot+\n`);
  };
  function f_versionsApp() {
    return join(paths.versions, "2026-12-11T11-52-01-000Z_0.1.184", "OpenMausBot+.app");
  }
  const env = (job) => ({
    PATH: `${at("bin")}:/usr/bin:/bin`, HOME: at("home"), SHELL: "/bin/sh", OMB_DATA_DIR: at("data"), OMB_FORK_APPLICATIONS: at("Applications"),
    GIT_CONFIG_GLOBAL: "/dev/null", ...(job ? { [RUN_JOB_ENV]: RUN_LABEL } : {}),
  });
  const run = (args, { job = true, extra = {} } = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...env(job), ...extra } });
  const installedBuild = () => readFileSync(at("Applications", "OpenMausBot+.app", "Contents", "MacOS", "build"), "utf8");
  const calls = () => (existsSync(at("calls.log")) ? readFileSync(at("calls.log"), "utf8").trim().split("\n") : []);
  const log = () => readFileSync(paths.log, "utf8");
  const status = () => JSON.parse(readFileSync(paths.status, "utf8"));
  const versions = () => listVersions(at("data")).map((entry) => entry.version);
  return { root, at, paths, app, saved, run, running, installedBuild, calls, log, status, versions, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("an install started outside the run job only hands itself to launchd", () => {
  const f = fixture();
  try {
    f.app(f.at("Applications"), "0.1.184");
    f.app(f.paths.ready, "0.1.190");
    writeFileSync(f.paths.status, JSON.stringify({ state: "ready", version: "0.1.190" }));
    assert.equal(f.run(["install"], { job: false }).status, 0);
    const uid = process.getuid();
    assert.deepEqual(f.calls(), [`launchctl bootout gui/${uid}/${RUN_LABEL}`, `launchctl bootstrap gui/${uid} ${join(f.paths.updates, "run.plist")}`]);
    const plist = readFileSync(join(f.paths.updates, "run.plist"), "utf8");
    assert.match(plist, /<string>install<\/string><\/array>/);
    assert.match(plist, new RegExp(`<key>OMB_DATA_DIR</key><string>${f.at("data")}</string>`));
    assert.equal(f.installedBuild(), "0.1.184", "nothing moved yet");
    assert.equal(f.status().state, "ready");
    assert.equal(existsSync(f.paths.lock), false, "the job can take the lock");
  } finally {
    f.done();
  }
});

test("an install puts the new app in place before it prunes, and drops a half-deleted saved version", () => {
  const f = fixture();
  try {
    f.saved("2026-01-01T00-00-00-000Z_0.1.100", "0.1.100");
    f.saved("2026-02-01T00-00-00-000Z_0.1.150", "0.1.150");
    f.saved("2026-03-01T00-00-00-000Z_0.1.170", "0.1.170");
    f.saved("2025-12-01T00-00-00-000Z_0.1.90", "0.1.90", { meta: false });
    f.app(f.at("Applications"), "0.1.184");
    f.app(f.paths.ready, "0.1.190");
    writeFileSync(f.paths.status, JSON.stringify({ state: "ready", version: "0.1.190" }));
    const ran = f.run(["install"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(f.installedBuild(), "0.1.190");
    assert.equal(existsSync(join(f.paths.ready, "OpenMausBot+.app")), false);
    assert.deepEqual(f.versions(), ["0.1.184", "0.1.170", "0.1.150"]);
    assert.deepEqual(brokenVersions(f.at("data")), []);
    const log = f.log();
    assert.ok(log.indexOf("the new build is in") < log.indexOf("removed the unusable saved version"), "the new app is in place first");
    assert.ok(log.indexOf("the new build is in") < log.indexOf("dropped the saved version 0.1.100"));
    assert.deepEqual({ state: f.status().state, installing: f.status().installing }, { state: "installed", installing: undefined });
    assert.equal(JSON.parse(readFileSync(f.paths.installed, "utf8")).version, "0.1.190");
    assert.ok(f.calls().includes(`open ${f.at("Applications", "OpenMausBot+.app")}`));
    assert.match(readFileSync(f.at("home", "Library", "LaunchAgents", "com.openmausbot.fork-update.plist"), "utf8"), /fork-update\.mjs check</, "setup rewrote the nightly job to check");
  } finally {
    f.done();
  }
});

const NIGHTLY = { XPC_SERVICE_NAME: "com.openmausbot.fork-update" };

/** The user's state after the force quit: status installing/swap with a dead pid, a stale lock, no app in the
 * Applications folder, the build in ready/, 0.1.184 saved complete, and a half-deleted oldest version. */
function cutOff(f) {
  f.saved("2026-01-01T00-00-00-000Z_0.1.100", "0.1.100", { meta: false });
  f.saved("2026-02-01T00-00-00-000Z_0.1.150", "0.1.150");
  f.saved("2026-03-01T00-00-00-000Z_0.1.170", "0.1.170");
  f.saved("2026-12-11T11-52-01-000Z_0.1.184", "0.1.184");
  f.app(f.paths.ready, "0.1.190");
  writeFileSync(f.paths.status, JSON.stringify({ state: "installing", step: "swap", pid: 99_999_999, version: "0.1.190" }));
  mkdirSync(f.paths.lock);
  writeFileSync(join(f.paths.lock, "pid"), "99999999");
}

const handedOff = (f) => f.calls().some((call) => call.startsWith("launchctl bootstrap"));

test("the nightly check leaves a cut-off install alone while the app is open, and tells the person to click Check for updates", () => {
  const f = fixture();
  try {
    cutOff(f);
    f.running();
    assert.equal(f.run(["prepare", "--nightly"], { job: false, extra: NIGHTLY }).status, 0);
    assert.equal(handedOff(f), false);
    assert.equal(f.calls().some((call) => call.startsWith("osascript")), false, "nothing quit");
    assert.equal(f.status().state, "installing");
    assert.match(f.status().notice, /An install was cut off before it finished\. Click Check for updates to finish it/);
    assert.match(f.log(), /Click Check for updates to finish it/, "an older build shows the line in its update log");
    assert.doesNotMatch(f.log(), /\$ git/);
  } finally {
    f.done();
  }
});

test("the nightly check finishes a cut-off install when the app is not open", () => {
  const f = fixture();
  try {
    cutOff(f);
    assert.equal(f.run(["prepare", "--nightly"], { job: false, extra: NIGHTLY }).status, 0);
    assert.equal(handedOff(f), true);
    assert.match(readFileSync(join(f.paths.updates, "run.plist"), "utf8"), /<string>resume<\/string><\/array>/);
  } finally {
    f.done();
  }
});

test("a check the person starts finishes the cut-off install at once: the job quits the open app and puts the new build in", () => {
  const f = fixture();
  try {
    cutOff(f);
    f.running();
    assert.equal(f.run(["prepare"], { job: false }).status, 0, "0.1.184's Check for updates sends prepare");
    assert.equal(handedOff(f), true);
    assert.equal(f.status().state, "installing", "the check left the status for the job");
    assert.doesNotMatch(f.log(), /\$ git/, "the check did not fetch or compare");

    const ran = f.run(["resume"]);
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(f.calls().some((call) => call.startsWith("osascript")), "the old build, running from the saved versions, was asked to quit");
    assert.equal(f.installedBuild(), "0.1.190");
    assert.deepEqual(f.versions(), ["0.1.184", "0.1.170", "0.1.150"]);
    assert.deepEqual(readdirSync(f.paths.versions).sort(), ["2026-02-01T00-00-00-000Z_0.1.150", "2026-03-01T00-00-00-000Z_0.1.170", "2026-12-11T11-52-01-000Z_0.1.184"]);
    assert.equal(f.status().state, "installed");
    assert.equal(JSON.parse(readFileSync(f.paths.installed, "utf8")).version, "0.1.190");
    assert.ok(f.calls().includes(`open ${f.at("Applications", "OpenMausBot+.app")}`));
    assert.doesNotMatch(f.log(), /\$ (pnpm|claude|git (fetch|merge))/, "a resume never prepares");
  } finally {
    f.done();
  }
});

test("prepare-update and build over a cut-off install start nothing and say how it finishes", () => {
  const f = fixture();
  try {
    cutOff(f);
    for (const action of ["prepare-update", "build"]) {
      assert.equal(f.run([action], { job: false }).status, 0, action);
      assert.equal(handedOff(f), false, action);
      assert.equal(f.status().state, "installing", action);
      assert.match(f.status().notice, /An install was cut off before it finished\. Click Check for updates to finish it first/, action);
    }
    assert.doesNotMatch(f.log(), /\$ (git|pnpm)/);
  } finally {
    f.done();
  }
});

test("an install that fails after it quit the app opens the app again", () => {
  const f = fixture();
  try {
    f.app(f.at("Applications"), "0.1.184");
    f.app(f.paths.ready, "0.1.190");
    f.running(f.at("Applications", "OpenMausBot+.app"));
    writeFileSync(f.paths.status, JSON.stringify({ state: "ready", version: "0.1.190" }));
    mkdirSync(f.paths.versions, { recursive: true });
    chmodSync(f.paths.versions, 0o555);
    try {
      assert.equal(f.run(["install"]).status, 1);
    } finally {
      chmodSync(f.paths.versions, 0o755);
    }
    assert.equal(f.status().state, "failed");
    assert.equal(f.installedBuild(), "0.1.184");
    assert.match(f.log(), /the update failed; opening .*Applications\/OpenMausBot\+\.app again/);
    assert.ok(f.calls().includes(`open ${f.at("Applications", "OpenMausBot+.app")}`));
  } finally {
    f.done();
  }
});

test("a hand-off tries bootstrap once more when launchd has not finished the bootout", () => {
  const f = fixture();
  try {
    writeFileSync(f.at("bin", "launchctl"), `#!/bin/sh\necho "launchctl $*" >> "${f.at("calls.log")}"\nif [ "$1" = bootstrap ] && [ ! -f "${f.at("tried")}" ]; then touch "${f.at("tried")}"; exit 5; fi\nexit 0\n`);
    f.app(f.paths.ready, "0.1.190");
    writeFileSync(f.paths.status, JSON.stringify({ state: "ready", version: "0.1.190" }));
    assert.equal(f.run(["install"], { job: false }).status, 0);
    assert.equal(f.calls().filter((call) => call.startsWith("launchctl bootstrap")).length, 2);
    assert.equal(f.status().notice, undefined);
  } finally {
    f.done();
  }
});

test("a resume after the new app went in only records it, and leaves the open app alone", () => {
  const f = fixture();
  try {
    f.saved("2026-12-11T11-52-01-000Z_0.1.184", "0.1.184");
    f.app(f.at("Applications"), "0.1.190");
    f.running(f.at("Applications", "OpenMausBot+.app"));
    writeFileSync(f.paths.status, JSON.stringify({ state: "installing", step: "record", pid: 99_999_999, version: "0.1.190" }));
    assert.equal(f.run(["resume"]).status, 0);
    assert.equal(f.installedBuild(), "0.1.190");
    assert.deepEqual(f.versions(), ["0.1.184"], "the installed app was not saved away");
    assert.equal(f.calls().some((call) => call.startsWith("osascript")), false, "nothing to move, so nothing quit");
    assert.equal(f.status().state, "installed");
  } finally {
    f.done();
  }
});

test("a rollback saves the current app, puts the chosen one in, and a cut-off rollback finishes", () => {
  const f = fixture();
  try {
    f.saved("2026-03-01T00-00-00-000Z_0.1.170", "0.1.170");
    f.app(f.at("Applications"), "0.1.184");
    assert.equal(f.run(["rollback", "2026-03-01T00-00-00-000Z_0.1.170"]).status, 0);
    assert.equal(f.installedBuild(), "0.1.170");
    assert.deepEqual(f.versions(), ["0.1.184"]);

    const back = listVersions(f.at("data"))[0];
    rmSync(f.at("Applications", "OpenMausBot+.app"), { recursive: true });
    writeFileSync(f.paths.status, JSON.stringify({ state: "installing", installing: "rollback", rollback: back, step: "rollback", pid: 99_999_999 }));
    assert.equal(f.run(["resume"]).status, 0);
    assert.equal(f.installedBuild(), "0.1.184");
    assert.equal(f.status().state, "installed");
  } finally {
    f.done();
  }
});

test("saved versions without version.json or without their app are listed as unusable, never as rollbacks", () => {
  const f = fixture();
  try {
    f.saved("2026-01-01T00-00-00-000Z_0.1.100", "0.1.100", { meta: false });
    f.saved("2026-02-01T00-00-00-000Z_0.1.150", "0.1.150");
    mkdirSync(join(f.paths.versions, "2026-03-01T00-00-00-000Z_0.1.170"));
    writeFileSync(join(f.paths.versions, "2026-03-01T00-00-00-000Z_0.1.170", "version.json"), "{ not json");
    writeFileSync(join(f.paths.versions, ".DS_Store"), "");
    f.saved("2026-04-01T00-00-00-000Z_0.1.180", "0.1.180");
    rmSync(join(f.paths.versions, "2026-04-01T00-00-00-000Z_0.1.180", "OpenMausBot+.app", "Contents"), { recursive: true });
    assert.deepEqual(f.versions(), ["0.1.150"]);
    assert.deepEqual(brokenVersions(f.at("data")).sort(), ["2026-01-01T00-00-00-000Z_0.1.100", "2026-03-01T00-00-00-000Z_0.1.170", "2026-04-01T00-00-00-000Z_0.1.180"]);
  } finally {
    f.done();
  }
});

test("when launchd refuses the job, the cut-off install stays recorded and the person learns what to run", () => {
  const f = fixture();
  try {
    writeFileSync(f.at("bin", "launchctl"), `#!/bin/sh\necho "launchctl $*" >> "${f.at("calls.log")}"\n[ "$1" = bootstrap ] && exit 5\nexit 0\n`);
    f.app(f.paths.ready, "0.1.190");
    writeFileSync(f.paths.status, JSON.stringify({ state: "installing", step: "swap", pid: 99_999_999, version: "0.1.190" }));
    assert.equal(f.run(["check"], { job: false }).status, 1);
    assert.equal(f.status().state, "installing");
    assert.match(f.status().notice, /node scripts\/fork-update\.mjs resume --here/);
    assert.equal(existsSync(join(f.paths.ready, "OpenMausBot+.app")), true);
  } finally {
    f.done();
  }
});
