// The AIs Settings > Custom settings > Updates offers for conflict fixing: the app's engines whose CLI the updater can
// run on its own (electron/fork-fixers.mjs), with the models and efforts each one offers.
import { FIXER_DRIVERS, FIXER_HOME_ENV, FIXER_NAMES, FIXER_PROGRAMS, type FixerChoice, type FixerEngine, type FixerModel, type ForkFixer } from "../electron/fork-fixers.mjs";
import { cliProgramFile } from "./cli-program.ts";
import type { InstanceConfig, ModelCatalog } from "./contracts.ts";
import { resolveClaudeConfigDir } from "./drivers/claude.ts";
import { decodeInjectId } from "./drivers/local-inject.ts";
import { claudeSubscriptionAccount } from "./engine-homes/own-claude.ts";
import { currentEngineCatalog } from "./model-manifest/manifest.ts";
import { offeredEffortLevels, type EffortLevel } from "../shared/wire.ts";

/** One live engine of the app, as the registry describes it. */
export interface FixerEngineFacts {
  instanceId: string;
  driverKind: string;
  displayName: string | undefined;
  enabled: boolean;
  models: ModelCatalog;
  capabilities?: { effortLevels?: readonly EffortLevel[] };
  snapshot: { state: "available" | "unavailable"; authenticated?: boolean; reason?: string } | undefined;
  cli: string | null;
}

export interface ForkFixerDeps {
  engines(): FixerEngineFacts[];
  configs(): Record<string, InstanceConfig>;
  /** The program's file on this Mac, or null. */
  findCli?(cli: string): string | null;
  cursorModels?(): ModelCatalog;
}

/** Names that hold a secret or a sign-in in an engine's environment. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL/i;
const KEPT_BY_APP = "Its sign-in is kept by the app, which the updater cannot use.";

/** Whether the account signs in with a key, a token or an endpoint the app keeps, which the updater never gets. */
function signInKeptByApp(engine: FixerEngine, driverKind: string, entry: InstanceConfig | undefined): boolean {
  if (entry?.access === "api" || entry?.access === "custom") return true;
  if (Object.keys(entry?.environment ?? {}).some((name) => SECRET_NAME.test(name))) return true;
  const config = (entry?.config ?? {}) as Record<string, unknown>;
  if (engine === "claude") return !claudeSubscriptionAccount(driverKind, entry);
  if (engine === "codex") return config.authMode === "chatgpt-plan" || config.endpoint !== undefined || config.managed === true;
  return false;
}

/** The folder of the account's own sign-in, by the variable its CLI reads. */
function accountHome(engine: FixerEngine, entry: InstanceConfig | undefined): Record<string, string> {
  const home: Record<string, string> = {};
  for (const name of FIXER_HOME_ENV[engine]) {
    const value = entry?.environment?.[name];
    if (value?.trim()) home[name] = value;
  }
  const configDir = (entry?.config as { configDir?: unknown } | undefined)?.configDir;
  if (engine === "claude" && typeof configDir === "string" && configDir.trim()) {
    try {
      home.CLAUDE_CONFIG_DIR = resolveClaudeConfigDir(configDir, { ...process.env, ...entry?.environment });
    } catch {}
  }
  return home;
}

/** Gemini's CLI takes no effort, and OpenCode names a model's reasoning level as its variant, which needs a model. */
function efforts(engine: FixerEngine, catalog: ModelCatalog, capabilities: FixerEngineFacts["capabilities"], model?: ModelCatalog["options"][number]): string[] {
  if (engine === "gemini") return [];
  if (engine === "opencode") return (model?.variants ?? []).map((variant) => variant.id);
  return [...offeredEffortLevels({ models: catalog, capabilities }, model?.id)];
}

/** The models the CLI itself can run: a local server's model (`ollama::…`) only reaches an engine through the app. */
const fixerModels = (engine: FixerEngine, catalog: ModelCatalog, capabilities: FixerEngineFacts["capabilities"]): FixerModel[] =>
  catalog.options.filter((option) => !decodeInjectId(option.id))
    .map((option) => ({ id: option.id, label: option.label, efforts: efforts(engine, catalog, capabilities, option) }));

function whyNot(facts: FixerEngineFacts, program: string | null, keptByApp: boolean): string | undefined {
  if (keptByApp) return KEPT_BY_APP;
  if (!program) return "Its program is not installed on this Mac.";
  if (facts.snapshot?.state === "unavailable") return facts.snapshot.reason ?? "It is not available.";
  if (facts.snapshot?.authenticated === false) return "It is not signed in.";
  return undefined;
}

export function createForkFixers(deps: ForkFixerDeps) {
  const findCli = deps.findCli ?? ((cli: string) => cliProgramFile(cli));
  const cursorModels = deps.cursorModels ?? (() => currentEngineCatalog("cursor"));

  /** Every configured engine the updater has a CLI recipe for, usable or not, with its account's folder and program. */
  function list(): Array<FixerChoice & { cli: string | null; home: Record<string, string> }> {
    const configs = deps.configs();
    const live = deps.engines().filter((facts) => facts.enabled && !configs[facts.instanceId]?.hidden && FIXER_DRIVERS[facts.driverKind]);
    const choices = live.map((facts) => {
      const engine = FIXER_DRIVERS[facts.driverKind]!;
      const entry = configs[facts.instanceId];
      const cli = findCli(facts.cli ?? FIXER_PROGRAMS[engine]);
      const reason = whyNot(facts, cli, signInKeptByApp(engine, facts.driverKind, entry));
      return {
        instanceId: facts.instanceId, engine, name: facts.displayName?.trim() || FIXER_NAMES[engine],
        ...(reason ? { reason } : {}), efforts: efforts(engine, facts.models, facts.capabilities),
        models: fixerModels(engine, facts.models, facts.capabilities), cli, home: accountHome(engine, entry),
      };
    });
    // The registry has no live Cursor engine: each saved Cursor entry is read from the config.
    for (const [instanceId, entry] of Object.entries(configs)) {
      if (FIXER_DRIVERS[entry.driver] !== "cursor" || entry.enabled === false || entry.hidden) continue;
      const saved = (entry.config as { cli?: unknown } | undefined)?.cli;
      const cli = findCli(typeof saved === "string" && saved.trim() ? saved : FIXER_PROGRAMS.cursor);
      const reason = signInKeptByApp("cursor", entry.driver, entry) ? KEPT_BY_APP : cli ? undefined : "Its program is not installed on this Mac.";
      choices.push({
        instanceId, engine: "cursor", name: entry.displayName?.trim() || FIXER_NAMES.cursor, ...(reason ? { reason } : {}),
        efforts: [], models: fixerModels("cursor", cursorModels(), undefined), cli, home: accountHome("cursor", entry),
      });
    }
    return choices;
  }

  return {
    choices(): FixerChoice[] {
      return list().map(({ cli: _cli, home: _home, ...choice }) => choice);
    },
    /** The fixer to store for the person's pick, from the app's own engine config, never the request; or why not. */
    resolve(pick: { instanceId: string; model: string | null; effort: string | null }): ForkFixer | { error: string } {
      const choice = list().find((each) => each.instanceId === pick.instanceId);
      if (!choice) return { error: "That AI is not set up in this app, or cannot fix conflicts." };
      if (choice.reason) return { error: `${choice.name} cannot fix conflicts: ${choice.reason}` };
      const model = pick.model === null ? null : choice.models.find((each) => each.id === pick.model);
      if (model === undefined) return { error: `${choice.name} does not offer that model.` };
      if (pick.effort !== null && !(model?.efforts ?? choice.efforts).includes(pick.effort)) return { error: `That model does not offer the ${pick.effort} effort.` };
      return { instanceId: choice.instanceId, engine: choice.engine, name: choice.name, cli: choice.cli, home: choice.home, model: model?.id ?? null, effort: pick.effort };
    },
    /** Every AI that can fix conflicts now, in the list's order, each on its program's default model and effort: those that
     * take over when the chosen one's usage runs out. */
    backups(): ForkFixer[] {
      return list().filter((choice) => !choice.reason)
        .map((choice) => ({ instanceId: choice.instanceId, engine: choice.engine, name: choice.name, cli: choice.cli, home: choice.home, model: null, effort: null }));
    },
  };
}

export type ForkFixers = ReturnType<typeof createForkFixers>;
