#!/usr/bin/env node
// Native Node server install for Ubuntu, macOS and Windows.
// Builds dist-server and the browser UI on this host, keeps the last three installs for rollback, and restarts the running service.
// Docker shipping stays optional in scripts/fork/server-image.sh; this is the canonical path.
//
//   node scripts/fork/server-install.mjs prepare   build and stage (no restart)
//   node scripts/fork/server-install.mjs install   install the staged build and restart
//   node scripts/fork/server-install.mjs rollback [id]
//   node scripts/fork/server-install.mjs status
//   node scripts/fork/server-install.mjs versions
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { LAUNCHD_LABEL, SYSTEMD_UNIT_NAME } from "../../server/service-unit.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const DATA = process.env.OMB_DATA_DIR || join(homedir(), ".openmausbot");
const INSTALL_ROOT = process.env.OMB_SERVER_DIR || join(DATA, "server-install");
const KEEP = 3;
const PLATFORM = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";

export const STAGE_ARTIFACTS = [
  "dist-server/index.js",
  "dist-server/openmausbot.js",
  "dist/index.html",
];

export function runnerName(platform = PLATFORM) {
  return platform === "win32" ? "run.cmd" : "run";
}

/** Shell entry that forwards to dist-server/openmausbot.js so serve --lan and related CLI flags apply. */
export function runnerBody(platform = PLATFORM) {
  if (platform === "win32") {
    return "@echo off\r\nsetlocal\r\nif not defined OMB_DATA_DIR set OMB_DATA_DIR=%USERPROFILE%\\.openmausbot\r\nnode \"%~dp0dist-server\\openmausbot.js\" %*\r\n";
  }
  return `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
export OMB_DATA_DIR="\${OMB_DATA_DIR:-$HOME/.openmausbot}"
exec node "$DIR/dist-server/openmausbot.js" "$@"
`;
}

export function restartTargets(platform = PLATFORM) {
  return {
    launchdLabel: LAUNCHD_LABEL,
    systemdUnit: SYSTEMD_UNIT_NAME,
    systemdService: basename(SYSTEMD_UNIT_NAME, ".service"),
  };
}

const paths = {
  data: DATA,
  root: INSTALL_ROOT,
  current: join(INSTALL_ROOT, "current"),
  ready: join(INSTALL_ROOT, "ready"),
  versions: join(INSTALL_ROOT, "versions"),
  status: join(INSTALL_ROOT, "status.json"),
  log: join(INSTALL_ROOT, "install.log"),
};

class StepFailed extends Error {
  constructor(step, message) {
    super(message);
    this.step = step;
  }
}

function log(line) {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const text = `[${new Date().toISOString()}] ${line}\n`;
  writeFileSync(paths.log, text, { flag: "a", mode: 0o600 });
  console.log(line);
}

function readStatus() {
  if (!existsSync(paths.status)) {
    return { state: "idle", platform: PLATFORM, install: "node-server" };
  }
  try {
    return { ...JSON.parse(readFileSync(paths.status, "utf8")), platform: PLATFORM, install: "node-server" };
  } catch {
    return { state: "idle", platform: PLATFORM, install: "node-server" };
  }
}

function setStatus(patch) {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const next = { ...readStatus(), ...patch, platform: PLATFORM, install: "node-server", at: new Date().toISOString() };
  writeFileSync(paths.status, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: { ...process.env, ...options.env },
    encoding: "utf8",
    shell: PLATFORM === "win32",
    stdio: options.capture ? "pipe" : "inherit",
  });
  if (result.status !== 0 && !options.allowFail) {
    const detail = (result.stderr || result.stdout || "").trim().slice(0, 500);
    throw new StepFailed(options.step ?? command, detail || `${command} exited ${result.status}`);
  }
  return result;
}

function packageVersion() {
  try {
    return JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function gitShort() {
  const result = run("git", ["-C", ROOT, "rev-parse", "--short", "HEAD"], { capture: true, allowFail: true, step: "git" });
  return result.status === 0 ? (result.stdout || "").trim() : null;
}

function listVersions() {
  if (!existsSync(paths.versions)) return [];
  return readdirSync(paths.versions)
    .map((id) => {
      const file = join(paths.versions, id, "version.json");
      if (!existsSync(file)) return null;
      try {
        return { id, ...JSON.parse(readFileSync(file, "utf8")) };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.savedAt ?? "").localeCompare(String(a.savedAt ?? "")));
}

function pruneVersions() {
  const kept = listVersions();
  for (const entry of kept.slice(KEEP)) {
    rmSync(join(paths.versions, entry.id), { recursive: true, force: true });
  }
}

function stageId() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const commit = gitShort() ?? "local";
  return `${stamp}-${commit}`;
}

export function assertStageArtifacts(root = ROOT) {
  const missing = STAGE_ARTIFACTS.filter((path) => !existsSync(join(root, path)));
  if (missing.length) {
    throw new StepFailed("stage", `missing after build: ${missing.join(", ")}`);
  }
}

function prepare() {
  setStatus({ state: "building", step: "build:server", message: null });
  log(`prepare on ${PLATFORM}: building native Node server and web UI`);
  run("pnpm", ["build:server"], { step: "build:server" });
  run("pnpm", ["exec", "vite", "build"], { step: "vite:build" });
  assertStageArtifacts();
  rmSync(paths.ready, { recursive: true, force: true });
  mkdirSync(paths.ready, { recursive: true, mode: 0o700 });
  cpSync(join(ROOT, "dist-server"), join(paths.ready, "dist-server"), { recursive: true });
  cpSync(join(ROOT, "dist"), join(paths.ready, "dist"), { recursive: true });
  const id = stageId();
  const version = packageVersion();
  const commit = gitShort();
  writeFileSync(join(paths.ready, "version.json"), `${JSON.stringify({
    id, version, commit, platform: PLATFORM, install: "node-server", savedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  writeFileSync(join(paths.ready, runnerName()), runnerBody(), { mode: 0o755 });
  setStatus({ state: "ready", step: undefined, version, commit, readyId: id, message: "Native server build is ready to install." });
  log(`staged ${id} (${version}${commit ? ` · ${commit}` : ""}) in ${paths.ready}`);
}

function adoptCurrent() {
  if (!existsSync(paths.current)) return;
  const metaFile = join(paths.current, "version.json");
  if (!existsSync(metaFile)) return;
  let meta;
  try {
    meta = JSON.parse(readFileSync(metaFile, "utf8"));
  } catch {
    return;
  }
  const id = meta.id || `saved-${Date.now()}`;
  const target = join(paths.versions, id);
  if (existsSync(target)) rmSync(target, { recursive: true, force: true });
  mkdirSync(paths.versions, { recursive: true, mode: 0o700 });
  cpSync(paths.current, target, { recursive: true });
  writeFileSync(join(target, "version.json"), `${JSON.stringify({ ...meta, savedAt: new Date().toISOString() }, null, 2)}\n`);
  pruneVersions();
}

function restartHint() {
  const { launchdLabel, systemdService } = restartTargets();
  if (PLATFORM === "linux") {
    const listed = run("systemctl", ["list-unit-files", `${systemdService}.service`, "--no-legend", "--no-pager"], {
      allowFail: true, capture: true, step: "restart",
    });
    const installed = (listed.stdout || "").split("\n").some((line) => line.trim().startsWith(`${systemdService}.service`));
    if (!installed) {
      return `install done; no ${SYSTEMD_UNIT_NAME} unit is installed`;
    }
    const restarted = run("sudo", ["systemctl", "restart", systemdService], { allowFail: true, capture: true, step: "restart" }).status === 0
      || run("systemctl", ["restart", systemdService], { allowFail: true, capture: true, step: "restart" }).status === 0;
    return restarted
      ? `restarted systemd unit ${SYSTEMD_UNIT_NAME}`
      : `install done; could not restart ${SYSTEMD_UNIT_NAME} (try: sudo systemctl restart ${systemdService})`;
  }
  if (PLATFORM === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 501}`;
    const loaded = run("launchctl", ["print", `${domain}/${launchdLabel}`], { allowFail: true, capture: true, step: "restart" }).status === 0;
    if (!loaded) {
      return `install done; no LaunchAgent ${launchdLabel} is loaded`;
    }
    const restarted = run("launchctl", ["kickstart", "-k", `${domain}/${launchdLabel}`], {
      allowFail: true, capture: true, step: "restart",
    }).status === 0;
    return restarted
      ? `restarted launchd agent ${launchdLabel}`
      : `install done; could not restart ${launchdLabel}`;
  }
  return "install done; restart the Windows service or node process yourself";
}

function swapCurrentFrom(source) {
  const snapshot = join(paths.root, ".swap-snapshot");
  const previous = join(paths.root, ".swap-previous");
  rmSync(snapshot, { recursive: true, force: true });
  rmSync(previous, { recursive: true, force: true });
  cpSync(source, snapshot, { recursive: true });
  if (existsSync(paths.current)) cpSync(paths.current, previous, { recursive: true });
  try {
    adoptCurrent();
    rmSync(paths.current, { recursive: true, force: true });
    mkdirSync(dirname(paths.current), { recursive: true, mode: 0o700 });
    cpSync(snapshot, paths.current, { recursive: true });
  } catch (error) {
    if (existsSync(previous)) {
      rmSync(paths.current, { recursive: true, force: true });
      mkdirSync(dirname(paths.current), { recursive: true, mode: 0o700 });
      cpSync(previous, paths.current, { recursive: true });
    }
    throw error;
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
    rmSync(previous, { recursive: true, force: true });
  }
}

function install() {
  const status = readStatus();
  const stagedServer = join(paths.ready, "dist-server", "index.js");
  const stagedUi = join(paths.ready, "dist", "index.html");
  if (status.state !== "ready" || !existsSync(stagedServer) || !existsSync(stagedUi)) {
    throw new StepFailed("install", "There is no prepared native server build. Run prepare first.");
  }
  setStatus({ state: "installing", step: "swap" });
  swapCurrentFrom(paths.ready);
  const meta = JSON.parse(readFileSync(join(paths.current, "version.json"), "utf8"));
  writeFileSync(join(paths.current, "version.json"), `${JSON.stringify({
    ...meta, installedAt: new Date().toISOString(),
  }, null, 2)}\n`);
  const restart = restartHint();
  setStatus({
    state: "installed",
    step: undefined,
    version: meta.version,
    commit: meta.commit ?? null,
    message: restart,
    installedAt: new Date().toISOString(),
  });
  log(`installed ${meta.version ?? ""} at ${paths.current}; ${restart}`);
}

function rollback() {
  const wanted = process.argv[3];
  const chosen = wanted ? listVersions().find((entry) => entry.id === wanted) : listVersions()[0];
  if (!chosen) throw new StepFailed("rollback", "There is no saved native server version to put back.");
  setStatus({ state: "installing", step: "rollback" });
  swapCurrentFrom(join(paths.versions, chosen.id));
  const restart = restartHint();
  setStatus({
    state: "installed",
    step: undefined,
    version: chosen.version,
    commit: chosen.commit ?? null,
    message: `Rolled back to ${chosen.version}. ${restart}`,
    installedAt: new Date().toISOString(),
  });
  log(`rolled back to ${chosen.version} (${chosen.id}); ${restart}`);
}

const action = process.argv[2] ?? "status";
const actions = {
  prepare,
  install,
  rollback,
  status: () => console.log(JSON.stringify(readStatus(), null, 2)),
  versions: () => console.log(JSON.stringify({ current: existsSync(paths.current) ? paths.current : null, versions: listVersions() }, null, 2)),
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!actions[action]) {
    console.error(`Unknown action "${action}". Use one of: ${Object.keys(actions).join(", ")}.`);
    process.exit(2);
  }
  try {
    await actions[action]();
  } catch (error) {
    const step = error instanceof StepFailed ? error.step : action;
    const message = error instanceof Error ? error.message : String(error);
    log(`failed at ${step}: ${message}`);
    setStatus({ state: "failed", step, message });
    process.exitCode = 1;
  }
}