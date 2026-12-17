// Server-side update notices and restart window. The merge and build still run in a fork/main checkout; this module
// tells connected apps when conflict fixing starts and when the five-minute restart begins.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { writeFileAtomic } from "./atomic.ts";

export type ConflictFixer = "off" | "claude" | { readonly command: string };

export type UpdateNotice =
  | { readonly kind: "conflicts_started"; readonly at: number; readonly fixer: string }
  | { readonly kind: "restart_scheduled"; readonly at: number; readonly restartAt: number; readonly minutes: number }
  | { readonly kind: "restarting"; readonly at: number }
  | { readonly kind: "failed"; readonly at: number; readonly message: string };

export type ServerUpdateState = {
  readonly status: "idle" | "conflicts" | "building" | "ready" | "restarting" | "failed";
  readonly notice: UpdateNotice | null;
  readonly fixer: ConflictFixer;
  readonly platform: "darwin" | "linux" | "win32";
  /** Native Node server on Ubuntu, macOS and Windows (`scripts/fork/server-install.mjs`). Not Docker. The Mac .app stays on the desktop updater. */
  readonly install: "node-server";
  readonly restartAt: number | null;
  readonly lastError: string | null;
};

const RESTART_MS = 5 * 60_000;
const file = (dataDir: string) => join(dataDir, "fork-server-update.json");

type Stored = {
  status: ServerUpdateState["status"];
  notice: UpdateNotice | null;
  fixer: ConflictFixer;
  restartAt: number | null;
  lastError: string | null;
};

function read(dataDir: string): Stored {
  if (!existsSync(file(dataDir))) {
    return { status: "idle", notice: null, fixer: "off", restartAt: null, lastError: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(file(dataDir), "utf8")) as Partial<Stored>;
    return {
      status: parsed.status ?? "idle",
      notice: parsed.notice ?? null,
      fixer: parsed.fixer ?? "off",
      restartAt: parsed.restartAt ?? null,
      lastError: parsed.lastError ?? null,
    };
  } catch {
    return { status: "idle", notice: null, fixer: "off", restartAt: null, lastError: null };
  }
}

function write(dataDir: string, data: Stored): void {
  mkdirSync(dirname(file(dataDir)), { recursive: true, mode: 0o700 });
  writeFileAtomic(file(dataDir), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function platformOf(value = process.platform): "darwin" | "linux" | "win32" {
  if (value === "darwin" || value === "win32") return value;
  return "linux";
}

function fixerLabel(fixer: ConflictFixer): string {
  if (fixer === "off") return "off";
  if (fixer === "claude") return "claude";
  return fixer.command;
}

/** Install target for a prepared server build. The Mac app path stays on the desktop updater. */
export function serverInstallKind(platform: "darwin" | "linux" | "win32" = platformOf()): "node-server" {
  void platform;
  return "node-server";
}

export function createForkServerUpdate(dataDir: string, now: () => number = Date.now, platform = platformOf()) {
  const emit: Array<(notice: UpdateNotice) => void> = [];

  function state(): ServerUpdateState {
    const stored = read(dataDir);
    return {
      status: stored.status,
      notice: stored.notice,
      fixer: stored.fixer,
      platform,
      install: serverInstallKind(platform),
      restartAt: stored.restartAt,
      lastError: stored.lastError,
    };
  }

  function set(patch: Partial<Stored>, notice?: UpdateNotice): ServerUpdateState {
    const next = { ...read(dataDir), ...patch, ...(notice ? { notice } : {}) };
    write(dataDir, next);
    if (notice) for (const listener of emit) listener(notice);
    return state();
  }

  return {
    state,
    onNotice(listener: (notice: UpdateNotice) => void): () => void {
      emit.push(listener);
      return () => {
        const index = emit.indexOf(listener);
        if (index >= 0) emit.splice(index, 1);
      };
    },

    setFixer(fixer: ConflictFixer): ServerUpdateState {
      return set({ fixer });
    },

    /** Conflict fixing has started. Connected apps hear this; nothing restarts. */
    conflictsStarted(): ServerUpdateState {
      const stored = read(dataDir);
      const notice: UpdateNotice = { kind: "conflicts_started", at: now(), fixer: fixerLabel(stored.fixer) };
      return set({ status: "conflicts", lastError: null }, notice);
    },

    /** Fix and build both succeeded. Schedules the five-minute restart. A failed build must call `failed` instead. */
    scheduleRestart(minutes = 5): ServerUpdateState {
      const restartAt = now() + Math.max(1, minutes) * 60_000;
      const notice: UpdateNotice = { kind: "restart_scheduled", at: now(), restartAt, minutes: Math.max(1, minutes) };
      return set({ status: "ready", restartAt, lastError: null }, notice);
    },

    /** When the window ends: tell clients, then the caller restarts the process. */
    beginRestart(): ServerUpdateState {
      const notice: UpdateNotice = { kind: "restarting", at: now() };
      return set({ status: "restarting", restartAt: null }, notice);
    },

    /** A failed fix or build leaves the running server alone. */
    failed(message: string): ServerUpdateState {
      const notice: UpdateNotice = { kind: "failed", at: now(), message };
      return set({ status: "failed", restartAt: null, lastError: message }, notice);
    },

    building(): ServerUpdateState {
      return set({ status: "building", lastError: null });
    },

    /** True when a scheduled restart is due. */
    restartDue(): boolean {
      const stored = read(dataDir);
      return stored.status === "ready" && stored.restartAt !== null && stored.restartAt <= now();
    },

    restartMs: RESTART_MS,
    platform,
    installKind: serverInstallKind(platform),
  };
}

export type ForkServerUpdate = ReturnType<typeof createForkServerUpdate>;

/** Resolves the conflict-fixer setting into a shell invocation, or null when fixing is off. */
export function conflictFixCommand(fixer: ConflictFixer): { command: string; args: string[] } | null {
  if (fixer === "off") return null;
  if (fixer === "claude") return { command: "claude", args: ["-p"] };
  const parts = fixer.command.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return { command: parts[0]!, args: parts.slice(1) };
}
