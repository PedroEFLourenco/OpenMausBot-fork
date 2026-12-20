// The fork's network guard policy: which hosts the app itself may reach. Used by electron/fork-egress-guard.mjs and
// server/fork-egress-guard.ts, and read by the privacy guard test.
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import approvedFile from "./fork-approved-hosts.json" with { type: "json" };
import heldFile from "./fork-held-hosts.json" with { type: "json" };
import { effectiveEgressMode, forkPaths, readForkSettings } from "./fork-build.mjs";

/** Trackers and the vendor's hosted services. Blocked in every mode except off; a person's approval does not lift it. */
export const BLOCKED_HOSTS = [
  "posthog.com", "cloud.openmausbot.com", "device.openmausbot.com", "c-*.openmausbot.com", "milindsoni201.workers.dev",
  "sentry.io", "segment.io", "segment.com", "mixpanel.com", "amplitude.com", "google-analytics.com", "googletagmanager.com",
  "browser-intake-datadoghq.com", "browser-intake-datadoghq.eu", "hotjar.com", "logrocket.io", "fullstory.com",
  "bugsnag.com", "heapanalytics.com", "clarity.ms", "doubleclick.net",
];

/** Hosts the reviewed source named when the baseline was recorded (scripts/fork/scan-hosts.mjs --write). */
export const APPROVED_HOSTS = Object.freeze([...approvedFile.hosts]);

/** Hosts an official update started to name that the fork has not reviewed (scripts/fork-update.mjs records them).
 * Blocked in every mode except off, until the person unblocks one in Settings > Custom settings. */
export const HELD_HOSTS = Object.freeze(heldFile.hosts.map((entry) => Object.freeze({ ...entry })));
export const HELD_HOST_NAMES = Object.freeze(HELD_HOSTS.map((entry) => entry.host));

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".ts.net"];
const URL_HOST = /\b(?:https?|wss?):\/\/([a-z0-9.-]+)(?=[/:"'?#\s\\]|$)/gi;
const DATA_FILE_MAX_BYTES = 5_000_000;
const REFRESH_MS = 15_000;
const LOG_MAX_BYTES = 1_000_000;
const RELOG_MS = 60 * 60 * 1000;

function patternMatches(pattern, host) {
  if (pattern.includes("*")) {
    const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[a-z0-9-]*")}$`);
    return regex.test(host);
  }
  return host === pattern || host.endsWith(`.${pattern}`);
}

export function isBlockedHost(host) {
  const name = normalizeHost(host);
  return BLOCKED_HOSTS.some((pattern) => patternMatches(pattern, name));
}

export function normalizeHost(host) {
  return String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function privateIPv4(host) {
  const parts = host.split(".").map(Number);
  const [a, b] = parts;
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/** This computer, its network and its tailnet: never the internet. */
export function isLocalHost(host) {
  const name = normalizeHost(host);
  if (!name || name === "localhost" || !name.includes(".") && !name.includes(":")) return true;
  if (LOCAL_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  const ip = isIP(name);
  if (ip === 4) return privateIPv4(name);
  if (ip === 6) return name === "::1" || name.startsWith("fc") || name.startsWith("fd") || name.startsWith("fe80:") || name.startsWith("::ffff:127.");
  return false;
}

/** Hosts named in the person's own data files (config.json, bots.json, ...): the providers, MCP servers and webhooks
 * they set up themselves. */
export function hostsInDataFiles(dataDir) {
  const hosts = new Set();
  let names = [];
  try {
    names = readdirSync(dataDir).filter((name) => name.endsWith(".json") && !name.startsWith("fork"));
  } catch {
    return hosts;
  }
  for (const name of names) {
    const file = join(dataDir, name);
    try {
      if (statSync(file).size > DATA_FILE_MAX_BYTES) continue;
      for (const match of readFileSync(file, "utf8").matchAll(URL_HOST)) hosts.add(normalizeHost(match[1]));
    } catch {
      // A file another process is replacing right now: read again at the next refresh.
    }
  }
  return hosts;
}

/** allow: the request goes ahead. reason says why, or why not. */
export function decideHost(host, { mode, approved, derived, held = [] }) {
  const name = normalizeHost(host);
  if (mode === "off") return { allow: true, reason: "off", host: name };
  if (isLocalHost(name)) return { allow: true, reason: "local", host: name };
  if (isBlockedHost(name)) return { allow: false, reason: "blocklist", host: name };
  const known = (list) => [...list].some((pattern) => patternMatches(pattern, name));
  if (known(held)) return { allow: false, reason: "held", host: name };
  if (known(approved) || known(derived)) return { allow: true, reason: "approved", host: name };
  return { allow: mode !== "block", reason: "unknown", host: name };
}

function trimLog(file) {
  try {
    if (statSync(file).size <= LOG_MAX_BYTES) return;
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const kept = `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`;
    const temp = `${file}.${process.pid}.tmp`;
    appendFileSync(temp, kept);
    renameSync(temp, file);
  } catch {
    // The log is advisory; a failed trim leaves it as it is.
  }
}

function hostOf(target) {
  try {
    return new URL(String(target)).hostname;
  } catch {
    return String(target);
  }
}

/** One guard: the settings and the person's own hosts are read again every 15 s, so a change in Settings applies
 * without a restart. Unknown and blocked hosts are written to fork-egress.jsonl, the host only, at most once an hour. */
export function createEgressPolicy({ dataDir, source, now = () => Date.now() }) {
  const paths = forkPaths(dataDir);
  let loadedAt = -Infinity;
  let state = { mode: "log", approved: new Set(APPROVED_HOSTS), derived: new Set(), held: new Set(HELD_HOST_NAMES) };
  const logged = new Map();
  const refresh = () => {
    if (now() - loadedAt < REFRESH_MS) return state;
    loadedAt = now();
    const settings = readForkSettings(dataDir);
    state = {
      mode: effectiveEgressMode(settings.egress, now()),
      approved: new Set([...APPROVED_HOSTS, ...settings.egress.allowed]),
      derived: hostsInDataFiles(dataDir),
      held: new Set(HELD_HOST_NAMES.filter((name) => !settings.egress.allowed.includes(name))),
    };
    return state;
  };
  const record = (decision) => {
    const key = `${decision.host}\0${decision.allow}`;
    const last = logged.get(key);
    if (last !== undefined && now() - last < RELOG_MS) return;
    logged.set(key, now());
    try {
      appendFileSync(paths.egressLog, `${JSON.stringify({ at: new Date(now()).toISOString(), host: decision.host, source, blocked: !decision.allow, reason: decision.reason })}\n`, { mode: 0o600 });
      trimLog(paths.egressLog);
    } catch {
      // No data folder yet: nothing to record into.
    }
  };
  return {
    allows(target) {
      return decideHost(hostOf(target), refresh()).allow;
    },
    check(target) {
      const decision = decideHost(hostOf(target), refresh());
      if (decision.reason === "unknown" || decision.reason === "blocklist" || decision.reason === "held") record(decision);
      return decision;
    },
    mode: () => refresh().mode,
  };
}

/** The log, one entry per host: when it was first and last seen, how often, from where, and whether it was blocked. */
export function readEgressLog(dataDir) {
  const file = forkPaths(dataDir).egressLog;
  if (!existsSync(file)) return [];
  const hosts = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry.host !== "string") continue;
    const seen = hosts.get(entry.host) ?? { host: entry.host, firstSeen: entry.at, lastSeen: entry.at, count: 0, blocked: false, blocklisted: false, held: false, sources: [] };
    seen.lastSeen = entry.at;
    seen.count += 1;
    seen.blocked = seen.blocked || entry.blocked === true;
    seen.blocklisted = seen.blocklisted || entry.reason === "blocklist";
    seen.held = seen.held || entry.reason === "held";
    if (typeof entry.source === "string" && !seen.sources.includes(entry.source)) seen.sources.push(entry.source);
    hosts.set(entry.host, seen);
  }
  return [...hosts.values()].sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
}
