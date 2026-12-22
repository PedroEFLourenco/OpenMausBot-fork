// The AIs the fork's updater can ask to fix an update: each one's command-line agent, run headless in the update
// worktree.

export const FIXER_ENGINES = ["claude", "codex", "gemini", "grok", "cursor", "opencode"];

export const FIXER_NAMES = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  grok: "Grok",
  cursor: "Cursor",
  opencode: "OpenCode",
};

export const FIXER_PROGRAMS = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  grok: "grok",
  cursor: "cursor-agent",
  opencode: "opencode",
};

/** The app's engines each fixer runs as. The registry has no live Cursor engine; its saved entries run `cursor-agent`. */
export const FIXER_DRIVERS = {
  claudeAgent: "claude",
  codex: "codex",
  geminiAgent: "gemini",
  grokAgent: "grok",
  cursorAgent: "cursor",
  opencodeGo: "opencode",
};

/** The only parts of an engine's environment the updater gets: the folder that holds the account's own sign-in.
 * Security: never a key or a token; an account whose sign-in the app keeps cannot fix conflicts. */
export const FIXER_HOME_ENV = {
  claude: ["CLAUDE_CONFIG_DIR"],
  codex: ["CODEX_HOME"],
  gemini: [],
  grok: ["GROK_HOME"],
  cursor: ["GROK_HOME"],
  opencode: [],
};

/** The fixer the updater uses when the person has chosen none: Claude Code on this Mac's PATH. */
export const DEFAULT_FIXER = { instanceId: null, engine: "claude", name: FIXER_NAMES.claude, cli: null, home: {}, model: null, effort: null };

const READ_ONLY_COMMANDS = ["git status", "git diff", "git log", "git show", "git grep"];
const CHECK_COMMANDS = ["pnpm typecheck", "pnpm lint", "pnpm i18n:check", "pnpm exec vitest run", "node --test"];

/** Claude Code's rule form, which Grok's CLI also reads. */
const CLAUDE_STYLE_RULES = [
  "Read", "Edit", "Write", "Grep", "Glob",
  ...[...READ_ONLY_COMMANDS, ...CHECK_COMMANDS].map((command) => `Bash(${command}:*)`),
];

const OPENCODE_PERMISSION = {
  "*": "deny",
  read: "allow",
  edit: "allow",
  glob: "allow",
  grep: "allow",
  list: "allow",
  todoread: "allow",
  todowrite: "allow",
  bash: Object.fromEntries([["*", "deny"], ...[...READ_ONLY_COMMANDS, ...CHECK_COMMANDS].map((command) => [`${command}*`, "allow"])]),
  external_directory: "deny",
  webfetch: "deny",
  websearch: "deny",
};

const text = (value) => typeof value === "string" && value.trim() ? value.trim() : null;

/** A stored fixer with every field checked, or null. */
export function normalizeFixer(raw) {
  if (!raw || typeof raw !== "object" || !FIXER_ENGINES.includes(raw.engine)) return null;
  const instanceId = text(raw.instanceId);
  if (!instanceId) return null;
  const allowed = FIXER_HOME_ENV[raw.engine];
  const home = raw.home && typeof raw.home === "object"
    ? Object.fromEntries(Object.entries(raw.home).filter(([key, value]) => allowed.includes(key) && text(value)))
    : {};
  return {
    instanceId,
    engine: raw.engine,
    name: text(raw.name) ?? FIXER_NAMES[raw.engine],
    cli: text(raw.cli),
    home,
    model: text(raw.model),
    effort: text(raw.effort),
  };
}

/** Stored backups with every entry checked: one per engine account, in order. */
export function normalizeFixers(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw.map(normalizeFixer).filter((fixer) => fixer && !seen.has(fixer.instanceId) && seen.add(fixer.instanceId));
}

/** How a CLI says the account's usage, credit or rate limit stopped it, in the words the app's engine drivers read:
 * Claude Code 2.1.295 ("You've hit your 5-hour limit", "You're out of extra usage"), OpenCode 1.18 (GoUsageLimitError,
 * "insufficient credits"), and provider APIs (402 Payment Required, insufficient_quota, RESOURCE_EXHAUSTED, 429). */
const USAGE_EXHAUSTED = [
  /\busage limits?\b/i,
  /\b(?:Free|Go)UsageLimitError\b/,
  /\bhit your (?:[\w'’-]+ ){0,3}(?:limit|budget)\b/i,
  /\b(?:hourly|daily|weekly|monthly|subscription|session|5-hour) limit (?:reached|exceeded)\b/i,
  /\bout of (?:extra )?(?:usage|credits?)\b/i,
  /\bpayment required\b/i,
  /\binsufficient[ _](?:account[ _])?(?:funds|balance|credits?|quota)\b/i,
  /\b(?:credit|account) balance is too low\b/i,
  /\bno credits? (?:left|remaining)\b/i,
  /\bused all (?:available |of (?:your|its) )?credits\b/i,
  /\bresource[ _]exhausted\b/i,
  /\bquota (?:exceeded|exhausted|reached)\b|\bexceeded (?:your |the )?(?:current )?quota\b/i,
  /\brate[ _-]?limit(?:ed|[ _](?:exceeded|reached|error))\b/i,
  /\btoo many requests\b/i,
  /\b(?:status|http|error|code)\W{0,3}(?:402|429)\b/i,
];

/** The end of a failed run's output, where a CLI prints why it stopped. Earlier output holds what the AI read and ran,
 * such as this project's own rate-limit code or a compiler error at line 429. */
export const FAILURE_TAIL = 2_000;

/** Whether a fixer's run stopped because its account's usage ran out. A run that succeeds never counts, nor one that
 * timed out; only the tail of each stream is read. */
export function usageExhausted({ code, timedOut = false, stdout = "", stderr = "" }) {
  if (code === 0 || timedOut) return false;
  const tail = `${stdout.slice(-FAILURE_TAIL)}\n${stderr.slice(-FAILURE_TAIL)}`;
  return USAGE_EXHAUSTED.some((pattern) => pattern.test(tail));
}

/** The person's own `fixerCommand`, split on spaces, as a fixer that gets the task as its last argument; null when unset. */
export function commandFixer(command) {
  const [program, ...args] = typeof command === "string" ? command.trim().split(/\s+/).filter(Boolean) : [];
  if (!program) return null;
  return { instanceId: null, engine: "command", name: `${program.split(/[\\/]/).pop()} (custom command)`, cli: program, args, home: {}, model: null, effort: null };
}

/** One key per account's usage: Grok and Cursor are one program, an account is its program and its sign-in folder, and
 * a custom command is its own. */
function accountKey(fixer) {
  if (fixer.engine === "command") return `command\n${[fixer.cli, ...fixer.args].join(" ")}`;
  const engine = fixer.engine === "cursor" ? "grok" : fixer.engine;
  return `${engine}\n${Object.entries(fixer.home).sort().map(([name, value]) => `${name}=${value}`).join("\n")}`;
}

/** The one fixer the updater may ask: the chosen AI with its model and effort, or while none is chosen the custom
 * command or Claude Code on this Mac. Only when `found` on this Mac; none while conflict fixing is off. */
export function fixerChain(updates, found) {
  if (!updates.fixConflicts) return [];
  const primary = updates.fixer
    ? [updates.fixer]
    : [commandFixer(updates.fixerCommand)].filter(Boolean);
  const chain = primary.length ? primary : [DEFAULT_FIXER];
  const seen = new Set();
  return chain.filter((fixer) => !seen.has(accountKey(fixer)) && found(fixer) && seen.add(accountKey(fixer)));
}

/** How the updater names a fixer in status messages. */
export function fixerLabel(fixer) {
  const tail = [fixer.model, fixer.effort].filter(Boolean);
  return tail.length ? `${fixer.name} (${tail.join(", ")})` : fixer.name;
}

/** A short reason from a fixer's last output, for update status messages. */
export function fixerRunFailure({ code, timedOut = false, stdout = "", stderr = "" }) {
  if (timedOut) return "it ran out of time";
  if (code === 0) return "";
  const stream = `${stderr}\n${stdout}`;
  if (usageExhausted({ code, stdout, stderr })) {
    const lines = stream.slice(-FAILURE_TAIL).split("\n").map((line) => line.trim()).filter(Boolean);
    const hint = lines.at(-1);
    return hint ? `its usage, credit or rate limit ran out (${hint})` : "its usage, credit or rate limit ran out";
  }
  const lines = stream.trim().slice(-FAILURE_TAIL).split("\n").map((line) => line.trim()).filter(Boolean);
  const snippet = lines.slice(-2).join(" ");
  return snippet ? `exit ${code}: ${snippet}` : `exit ${code}`;
}

/** The end of a fixer's output for status messages when it exited cleanly but work is unfinished. */
export function fixerOutputTail({ stdout = "", stderr = "" } = {}, max = 400) {
  const lines = `${stderr}\n${stdout}`.trim().slice(-FAILURE_TAIL).split("\n").map((line) => line.trim()).filter(Boolean);
  const tail = lines.slice(-4).join(" ");
  if (!tail) return "";
  return tail.length <= max ? tail : `…${tail.slice(-max)}`;
}

/** Asks each fixer in `chain` in turn until one runs without its usage running out. `ask` runs one and returns its run;
 * `restart` puts the work back as it was before the next one starts. Returns the fixer that answered and its run, or
 * null when every one's usage ran out. */
export async function askInTurn(chain, ask, { log = () => {}, restart = () => {} } = {}) {
  let last = null;
  for (const [index, fixer] of chain.entries()) {
    if (index > 0) restart();
    const run = await ask(fixer);
    last = { fixer, run };
    if (!usageExhausted(run)) return { fixer, run };
    log(`${fixer.name}'s usage ran out`);
  }
  return last && usageExhausted(last.run) ? { ...last, usageExhausted: true } : null;
}

/** The program, its arguments and the environment it adds, for one headless run of `fixer` in `cwd`. Each CLI edits
 * files in `cwd`, runs only read-only git and the project's checks, and has no web tools. The prompt is one argument,
 * never shell text. */
export function fixerCommand(fixer, prompt, cwd) {
  const program = fixer.cli ?? FIXER_PROGRAMS[fixer.engine];
  const { model, effort } = fixer;
  const env = { ...fixer.home };
  switch (fixer.engine) {
    case "command":
      return { program, env, args: [...fixer.args, prompt] };
    case "claude":
      return { program, env, args: [
        "-p", prompt, "--permission-mode", "acceptEdits", "--allowedTools", CLAUDE_STYLE_RULES.join(","),
        ...(model ? ["--model", model] : []), ...(effort ? ["--effort", effort] : []),
      ] };
    case "codex":
      return { program, env, args: [
        "exec", "--sandbox", "workspace-write", "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "-C", cwd,
        ...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
        prompt,
      ] };
    case "gemini":
      // Known open risk: this command turns off no Gemini CLI web tool, so its web search may stay on. Its flags are unchecked.
      return { program, env, args: ["-p", prompt, "--approval-mode", "auto_edit", ...(model ? ["-m", model] : [])] };
    case "grok":
    case "cursor":
      return { program, env, args: [
        "-p", prompt, "--cwd", cwd, "--permission-mode", "acceptEdits",
        ...CLAUDE_STYLE_RULES.flatMap((rule) => ["--allow", rule]),
        "--disable-web-search", "--no-memory", "--output-format", "plain",
        ...(model ? ["-m", model] : []), ...(effort ? ["--reasoning-effort", effort] : []),
      ] };
    case "opencode":
      return {
        program,
        env: { ...env, OPENCODE_PERMISSION: JSON.stringify(OPENCODE_PERMISSION), OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1" },
        args: ["run", ...(model ? ["-m", effort ? `${model}#${effort}` : model] : []), prompt],
      };
    default:
      throw new Error(`No conflict fixer for ${fixer.engine}`);
  }
}
