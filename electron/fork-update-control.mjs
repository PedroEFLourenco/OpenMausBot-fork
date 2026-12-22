// Starts and reads scripts/fork-update.mjs, and keeps its nightly check (a launchd job) in step with the fork's settings.
// Used by server/routes/fork.ts and by the script itself.
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { forkPaths, readForkSettings } from "./fork-build.mjs";
import { commandPath } from "./shell-path.mjs";
import { WORKSPACE_CREDENTIALS } from "./workspace-credentials.mjs";

export const NIGHTLY_LABEL = "com.openmausbot.fork-update";
export const NIGHTLY_HOUR = 3;
export const NIGHTLY_MINUTE = 30;
export const SCHEDULED_ACTION = "check";
/** The script's only verb that merges, runs Claude Code and builds. Older builds send `prepare` for their Check for
 * updates button and their launchd job, so that verb only checks. */
export const PREPARE_ACTION = "prepare-update";
const STARTABLE = new Set([SCHEDULED_ACTION, PREPARE_ACTION, "install", "rollback"]);
/** The one-shot launchd job that runs an install, a rollback or the end of one that was cut off. */
export const RUN_LABEL = "com.openmausbot.fork-update.run";
/** Set to RUN_LABEL in that job's environment: the run is already outside the app. */
export const RUN_JOB_ENV = "OMB_FORK_UPDATE_JOB";
/** Actions that quit the app. They must not run in the app's coalition: when macOS force-quits the app (loginwindow
 * "force quit (caller responsible for termination)"), it kills the app's whole jetsam coalition, and a child started
 * with detached: true (setsid) stays in it. launchd gives each job its own coalition (`launchctl print` shows one per
 * service). */
const QUITS_APP = new Set(["install", "rollback", "resume"]);
/** Outcomes of a prepare that a check leaves in place while the official source has not moved, so the person still
 * sees them. */
const KEPT_BY_CHECK = new Set(["conflict", "failed", "review"]);

export function nightlyPlistPath(home = homedir()) {
  return join(home, "Library", "LaunchAgents", `${NIGHTLY_LABEL}.plist`);
}

function xml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function shellQuote(text) {
  return `'${String(text).replace(/'/g, "'\\''")}'`;
}

/** The command a login shell runs, so node, pnpm and claude resolve as in the person's Terminal. */
export function updateCommand(repo, action, dataDir) {
  return `cd ${shellQuote(repo)} && OMB_DATA_DIR=${shellQuote(dataDir)} node scripts/fork-update.mjs ${action}`;
}

export function nightlyPlist(repo, dataDir, shellPath) {
  const log = forkPaths(dataDir).log;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${NIGHTLY_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>-lc</string><string>${xml(updateCommand(repo, SCHEDULED_ACTION, dataDir))}</string></array>
${shellPath ? `  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(shellPath)}</string></dict>\n` : ""}  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${NIGHTLY_HOUR}</integer><key>Minute</key><integer>${NIGHTLY_MINUTE}</integer></dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
</dict>
</plist>
`;
}

/** Writes or removes the launchd job so it matches the settings. macOS only; returns what it did. */
const launchctl = promisify(execFile);
const runQuietly = (command, args) => launchctl(command, args).catch(() => undefined);

export async function syncNightlyJob(dataDir, { home = homedir(), platform = process.platform, run = runQuietly, path = commandPath } = {}) {
  if (platform !== "darwin") return "unsupported";
  const settings = readForkSettings(dataDir);
  const plist = nightlyPlistPath(home);
  const domain = `gui/${process.getuid?.() ?? 501}`;
  const want = settings.updates.nightlyCheck && settings.updates.repo;
  if (!want) {
    if (!existsSync(plist)) return "off";
    await run("launchctl", ["bootout", `${domain}/${NIGHTLY_LABEL}`]);
    rmSync(plist, { force: true });
    return "removed";
  }
  const text = nightlyPlist(settings.updates.repo, dataDir, await path());
  if (existsSync(plist) && readFileSync(plist, "utf8") === text) return "on";
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  mkdirSync(forkPaths(dataDir).updates, { recursive: true });
  await run("launchctl", ["bootout", `${domain}/${NIGHTLY_LABEL}`]);
  writeFileSync(plist, text);
  await run("launchctl", ["bootstrap", domain, plist]);
  return "installed";
}

export function scriptAction(argv) {
  const [action = "status", ...flags] = argv;
  if (action === "prepare") return { action: SCHEDULED_ACTION, flags: [] };
  return { action, flags };
}

/** The status a check writes, and whether it replaces the last one. `found` is what the fetch learned, or the step that
 * failed. `pendingMove`: the installed build already holds the official commits, but fork/main has not moved to it. */
export function checkOutcome(last, found) {
  if ("failedStep" in found) {
    const notice = found.failedStep === "fetch" ? "The last check could not fetch the official source. See the log."
      : "The last check could not compare the official source with fork/main. See the log.";
    return { patch: { notice }, replace: false };
  }
  const { upstream, upstreamSubject, behind, checkedAt, pendingMove } = found;
  if (last.state === "ready" || (KEPT_BY_CHECK.has(last.state) && last.upstream === upstream)) return { patch: { checkedAt }, replace: false };
  const available = behind > 0 && !pendingMove;
  return {
    patch: {
      state: available ? "available" : "current", upstream, upstreamSubject, behind: available ? behind : 0, checkedAt,
      ...(pendingMove ? { notice: "fork/main has not moved to the installed build yet. Run git merge --ff-only fork/update in the source folder." } : {}),
    },
    replace: true,
  };
}

/** `--here` runs in place, for Terminal, whose coalition is not the app's. */
export function needsHandOff(action, flags, env, platform) {
  return platform === "darwin" && QUITS_APP.has(action) && env[RUN_JOB_ENV] !== RUN_LABEL && !flags.includes("--here");
}

/** No KeepAlive: launchd runs the job once at load and never again (launchd.plist(5): KeepAlive defaults to false).
 * `launchctl submit` is not used: it keeps a failing program alive, so a failed install would run again and again.
 * AbandonProcessGroup lets the job's last `launchctl bootout` of itself outlive it. */
export function runJobPlist({ node, script, args, cwd, env, log }) {
  const vars = Object.entries({ ...env, [RUN_JOB_ENV]: RUN_LABEL }).filter(([, value]) => typeof value === "string" && value)
    .map(([name, value]) => `<key>${xml(name)}</key><string>${xml(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${RUN_LABEL}</string>
  <key>ProgramArguments</key>
  <array>${[node, script, ...args].map((each) => `<string>${xml(each)}</string>`).join("")}</array>
  <key>WorkingDirectory</key><string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key><dict>${vars}</dict>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

const PREPARE_STEP_FLOOR = {
  fetch: 2,
  worktree: 8,
  merge: 12,
  "merge-review": 16,
  conflicts: 20,
  "conflicts-review": 48,
  "install packages": 54,
  "held hosts": 58,
  "privacy guard": 62,
  typecheck: 66,
  lint: 70,
  translations: 74,
  "key tests": 78,
  "desktop tests": 82,
  build: 86,
  sign: 90,
  stage: 94,
  swap: 97,
  record: 99,
  rollback: 50,
};

const PREPARE_STEP_NEXT = {
  fetch: 8,
  worktree: 12,
  merge: 16,
  "merge-review": 20,
  conflicts: 48,
  "conflicts-review": 54,
  "install packages": 58,
  "held hosts": 62,
  "privacy guard": 66,
  typecheck: 70,
  lint: 74,
  translations: 78,
  "key tests": 82,
  "desktop tests": 86,
  build: 90,
  sign: 94,
  stage: 97,
  swap: 99,
  record: 100,
  rollback: 99,
};

function prepareStepKey(step) {
  const text = String(step ?? "");
  if (text.startsWith("conflicts (review")) return "conflicts-review";
  if (text.startsWith("conflicts")) return "conflicts";
  if (text.startsWith("merge (review")) return "merge-review";
  if (text.startsWith("merge")) return "merge";
  return text;
}

/** Maps a running or installing status to 0–100 from the current step and remaining conflict files. */
export function computePrepareProgress(status) {
  if (status?.state !== "running" && status?.state !== "installing") return undefined;
  const key = prepareStepKey(status.step);
  const floor = PREPARE_STEP_FLOOR[key] ?? (status.state === "installing" ? 97 : 2);
  const next = PREPARE_STEP_NEXT[key] ?? Math.min(100, floor + 4);
  if (key !== "conflicts") return floor;
  const remaining = Array.isArray(status.conflicts) ? status.conflicts.length : 0;
  const total = Number.isInteger(status.conflictTotal) && status.conflictTotal > 0 ? status.conflictTotal : Math.max(remaining, 1);
  const done = Math.max(0, Math.min(total, total - remaining));
  const span = Math.max(1, next - floor - 1);
  return Math.min(next - 1, floor + Math.round((done / total) * span));
}

export function applyPrepareProgress(next, prev = {}) {
  if (next.state !== "running" && next.state !== "installing") {
    delete next.prepareProgress;
    return next;
  }
  const computed = computePrepareProgress(next) ?? 0;
  const floor = (prev.state === "running" || prev.state === "installing") && typeof prev.prepareProgress === "number"
    ? prev.prepareProgress
    : 0;
  next.prepareProgress = Math.max(0, Math.min(100, Math.max(floor, computed)));
  return next;
}

export function readUpdateStatus(dataDir) {
  const file = forkPaths(dataDir).status;
  if (!existsSync(file)) return { state: "idle" };
  let status;
  try {
    status = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { state: "idle" };
  }
  if ((status.state === "running" || status.state === "installing") && !processAlive(status.pid)) {
    const failed = { ...status, state: "failed", message: "The update stopped before it finished; see the log." };
    delete failed.prepareProgress;
    return failed;
  }
  if ((status.state === "running" || status.state === "installing") && typeof status.prepareProgress !== "number") {
    return { ...status, prepareProgress: computePrepareProgress(status) };
  }
  if (status.state !== "running" && status.state !== "installing" && "prepareProgress" in status) {
    const next = { ...status };
    delete next.prepareProgress;
    return next;
  }
  return status;
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** The end of the update log, for the Settings page. */
export function readUpdateLog(dataDir, maxBytes = 20_000) {
  const file = forkPaths(dataDir).log;
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8");
  return text.length > maxBytes ? text.slice(-maxBytes) : text;
}

/** How many earlier builds stay on disk for a rollback. */
export const KEPT_VERSIONS = 3;
export const VERSION_ID = /^[A-Za-z0-9._-]{1,120}$/;

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** `rm -r` deletes a bundle's contents before its folder, so a cut prune can leave the folder alone. */
function wholeBundle(app) {
  return existsSync(join(app, "Contents", "Info.plist")) && existsSync(join(app, "Contents", "MacOS"));
}

/** The earlier builds a rollback can put back, newest first. */
export function listVersions(dataDir) {
  const root = forkPaths(dataDir).versions;
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((id) => VERSION_ID.test(id))
    .map((id) => {
      const meta = readJson(join(root, id, "version.json")) ?? {};
      return {
        id,
        version: typeof meta.version === "string" ? meta.version : "unknown",
        commit: typeof meta.commit === "string" ? meta.commit : null,
        label: typeof meta.label === "string" ? meta.label : null,
        appName: typeof meta.appName === "string" ? meta.appName : null,
        savedAt: typeof meta.savedAt === "string" ? meta.savedAt : null,
        installedAt: typeof meta.installedAt === "string" ? meta.installedAt : null,
      };
    })
    .filter((entry) => entry.appName && wholeBundle(join(root, entry.id, entry.appName)))
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
}

/** Folders in versions/ that a rollback cannot use: no readable version.json, or no app beside it. A prune cut off
 * halfway, or an app moved out, leaves one. */
export function brokenVersions(dataDir) {
  const root = forkPaths(dataDir).versions;
  if (!existsSync(root)) return [];
  const usable = new Set(listVersions(dataDir).map((entry) => entry.id));
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && VERSION_ID.test(entry.name) && !usable.has(entry.name)).map((entry) => entry.name);
}

/** What is installed now, as the last install or rollback recorded it. */
export function readInstalled(dataDir) {
  return readJson(forkPaths(dataDir).installed);
}

const SERVER_KEYS = new Set(["COMPOSIO_API_KEY", ...WORKSPACE_CREDENTIALS.map((each) => each.env)]);

/** Security: the script and the checks it runs get the person's environment, never what the app hands its server: its own
 * settings (`OMB_*`, under which a test runs as the desktop app in the app's folder), its data-folder lease, and keys. */
function scriptEnvironment(serverEnv, path) {
  const kept = Object.entries(serverEnv).filter(([name]) => !name.startsWith("OMB_") && !name.startsWith("OPENMAUSBOT_INTERNAL_") && !SERVER_KEYS.has(name));
  return { ...Object.fromEntries(kept), PATH: path };
}

/** Runs the script in the background, outside the app's process tree, so installing can quit the app it runs from. */
export async function startUpdateAction(dataDir, action, versionId, { path = commandPath } = {}) {
  if (!STARTABLE.has(action)) return { started: false, error: `The updater has no action "${action}".` };
  if (versionId !== undefined && !VERSION_ID.test(versionId)) return { started: false, error: "That version does not exist." };
  if (versionId !== undefined) action = `${action} ${versionId}`;
  const settings = readForkSettings(dataDir);
  const repo = settings.updates.repo;
  if (!repo || !existsSync(join(repo, "scripts", "fork-update.mjs"))) return { started: false, error: "The fork's source folder is not set. Build and install the app once with `pnpm fork:install` from the source folder." };
  mkdirSync(forkPaths(dataDir).updates, { recursive: true });
  const log = forkPaths(dataDir).log;
  const command = `nohup /bin/zsh -c ${shellQuote(updateCommand(repo, action, dataDir))} >> ${shellQuote(log)} 2>&1 &`;
  const child = spawn("/bin/zsh", ["-lc", command], { detached: true, stdio: "ignore", env: scriptEnvironment(process.env, await path()) });
  child.unref();
  return { started: true };
}
