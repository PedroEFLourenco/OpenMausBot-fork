// The fork's own settings and paths, shared by the Electron main process, the server and scripts/fork-update.mjs.
// Upstream code never reads fork.json, so an upstream update cannot change these settings.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { normalizeFixer, normalizeFixers } from "./fork-fixers.mjs";

/** This build comes from the fork: the official binary updater stays off, and the fork's guard and updater run. */
export const FORK_BUILD = true;

/** The name a person reads in the menu bar, the tray and window titles. app.name stays "openmausbot": the keychain
 * entry that guards saved credentials ("openmausbot Safe Storage") and the user-data folder are named after it. */
export const APP_DISPLAY_NAME = "OpenMausBot+";

export const UPSTREAM_URL = "https://github.com/milind-soni/OpenMausBot.git";
export const FORK_BRANCH = "fork/main";
export const EGRESS_MODES = ["off", "log", "auto", "block"];
export const LOG_DAYS_BEFORE_BLOCK = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function defaultDataDir(env = process.env) {
  return env.OMB_DATA_DIR || join(homedir(), ".openmausbot");
}

export function forkPaths(dataDir = defaultDataDir()) {
  const updates = join(dataDir, "fork-update");
  return {
    settings: join(dataDir, "fork.json"),
    egressLog: join(dataDir, "fork-egress.jsonl"),
    updates,
    status: join(updates, "status.json"),
    log: join(updates, "update.log"),
    lock: join(updates, "lock"),
    work: join(updates, "work"),
    ready: join(updates, "ready"),
    previous: join(updates, "previous"),
    versions: join(updates, "versions"),
    installed: join(updates, "installed.json"),
  };
}

/** The settings a missing or unreadable fork.json stands for. `blockFrom` stays null until the desktop app first starts. */
export function defaultForkSettings() {
  return {
    version: 1,
    egress: { mode: "auto", blockFrom: null, allowed: [] },
    updates: { nightlyCheck: true, fixConflicts: true, fixer: null, fixerCommand: null, fixerBackups: [], repo: null },
  };
}

function cleanHosts(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((host) => typeof host === "string").map((host) => host.trim().toLowerCase()).filter(Boolean))].sort();
}

/** fork.json as stored, with every field checked and defaulted. */
export function normalizeForkSettings(raw) {
  const base = defaultForkSettings();
  const egress = raw && typeof raw === "object" && raw.egress && typeof raw.egress === "object" ? raw.egress : {};
  const updates = raw && typeof raw === "object" && raw.updates && typeof raw.updates === "object" ? raw.updates : {};
  return {
    version: 1,
    egress: {
      mode: EGRESS_MODES.includes(egress.mode) ? egress.mode : base.egress.mode,
      blockFrom: typeof egress.blockFrom === "string" && Number.isFinite(Date.parse(egress.blockFrom)) ? egress.blockFrom : null,
      allowed: cleanHosts(egress.allowed),
    },
    updates: {
      nightlyCheck: typeof updates.nightlyCheck === "boolean" ? updates.nightlyCheck
        : typeof updates.nightly === "boolean" ? updates.nightly : base.updates.nightlyCheck,
      fixConflicts: typeof updates.fixConflicts === "boolean" ? updates.fixConflicts : base.updates.fixConflicts,
      fixer: normalizeFixer(updates.fixer),
      fixerCommand: typeof updates.fixerCommand === "string" && updates.fixerCommand.trim() ? updates.fixerCommand.trim().slice(0, 300) : null,
      fixerBackups: normalizeFixers(updates.fixerBackups),
      repo: typeof updates.repo === "string" && updates.repo.trim() ? updates.repo : null,
    },
  };
}

export function readForkSettings(dataDir = defaultDataDir()) {
  const file = forkPaths(dataDir).settings;
  if (!existsSync(file)) return defaultForkSettings();
  try {
    return normalizeForkSettings(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return defaultForkSettings();
  }
}

export function writeForkSettings(settings, dataDir = defaultDataDir()) {
  const file = forkPaths(dataDir).settings;
  const clean = normalizeForkSettings(settings);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
  return clean;
}

/** `patch` merged into the stored settings, then saved. */
export function updateForkSettings(patch, dataDir = defaultDataDir()) {
  const current = readForkSettings(dataDir);
  return writeForkSettings({
    ...current,
    egress: { ...current.egress, ...patch?.egress },
    updates: { ...current.updates, ...patch?.updates },
  }, dataDir);
}

/** On the desktop app's first start, the one-week logging period begins: auto mode blocks from then on. */
export function startLoggingPeriod(dataDir = defaultDataDir(), now = Date.now()) {
  const settings = readForkSettings(dataDir);
  if (settings.egress.mode !== "auto" || settings.egress.blockFrom) return settings;
  return updateForkSettings({ egress: { blockFrom: new Date(now + LOG_DAYS_BEFORE_BLOCK * DAY_MS).toISOString() } }, dataDir);
}

/** What the guard does with an unknown host now: auto mode logs until `blockFrom`, then blocks. */
export function effectiveEgressMode(egress, now = Date.now()) {
  if (egress.mode !== "auto") return egress.mode;
  return egress.blockFrom && now >= Date.parse(egress.blockFrom) ? "block" : "log";
}
