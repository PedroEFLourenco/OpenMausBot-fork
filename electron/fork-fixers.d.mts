export type FixerEngine = "claude" | "codex" | "gemini" | "grok" | "cursor" | "opencode";

/** The AI that fixes an update's conflicts and failed checks, as fork.json stores it. `instanceId`: the app's engine it
 * was chosen from (null for the default). `cli`: its program, resolved by the server. `home`: the folder of the
 * account's own sign-in, by environment variable. `model` and `effort`: null for the CLI's default. */
export interface ForkFixer {
  instanceId: string | null;
  engine: FixerEngine;
  name: string;
  cli: string | null;
  home: Record<string, string>;
  model: string | null;
  effort: string | null;
}

/** The `fixerCommand` from fork.json as a fixer: `cli` is its first word, `args` the rest. */
export interface CommandFixer extends Omit<ForkFixer, "engine" | "cli"> {
  engine: "command";
  cli: string;
  args: string[];
}

/** Any fixer the updater can run. */
export type RunnableFixer = ForkFixer | CommandFixer;

export interface FixerModel {
  id: string;
  label: string;
  efforts: string[];
}

/** One engine in Settings' conflict-fixing list, as GET /api/fork sends it. `reason`: why it cannot fix conflicts now;
 * absent when it can. `efforts`: those its CLI's default model takes. */
export interface FixerChoice {
  instanceId: string;
  engine: FixerEngine;
  name: string;
  reason?: string;
  efforts: string[];
  models: FixerModel[];
}

export const FIXER_ENGINES: readonly FixerEngine[];
export const FIXER_NAMES: Record<FixerEngine, string>;
export const FIXER_PROGRAMS: Record<FixerEngine, string>;
export const FIXER_DRIVERS: Readonly<Record<string, FixerEngine>>;
export const FIXER_HOME_ENV: Record<FixerEngine, readonly string[]>;
export const DEFAULT_FIXER: ForkFixer;
export function normalizeFixer(raw: unknown): ForkFixer | null;
export function normalizeFixers(raw: unknown): ForkFixer[];
/** One headless run of a fixer's CLI. */
export interface FixerRun {
  code: number;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
}
export const FAILURE_TAIL: number;
export function usageExhausted(run: FixerRun): boolean;
export function fixerLabel(fixer: RunnableFixer): string;
export function fixerRunFailure(run: FixerRun): string;
export function fixerOutputTail(run?: FixerRun, max?: number): string;
export function commandFixer(command: string | null | undefined): CommandFixer | null;
export function fixerChain(
  updates: { fixConflicts: boolean; fixer: ForkFixer | null; fixerCommand?: string | null; fixerBackups?: ForkFixer[] },
  found: (fixer: RunnableFixer) => boolean,
): RunnableFixer[];
export function askInTurn<Run extends FixerRun>(chain: RunnableFixer[], ask: (fixer: RunnableFixer) => Run, hooks?: { log?: (line: string) => void; restart?: () => void }): { fixer: RunnableFixer; run: Run; usageExhausted?: true } | null;
export function fixerCommand(fixer: RunnableFixer, prompt: string, cwd: string): { program: string; args: string[]; env: Record<string, string> };
