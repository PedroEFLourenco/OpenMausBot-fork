// Starts and reads scripts/fork-update.mjs, and keeps its nightly launchd job in step with the fork's settings.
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
  <array><string>/bin/zsh</string><string>-lc</string><string>${xml(updateCommand(repo, "prepare --nightly", dataDir))}</string></array>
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
  const want = settings.updates.nightly && settings.updates.repo;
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
    return { ...status, state: "failed", message: "The update stopped before it finished; see the log." };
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
    .filter((entry) => entry.appName && existsSync(join(root, entry.id, entry.appName)))
    .sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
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
