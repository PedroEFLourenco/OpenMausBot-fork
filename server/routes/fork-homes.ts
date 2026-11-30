// HTTP surface for shared-server homes: groups, resources, invites, models, templates and settings files.
import { z } from "zod";

import type { ForkHomes } from "../fork-homes.ts";
import type { Home, Person } from "../fork-scopes.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const homeBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), userId: z.string().email() }).strict(),
  z.object({ kind: z.literal("group"), groupId: z.string().min(1).max(64) }).strict(),
  z.object({ kind: z.literal("server") }).strict(),
]);

const grantBody = z.object({
  groups: z.array(z.object({ groupId: z.string().min(1).max(64), role: z.enum(["contributor", "admin"]) }).strict()).max(50).optional(),
  agents: z.array(z.string().min(1).max(128)).max(200).optional(),
  templates: z.array(z.string().min(1).max(128)).max(200).optional(),
}).strict();

export interface ForkHomesRouteDeps {
  homes: ForkHomes;
  /** Session → person. Null when the session has no email (paired device without address). */
  person(auth: RequestAuth): Person | null;
  /** Server admin: the session has the admin scope on a self-hosted server. */
  serverAdmin(auth: RequestAuth): boolean;
  /** Public base for invite links, without a trailing slash. */
  publicOrigin(): string | null;
  /** Called after a redeem so the host can put the address on the sign-in list. */
  ensureMember?(email: string): void;
  /** Issues a client session for the redeemed invite. */
  issue?(input: { label: string; email: string }): { token: string };
}

function actor(deps: ForkHomesRouteDeps, auth: RequestAuth): Person | null {
  const person = deps.person(auth);
  if (!person) return null;
  return deps.serverAdmin(auth) ? { ...person, serverAdmin: true } : person;
}

/** Public: redeem an invite before the auth gate, next to `/api/auth/pair`. */
export async function redeemHomesInvite(
  deps: ForkHomesRouteDeps,
  ctx: Pick<import("./table.ts").RouteContext, "req" | "res" | "json" | "readBody">,
): Promise<void> {
  const body = await ctx.readBody(ctx.req);
  const code = typeof body?.code === "string" ? body.code : "";
  const email = typeof body?.email === "string" ? body.email : "";
  const source = String(ctx.req.headers["x-forwarded-for"] ?? ctx.req.socket.remoteAddress ?? "unknown").split(",")[0]!.trim();
  const redeemed = deps.homes.redeemInvite(code, email, source || "unknown");
  if (!redeemed.ok) {
    if (redeemed.retryAfterMs) ctx.res.setHeader("retry-after", String(Math.ceil(redeemed.retryAfterMs / 1000)));
    ctx.json(ctx.res, redeemed.status, { error: redeemed.reason });
    return;
  }
  deps.ensureMember?.(redeemed.invite.email);
  const issued = deps.issue?.({ label: redeemed.invite.label || "Invite", email: redeemed.invite.email });
  ctx.json(ctx.res, 200, {
    email: redeemed.invite.email,
    grant: redeemed.grant,
    ...(issued ? { token: issued.token } : {}),
  });
}

export function createForkHomesRoutes(deps: ForkHomesRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/homes" && !path.startsWith("/api/homes/")) return PASS;
    if (method === "POST" && path === "/api/homes/join") return PASS;

    const person = actor(deps, auth);
    if (!person) return json(res, 403, { error: "Sign in with an email to use homes." });

    if (method === "GET" && path === "/api/homes") {
      return json(res, 200, {
        enabled: deps.homes.enabled(),
        me: { userId: person.userId, serverAdmin: Boolean(person.serverAdmin), groups: person.groups },
        groups: deps.homes.listGroups().filter((group) =>
          person.serverAdmin || group.members.some((member) => member.userId === person.userId)),
        templates: deps.homes.templatesFor(person),
        models: deps.homes.listResources("model").filter((row) => {
          if (person.serverAdmin || row.home.kind === "server") return true;
          if (row.home.kind === "user") return row.home.userId === person.userId;
          if (row.home.kind !== "group") return false;
          const groupId = row.home.groupId;
          return person.groups.some((group) => group.groupId === groupId);
        }),
        agents: deps.homes.listResources("agent").filter((row) => deps.homes.seesAgent(person, row.id)),
      });
    }

    if (method === "POST" && path === "/api/homes/groups") {
      const body = z.object({ name: z.string().min(1).max(100), adminId: z.string().email().optional() }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { name, adminId? }." });
      const created = deps.homes.createGroup({ name: body.data.name, adminId: body.data.adminId ?? person.userId }, person);
      return created.ok ? json(res, 201, { group: created.group }) : json(res, 403, { error: created.reason });
    }

    const memberPath = /^\/api\/homes\/groups\/([^/]+)\/members$/.exec(path);
    if (memberPath && method === "PUT") {
      const body = z.object({ userId: z.string().email(), role: z.enum(["contributor", "admin"]) }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { userId, role }." });
      const updated = deps.homes.setMember(memberPath[1]!, body.data.userId, body.data.role, person);
      return updated.ok ? json(res, 200, { group: updated.group }) : json(res, 403, { error: updated.reason });
    }
    if (memberPath && method === "DELETE") {
      const body = z.object({ userId: z.string().email() }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { userId }." });
      const updated = deps.homes.removeMember(memberPath[1]!, body.data.userId, person);
      return updated.ok ? json(res, 200, { group: updated.group }) : json(res, 403, { error: updated.reason });
    }

    if (method === "POST" && path === "/api/homes/publish") {
      const body = z.object({ id: z.string().min(1).max(128), home: homeBody }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { id, home }." });
      const result = deps.homes.publish(body.data.id, body.data.home as Home, person);
      return result.ok ? json(res, 200, { resource: result.resource }) : json(res, 403, { error: result.reason });
    }

    if (method === "POST" && path === "/api/homes/private") {
      const body = z.object({ id: z.string().min(1).max(128) }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { id }." });
      const result = deps.homes.makePrivate(body.data.id, person);
      return result.ok ? json(res, 200, { resource: result.resource }) : json(res, 403, { error: result.reason });
    }

    if (method === "POST" && path === "/api/homes/agents") {
      const body = z.object({ id: z.string().min(1).max(128), name: z.string().max(120).optional(), home: homeBody.optional() }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { id, name?, home? }." });
      const home = (body.data.home as Home | undefined) ?? { kind: "user", userId: person.userId };
      if (home.kind !== "user" || home.userId !== person.userId) {
        if (!person.serverAdmin) return json(res, 403, { error: "A new agent starts in your own home." });
      }
      const agent = deps.homes.homeAgent(body.data.id, person.userId, home, body.data.name);
      return json(res, 201, { agent });
    }

    if (method === "POST" && path === "/api/homes/models") {
      const body = z.object({
        id: z.string().min(1).max(128).optional(),
        name: z.string().min(1).max(120),
        instanceId: z.string().min(1).max(120),
        model: z.string().min(1).max(200),
        home: homeBody,
      }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { name, instanceId, model, home }." });
      const result = deps.homes.putModel({ ...body.data, home: body.data.home as Home }, person);
      return result.ok ? json(res, 201, { model: result.resource }) : json(res, 403, { error: result.reason });
    }

    if (method === "POST" && path === "/api/homes/templates") {
      const body = z.object({
        id: z.string().min(1).max(128).optional(),
        name: z.string().min(1).max(120),
        slug: z.string().min(1).max(48),
        home: homeBody,
        offers: z.array(homeBody).max(50).optional(),
      }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { name, slug, home, offers? }." });
      const result = deps.homes.putTemplate({
        ...body.data, home: body.data.home as Home, offers: body.data.offers as Home[] | undefined,
      }, person);
      return result.ok ? json(res, 201, { template: result.resource }) : json(res, 403, { error: result.reason });
    }

    if (method === "POST" && path === "/api/homes/templates/apply") {
      const body = z.object({ templateId: z.string().min(1).max(128), botId: z.string().min(1).max(128), name: z.string().max(120).optional() }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { templateId, botId, name? }." });
      const result = deps.homes.applyTemplate(body.data.templateId, body.data.botId, person, body.data.name);
      return result.ok ? json(res, 201, { agent: result.agent, home: result.home }) : json(res, 403, { error: result.reason });
    }

    if (method === "PUT" && path === "/api/homes/settings") {
      const body = z.object({ key: z.string().min(1).max(160), body: z.record(z.string(), z.unknown()) }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { key: \"model:<id>\" | \"bot:<id>\", body }." });
      const result = deps.homes.putSettingsFile(body.data.key, body.data.body, person);
      return result.ok ? json(res, 200, { file: result.file }) : json(res, 403, { error: result.reason });
    }

    if (method === "GET" && path.startsWith("/api/homes/settings/")) {
      const key = decodeURIComponent(path.slice("/api/homes/settings/".length));
      const file = deps.homes.settingsFile(key);
      return file ? json(res, 200, { key, body: file }) : json(res, 404, { error: "No settings file there." });
    }

    if (method === "POST" && path === "/api/homes/invites") {
      const body = z.object({ email: z.string().email(), grant: grantBody, label: z.string().max(80).optional() }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { email, grant, label? }." });
      const created = deps.homes.createInvite(body.data, person);
      if (!created.ok) return json(res, 403, { error: created.reason });
      const origin = deps.publicOrigin();
      const link = origin ? `${origin}/pair?email=${encodeURIComponent(created.invite.email)}#homes-invite=${created.code}` : null;
      return json(res, 201, {
        invite: { id: created.invite.id, email: created.invite.email, grant: created.invite.grant, expiresAt: created.invite.expiresAt, label: created.invite.label },
        code: created.code,
        link,
      });
    }

    if (method === "GET" && path === "/api/homes/invites") {
      return json(res, 200, { invites: deps.homes.listInvites(person) });
    }

    if (method === "POST" && path === "/api/homes/users") {
      const body = z.object({ email: z.string().email(), grant: grantBody }).strict().safeParse(await readBody(req));
      if (!body.success) return json(res, 400, { error: "Send { email, grant }." });
      const created = deps.homes.createUser(body.data, person);
      if (!created.ok) return json(res, 403, { error: created.reason });
      deps.ensureMember?.(created.email);
      return json(res, 201, { email: created.email, grant: created.grant });
    }

    if (method === "GET" && /^\/api\/homes\/bots\/([^/]+)\/models$/.test(path)) {
      const botId = /^\/api\/homes\/bots\/([^/]+)\/models$/.exec(path)![1]!;
      if (!deps.homes.seesAgent(person, botId) && !person.serverAdmin) return json(res, 404, { error: "That bot is gone." });
      return json(res, 200, { models: deps.homes.modelsFor(deps.homes.agentHome(botId)) });
    }

    if (method === "GET" && /^\/api\/homes\/bots\/([^/]+)\/folders$/.test(path)) {
      const botId = /^\/api\/homes\/bots\/([^/]+)\/folders$/.exec(path)![1]!;
      if (!deps.homes.seesAgent(person, botId) && !person.serverAdmin) return json(res, 404, { error: "That bot is gone." });
      return json(res, 200, { home: deps.homes.agentHome(botId), downloadable: deps.homes.seesAgent(person, botId) });
    }

    return json(res, 404, { error: "Unknown homes route." });
  };
}
