import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { defaultForkSettings, effectiveEgressMode, forkPaths, normalizeForkSettings, readForkSettings, startLoggingPeriod, updateForkSettings, writeForkSettings } from "./fork-build.mjs";
import { APPROVED_HOSTS, createEgressPolicy, decideHost, isBlockedHost, isLocalHost, readEgressLog } from "./fork-egress-policy.mjs";
import { applyPrepareProgress, checkOutcome, computePrepareProgress, nightlyPlist, PREPARE_ACTION, readUpdateStatus, scriptAction, startUpdateAction, syncNightlyJob } from "./fork-update-control.mjs";
import { isAppPage } from "./fork-egress-guard.mjs";

const scratch = () => mkdtempSync(join(tmpdir(), "omb-fork-"));

test("blocks trackers and the vendor's Cloud, and never this computer or its network", () => {
  for (const host of ["us.i.posthog.com", "posthog.com", "cloud.openmausbot.com", "c-abc123.openmausbot.com", "openmausbot-composio.milindsoni201.workers.dev", "o1.ingest.sentry.io"]) {
    assert.equal(isBlockedHost(host), true, host);
  }
  for (const host of ["accounts.openmausbot.com", "api.anthropic.com", "notposthog.com.example"]) assert.equal(isBlockedHost(host), false, host);
  for (const host of ["localhost", "127.0.0.1", "10.1.2.3", "192.168.1.20", "100.101.1.2", "::1", "studio-mini", "mac.tail4c2e.ts.net", "printer.local"]) {
    assert.equal(isLocalHost(host), true, host);
  }
  for (const host of ["8.8.8.8", "api.openai.com", "100.200.1.1"]) assert.equal(isLocalHost(host), false, host);
});

test("decides by mode: unknown hosts pass in log mode and stop in block mode; the block list stops in both", () => {
  const state = (mode) => ({ mode, approved: new Set(["api.anthropic.com"]), derived: new Set(["mcp.mycompany.dev"]) });
  assert.deepEqual(decideHost("api.anthropic.com", state("block")), { allow: true, reason: "approved", host: "api.anthropic.com" });
  assert.deepEqual(decideHost("mcp.mycompany.dev", state("block")), { allow: true, reason: "approved", host: "mcp.mycompany.dev" });
  assert.equal(decideHost("unknown.example.net", state("log")).allow, true);
  assert.equal(decideHost("unknown.example.net", state("block")).allow, false);
  assert.equal(decideHost("us.i.posthog.com", state("log")).allow, false);
  assert.equal(decideHost("us.i.posthog.com", state("off")).allow, true);
  assert.ok(APPROVED_HOSTS.includes("api.anthropic.com"));
  assert.equal(APPROVED_HOSTS.some((host) => isBlockedHost(host)), false);
});

test("a host an official update held stays blocked in log mode, and passes once the person unblocks it", () => {
  const held = { mode: "log", approved: new Set(["api.anthropic.com"]), derived: new Set(), held: new Set(["relay1.openmausbot.com"]) };
  assert.deepEqual(decideHost("relay1.openmausbot.com", held), { allow: false, reason: "held", host: "relay1.openmausbot.com" });
  assert.equal(decideHost("relay1.openmausbot.com", { ...held, mode: "block" }).allow, false);
  assert.equal(decideHost("relay1.openmausbot.com", { ...held, mode: "off" }).allow, true);
  const unblocked = { ...held, approved: new Set([...held.approved, "relay1.openmausbot.com"]), held: new Set() };
  assert.deepEqual(decideHost("relay1.openmausbot.com", unblocked), { allow: true, reason: "approved", host: "relay1.openmausbot.com" });
});

test("auto mode logs for a week from the first desktop start, then blocks", () => {
  const dir = scratch();
  try {
    assert.equal(effectiveEgressMode(readForkSettings(dir).egress), "log");
    const now = Date.parse("2026-11-25T10:00:00Z");
    const started = startLoggingPeriod(dir, now);
    assert.equal(started.egress.blockFrom, "2026-12-02T10:00:00.000Z");
    assert.equal(startLoggingPeriod(dir, now + 1000).egress.blockFrom, "2026-12-02T10:00:00.000Z");
    assert.equal(effectiveEgressMode(started.egress, now), "log");
    assert.equal(effectiveEgressMode(started.egress, Date.parse("2026-12-02T10:00:01Z")), "block");
    assert.equal(effectiveEgressMode({ ...started.egress, mode: "log" }, Date.parse("2027-01-01T00:00:00Z")), "log");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads only checked settings, and a patch keeps the rest", () => {
  assert.deepEqual(normalizeForkSettings({ egress: { mode: "everything", allowed: ["B.example.com", 3, "b.example.com"] }, updates: { nightly: "yes" } }),
    { ...defaultForkSettings(), egress: { mode: "auto", blockFrom: null, allowed: ["b.example.com"] } });
  const dir = scratch();
  try {
    writeForkSettings({ ...defaultForkSettings(), updates: { nightlyCheck: false, fixConflicts: true, repo: "/src/fork" } }, dir);
    const next = updateForkSettings({ egress: { mode: "block" } }, dir);
    assert.equal(next.egress.mode, "block");
    assert.deepEqual(next.updates, { nightlyCheck: false, fixConflicts: true, fixer: null, fixerCommand: null, fixerBackups: [], repo: "/src/fork" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fork.json saved with the old nightly switch keeps its choice as a nightly check, and drops the old key", () => {
  assert.equal(normalizeForkSettings({ updates: { nightly: true } }).updates.nightlyCheck, true);
  assert.equal(normalizeForkSettings({ updates: { nightly: false } }).updates.nightlyCheck, false);
  assert.equal(normalizeForkSettings({ updates: { nightly: true, nightlyCheck: false } }).updates.nightlyCheck, false);
  const dir = scratch();
  try {
    writeFileSync(forkPaths(dir).settings, JSON.stringify({ version: 1, updates: { nightly: true, fixConflicts: true, repo: "/src/fork" } }));
    updateForkSettings({ egress: { mode: "log" } }, dir);
    const stored = JSON.parse(readFileSync(forkPaths(dir).settings, "utf8"));
    assert.deepEqual(stored.updates, { nightlyCheck: true, fixConflicts: true, fixer: null, fixerCommand: null, fixerBackups: [], repo: "/src/fork" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a policy allows the person's own hosts, logs unknown and blocked ones once, and follows a settings change", () => {
  const dir = scratch();
  let clock = Date.parse("2026-11-25T10:00:00Z");
  try {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ mcpServers: { mine: { url: "https://mcp.mycompany.dev/sse" } } }));
    writeForkSettings({ ...defaultForkSettings(), egress: { mode: "block", blockFrom: null, allowed: [] } }, dir);
    const policy = createEgressPolicy({ dataDir: dir, source: "test", now: () => clock });
    assert.equal(policy.check("https://mcp.mycompany.dev/sse").allow, true);
    assert.equal(policy.check("https://tracker.unknown-site.net/x").allow, false);
    assert.equal(policy.check("https://tracker.unknown-site.net/y").allow, false);
    assert.equal(policy.check("https://us.i.posthog.com/e").allow, false);
    const log = readEgressLog(dir);
    assert.deepEqual(log.map((entry) => [entry.host, entry.count, entry.blocked, entry.blocklisted]).sort(), [
      ["tracker.unknown-site.net", 1, true, false], ["us.i.posthog.com", 1, true, true],
    ]);
    updateForkSettings({ egress: { allowed: ["tracker.unknown-site.net"] } }, dir);
    clock += 20_000;
    assert.equal(policy.check("https://tracker.unknown-site.net/z").allow, true);
    assert.ok(!readFileSync(forkPaths(dir).egressLog, "utf8").includes("/x"), "the log keeps hosts, never paths");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only the app's own pages have unknown hosts blocked in the desktop session", () => {
  assert.equal(isAppPage("http://127.0.0.1:4319/"), true);
  assert.equal(isAppPage(""), true);
  assert.equal(isAppPage("file:///Applications/OpenMausBot.app/x.html"), true);
  assert.equal(isAppPage("https://accounts.google.com/signin"), false);
});

test("the nightly job only checks, from a login shell, and follows the setting", async () => {
  const dir = scratch();
  const home = scratch();
  const calls = [];
  try {
    const plist = nightlyPlist("/src/my fork", dir, "/opt/homebrew/bin:/usr/bin:/bin");
    assert.match(plist, /<string>\/bin\/zsh<\/string><string>-lc<\/string>/);
    assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
    assert.match(plist, /cd '\/src\/my fork'/);
    assert.match(plist, /fork-update\.mjs check<\/string>/);
    assert.doesNotMatch(plist, /prepare/);
    const run = (command, args) => calls.push([command, ...args]);
    const path = async () => "/opt/homebrew/bin:/usr/bin:/bin";
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "off", "no source folder yet");
    updateForkSettings({ updates: { repo: "/src/fork" } }, dir);
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "installed");
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "on");
    updateForkSettings({ updates: { nightlyCheck: false } }, dir);
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "removed");
    assert.equal(existsSync(join(home, "Library", "LaunchAgents", "com.openmausbot.fork-update.plist")), false);
    assert.ok(calls.some((call) => call[0] === "launchctl" && call[1] === "bootstrap"));
    assert.equal(await syncNightlyJob(dir, { home, platform: "linux", run }), "unsupported");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("prepare from an older build's button or launchd job only checks; only prepare-update prepares", () => {
  assert.deepEqual(scriptAction(["prepare", "--nightly"]), { action: "check", flags: [] });
  assert.deepEqual(scriptAction(["prepare"]), { action: "check", flags: [] });
  assert.deepEqual(scriptAction([PREPARE_ACTION]), { action: "prepare-update", flags: [] });
  assert.deepEqual(scriptAction(["rollback", "v1"]), { action: "rollback", flags: ["v1"] });
  assert.deepEqual(scriptAction([]), { action: "status", flags: [] });
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIPPED = new Set(["node_modules", "dist", "release", "out", ".git", "vendor"]);

function sourceFiles(dir) {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : sourceFiles(path);
    return /\.(c|m)?(j|t)sx?$/.test(entry.name) && !/\.(node-)?test\.|\.d\.mts$/.test(entry.name) ? [path] : [];
  });
}

test("only the Prepare update route and pnpm fork:update name the verb that prepares", () => {
  const files = ["src", "server", "electron", "scripts", "shared"].filter((dir) => existsSync(join(ROOT, dir))).flatMap(sourceFiles);
  const read = (file) => readFileSync(join(ROOT, file), "utf8");
  const within = (pattern) => files.filter((file) => pattern.test(read(file))).sort();

  assert.deepEqual(within(/\bPREPARE_ACTION\b|prepare-update/), ["electron/fork-update-control.mjs", "scripts/fork-update.mjs", "server/routes/fork.ts"]);
  assert.deepEqual(within(/\bstartUpdateAction\(/), ["electron/fork-update-control.mjs", "server/routes/fork.ts"]);
  assert.equal(JSON.parse(read("package.json")).scripts["fork:update"], "node scripts/fork-update.mjs prepare-update");
  assert.match(read("src/components/SidebarProfileMenu.tsx"), /useForkUpdateItem\(useUpdateItem\(\)/, "the sidebar tells of a found update");
});

const found = (patch = {}) => ({ upstream: "u2", upstreamSubject: "Official change", behind: 3, checkedAt: "2026-12-11T03:30:00Z", pendingMove: false, ...patch });

test("a check says available or current, and keeps a result the person has not acted on", () => {
  assert.deepEqual(checkOutcome({ state: "idle" }, found()),
    { patch: { state: "available", upstream: "u2", upstreamSubject: "Official change", behind: 3, checkedAt: "2026-12-11T03:30:00Z" }, replace: true });
  assert.equal(checkOutcome({ state: "available", upstream: "u1" }, found({ behind: 0 })).patch.state, "current");
  assert.deepEqual(checkOutcome({ state: "ready", upstream: "u1" }, found()), { patch: { checkedAt: "2026-12-11T03:30:00Z" }, replace: false });
  for (const state of ["conflict", "failed", "review"]) {
    assert.equal(checkOutcome({ state, upstream: "u2" }, found()).replace, false, `${state} on the same upstream stays`);
    assert.equal(checkOutcome({ state, upstream: "u1" }, found()).patch.state, "available", `${state} on an older upstream gives way`);
  }
});

test("a check after an install whose branch move is pending says current, and how to finish the move", () => {
  const { patch } = checkOutcome({ state: "installed" }, found({ pendingMove: true }));
  assert.equal(patch.state, "current");
  assert.equal(patch.behind, 0);
  assert.match(patch.notice, /git merge --ff-only fork\/update/);
});

test("a failed check keeps the status and names the step that failed", () => {
  assert.deepEqual(checkOutcome({ state: "ready" }, { failedStep: "fetch" }), { patch: { notice: "The last check could not fetch the official source. See the log." }, replace: false });
  assert.match(checkOutcome({ state: "ready" }, { failedStep: "compare" }).patch.notice, /could not compare the official source with fork\/main/);
});

test("a running status whose process is gone reads as failed", () => {
  const dir = scratch();
  try {
    assert.deepEqual(readUpdateStatus(dir), { state: "idle" });
    const paths = forkPaths(dir);
    mkdirSync(paths.updates, { recursive: true });
    writeFileSync(paths.status, JSON.stringify({ state: "running", pid: 99_999_999 }));
    assert.equal(readUpdateStatus(dir).state, "failed");
    writeFileSync(paths.status, JSON.stringify({ state: "running", pid: process.pid }));
    assert.equal(readUpdateStatus(dir).state, "running");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepare progress rises from an early step to a later one, and when remaining conflicts drop", () => {
  const fetch = computePrepareProgress({ state: "running", step: "fetch" });
  const merge = computePrepareProgress({ state: "running", step: "merge" });
  const conflicts = computePrepareProgress({ state: "running", step: "conflicts", conflicts: ["a", "b", "c", "d"], conflictTotal: 4 });
  const fewer = computePrepareProgress({ state: "running", step: "conflicts", conflicts: ["a"], conflictTotal: 4 });
  const review = computePrepareProgress({ state: "running", step: "conflicts (review)", conflictPhase: "reviewing" });
  const build = computePrepareProgress({ state: "running", step: "build" });
  const swap = computePrepareProgress({ state: "installing", step: "swap" });
  assert.ok(fetch < merge, "merge is further than fetch");
  assert.ok(merge < conflicts, "conflict work is further than merge");
  assert.ok(conflicts < fewer, "fewer remaining files raise conflict progress");
  assert.ok(fewer < review, "review is further than unfinished fixing");
  assert.ok(review < build, "build is further than review");
  assert.ok(build < swap, "install swap is further than build");
  assert.equal(computePrepareProgress({ state: "ready", step: "build" }), undefined);
});

test("prepare progress follows the real prepare step order and does not stall", () => {
  const steps = [
    { state: "running", step: "fetch" },
    { state: "running", step: "worktree" },
    { state: "running", step: "merge" },
    { state: "running", step: "conflicts", conflicts: ["a.txt", "b.txt"], conflictTotal: 2 },
    { state: "running", step: "conflicts", conflicts: [], conflictTotal: 2 },
    { state: "running", step: "conflicts (review)", conflictPhase: "reviewing" },
    { state: "running", step: "install packages" },
    { state: "running", step: "held hosts" },
    { state: "running", step: "privacy guard" },
    { state: "running", step: "typecheck" },
    { state: "running", step: "lint" },
    { state: "running", step: "translations" },
    { state: "running", step: "key tests" },
    { state: "running", step: "desktop tests" },
    { state: "running", step: "build" },
    { state: "running", step: "sign" },
    { state: "running", step: "stage" },
    { state: "installing", step: "swap" },
    { state: "installing", step: "record" },
  ];
  let prev = {};
  let last = -1;
  for (const status of steps) {
    const next = applyPrepareProgress({ ...status }, prev);
    assert.ok(next.prepareProgress > last, `${status.step} stayed at ${next.prepareProgress} after ${last}`);
    prev = next;
    last = next.prepareProgress;
  }
});

test("a running status file without prepareProgress still reads a usable percentage", () => {
  const dir = scratch();
  try {
    const paths = forkPaths(dir);
    mkdirSync(paths.updates, { recursive: true });
    writeFileSync(paths.status, JSON.stringify({
      state: "running", pid: process.pid, step: "conflicts", conflicts: ["a.txt", "b.txt"], conflictTotal: 4, conflictTurn: 1,
    }));
    const status = readUpdateStatus(dir);
    assert.equal(status.state, "running");
    assert.equal(typeof status.prepareProgress, "number");
    assert.ok(status.prepareProgress > computePrepareProgress({ state: "running", step: "fetch" }));
    writeFileSync(paths.status, JSON.stringify({ state: "ready", pid: process.pid, prepareProgress: 90 }));
    assert.equal(readUpdateStatus(dir).prepareProgress, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an update started from an app opened in the Dock runs the script in the source folder, with the shell's PATH and none of the server's variables", async () => {
  const dir = scratch();
  const repo = scratch();
  const home = process.cwd();
  const server = {
    OMB_DESKTOP_PARENT: "1", OMB_USER_DATA: join(home, "fixture-user-data"), OMB_DATA_DIR: join(home, "fixture-live-data"),
    OPENMAUSBOT_INTERNAL_DATA_DIR_LEASE: "v1:1:fixture-lease", XAI_API_KEY: "xai-fixture", COMPOSIO_API_KEY: "composio-fixture",
  };
  const saved = Object.fromEntries(Object.keys({ ...server, FORK_UPDATE_FIXTURE_KEPT: "" }).map((name) => [name, process.env[name]]));
  try {
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "scripts", "fork-update.mjs"), "import { writeFileSync } from 'node:fs';\nwriteFileSync('env.json', JSON.stringify(process.env));\nwriteFileSync('ran.txt', process.argv.slice(2).join(' '));\n");
    updateForkSettings({ updates: { repo } }, dir);
    process.chdir("/");
    const bare = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
    Object.assign(process.env, server, { FORK_UPDATE_FIXTURE_KEPT: "kept" });
    try {
      assert.equal((await startUpdateAction(dir, "prepare", undefined)).started, false, "the old verb starts nothing");
      assert.deepEqual(await startUpdateAction(dir, PREPARE_ACTION, undefined, { path: async () => `${dirname(process.execPath)}:/usr/bin:/bin` }), { started: true });
    } finally {
      process.env.PATH = bare;
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const ran = join(repo, "ran.txt");
    for (let i = 0; i < 100 && !existsSync(ran); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readFileSync(ran, "utf8"), "prepare-update");
    const seen = JSON.parse(readFileSync(join(repo, "env.json"), "utf8"));
    assert.equal(seen.OMB_DATA_DIR, dir);
    assert.equal(seen.FORK_UPDATE_FIXTURE_KEPT, "kept");
    for (const [name, value] of Object.entries(server)) if (name !== "OMB_DATA_DIR") assert.notEqual(seen[name], value, `${name} reached the script`);
  } finally {
    process.chdir(home);
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});
