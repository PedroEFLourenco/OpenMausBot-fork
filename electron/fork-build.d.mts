import type { ForkFixer } from "./fork-fixers.mjs";

/** `off`: no checks. `log`: unknown hosts are recorded, never blocked. `auto`: log until `blockFrom`, then block.
 * `block`: unknown hosts are blocked. Hosts on the fork's block list are blocked in every mode except `off`. */
export type EgressMode = "off" | "log" | "auto" | "block";

export interface ForkSettings {
  version: 1;
  egress: { mode: EgressMode; blockFrom: string | null; allowed: string[] };
  /** `nightlyCheck`: the 03:30 job looks for an official update; it never prepares one. A fork.json written before it
   * has `nightly`, read as this switch. `fixer`: the AI that fixes conflicts while `fixConflicts` is on. `fixerCommand`:
   * a command, at most 300 characters, run with the task as its last argument; it goes after `fixer`, and in place of
   * Claude Code when `fixer` is null. With neither, Claude Code on the PATH fixes conflicts. `fixerBackups`: the AIs
   * that take over, in order, when the others' usage runs out; the server writes them. `repo`: the fork's source
   * checkout, which scripts/fork-update.mjs builds from. */
  updates: { nightlyCheck: boolean; fixConflicts: boolean; fixer: ForkFixer | null; fixerCommand: string | null; fixerBackups: ForkFixer[]; repo: string | null };
}

export interface ForkSettingsPatch {
  egress?: Partial<ForkSettings["egress"]>;
  updates?: Partial<ForkSettings["updates"]>;
}

export interface ForkPaths {
  settings: string;
  egressLog: string;
  updates: string;
  status: string;
  log: string;
  lock: string;
  work: string;
  ready: string;
  previous: string;
  versions: string;
  installed: string;
}

export const FORK_BUILD: boolean;
export const APP_DISPLAY_NAME: string;
export const UPSTREAM_URL: string;
export const FORK_BRANCH: string;
export const EGRESS_MODES: readonly EgressMode[];
export const LOG_DAYS_BEFORE_BLOCK: number;
export function defaultDataDir(env?: NodeJS.ProcessEnv): string;
export function forkPaths(dataDir?: string): ForkPaths;
export function defaultForkSettings(): ForkSettings;
export function normalizeForkSettings(raw: unknown): ForkSettings;
export function readForkSettings(dataDir?: string): ForkSettings;
export function writeForkSettings(settings: ForkSettings, dataDir?: string): ForkSettings;
export function updateForkSettings(patch: ForkSettingsPatch, dataDir?: string): ForkSettings;
export function startLoggingPeriod(dataDir?: string, now?: number): ForkSettings;
export function effectiveEgressMode(egress: ForkSettings["egress"], now?: number): Exclude<EgressMode, "auto">;
