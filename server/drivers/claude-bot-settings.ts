// A bot's own Claude Code settings (`.claude/settings.json` in its working folder, else in its own folder) for a turn
// that runs in another folder: a thread's own folder, a room's, or one chosen for the thread.
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

type Settings = Record<string, unknown>;

/** Far above any real settings file; only bounds what is read for a turn. */
const MAX_BYTES = 1024 * 1024;

const isObject = (value: unknown): value is Settings => typeof value === "object" && value !== null && !Array.isArray(value);

/** `value`'s entries that `keep` maps to something, or undefined when none does. */
function entriesOf(value: unknown, keep: (entry: unknown, name: string) => unknown): Settings | undefined {
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value).map(([name, entry]) => [name, keep(entry, name)] as const).filter(([, entry]) => entry !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

const isMatcher = (entry: unknown) => isObject(entry) && (entry.matcher === undefined || typeof entry.matcher === "string") &&
  Array.isArray(entry.hooks) && entry.hooks.every((hook) => isObject(hook) && typeof hook.type === "string");

const nonEmpty = <T>(list: T[]): T[] | undefined => list.length ? list : undefined;

/** null when there is nothing to take: no regular file there, not JSON, or the turn's own folder's, which Claude Code reads itself. */
function readBotSettings(file: string, cwd: string): unknown {
  try {
    const real = realpathSync(file);
    // Never through a link: the bot can write this folder, and the file is read here, outside any box it runs in.
    if (real !== join(realpathSync(dirname(dirname(file))), ".claude", "settings.json")) return null;
    try {
      if (realpathSync(join(cwd, ".claude", "settings.json")) === real) return null;
    } catch {}
    return readJson(real);
  } catch {
    return null;
  }
}

/** A regular settings file's JSON, never through a link, or null. */
function readJson(path: string): unknown {
  try {
    // O_NONBLOCK: a planted FIFO must not hang the open.
    const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const stat = fstatSync(fd);
      return stat.isFile() && stat.size <= MAX_BYTES ? JSON.parse(readFileSync(fd, "utf8")) : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** An env value the turn's own folder sets in the settings Claude Code reads there itself (project, then local unless the
 * launch loads project settings only), or undefined. */
export function folderSettingsEnv(cwd: string, name: string, projectOnly = false): string | undefined {
  let found: string | undefined;
  for (const file of projectOnly ? ["settings.json"] : ["settings.json", "settings.local.json"]) {
    const parsed = readJson(join(cwd, ".claude", file));
    const value = isObject(parsed) && isObject(parsed.env) ? parsed.env[name] : undefined;
    if (typeof value === "string") found = value;
  }
  return found;
}

const BLOCKED_ENV = new Set([
  "ALL_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY",
  "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE",
  "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_MODEL", "CLAUDE_CODE_USE_BEDROCK",
  "SSL_CERT_FILE", "CURL_CA_BUNDLE", "GIT_SSL_NO_VERIFY", "REQUESTS_CA_BUNDLE",
]);

/** A settings env entry must not retarget a provider, replace a credential, or change the process that runs the turn. */
function credentialEnv(name: string): boolean {
  const key = name.toUpperCase();
  if (BLOCKED_ENV.has(key)) return true;
  if (key.startsWith("ANTHROPIC_DEFAULT_") || key.startsWith("ANTHROPIC_VERTEX_") || key.startsWith("CLAUDE_CODE_USE_")) return true;
  if (key === "ANTHROPIC_SMALL_FAST_MODEL" || key === "CLAUDE_CODE_SUBAGENT_MODEL") return true;
  return key.includes("PASSWORD") || key.includes("PROXY") || key.includes("SECRET") || key.includes("CREDENTIAL")
    || /(_API_KEY|_API_TOKEN|_AUTH_TOKEN|_ACCESS_KEY|_SESSION_TOKEN|_BASE_URL|_API_BASE|_TOKEN)$/.test(key);
}

/** What a turn takes from a settings object: hooks, plugins, permission rules and env. Claude Code 2.1.312 drops a
 * whole settings file when a field it knows has the wrong type, so only these, each checked, come along. An env name
 * the turn's process already has keeps OpenMausBot's value. */
export function settingsFromValue(parsed: unknown, processEnv: Record<string, string | undefined>): Settings {
  if (!isObject(parsed)) return {};
  const carried: Settings = {
    hooks: entriesOf(parsed.hooks, (matchers) => Array.isArray(matchers) ? nonEmpty(matchers.filter(isMatcher)) : undefined),
    enabledPlugins: entriesOf(parsed.enabledPlugins, (on) =>
      typeof on === "boolean" || (Array.isArray(on) && on.every((item) => typeof item === "string")) ? on : undefined),
    extraKnownMarketplaces: entriesOf(parsed.extraKnownMarketplaces, (marketplace) => isObject(marketplace) ? marketplace : undefined),
    permissions: entriesOf(parsed.permissions, (rules, key) => ["allow", "ask", "deny", "additionalDirectories"].includes(key) && Array.isArray(rules)
      ? nonEmpty(rules.filter((rule) => typeof rule === "string")) : undefined),
    env: entriesOf(parsed.env, (value, name) => typeof value === "string" && !Object.hasOwn(processEnv, name) && !credentialEnv(name) ? value : undefined),
  };
  return Object.fromEntries(Object.entries(carried).filter(([, value]) => value !== undefined));
}

/** What a turn takes from the bot's settings file: its hooks, plugins, permission rules and env. They ride in
 * OpenMausBot's own --settings file (Claude Code takes one). */
export function botSettingsFor(file: string | undefined, cwd: string, processEnv: Record<string, string | undefined>): Settings {
  return settingsFromValue(file ? readBotSettings(file, cwd) : null, processEnv);
}

/** Claude Code's rule for two settings sources, `own` the later: objects merge, lists join, a value replaces. */
export function withBotSettings(bot: Settings, own: Settings): Settings {
  return merged(bot, own) as Settings;
}

function merged(base: unknown, over: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(over)) return [...base, ...over.filter((item) => !base.includes(item))];
  if (!isObject(base) || !isObject(over)) return over;
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(over)])].map((key) => [key,
    !Object.hasOwn(over, key) ? base[key] : Object.hasOwn(base, key) ? merged(base[key], over[key]) : over[key]]));
}
