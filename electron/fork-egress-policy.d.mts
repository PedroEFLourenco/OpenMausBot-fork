import type { EgressMode } from "./fork-build.mjs";

export interface EgressDecision {
  allow: boolean;
  reason: "off" | "local" | "blocklist" | "held" | "approved" | "unknown";
  host: string;
}

export interface EgressLogEntry {
  host: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
  blocked: boolean;
  /** On the fork's block list: a person's approval does not lift it. */
  blocklisted: boolean;
  /** Held by the updater: blocked until the person unblocks it. */
  held: boolean;
  sources: string[];
}

export interface EgressPolicy {
  allows(target: string): boolean;
  check(target: string): EgressDecision;
  mode(): Exclude<EgressMode, "auto">;
}

export const BLOCKED_HOSTS: readonly string[];
export const APPROVED_HOSTS: readonly string[];
export interface HeldHost {
  host: string;
  /** When the updater held it (ISO date). */
  heldAt: string;
  /** The official commit that first named it. */
  upstream: string;
}
export const HELD_HOSTS: readonly HeldHost[];
export const HELD_HOST_NAMES: readonly string[];
export function isBlockedHost(host: string): boolean;
export function normalizeHost(host: string): string;
export function isLocalHost(host: string): boolean;
export function hostsInDataFiles(dataDir: string): Set<string>;
export function decideHost(host: string, state: { mode: Exclude<EgressMode, "auto">; approved: Iterable<string>; derived: Iterable<string>; held?: Iterable<string> }): EgressDecision;
export function createEgressPolicy(options: { dataDir: string; source: string; now?: () => number }): EgressPolicy;
export function readEgressLog(dataDir: string): EgressLogEntry[];
