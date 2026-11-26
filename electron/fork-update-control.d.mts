/** What scripts/fork-update.mjs last did, as written to fork-update/status.json. */
export interface ForkUpdateStatus {
  state: "idle" | "running" | "current" | "ready" | "review" | "conflict" | "failed" | "installing" | "installed";
  step?: string;
  message?: string;
  startedAt?: string;
  /** When the updater last wrote this status. */
  updatedAt?: string;
  finishedAt?: string;
  upstream?: string;
  upstreamSubject?: string;
  merged?: string;
  version?: string;
  appPath?: string;
  conflicts?: string[];
  /** Hosts this update started to name, now held blocked. */
  heldHosts?: string[];
  fixedByClaude?: boolean;
}

export const NIGHTLY_LABEL: string;
export const NIGHTLY_HOUR: number;
export const NIGHTLY_MINUTE: number;
export function nightlyPlistPath(home?: string): string;
export function updateCommand(repo: string, action: string, dataDir: string): string;
export function nightlyPlist(repo: string, dataDir: string, shellPath?: string): string;
export function syncNightlyJob(dataDir: string, options?: { home?: string; platform?: NodeJS.Platform; run?: (command: string, args: string[]) => unknown; path?: () => Promise<string | undefined> }): Promise<"unsupported" | "off" | "removed" | "on" | "installed">;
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
export function readInstalled(dataDir: string): InstalledBuild | null;
/** The person's shell PATH (`path`) reaches the script: an app opened from the Dock has launchd's bare one. */
export function startUpdateAction(dataDir: string, action: "prepare" | "install" | "rollback", versionId?: string, options?: { path?: () => Promise<string | undefined> }): Promise<{ started: boolean; error?: string }>;
