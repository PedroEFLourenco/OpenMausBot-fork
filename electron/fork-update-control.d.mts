/** What scripts/fork-update.mjs last did, as written to fork-update/status.json. */
export interface ForkUpdateStatus {
  /** `available`: a check found official changes that fork/main lacks; nothing is merged or built until the person
   * prepares the update. */
  state: "idle" | "running" | "current" | "available" | "ready" | "review" | "conflict" | "failed" | "installing" | "installed";
  step?: string;
  message?: string;
  startedAt?: string;
  /** When the updater last wrote this status. */
  updatedAt?: string;
  finishedAt?: string;
  /** When a check last fetched the official source. */
  checkedAt?: string;
  /** Why the last check or a refused action did not run, or what the person still has to do; the next action clears it. */
  notice?: string;
  /** How many official commits fork/main lacks, as the last check counted them. */
  behind?: number;
  upstream?: string;
  upstreamSubject?: string;
  merged?: string;
  version?: string;
  appPath?: string;
  conflicts?: string[];
  /** While the updater is in merge conflict work: whether the chosen AI is fixing or certifying the resolution. */
  conflictPhase?: "fixing" | "reviewing";
  /** How many times this prepare has asked the chosen AI. The count only rises for the whole prepare session. */
  conflictTurn?: number;
  /** How many fix-then-review cycles have run when conflicts need more than one certification. */
  conflictRound?: number;
  /** How many files were in conflict when merge conflict work started. */
  conflictTotal?: number;
  /** Prepare or install progress from 0 to 100 while state is "running" or "installing". */
  prepareProgress?: number;
  /** While state is "installing": which action runs, so a later run can finish it if it was cut off. */
  installing?: "install" | "rollback";
  /** The saved version a rollback puts back, recorded before it starts. */
  rollback?: ForkVersion;
  /** Hosts this update started to name, now held blocked. */
  heldHosts?: string[];
  /** The name of the AI that fixed conflicts or failed checks in this update. */
  fixedBy?: string;
  /** Older updaters' form of `fixedBy`, always Claude Code. */
  fixedByClaude?: boolean;
}

export const NIGHTLY_LABEL: string;
export const NIGHTLY_HOUR: number;
export const NIGHTLY_MINUTE: number;
export const SCHEDULED_ACTION: "check";
export const PREPARE_ACTION: "prepare-update";
export const RUN_LABEL: string;
export const RUN_JOB_ENV: string;
export function needsHandOff(action: string, flags: string[], env: Record<string, string | undefined>, platform: NodeJS.Platform): boolean;
export function runJobPlist(job: { node: string; script: string; args: string[]; cwd: string; env: Record<string, string | undefined>; log: string }): string;
export type UpdateAction = "check" | "prepare-update" | "install" | "rollback";
export function nightlyPlistPath(home?: string): string;
export function updateCommand(repo: string, action: string, dataDir: string): string;
export function nightlyPlist(repo: string, dataDir: string, shellPath?: string): string;
export function syncNightlyJob(dataDir: string, options?: { home?: string; platform?: NodeJS.Platform; run?: (command: string, args: string[]) => unknown; path?: () => Promise<string | undefined> }): Promise<"unsupported" | "off" | "removed" | "on" | "installed">;
export function scriptAction(argv: string[]): { action: string; flags: string[] };
export type CheckFound =
  | { upstream: string; upstreamSubject: string; behind: number; checkedAt: string; pendingMove: boolean }
  | { failedStep: string };
export function checkOutcome(last: ForkUpdateStatus, found: CheckFound): { patch: Partial<ForkUpdateStatus>; replace: boolean };
export function computePrepareProgress(status: ForkUpdateStatus): number | undefined;
export function applyPrepareProgress(next: ForkUpdateStatus, prev?: ForkUpdateStatus): ForkUpdateStatus;
export function readUpdateStatus(dataDir: string): ForkUpdateStatus;
export function readUpdateLog(dataDir: string, maxBytes?: number): string;
/** An earlier build kept for a rollback. */
export interface ForkVersion {
  id: string;
  version: string;
  commit: string | null;
  /** How the build came: "official" for the vendor's app, else null for a fork build. */
  label: string | null;
  appName: string | null;
  savedAt: string | null;
  installedAt: string | null;
}

export interface InstalledBuild {
  version?: string;
  commit?: string | null;
  label?: string | null;
  appName?: string;
  installedAt?: string;
}

export const KEPT_VERSIONS: number;
export const VERSION_ID: RegExp;
export function listVersions(dataDir: string): ForkVersion[];
export function brokenVersions(dataDir: string): string[];
export function readInstalled(dataDir: string): InstalledBuild | null;
/** The person's shell PATH (`path`) reaches the script: an app opened from the Dock has launchd's bare one. */
export function startUpdateAction(dataDir: string, action: UpdateAction, versionId?: string, options?: { path?: () => Promise<string | undefined> }): Promise<{ started: boolean; error?: string }>;
