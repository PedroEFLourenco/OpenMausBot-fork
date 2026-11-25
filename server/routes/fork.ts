// GET /api/fork: the fork's network guard and updater, for Settings > Privacy and updates.
// PUT /api/fork/settings, POST /api/fork/hosts, POST /api/fork/update/{prepare,install,rollback}: the owner's changes.
import { z } from "zod";

import { EGRESS_MODES, FORK_BUILD, effectiveEgressMode, readForkSettings, updateForkSettings, type EgressMode } from "../../electron/fork-build.mjs";
import { APPROVED_HOSTS, BLOCKED_HOSTS, isBlockedHost, normalizeHost, readEgressLog } from "../../electron/fork-egress-policy.mjs";
import { readUpdateLog, readUpdateStatus, startUpdateAction, syncNightlyJob } from "../../electron/fork-update-control.mjs";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const HOST = /^[a-z0-9*][a-z0-9.*-]*[a-z0-9]$/;

const settingsPatch = z.object({
  egress: z.object({ mode: z.enum(EGRESS_MODES as [EgressMode, ...EgressMode[]]).optional() }).strict().optional(),
  updates: z.object({ nightly: z.boolean().optional(), fixConflicts: z.boolean().optional() }).strict().optional(),
}).strict();

const hostChange = z.object({ host: z.string().max(253), allow: z.boolean() }).strict();

export interface ForkRouteDeps {
  dataDir: string;
  /** Only the desktop app on this computer runs the updater; a server or a Cloud never does. */
  desktop: boolean;
  owner?(auth: RequestAuth): boolean;
}

export function forkView(dataDir: string) {
  const settings = readForkSettings(dataDir);
  return {
    build: FORK_BUILD,
    settings,
    effectiveMode: effectiveEgressMode(settings.egress),
    approvedCount: APPROVED_HOSTS.length,
    blocklist: BLOCKED_HOSTS,
    hosts: readEgressLog(dataDir).map((entry) => ({ ...entry, allowed: settings.egress.allowed.includes(entry.host) })),
    update: readUpdateStatus(dataDir),
    log: readUpdateLog(dataDir, 8_000),
  };
}

export function createForkRoutes(deps: ForkRouteDeps): RouteHandler {
  const owner = deps.owner ?? ownerOrAdmin;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/fork" && !path.startsWith("/api/fork/")) return PASS;
    if (!deps.desktop) return json(res, 404, { error: "Only the desktop app has the fork's guard and updater." });
    if (!owner(auth)) return json(res, 403, { error: "Only the owner of this computer can see or change this." });
    if (path === "/api/fork" && method === "GET") return json(res, 200, forkView(deps.dataDir));
    if (path === "/api/fork/settings" && method === "PUT") {
      const parsed = settingsPatch.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Send egress.mode and/or updates.nightly / updates.fixConflicts." });
      updateForkSettings(parsed.data, deps.dataDir);
      if (parsed.data.updates?.nightly !== undefined) syncNightlyJob(deps.dataDir);
      return json(res, 200, forkView(deps.dataDir));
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
      return json(res, 200, forkView(deps.dataDir));
    }
    const action = /^\/api\/fork\/update\/(prepare|install|rollback)$/.exec(path)?.[1] as "prepare" | "install" | "rollback" | undefined;
    if (action && method === "POST") {
      const running = readUpdateStatus(deps.dataDir).state;
      if (running === "running" || running === "installing") return json(res, 409, { error: "An update is already running." });
      if (action === "install" && running !== "ready") return json(res, 409, { error: "No prepared update to install yet." });
      const started = startUpdateAction(deps.dataDir, action);
      return started.started ? json(res, 202, { ok: true }) : json(res, 409, { error: started.error });
    }
    return json(res, 404, { error: "Unknown fork route." });
  };
}
