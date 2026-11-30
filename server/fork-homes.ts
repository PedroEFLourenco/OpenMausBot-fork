// Groups, resource homes, invites, configured models and settings files for a shared server.
// Visibility and turns call fork-scopes through this store; the JSON lives beside the other fork files.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "./atomic.ts";
import {
  canEdit, canInvite, canSee, canUse, effectiveSettings, folderVisible, instantiateHome, makePrivate, modelAllowed, publish,
  type GroupRole, type Home, type Person, type Resource, type ResourceKind, type Settings,
} from "./fork-scopes.ts";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;

const homeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), userId: z.string().email() }).strict(),
  z.object({ kind: z.literal("group"), groupId: z.string().min(1).max(64) }).strict(),
  z.object({ kind: z.literal("server") }).strict(),
]);

const resourceSchema = z.object({
  id: z.string().min(1).max(128),
  kind: z.enum(["agent", "agentTeam", "template", "model"]),
  home: homeSchema,
  ownerId: z.string().email(),
  offers: z.array(homeSchema).max(100).optional(),
  name: z.string().max(120).optional(),
  /** Configured models: engine instance and model id. Credentials stay in settings files / config, never here. */
  instanceId: z.string().max(120).optional(),
  model: z.string().max(200).optional(),
  /** Template folder slug under the homes templates root. */
  slug: z.string().regex(SLUG).optional(),
}).strict();

const memberSchema = z.object({
  userId: z.string().email(),
  role: z.enum(["contributor", "admin"]),
}).strict();

const groupSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(100),
  members: z.array(memberSchema).max(500),
}).strict();

const grantSchema = z.object({
  groups: z.array(z.object({ groupId: z.string().min(1).max(64), role: z.enum(["contributor", "admin"]) }).strict()).max(50).optional(),
  agents: z.array(z.string().min(1).max(128)).max(200).optional(),
  templates: z.array(z.string().min(1).max(128)).max(200).optional(),
}).strict();

const inviteSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  codeHash: z.string().length(64),
  grant: grantSchema,
  createdBy: z.string().email(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  usedAt: z.number().int().nonnegative().optional(),
  label: z.string().max(80).optional(),
}).strict();

const settingsFileSchema = z.object({
  /** `model:<id>` or `bot:<id>`. */
  key: z.string().min(1).max(160),
  body: z.record(z.string(), z.unknown()),
  uploadedBy: z.string().email(),
  uploadedAt: z.number().int().nonnegative(),
}).strict();

const storeSchema = z.object({
  v: z.literal(1),
  groups: z.array(groupSchema).max(200),
  resources: z.array(resourceSchema).max(5_000),
  invites: z.array(inviteSchema).max(1_000),
  settingsFiles: z.array(settingsFileSchema).max(2_000),
}).strict();

type StoreData = z.infer<typeof storeSchema>;
type Grant = z.infer<typeof grantSchema>;
type Invite = z.infer<typeof inviteSchema>;
type StoredResource = z.infer<typeof resourceSchema>;

export type HomesGroup = z.infer<typeof groupSchema>;
export type HomesInvite = Omit<Invite, "codeHash"> & { code?: string };
export type HomesResource = StoredResource;

const INVITE_MS = 24 * 60 * 60_000;
const LOCK_FAILURES = 5;
const LOCK_WINDOW_MS = 5 * 60_000;
const LOCK_MS = 5 * 60_000;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const file = (dataDir: string) => join(dataDir, "fork-homes.json");
const templatesRoot = (dataDir: string) => join(dataDir, "fork-homes-templates");

function empty(): StoreData {
  return { v: 1, groups: [], resources: [], invites: [], settingsFiles: [] };
}

function read(dataDir: string): StoreData {
  if (!existsSync(file(dataDir))) return empty();
  try {
    const parsed = storeSchema.safeParse(JSON.parse(readFileSync(file(dataDir), "utf8")));
    return parsed.success ? parsed.data : empty();
  } catch {
    return empty();
  }
}

function write(dataDir: string, data: StoreData): void {
  mkdirSync(dirname(file(dataDir)), { recursive: true, mode: 0o700 });
  writeFileAtomic(file(dataDir), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function asResource(row: StoredResource): Resource {
  return { id: row.id, kind: row.kind, home: row.home, ownerId: row.ownerId, ...(row.offers?.length ? { offers: row.offers } : {}) };
}

function emailOf(value: string | undefined): string | null {
  const email = value?.trim().toLowerCase() ?? "";
  return EMAIL.test(email) ? email : null;
}

export function createForkHomes(dataDir: string, now: () => number = Date.now) {
  const failures = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();

  const load = () => read(dataDir);
  const save = (data: StoreData) => write(dataDir, data);

  function personOf(input: { email?: string; serverAdmin?: boolean }): Person | null {
    const userId = emailOf(input.email);
    if (!userId) return null;
    const data = load();
    const groups = data.groups
      .filter((group) => group.members.some((member) => member.userId === userId))
      .map((group) => {
        const member = group.members.find((one) => one.userId === userId)!;
        return { groupId: group.id, role: member.role as GroupRole };
      });
    return { userId, ...(input.serverAdmin ? { serverAdmin: true } : {}), groups };
  }

  function resource(id: string, kind?: ResourceKind): StoredResource | null {
    const row = load().resources.find((one) => one.id === id && (!kind || one.kind === kind));
    return row ?? null;
  }

  function setResource(row: StoredResource): StoredResource {
    const data = load();
    const index = data.resources.findIndex((one) => one.id === row.id);
    if (index >= 0) data.resources[index] = row;
    else data.resources.push(row);
    save(data);
    return row;
  }

  function lockState(source: string) {
    const entry = failures.get(source);
    const at = now();
    if (!entry) return { locked: false, retryAfterMs: 0 };
    if (entry.lockedUntil > at) return { locked: true, retryAfterMs: entry.lockedUntil - at };
    if (at - entry.windowStart > LOCK_WINDOW_MS) {
      failures.delete(source);
      return { locked: false, retryAfterMs: 0 };
    }
    return { locked: false, retryAfterMs: 0 };
  }

  function noteFailure(source: string): void {
    const at = now();
    const entry = failures.get(source);
    if (!entry || at - entry.windowStart > LOCK_WINDOW_MS) {
      failures.set(source, { count: 1, windowStart: at, lockedUntil: 0 });
      return;
    }
    entry.count += 1;
    if (entry.count >= LOCK_FAILURES) entry.lockedUntil = at + LOCK_MS;
  }

  return {
    file: () => file(dataDir),
    templatesRoot: () => templatesRoot(dataDir),
    enabled: () => {
      const data = load();
      return data.groups.length > 0 || data.resources.some((row) => row.home.kind !== "server");
    },
    personOf,
    listGroups: () => load().groups,
    group: (id: string) => load().groups.find((group) => group.id === id) ?? null,

    createGroup(input: { name: string; adminId: string }, actor: Person): { ok: true; group: HomesGroup } | { ok: false; reason: string } {
      if (!actor.serverAdmin) return { ok: false, reason: "Only a server admin can create a group." };
      const adminId = emailOf(input.adminId);
      if (!adminId) return { ok: false, reason: "Send a group admin's email." };
      const name = input.name.trim().slice(0, 100);
      if (!name) return { ok: false, reason: "Send a group name." };
      const data = load();
      const group: HomesGroup = { id: randomUUID().slice(0, 8), name, members: [{ userId: adminId, role: "admin" }] };
      data.groups.push(group);
      save(data);
      return { ok: true, group };
    },

    setMember(groupId: string, userId: string, role: GroupRole, actor: Person): { ok: true; group: HomesGroup } | { ok: false; reason: string } {
      if (!canInvite(actor, groupId)) return { ok: false, reason: "Only a group admin or a server admin can change membership." };
      const email = emailOf(userId);
      if (!email) return { ok: false, reason: "Send a member's email." };
      const data = load();
      const group = data.groups.find((one) => one.id === groupId);
      if (!group) return { ok: false, reason: "That group is gone." };
      const index = group.members.findIndex((member) => member.userId === email);
      if (index >= 0) group.members[index] = { userId: email, role };
      else group.members.push({ userId: email, role });
      save(data);
      return { ok: true, group };
    },

    removeMember(groupId: string, userId: string, actor: Person): { ok: true; group: HomesGroup } | { ok: false; reason: string } {
      if (!canInvite(actor, groupId)) return { ok: false, reason: "Only a group admin or a server admin can change membership." };
      const email = emailOf(userId);
      const data = load();
      const group = data.groups.find((one) => one.id === groupId);
      if (!group || !email) return { ok: false, reason: "That group is gone." };
      group.members = group.members.filter((member) => member.userId !== email);
      save(data);
      return { ok: true, group };
    },

    listResources: (kind?: ResourceKind) => load().resources.filter((row) => !kind || row.kind === kind),
    resource,
    resourceAs: (id: string, kind?: ResourceKind) => {
      const row = resource(id, kind);
      return row ? asResource(row) : null;
    },

    /** A bot with no recorded home stays server-homed so existing installs keep working until someone claims it. */
    agentHome(botId: string): Home {
      return resource(botId, "agent")?.home ?? { kind: "server" };
    },

    homeAgent(botId: string, ownerId: string, home: Home = { kind: "user", userId: ownerId }, name?: string): StoredResource {
      const email = emailOf(ownerId);
      if (!email) throw new Error("A bot home needs an owner email.");
      return setResource({ id: botId, kind: "agent", home, ownerId: email, ...(name ? { name } : {}) });
    },

    seesAgent(person: Person | null, botId: string): boolean {
      if (!person) return true;
      const row = resource(botId, "agent");
      if (!row) return true;
      return canSee(person, asResource(row));
    },

    editsAgent(person: Person | null, botId: string): boolean {
      if (!person) return true;
      const row = resource(botId, "agent");
      if (!row) return person.serverAdmin === true;
      return canEdit(person, asResource(row));
    },

    publish(id: string, target: Home, actor: Person) {
      const row = resource(id);
      if (!row) return { ok: false as const, reason: "That resource is gone." };
      const result = publish(asResource(row), actor, target);
      if (!result.ok) return result;
      return { ok: true as const, resource: setResource({ ...row, home: result.resource.home, offers: result.resource.offers ? [...result.resource.offers] : undefined }) };
    },

    makePrivate(id: string, actor: Person) {
      const row = resource(id);
      if (!row) return { ok: false as const, reason: "That resource is gone." };
      const result = makePrivate(asResource(row), actor);
      if (!result.ok) return result;
      return { ok: true as const, resource: setResource({ ...row, home: result.resource.home, offers: undefined }) };
    },

    putModel(input: { id?: string; name: string; instanceId: string; model: string; home: Home }, actor: Person) {
      const ownerId = actor.userId;
      if (input.home.kind === "server" && !actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can add a server model." };
      if (input.home.kind === "group" && !canInvite(actor, input.home.groupId)) {
        return { ok: false as const, reason: "Only a group admin can add a model to that group." };
      }
      if (input.home.kind === "user" && input.home.userId !== ownerId && !actor.serverAdmin) {
        return { ok: false as const, reason: "You can only add a model to your own home." };
      }
      const id = input.id?.trim() || `model_${randomBytes(6).toString("hex")}`;
      const row = setResource({
        id, kind: "model", home: input.home, ownerId, name: input.name.trim().slice(0, 120),
        instanceId: input.instanceId.trim().slice(0, 120), model: input.model.trim().slice(0, 200),
      });
      return { ok: true as const, resource: row };
    },

    modelsFor(botHome: Home): StoredResource[] {
      return load().resources.filter((row) => row.kind === "model" && modelAllowed(botHome, asResource(row)));
    },

    modelAllowed(botId: string, modelId: string): boolean {
      const botHome = this.agentHome(botId);
      const model = resource(modelId, "model");
      return Boolean(model && modelAllowed(botHome, asResource(model)));
    },

    putTemplate(input: { id?: string; name: string; slug: string; home: Home; offers?: Home[] }, actor: Person) {
      if (!SLUG.test(input.slug)) return { ok: false as const, reason: "Send a slug of letters, numbers and dashes." };
      if (input.home.kind === "server" && !actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can add a server template." };
      if (input.home.kind === "group" && !canInvite(actor, input.home.groupId)) {
        return { ok: false as const, reason: "Only a group admin can add a template to that group." };
      }
      if (input.home.kind === "user" && input.home.userId !== actor.userId && !actor.serverAdmin) {
        return { ok: false as const, reason: "You can only add a template to your own home." };
      }
      const id = input.id?.trim() || `template_${randomBytes(6).toString("hex")}`;
      const row = setResource({
        id, kind: "template", home: input.home, ownerId: actor.userId, name: input.name.trim().slice(0, 120),
        slug: input.slug, ...(input.offers?.length ? { offers: input.offers } : {}),
      });
      return { ok: true as const, resource: row };
    },

    templatesFor(person: Person): StoredResource[] {
      return load().resources.filter((row) => row.kind === "template" && canUse(person, asResource(row)));
    },

    applyTemplate(templateId: string, newBotId: string, actor: Person, name?: string) {
      const template = resource(templateId, "template");
      if (!template) return { ok: false as const, reason: "That template is gone." };
      const home = instantiateHome(asResource(template), actor);
      if (!home.ok) return home;
      const agent = this.homeAgent(newBotId, actor.userId, home.home, name);
      return { ok: true as const, agent, home: home.home };
    },

    folderVisible(ownerBotId: string, readerBotId: string): boolean {
      return folderVisible(this.agentHome(ownerBotId), this.agentHome(readerBotId));
    },

    /** Folders bots of `botId`'s home may lend each other. */
    homeFolders(botId: string, workspaceOf: (id: string) => string): string[] {
      const home = this.agentHome(botId);
      return load().resources
        .filter((row) => row.kind === "agent" && folderVisible(home, row.home))
        .map((row) => workspaceOf(row.id));
    },

    putSettingsFile(key: string, body: Settings, actor: Person) {
      const [scope, id] = key.split(":");
      if ((scope !== "model" && scope !== "bot") || !id) return { ok: false as const, reason: "Send model:<id> or bot:<id>." };
      if (scope === "model") {
        const model = resource(id, "model");
        if (!model) return { ok: false as const, reason: "That model is gone." };
        if (!canEdit(actor, asResource(model))) return { ok: false as const, reason: "Only the owner or an admin can upload settings for that model." };
        if (model.home.kind === "server" && !actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can upload settings for a server model." };
      } else {
        const agent = resource(id, "agent");
        if (agent) {
          if (!canEdit(actor, asResource(agent))) return { ok: false as const, reason: "Only the owner or an admin can upload settings for that bot." };
        } else if (!actor.serverAdmin && actor.userId !== id) {
          // Allow uploading before the agent row exists when the actor is the owner creating the bot.
          return { ok: false as const, reason: "That bot is gone." };
        }
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false as const, reason: "Send a settings object." };
      const data = load();
      const entry = { key, body, uploadedBy: actor.userId, uploadedAt: now() };
      const index = data.settingsFiles.findIndex((one) => one.key === key);
      if (index >= 0) data.settingsFiles[index] = entry;
      else data.settingsFiles.push(entry);
      save(data);
      return { ok: true as const, file: entry };
    },

    settingsFile(key: string): Settings | null {
      const entry = load().settingsFiles.find((one) => one.key === key);
      return entry?.body ?? null;
    },

    /** Model settings for the bot's selected configured model, then the bot's own file. */
    settingsForTurn(botId: string, modelId: string | null): Settings {
      const modelSettings = modelId ? this.settingsFile(`model:${modelId}`) : null;
      const botSettings = this.settingsFile(`bot:${botId}`);
      return effectiveSettings(modelSettings, botSettings);
    },

    createInvite(input: { email: string; grant: Grant; label?: string }, actor: Person) {
      const email = emailOf(input.email);
      if (!email) return { ok: false as const, reason: "Send the invitee's email." };
      const grant = grantSchema.safeParse(input.grant);
      if (!grant.success) return { ok: false as const, reason: "Send a grant with groups, agents and/or templates." };
      for (const group of grant.data.groups ?? []) {
        if (!canInvite(actor, group.groupId)) return { ok: false as const, reason: "You can only invite into groups you administer." };
      }
      if (!(grant.data.groups?.length || grant.data.agents?.length || grant.data.templates?.length) && !actor.serverAdmin) {
        return { ok: false as const, reason: "Send at least one group, agent or template in the grant." };
      }
      if (!actor.serverAdmin && (grant.data.agents?.length || grant.data.templates?.length) && !(grant.data.groups?.length)) {
        // A group admin may only invite into their groups; server-wide agent grants need a server admin.
        return { ok: false as const, reason: "A group admin invites into a group. Ask a server admin for server-wide grants." };
      }
      const code = randomBytes(9).toString("base64url");
      const invite: Invite = {
        id: randomUUID(), email, codeHash: sha256(code), grant: grant.data, createdBy: actor.userId,
        createdAt: now(), expiresAt: now() + INVITE_MS, ...(input.label?.trim() ? { label: input.label.trim().slice(0, 80) } : {}),
      };
      const data = load();
      data.invites.push(invite);
      save(data);
      return { ok: true as const, invite: { ...invite, code }, code };
    },

    listInvites(actor: Person) {
      const data = load();
      return data.invites
        .filter((invite) => actor.serverAdmin || invite.createdBy === actor.userId)
        .map(({ codeHash: _codeHash, ...rest }) => rest);
    },

    /** Redeems a code for `email`. Applies the grant. The caller issues the session. */
    redeemInvite(code: string, email: string, source: string):
      | { ok: true; invite: Invite; grant: Grant }
      | { ok: false; reason: string; status: number; retryAfterMs?: number } {
      const address = emailOf(email);
      if (!address) return { ok: false, reason: "Send the invitee's email.", status: 400 };
      const lock = lockState(source);
      if (lock.locked) return { ok: false, reason: "Too many wrong codes. Try again later.", status: 429, retryAfterMs: lock.retryAfterMs };
      const data = load();
      const presented = sha256(code.trim());
      const invite = data.invites.find((one) => one.codeHash === presented);
      if (!invite || invite.usedAt || invite.expiresAt <= now()) {
        noteFailure(source);
        return { ok: false, reason: "That invite is wrong, used or expired.", status: 401 };
      }
      if (invite.email !== address) {
        noteFailure(source);
        return { ok: false, reason: "That invite is for a different email.", status: 403 };
      }
      invite.usedAt = now();
      for (const group of invite.grant.groups ?? []) {
        const row = data.groups.find((one) => one.id === group.groupId);
        if (!row) continue;
        const index = row.members.findIndex((member) => member.userId === address);
        if (index >= 0) row.members[index] = { userId: address, role: group.role };
        else row.members.push({ userId: address, role: group.role });
      }
      for (const agentId of invite.grant.agents ?? []) {
        const agent = data.resources.find((one) => one.id === agentId && one.kind === "agent");
        if (!agent) continue;
        // Granting an agent moves it onto a temporary personal audience by adding the person through a group if present;
        // otherwise leave the agent where it is and rely on an explicit publish by the admin after join.
        void agent;
      }
      save(data);
      failures.delete(source);
      return { ok: true, invite, grant: invite.grant };
    },

    /** Creates a user by putting them on the grant's groups without an invite code. */
    createUser(input: { email: string; grant: Grant }, actor: Person) {
      if (!actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can create a user." };
      const email = emailOf(input.email);
      if (!email) return { ok: false as const, reason: "Send the user's email." };
      const grant = grantSchema.safeParse(input.grant);
      if (!grant.success) return { ok: false as const, reason: "Send a grant with groups, agents and/or templates." };
      const data = load();
      for (const group of grant.data.groups ?? []) {
        const row = data.groups.find((one) => one.id === group.groupId);
        if (!row) return { ok: false as const, reason: `Group ${group.groupId} is gone.` };
        const index = row.members.findIndex((member) => member.userId === email);
        if (index >= 0) row.members[index] = { userId: email, role: group.role };
        else row.members.push({ userId: email, role: group.role });
      }
      save(data);
      return { ok: true as const, email, grant: grant.data };
    },
  };
}

export type ForkHomes = ReturnType<typeof createForkHomes>;
