import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { defaultForkSettings, effectiveEgressMode, forkPaths, normalizeForkSettings, readForkSettings, startLoggingPeriod, updateForkSettings, writeForkSettings } from "./fork-build.mjs";
import { APPROVED_HOSTS, createEgressPolicy, decideHost, isBlockedHost, isLocalHost, readEgressLog } from "./fork-egress-policy.mjs";
import { nightlyPlist, readUpdateStatus, startUpdateAction, syncNightlyJob } from "./fork-update-control.mjs";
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
    writeForkSettings({ ...defaultForkSettings(), updates: { nightly: false, fixConflicts: true, repo: "/src/fork" } }, dir);
    const next = updateForkSettings({ egress: { mode: "block" } }, dir);
    assert.equal(next.egress.mode, "block");
    assert.deepEqual(next.updates, { nightly: false, fixConflicts: true, repo: "/src/fork" });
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

test("the nightly job runs prepare from a login shell, and follows the setting", async () => {
  const dir = scratch();
  const home = scratch();
  const calls = [];
  try {
    const plist = nightlyPlist("/src/my fork", dir, "/opt/homebrew/bin:/usr/bin:/bin");
    assert.match(plist, /<string>\/bin\/zsh<\/string><string>-lc<\/string>/);
    assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
    assert.match(plist, /cd '\/src\/my fork'/);
    assert.match(plist, /fork-update\.mjs prepare --nightly/);
    const run = (command, args) => calls.push([command, ...args]);
    const path = async () => "/opt/homebrew/bin:/usr/bin:/bin";
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "off", "no source folder yet");
    updateForkSettings({ updates: { repo: "/src/fork" } }, dir);
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "installed");
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "on");
    updateForkSettings({ updates: { nightly: false } }, dir);
    assert.equal(await syncNightlyJob(dir, { home, platform: "darwin", run, path }), "removed");
    assert.equal(existsSync(join(home, "Library", "LaunchAgents", "com.openmausbot.fork-update.plist")), false);
    assert.ok(calls.some((call) => call[0] === "launchctl" && call[1] === "bootstrap"));
    assert.equal(await syncNightlyJob(dir, { home, platform: "linux", run }), "unsupported");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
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
      assert.deepEqual(await startUpdateAction(dir, "prepare", undefined, { path: async () => `${dirname(process.execPath)}:/usr/bin:/bin` }), { started: true });
    } finally {
      process.env.PATH = bare;
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    const ran = join(repo, "ran.txt");
    for (let i = 0; i < 100 && !existsSync(ran); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(readFileSync(ran, "utf8"), "prepare");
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
