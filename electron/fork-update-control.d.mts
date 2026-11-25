/** What scripts/fork-update.mjs last did, as written to fork-update/status.json. */
export interface ForkUpdateStatus {
  state: "idle" | "running" | "current" | "ready" | "review" | "conflict" | "failed" | "installing" | "installed";
  step?: string;
  message?: string;
  startedAt?: string;
  finishedAt?: string;
  upstream?: string;
  upstreamSubject?: string;
  merged?: string;
  version?: string;
  appPath?: string;
  conflicts?: string[];
  newHosts?: string[];
  fixedByClaude?: boolean;
}

export const NIGHTLY_LABEL: string;
export const NIGHTLY_HOUR: number;
export const NIGHTLY_MINUTE: number;
export function nightlyPlistPath(home?: string): string;
export function updateCommand(repo: string, action: string, dataDir: string): string;
export function nightlyPlist(repo: string, dataDir: string): string;
export function syncNightlyJob(dataDir: string, options?: { home?: string; platform?: NodeJS.Platform; run?: (command: string, args: string[], options: object) => unknown }): "unsupported" | "off" | "removed" | "on" | "installed";
export function readUpdateStatus(dataDir: string): ForkUpdateStatus;
export function readUpdateLog(dataDir: string, maxBytes?: number): string;
export function startUpdateAction(dataDir: string, action: "prepare" | "install" | "rollback"): { started: boolean; error?: string };
