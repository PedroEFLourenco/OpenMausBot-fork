// Server update notices and fixer settings for a shared server.
import { z } from "zod";

import type { ConflictFixer, ForkServerUpdate } from "../fork-server-update.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ForkServerUpdateRouteDeps {
  updates: ForkServerUpdate;
  serverAdmin(auth: RequestAuth): boolean;
  /** Desktop app keeps the Mac .app updater; a server also answers these routes. */
  desktop: boolean;
}

const fixerBody = z.union([
  z.literal("off"),
  z.literal("claude"),
  z.object({ command: z.string().min(1).max(300) }).strict(),
]);

export function createForkServerUpdateRoutes(deps: ForkServerUpdateRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/homes/update" && !path.startsWith("/api/homes/update/")) return PASS;
    if (!deps.serverAdmin(auth)) return json(res, 403, { error: "Only a server admin can manage updates." });

    if (method === "GET" && path === "/api/homes/update") {
      return json(res, 200, deps.updates.state());
    }

    if (method === "PUT" && path === "/api/homes/update/fixer") {
      const parsed = fixerBody.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "Send \"off\", \"claude\", or { command }." });
      const fixer = parsed.data as ConflictFixer;
      return json(res, 200, deps.updates.setFixer(fixer));
    }

    if (method === "POST" && path === "/api/homes/update/conflicts-started") {
      return json(res, 200, deps.updates.conflictsStarted());
    }

    if (method === "POST" && path === "/api/homes/update/schedule-restart") {
      const body = z.object({ minutes: z.number().int().min(1).max(60).optional() }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { minutes? }." });
      return json(res, 200, deps.updates.scheduleRestart(body.data.minutes ?? 5));
    }

    if (method === "POST" && path === "/api/homes/update/begin-restart") {
      return json(res, 200, deps.updates.beginRestart());
    }

    if (method === "POST" && path === "/api/homes/update/failed") {
      const body = z.object({ message: z.string().min(1).max(500) }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { message }." });
      return json(res, 200, deps.updates.failed(body.data.message));
    }

    return json(res, 404, { error: "Unknown update route." });
  };
}
