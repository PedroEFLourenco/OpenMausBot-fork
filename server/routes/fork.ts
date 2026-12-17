// GET /api/fork: the fork's network guard and updater, for Settings > Privacy and updates.
// GET /api/fork/update: the updater's status alone, for the sidebar.
// PUT /api/fork/settings, POST /api/fork/hosts, POST /api/fork/update/{check,prepare,install,rollback}: the owner's changes.
import { z } from "zod";

import { EGRESS_MODES, FORK_BUILD, effectiveEgressMode, readForkSettings, updateForkSettings, type EgressMode } from "../../electron/fork-build.mjs";
import { APPROVED_HOSTS, BLOCKED_HOSTS, HELD_HOSTS, isBlockedHost, normalizeHost, readEgressLog } from "../../electron/fork-egress-policy.mjs";
import { fixerChain, type FixerChoice, type ForkFixer } from "../../electron/fork-fixers.mjs";
import { listVersions, PREPARE_ACTION, readInstalled, readUpdateLog, readUpdateStatus, startUpdateAction, syncNightlyJob, VERSION_ID, type UpdateAction } from "../../electron/fork-update-control.mjs";
import type { ForkFixers } from "../fork-fixers.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** The updater's verb for each button. Only Prepare update, the person's order, merges and builds. */
const UPDATE_VERBS = new Map<string, UpdateAction>([["check", "check"], ["prepare", PREPARE_ACTION], ["install", "install"], ["rollback", "rollback"]]);

const HOST = /^[a-z0-9*][a-z0-9.*-]*[a-z0-9]$/;

const settingsPatch = z.object({
  egress: z.object({ mode: z.enum(EGRESS_MODES as [EgressMode, ...EgressMode[]]).optional() }).strict().optional(),
  updates: z.object({
    nightlyCheck: z.boolean().optional(),
    fixConflicts: z.boolean().optional(),
    fixer: z.object({ instanceId: z.string().min(1).max(200), model: z.string().min(1).max(200).nullable(), effort: z.string().min(1).max(40).nullable() }).strict().nullable().optional(),
    fixerCommand: z.string().max(300).nullable().optional(),
  }).strict().optional(),
}).strict();

const hostChange = z.object({ host: z.string().max(253), allow: z.boolean() }).strict();

const routinePatch = z.object({ model: z.string().min(1).max(200).nullable(), effort: z.string().min(1).max(40).optional() }).strict();

export interface ForkRouteDeps {
  dataDir: string;
  /** Only the desktop app on this computer runs the updater; a server or a Cloud never does. */
  desktop: boolean;
  owner?(auth: RequestAuth): boolean;
  /** Routine models (server/fork-handoffs.ts): every bot's, one bot's change, and whether its engine offers a choice. */
  routines?: {
    list(): Record<string, { model: string; effort?: string }>;
    set(botId: string, choice: { model: string; effort?: string } | null): void;
    offers(botId: string, model: string, effort?: string): boolean | "no-bot";
  };
  /** The AIs that can fix an update's conflicts. */
  fixers?: Pick<ForkFixers, "choices" | "resolve" | "backups">;
  /** A template's folder as the share host built it (server/share.ts files). */
  shareFiles?(id: string): { slug: string; files: Record<string, string | Uint8Array> };
}

const PICTURE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

/** Every file as text: pictures as data: URLs, the form a folder import reads them in (shared/share-folder.ts). */
export function textFiles(files: Record<string, string | Uint8Array>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([path, value]) => {
    if (typeof value === "string") return [path, value];
    const mime = PICTURE_MIME[path.split(".").pop()?.toLowerCase() ?? ""];
    return [path, mime ? `data:${mime};base64,${Buffer.from(value).toString("base64")}` : Buffer.from(value).toString("utf8")];
  }));
}

export function forkView(dataDir: string, fixers: FixerChoice[] = [], backups: ForkFixer[] = []) {
  const settings = readForkSettings(dataDir);
  const chain = (fixer: ForkFixer | null, fixerBackups: ForkFixer[]) => fixerChain({ ...settings.updates, fixConflicts: true, fixer, fixerBackups }, () => true);
  return {
    build: FORK_BUILD,
    settings,
    effectiveMode: effectiveEgressMode(settings.egress),
    approvedCount: APPROVED_HOSTS.length,
    blocklist: BLOCKED_HOSTS,
    held: HELD_HOSTS.map((entry) => ({ ...entry, unblocked: settings.egress.allowed.includes(entry.host) })),
    hosts: readEgressLog(dataDir).map((entry) => ({ ...entry, allowed: settings.egress.allowed.includes(entry.host) })),
    update: readUpdateStatus(dataDir),
    installed: readInstalled(dataDir),
    versions: listVersions(dataDir),
    log: readUpdateLog(dataDir, 8_000),
    fixers,
    /** What fixes conflicts while no AI is chosen: the custom command, or Claude Code. */
    fixerDefault: chain(null, [])[0]!.name,
    /** The fixers that take over, in order, when the chosen one's usage runs out. */
    fixerTakesOver: chain(settings.updates.fixer, backups).slice(1).map((fixer) => fixer.name),
  };
}

function isUpdatePath(path: string): boolean {
  return path === "/api/fork/update" || path.startsWith("/api/fork/update/");
}

function isRoutineOrSharePath(path: string): boolean {
  return path === "/api/fork/routines" || /^\/api\/fork\/bots\/[\w-]{1,128}\/routine$/.test(path)
    || /^\/api\/fork\/share\/[a-f0-9]{16}\/files$/.test(path);
}

/** Guard and settings are available on a server; the Mac app updater stays desktop-only. Routines stay on both. */
function forkPathAllowed(path: string, desktop: boolean): boolean {
  if (desktop) return true;
  if (isUpdatePath(path)) return false;
  return path === "/api/fork" || path === "/api/fork/settings" || path === "/api/fork/hosts" || isRoutineOrSharePath(path);
}

export function createForkRoutes(deps: ForkRouteDeps): RouteHandler {
  const owner = deps.owner ?? ownerOrAdmin;
  const view = () => forkView(deps.dataDir, deps.fixers?.choices() ?? [], deps.fixers?.backups() ?? []);
  const backups = () => (deps.fixers ? { fixerBackups: deps.fixers.backups() } : {});
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/fork" && !path.startsWith("/api/fork/")) return PASS;
    if (!forkPathAllowed(path, deps.desktop)) {
      return json(res, 404, { error: deps.desktop ? "Unknown fork route." : "The Mac app updater runs only in the desktop app. Use /api/homes/update on a server." });
    }
    if (!owner(auth)) return json(res, 403, { error: "Only the owner of this computer can see or change this." });
    if (path === "/api/fork" && method === "GET") return json(res, 200, view());
    if (path === "/api/fork/update" && method === "GET") return json(res, 200, { update: readUpdateStatus(deps.dataDir) });
    if (path === "/api/fork/settings" && method === "PUT") {
      const parsed = settingsPatch.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Send egress.mode and/or updates.nightlyCheck / updates.fixConflicts / updates.fixer / updates.fixerCommand." });
      if (parsed.data.updates?.nightlyCheck !== undefined && !deps.desktop) {
        return json(res, 400, { error: "Nightly desktop updates are only for the Mac app. Use the server update routes." });
      }
      const { fixer: pick, ...updates } = parsed.data.updates ?? {};
      let fixer: ForkFixer | null | undefined = pick === null ? null : undefined;
      if (pick) {
        const resolved = deps.fixers?.resolve(pick) ?? { error: "Conflict fixing cannot choose an AI here." };
        if ("error" in resolved) return json(res, 400, { error: resolved.error });
        fixer = resolved;
      }
      updateForkSettings({ ...parsed.data, updates: { ...updates, ...(fixer !== undefined ? { fixer } : {}), ...backups() } }, deps.dataDir);
      if (parsed.data.updates?.nightlyCheck !== undefined) await syncNightlyJob(deps.dataDir);
      return json(res, 200, view());
    }
    if (path === "/api/fork/hosts" && method === "POST") {
      const parsed = hostChange.safeParse(await readBody(req));
      const host = parsed.success ? normalizeHost(parsed.data.host) : "";
      if (!parsed.success || !HOST.test(host)) return json(res, 400, { error: "Send a host name and allow: true or false." });
      if (parsed.data.allow && isBlockedHost(host)) return json(res, 409, { error: `${host} is a tracker or a vendor service on the fork's block list; it stays blocked.` });
      const allowed = new Set(readForkSettings(deps.dataDir).egress.allowed);
      if (parsed.data.allow) allowed.add(host);
      else allowed.delete(host);
      updateForkSettings({ egress: { allowed: [...allowed] } }, deps.dataDir);
      return json(res, 200, view());
    }
    if (path === "/api/fork/routines" && method === "GET") return json(res, 200, { routines: deps.routines?.list() ?? {} });
    const routineBot = /^\/api\/fork\/bots\/([\w-]{1,128})\/routine$/.exec(path)?.[1];
    if (routineBot && method === "PUT" && deps.routines) {
      const parsed = routinePatch.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Send { model, effort? }, or { model: null } to clear it." });
      const choice = parsed.data.model === null ? null : { model: parsed.data.model, ...(parsed.data.effort ? { effort: parsed.data.effort } : {}) };
      if (choice) {
        const offered = deps.routines.offers(routineBot, choice.model, choice.effort);
        if (offered === "no-bot") return json(res, 404, { error: "That bot no longer exists." });
        if (!offered) return json(res, 400, { error: "This bot's engine does not offer that model and effort." });
      }
      deps.routines.set(routineBot, choice);
      return json(res, 200, { routines: deps.routines.list() });
    }
    const shared = /^\/api\/fork\/share\/([a-f0-9]{16})\/files$/.exec(path)?.[1];
    if (shared && method === "GET") {
      if (!deps.shareFiles) return json(res, 404, { error: "Templates are not available here." });
      try {
        const { slug, files } = deps.shareFiles(shared);
        return json(res, 200, { slug, files: textFiles(files) });
      } catch {
        return json(res, 404, { error: "This template was deleted." });
      }
    }
    const action = UPDATE_VERBS.get(/^\/api\/fork\/update\/(\w+)$/.exec(path)?.[1] ?? "");
    if (action && method === "POST") {
      if (!deps.desktop) return json(res, 404, { error: "The Mac app updater runs only in the desktop app." });
      const running = readUpdateStatus(deps.dataDir).state;
      if (running === "running" || running === "installing") return json(res, 409, { error: "An update is already running." });
      if (action === "install" && running !== "ready") return json(res, 409, { error: "No prepared update to install yet." });
      let versionId: string | undefined;
      if (action === "rollback") {
        const body = await readBody(req) as { id?: unknown } | undefined;
        versionId = typeof body?.id === "string" ? body.id : undefined;
        if (versionId !== undefined && (!VERSION_ID.test(versionId) || !listVersions(deps.dataDir).some((each) => each.id === versionId))) return json(res, 404, { error: "That version is no longer kept." });
        if (!listVersions(deps.dataDir).length) return json(res, 409, { error: "No earlier version is kept yet." });
      }
      if (action === PREPARE_ACTION) updateForkSettings({ updates: backups() }, deps.dataDir);
      const started = await startUpdateAction(deps.dataDir, action, versionId);
      return started.started ? json(res, 202, { ok: true }) : json(res, 409, { error: started.error });
    }
    return json(res, 404, { error: "Unknown fork route." });
  };
}
