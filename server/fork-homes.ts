// Groups, resource homes, invites, configured models and settings files for a shared server.
// Visibility and turns call fork-scopes through this store; the JSON lives beside the other fork files.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";

import { botOwner } from "../shared/bot-owner.ts";
import { isSkillName, SKILL_FILE_MAX_BYTES } from "../shared/skill-md.ts";
import { writeFileAtomic } from "./atomic.ts";
import {
  canEdit, canInvite, canSee, canUse, effectiveSettings, folderVisible, makePrivate, modelAllowed, publish, sameHome,
  type GroupRole, type Home, type Person, type Resource, type ResourceKind, type Settings,
} from "./fork-scopes.ts";

const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const emailSchema = z.string().email().max(320);

const homeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), userId: z.string().email() }).strict(),
  z.object({ kind: z.literal("group"), groupId: z.string().min(1).max(64) }).strict(),
  z.object({ kind: z.literal("server") }).strict(),
]);

const resourceSchema = z.object({
  id: z.string().min(1).max(128),
  kind: z.enum(["agent", "agentTeam", "template", "model", "instance"]),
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
const forgetsFile = (dataDir: string) => join(dataDir, "fork-homes-forgets.json");
const forgetsSchema = z.object({ v: z.literal(1), ids: z.array(z.string().min(1).max(128)).max(5_000) }).strict();
const templatesRoot = (dataDir: string) => join(dataDir, "fork-homes-templates");
const TEMPLATE_MAX_FILES = 200;

export type TemplateSkillFiles = {
  name: string;
  files: Array<{ path: string; content: string }>;
  source: string;
};

function templateDir(dataDir: string, id: string): string | null {
  if (!SAFE_ID.test(id)) return null;
  return join(templatesRoot(dataDir), id);
}

/** A template file path stays inside that template's directory. `..` is a normal name to a character class, so the check is on each segment and on the resolved path. */
function templateFile(root: string, rel: string): string | null {
  if (rel.includes("\\") || rel.includes("\0")) return null;
  const parts = rel.split("/");
  if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === ".." || !/^[a-zA-Z0-9._-]+$/.test(part))) return null;
  const base = resolve(root);
  const full = resolve(root, ...parts);
  if (full !== base && !full.startsWith(base + sep)) return null;
  return full;
}

function checkTemplateFiles(
  dataDir: string,
  id: string,
  files: Record<string, string>,
): { ok: true; root: string; paths: Array<{ full: string; content: string }> } | { ok: false; reason: string } {
  const entries = Object.entries(files);
  if (entries.length > TEMPLATE_MAX_FILES) return { ok: false, reason: "Too many template files." };
  const root = templateDir(dataDir, id);
  if (!root) return { ok: false, reason: "Send an id of letters, numbers, dashes and underscores." };
  const paths: Array<{ full: string; content: string }> = [];
  for (const [path, content] of entries) {
    const full = templateFile(root, path);
    if (!full) return { ok: false, reason: `Bad template path: ${path}` };
    if (Buffer.byteLength(content) > SKILL_FILE_MAX_BYTES) return { ok: false, reason: `Template file too large: ${path}` };
    paths.push({ full, content });
  }
  return { ok: true, root, paths };
}

function writeTemplateFiles(root: string, paths: Array<{ full: string; content: string }>): { ok: true } | { ok: false; reason: string } {
  try {
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const entry of paths) {
      mkdirSync(dirname(entry.full), { recursive: true, mode: 0o700 });
      writeFileAtomic(entry.full, entry.content, { mode: 0o600 });
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: "The template files can't be saved." };
  }
}

function readTemplateSkills(dataDir: string, id: string, slug: string): TemplateSkillFiles[] {
  const root = templateDir(dataDir, id);
  if (!root) return [];
  const skillsRoot = join(root, "skills");
  if (!existsSync(skillsRoot)) return [];
  const out: TemplateSkillFiles[] = [];
  for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isSkillName(entry.name)) continue;
    const dir = join(skillsRoot, entry.name);
    if (!existsSync(join(dir, "SKILL.md"))) continue;
    const files: Array<{ path: string; content: string }> = [];
    const walk = (base: string, prefix: string) => {
      for (const child of readdirSync(base, { withFileTypes: true })) {
        if (child.name.startsWith(".")) continue;
        const rel = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.isDirectory()) {
          walk(join(base, child.name), rel);
          continue;
        }
        if (!child.isFile()) continue;
        const content = readFileSync(join(base, child.name), "utf8");
        if (Buffer.byteLength(content) > SKILL_FILE_MAX_BYTES) continue;
        files.push({ path: rel, content });
      }
    };
    walk(dir, "");
    if (!files.some((one) => one.path === "SKILL.md")) continue;
    out.push({ name: entry.name, files, source: `package:${slug}` });
  }
  return out;
}

function empty(): StoreData {
  return { v: 1, groups: [], resources: [], invites: [], settingsFiles: [] };
}

function read(dataDir: string): StoreData | null {
  if (!existsSync(file(dataDir))) return empty();
  try {
    const parsed = storeSchema.safeParse(JSON.parse(readFileSync(file(dataDir), "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function readForgets(dataDir: string): string[] {
  if (!existsSync(forgetsFile(dataDir))) return [];
  try {
    const parsed = forgetsSchema.safeParse(JSON.parse(readFileSync(forgetsFile(dataDir), "utf8")));
    return parsed.success ? [...new Set(parsed.data.ids)] : [];
  } catch {
    return [];
  }
}

function write(dataDir: string, data: StoreData): void {
  mkdirSync(dirname(file(dataDir)), { recursive: true, mode: 0o700 });
  writeFileAtomic(file(dataDir), `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}

function asResource(row: StoredResource): Resource {
  return { id: row.id, kind: row.kind, home: row.home, ownerId: row.ownerId, ...(row.offers?.length ? { offers: row.offers } : {}) };
}

/** Owner recorded for an instance nobody signed in to save. Not a person: invites and sessions reject it. */
export const INSTANCE_OWNER_EMAIL = "server-instance@example.com";

function emailOf(value: string | undefined): string | null {
  const email = value?.trim().toLowerCase() ?? "";
  if (email === INSTANCE_OWNER_EMAIL) return null;
  return emailSchema.safeParse(email).success ? email : null;
}

function instanceKey(instanceId: string): string {
  return `instance:${instanceId.trim()}`;
}

const UNSAVED = "The homes record can't be saved.";
export const HOMES_UNREADABLE = "The homes record can't be read.";
const UNREADABLE = HOMES_UNREADABLE;

export function createForkHomes(dataDir: string, now: () => number = Date.now) {
  const failures = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();
  const pendingForgets: string[] = readForgets(dataDir);
  let memory: StoreData | null = null;
  let broken = false;
  let brokenAt = 0;
  const rereadMs = 2_000;

  function load(): StoreData | null {
    if (memory) return memory;
    if (broken && now() - brokenAt < rereadMs) return null;
    const data = read(dataDir);
    if (!data) {
      broken = true;
      brokenAt = now();
      return null;
    }
    broken = false;
    memory = data;
    settle();
    return memory;
  }

  function saveForgets(): void {
    try {
      if (!pendingForgets.length) {
        if (existsSync(forgetsFile(dataDir))) rmSync(forgetsFile(dataDir), { force: true });
        return;
      }
      writeFileAtomic(forgetsFile(dataDir), `${JSON.stringify({ v: 1, ids: pendingForgets })}\n`, { mode: 0o600 });
    } catch {
      // A failed sidecar write must not fail the bot delete that asked for it.
    }
  }

  function settle(): void {
    if (!memory || !pendingForgets.length) return;
    const data = draft();
    if (!data) return;
    const gone = new Set(pendingForgets);
    data.resources = data.resources.filter((row) => !(row.kind === "agent" && gone.has(row.id)));
    data.settingsFiles = data.settingsFiles.filter((file) => !(file.key.startsWith("bot:") && gone.has(file.key.slice("bot:".length))));
    const same = data.resources.length === memory.resources.length && data.settingsFiles.length === memory.settingsFiles.length;
    if (!same && !commit(data)) return;
    pendingForgets.length = 0;
    saveForgets();
  }

  function draft(): StoreData | null {
    const data = load();
    return data ? structuredClone(data) : null;
  }

  function commit(data: StoreData): boolean {
    if (broken) return false;
    const parsed = storeSchema.safeParse(data);
    if (!parsed.success) return false;
    try {
      write(dataDir, parsed.data);
    } catch {
      return false;
    }
    memory = parsed.data;
    return true;
  }

  function personOf(input: { email?: string; serverAdmin?: boolean }): Person | null {
    const userId = emailOf(input.email);
    if (!userId) return null;
    const data = load();
    if (!data) return { userId, ...(input.serverAdmin ? { serverAdmin: true } : {}), groups: [] };
    const groups = data.groups
      .filter((group) => group.members.some((member) => member.userId === userId))
      .map((group) => {
        const member = group.members.find((one) => one.userId === userId)!;
        return { groupId: group.id, role: member.role as GroupRole };
      });
    return { userId, ...(input.serverAdmin ? { serverAdmin: true } : {}), groups };
  }

  function resource(id: string, kind?: ResourceKind): StoredResource | null {
    const data = load();
    if (!data) return null;
    return data.resources.find((one) => one.id === id && (!kind || one.kind === kind)) ?? null;
  }

  function placeResource(row: StoredResource): StoredResource | null {
    const data = draft();
    if (!data) return null;
    const index = data.resources.findIndex((one) => one.id === row.id);
    if (index >= 0) {
      if (data.resources[index]!.kind !== row.kind) return null;
      data.resources[index] = row;
    } else if (data.resources.length >= 5_000) {
      return null;
    } else {
      data.resources.push(row);
    }
    return commit(data) ? row : null;
  }

  function unusedId(prefix: string): string | null {
    const data = load();
    if (!data) return null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = `${prefix}_${randomBytes(6).toString("hex")}`;
      if (!data.resources.some((row) => row.id === id)) return id;
    }
    return null;
  }

  function settingsAccess(key: string, actor: Person): { ok: true } | { ok: false; status: 400 | 403; reason: string } {
    const parts = key.split(":");
    const scope = parts[0];
    const id = parts[1];
    if ((scope !== "model" && scope !== "bot") || !id || parts.length !== 2) {
      return { ok: false, status: 400, reason: "Send model:<id> or bot:<id>." };
    }
    if (!load()) return { ok: false, status: 403, reason: UNREADABLE };
    if (scope === "model") {
      const model = resource(id, "model");
      if (!model || !canEdit(actor, asResource(model)) || (model.home.kind === "server" && !actor.serverAdmin)) {
        return { ok: false, status: 403, reason: "Only the owner or an admin can change settings for that model." };
      }
      return { ok: true };
    }
    const agent = resource(id, "agent");
    if (!agent || !canEdit(actor, asResource(agent))) {
      return { ok: false, status: 403, reason: "Only the owner or an admin can change settings for that bot." };
    }
    return { ok: true };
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
      if (!data) return true;
      return data.groups.length > 0 || data.resources.some((row) => row.home.kind !== "server");
    },
    readable: () => load() !== null,
    personOf,
    listGroups: () => load()?.groups ?? [],
    group: (id: string) => load()?.groups.find((group) => group.id === id) ?? null,

    createGroup(input: { name: string; adminId: string }, actor: Person): { ok: true; group: HomesGroup } | { ok: false; reason: string } {
      if (!actor.serverAdmin) return { ok: false, reason: "Only a server admin can create a group." };
      const adminId = emailOf(input.adminId);
      if (!adminId) return { ok: false, reason: "Send a group admin's email." };
      const name = input.name.trim().slice(0, 100);
      if (!name) return { ok: false, reason: "Send a group name." };
      const data = draft();
      if (!data) return { ok: false, reason: UNREADABLE };
      if (data.groups.length >= 200) return { ok: false, reason: "This server already has as many groups as it can." };
      const group: HomesGroup = { id: randomUUID().slice(0, 8), name, members: [{ userId: adminId, role: "admin" }] };
      data.groups.push(group);
      if (!commit(data)) return { ok: false, reason: UNSAVED };
      return { ok: true, group };
    },

    setMember(groupId: string, userId: string, role: GroupRole, actor: Person): { ok: true; group: HomesGroup } | { ok: false; reason: string } {
      if (!canInvite(actor, groupId)) return { ok: false, reason: "Only a group admin or a server admin can change membership." };
      const email = emailOf(userId);
      if (!email) return { ok: false, reason: "Send a member's email." };
      const data = draft();
      if (!data) return { ok: false, reason: UNREADABLE };
      const group = data.groups.find((one) => one.id === groupId);
      if (!group) return { ok: false, reason: "That group is gone." };
      const index = group.members.findIndex((member) => member.userId === email);
      if (index >= 0) group.members[index] = { userId: email, role };
      else if (group.members.length >= 500) return { ok: false, reason: "That group is full." };
      else group.members.push({ userId: email, role });
      if (!commit(data)) return { ok: false, reason: UNSAVED };
      return { ok: true, group };
    },

    removeMember(groupId: string, userId: string, actor: Person): { ok: true; group: HomesGroup } | { ok: false; reason: string } {
      if (!canInvite(actor, groupId)) return { ok: false, reason: "Only a group admin or a server admin can change membership." };
      const email = emailOf(userId);
      const data = draft();
      if (!data) return { ok: false, reason: UNREADABLE };
      const group = data.groups.find((one) => one.id === groupId);
      if (!group || !email) return { ok: false, reason: "That group is gone." };
      group.members = group.members.filter((member) => member.userId !== email);
      if (!commit(data)) return { ok: false, reason: UNSAVED };
      return { ok: true, group };
    },

    listResources: (kind?: ResourceKind) => load()?.resources.filter((row) => !kind || row.kind === kind) ?? [],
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
      const existing = resource(botId);
      if (existing && existing.kind !== "agent") throw new Error("That id already belongs to another resource.");
      if (existing && existing.ownerId !== email) throw new Error("That bot already has a home.");
      const row = placeResource({ id: botId, kind: "agent", home, ownerId: email, ...(name ? { name } : {}) });
      if (!row) throw new Error(UNSAVED);
      return row;
    },

    seesAgent(person: Person | null, botId: string): boolean {
      if (!person) return true;
      if (!load()) return false;
      const row = resource(botId, "agent");
      if (!row) return true;
      return canSee(person, asResource(row));
    },

    editsAgent(person: Person | null, botId: string): boolean {
      if (!person) return true;
      if (!load()) return false;
      const row = resource(botId, "agent");
      if (!row) return person.serverAdmin === true;
      return canEdit(person, asResource(row));
    },

    publish(id: string, target: Home, actor: Person) {
      const row = resource(id) ?? resource(instanceKey(id), "instance");
      if (!row) return { ok: false as const, reason: "That resource is gone." };
      const result = publish(asResource(row), actor, target);
      if (!result.ok) return result;
      const data = draft();
      if (!data) return { ok: false as const, reason: UNREADABLE };
      const index = data.resources.findIndex((one) => one.id === row.id);
      if (index < 0 || data.resources[index]!.kind !== row.kind) return { ok: false as const, reason: "That resource is gone." };
      const next: StoredResource = {
        ...data.resources[index]!, home: result.resource.home,
        ...(result.resource.offers?.length ? { offers: [...result.resource.offers] } : {}),
      };
      if (!result.resource.offers?.length) delete next.offers;
      data.resources[index] = next;
      const settingsKey = `model:${row.id}`;
      const clearSettings = row.kind === "model" && !sameHome(row.home, result.resource.home)
        && data.settingsFiles.some((file) => file.key === settingsKey);
      if (clearSettings) data.settingsFiles = data.settingsFiles.filter((file) => file.key !== settingsKey);
      if (!commit(data)) return { ok: false as const, reason: UNSAVED };
      const saved = resource(id);
      if (!saved) return { ok: false as const, reason: UNSAVED };
      return { ok: true as const, resource: saved, ...(clearSettings ? { settingsCleared: true as const } : {}) };
    },

    makePrivate(id: string, actor: Person) {
      const row = resource(id) ?? resource(instanceKey(id), "instance");
      if (!row) return { ok: false as const, reason: "That resource is gone." };
      const result = makePrivate(asResource(row), actor);
      if (!result.ok) return result;
      const saved = placeResource({ ...row, home: result.resource.home, offers: undefined });
      return saved ? { ok: true as const, resource: saved } : { ok: false as const, reason: UNSAVED };
    },

    putModel(input: { id?: string; name: string; instanceId: string; model: string; home: Home }, actor: Person) {
      if (input.home.kind === "server" && !actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can add a server model." };
      if (input.home.kind === "group" && !canInvite(actor, input.home.groupId)) {
        return { ok: false as const, reason: "Only a group admin can add a model to that group." };
      }
      if (input.home.kind === "user" && input.home.userId !== actor.userId && !actor.serverAdmin) {
        return { ok: false as const, reason: "You can only add a model to your own home." };
      }
      const id = input.id?.trim() || unusedId("model");
      if (!id) return { ok: false as const, reason: UNREADABLE };
      if (!SAFE_ID.test(id)) return { ok: false as const, reason: "Send an id of letters, numbers, dashes and underscores." };
      const existing = resource(id);
      if (existing && existing.kind !== "model") return { ok: false as const, reason: "That id already belongs to another resource." };
      if (existing && !canEdit(actor, asResource(existing))) return { ok: false as const, reason: "Only the owner or an admin can change that model." };
      const data = draft();
      if (!data) return { ok: false as const, reason: UNREADABLE };
      const row: StoredResource = {
        id, kind: "model", home: input.home, ownerId: existing?.ownerId ?? actor.userId, name: input.name.trim().slice(0, 120),
        instanceId: input.instanceId.trim().slice(0, 120), model: input.model.trim().slice(0, 200),
      };
      const index = data.resources.findIndex((one) => one.id === id);
      if (index >= 0) data.resources[index] = row;
      else if (data.resources.length >= 5_000) return { ok: false as const, reason: UNSAVED };
      else data.resources.push(row);
      const settingsKey = `model:${id}`;
      const clearSettings = Boolean(existing && !sameHome(existing.home, input.home) && data.settingsFiles.some((file) => file.key === settingsKey));
      if (clearSettings) data.settingsFiles = data.settingsFiles.filter((file) => file.key !== settingsKey);
      if (!commit(data)) return { ok: false as const, reason: UNSAVED };
      return { ok: true as const, resource: row, ...(clearSettings ? { settingsCleared: true as const } : {}) };
    },

    modelsFor(botHome: Home): StoredResource[] {
      return load()?.resources.filter((row) => row.kind === "model" && modelAllowed(botHome, asResource(row))) ?? [];
    },

    modelAllowed(botId: string, modelId: string): boolean {
      const botHome = this.agentHome(botId);
      const model = resource(modelId, "model");
      return Boolean(model && modelAllowed(botHome, asResource(model)));
    },

    /** A server instance stays open until a server model row narrows it. Another home's row never narrows it. A user or group instance runs only for bots in that home. */
    modelSelectionAllowed(botId: string, selection: { instanceId: string; model: string }): boolean {
      if (!this.enabled()) return true;
      if (!load()) return false;
      const botHome = this.agentHome(botId);
      const instance = resource(instanceKey(selection.instanceId), "instance") ?? resource(selection.instanceId, "instance");
      const instanceHome = instance?.home ?? { kind: "server" as const };
      if (instanceHome.kind !== "server") return sameHome(botHome, instanceHome);
      const onInstance = this.listResources("model").filter((row) => row.instanceId === selection.instanceId);
      const serverRows = onInstance.filter((row) => row.home.kind === "server");
      if (!serverRows.length) return true;
      if (serverRows.some((row) => row.model === selection.model)) return true;
      return onInstance.some((row) => row.model === selection.model && row.home.kind !== "server" && modelAllowed(botHome, asResource(row)));
    },

    selectionRefusal(botId: string, selection: { instanceId: string; model: string }): string | null {
      if (!this.enabled()) return null;
      if (!this.readable()) return HOMES_UNREADABLE;
      return this.modelSelectionAllowed(botId, selection) ? null : "This bot cannot use a model from another home.";
    },

    /** The allowed configured model for this selection: the bot's own home before a server model. */
    modelForSelection(botId: string, selection: { instanceId: string; model: string }): StoredResource | null {
      if (!load()) return null;
      const home = this.agentHome(botId);
      const matches = this.listResources("model").filter((row) =>
        row.instanceId === selection.instanceId && row.model === selection.model && modelAllowed(home, asResource(row)));
      return matches.find((row) => sameHome(row.home, home)) ?? matches.find((row) => row.home.kind === "server") ?? null;
    },

    /** Records where an engine instance's credential lives. Missing rows stay server-wide, which is the workspace key. */
    putInstance(input: { instanceId: string; home: Home }, actor: Person) {
      if (!actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can set an engine instance's home." };
      const id = input.instanceId.trim();
      const key = instanceKey(id);
      if (!id || key.length > 128 || /[\\/\0]/.test(id)) return { ok: false as const, reason: "Send an instance id." };
      const groupId = input.home.kind === "group" ? input.home.groupId : null;
      if (groupId && !load()?.groups.some((group) => group.id === groupId)) {
        return { ok: false as const, reason: "That group is gone." };
      }
      const existing = resource(key, "instance") ?? (resource(id)?.kind === "instance" ? resource(id) : null);
      const row = placeResource({
        id: existing?.id ?? key, kind: "instance", home: input.home, ownerId: actor.userId,
      });
      return row ? { ok: true as const, resource: row } : { ok: false as const, reason: UNSAVED };
    },

    /** A newly saved provider instance with no home yet is the shared server key. Never overwrites a home already set. */
    ensureServerInstance(instanceId: string): void {
      const id = instanceId.trim();
      const key = instanceKey(id);
      if (!id || key.length > 128 || /[\\/\0]/.test(id)) return;
      if (resource(key, "instance") || resource(id)?.kind === "instance") return;
      placeResource({ id: key, kind: "instance", home: { kind: "server" }, ownerId: INSTANCE_OWNER_EMAIL });
    },

    /** Drops the agent row and its settings when the bot itself is deleted. The id is saved beside the homes file until that file can be updated. */
    forgetAgent(botId: string): void {
      if (!pendingForgets.includes(botId)) pendingForgets.push(botId);
      saveForgets();
      settle();
    },

    putTemplate(input: {
      id?: string; name: string; slug: string; home: Home; offers?: Home[]; files?: Record<string, string>;
    }, actor: Person) {
      if (!SLUG.test(input.slug)) return { ok: false as const, reason: "Send a slug of letters, numbers and dashes." };
      if (input.home.kind === "server" && !actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can add a server template." };
      if (input.home.kind === "group" && !canInvite(actor, input.home.groupId)) {
        return { ok: false as const, reason: "Only a group admin can add a template to that group." };
      }
      if (input.home.kind === "user" && input.home.userId !== actor.userId && !actor.serverAdmin) {
        return { ok: false as const, reason: "You can only add a template to your own home." };
      }
      const id = input.id?.trim() || unusedId("template");
      if (!id) return { ok: false as const, reason: UNREADABLE };
      if (!SAFE_ID.test(id)) return { ok: false as const, reason: "Send an id of letters, numbers, dashes and underscores." };
      const existing = resource(id);
      if (existing && existing.kind !== "template") return { ok: false as const, reason: "That id already belongs to another resource." };
      if (existing && !canEdit(actor, asResource(existing))) return { ok: false as const, reason: "Only the owner or an admin can change that template." };
      const checked = input.files ? checkTemplateFiles(dataDir, id, input.files) : null;
      if (checked && !checked.ok) return checked;
      const row = placeResource({
        id, kind: "template", home: input.home, ownerId: existing?.ownerId ?? actor.userId, name: input.name.trim().slice(0, 120),
        slug: input.slug, ...(input.offers?.length ? { offers: input.offers } : {}),
      });
      if (!row) return { ok: false as const, reason: UNSAVED };
      if (checked) {
        const written = writeTemplateFiles(checked.root, checked.paths);
        if (!written.ok) return written;
      }
      return { ok: true as const, resource: row };
    },

    templatesFor(person: Person): StoredResource[] {
      return load()?.resources.filter((row) => row.kind === "template" && canUse(person, asResource(row))) ?? [];
    },

    applyTemplate(templateId: string, newBotId: string, actor: Person, name?: string) {
      const template = resource(templateId, "template");
      if (!template) return { ok: false as const, reason: "That template is gone." };
      if (!canUse(actor, asResource(template))) return { ok: false as const, reason: "This template is not available to you." };
      const existing = resource(newBotId);
      if (!existing) return { ok: false as const, reason: "A server admin has to give that bot a home before a template can be applied." };
      if (existing.kind !== "agent") return { ok: false as const, reason: "That id already belongs to another resource." };
      if (!canEdit(actor, asResource(existing))) return { ok: false as const, reason: "You can't edit that bot." };
      const labeled = name?.trim() ? placeResource({ ...existing, name: name.trim().slice(0, 120) }) : existing;
      if (!labeled) return { ok: false as const, reason: UNSAVED };
      const skills = template.slug ? readTemplateSkills(dataDir, template.id, template.slug) : [];
      return { ok: true as const, agent: labeled, home: labeled.home, skills };
    },

    folderVisible(ownerBotId: string, readerBotId: string): boolean {
      return folderVisible(this.agentHome(ownerBotId), this.agentHome(readerBotId));
    },

    /** Same-home workspaces other than this bot's own, for a read-only mount. */
    homeFolders(botId: string, workspaceOf: (id: string) => string): string[] {
      const data = load();
      if (!data) return [];
      const home = this.agentHome(botId);
      return data.resources
        .filter((row) => row.kind === "agent" && row.id !== botId && folderVisible(home, row.home))
        .map((row) => workspaceOf(row.id));
    },

    settingsAccess,

    putSettingsFile(key: string, body: Settings, actor: Person) {
      const access = settingsAccess(key, actor);
      if (!access.ok) return { ok: false as const, status: access.status, reason: access.reason };
      if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false as const, status: 400 as const, reason: "Send a settings object." };
      const data = draft();
      if (!data) return { ok: false as const, status: 500 as const, reason: UNREADABLE };
      const entry = { key, body, uploadedBy: actor.userId, uploadedAt: now() };
      const index = data.settingsFiles.findIndex((one) => one.key === key);
      if (index >= 0) data.settingsFiles[index] = entry;
      else if (data.settingsFiles.length >= 2_000) return { ok: false as const, status: 403 as const, reason: "Too many settings files." };
      else data.settingsFiles.push(entry);
      if (!commit(data)) return { ok: false as const, status: 500 as const, reason: UNSAVED };
      return { ok: true as const, file: entry };
    },

    settingsFile(key: string): Settings | null {
      const entry = load()?.settingsFiles.find((one) => one.key === key);
      return entry?.body ?? null;
    },

    /** Model settings for the bot's selected configured model, then the bot's own file. */
    settingsForTurn(botId: string, modelId: string | null): Settings {
      const modelSettings = modelId ? this.settingsFile(`model:${modelId}`) : null;
      const botSettings = this.settingsFile(`bot:${botId}`);
      return effectiveSettings(modelSettings, botSettings);
    },

    createInvite(input: { email: string; grant: Grant; label?: string }, actor: Person) {
      if (input.email.trim().toLowerCase() === INSTANCE_OWNER_EMAIL) return { ok: false as const, reason: "That address can't be invited." };
      const email = emailOf(input.email);
      if (!email) return { ok: false as const, reason: "Send the invitee's email." };
      const grant = grantSchema.safeParse(input.grant);
      if (!grant.success) return { ok: false as const, reason: "Send a grant with groups." };
      if (grant.data.agents?.length || grant.data.templates?.length) {
        return { ok: false as const, reason: "Invites add people to groups. Sharing agents and templates from an invite isn't available yet." };
      }
      for (const group of grant.data.groups ?? []) {
        if (!canInvite(actor, group.groupId)) return { ok: false as const, reason: "You can only invite into groups you administer." };
      }
      if (!grant.data.groups?.length && !actor.serverAdmin) {
        return { ok: false as const, reason: "Send at least one group in the grant." };
      }
      const code = randomBytes(9).toString("base64url");
      const invite: Invite = {
        id: randomUUID(), email, codeHash: sha256(code), grant: grant.data, createdBy: actor.userId,
        createdAt: now(), expiresAt: now() + INVITE_MS, ...(input.label?.trim() ? { label: input.label.trim().slice(0, 80) } : {}),
      };
      const data = draft();
      if (!data) return { ok: false as const, reason: UNREADABLE };
      const at = now();
      data.invites = data.invites.filter((one) => !one.usedAt && one.expiresAt > at);
      if (data.invites.length >= 1_000) return { ok: false as const, reason: "Too many open invites. Wait for one to expire." };
      data.invites.push(invite);
      if (!commit(data)) return { ok: false as const, reason: UNSAVED };
      return { ok: true as const, invite: { ...invite, code }, code };
    },

    listInvites(actor: Person) {
      const data = load();
      if (!data) return [];
      return data.invites
        .filter((invite) => actor.serverAdmin || invite.createdBy === actor.userId)
        .map(({ codeHash: _codeHash, ...rest }) => rest);
    },

    /** True when this address already owns a home or belongs to a group, so an invite must not mint a new session for it. */
    knownEmail(email: string): boolean {
      const address = emailOf(email);
      if (!address || !load()) return true;
      const data = load()!;
      if (data.groups.some((group) => group.members.some((member) => member.userId === address))) return true;
      return data.resources.some((row) => row.ownerId === address);
    },

    /** Redeems a code for `email`. Applies the grant. The caller issues the session. */
    redeemInvite(code: string, email: string, source: string):
      | { ok: true; invite: Invite; grant: Grant }
      | { ok: false; reason: string; status: number; retryAfterMs?: number } {
      const address = emailOf(email);
      if (!address) return { ok: false, reason: "Send the invitee's email.", status: 400 };
      const lock = lockState(source);
      if (lock.locked) return { ok: false, reason: "Too many wrong codes. Try again later.", status: 429, retryAfterMs: lock.retryAfterMs };
      const data = draft();
      if (!data) return { ok: false, reason: UNREADABLE, status: 500 };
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
        else if (row.members.length >= 500) return { ok: false, reason: "That group is full.", status: 409 };
        else row.members.push({ userId: address, role: group.role });
      }
      for (const agentId of invite.grant.agents ?? []) {
        const agent = data.resources.find((one) => one.id === agentId && one.kind === "agent");
        if (!agent) continue;
        // Granting an agent moves it onto a temporary personal audience by adding the person through a group if present;
        // otherwise leave the agent where it is and rely on an explicit publish by the admin after join.
        void agent;
      }
      if (!commit(data)) return { ok: false, reason: UNSAVED, status: 500 };
      failures.delete(source);
      return { ok: true, invite, grant: invite.grant };
    },

    /** Creates a user by putting them on the grant's groups without an invite code. */
    createUser(input: { email: string; grant: Grant }, actor: Person) {
      if (!actor.serverAdmin) return { ok: false as const, reason: "Only a server admin can create a user." };
      const email = emailOf(input.email);
      if (!email) return { ok: false as const, reason: "Send the user's email." };
      const grant = grantSchema.safeParse(input.grant);
      if (!grant.success) return { ok: false as const, reason: "Send a grant with groups." };
      if (grant.data.agents?.length || grant.data.templates?.length) {
        return { ok: false as const, reason: "Invites add people to groups. Sharing agents and templates from an invite isn't available yet." };
      }
      const data = draft();
      if (!data) return { ok: false as const, reason: UNREADABLE };
      for (const group of grant.data.groups ?? []) {
        const row = data.groups.find((one) => one.id === group.groupId);
        if (!row) return { ok: false as const, reason: `Group ${group.groupId} is gone.` };
        const index = row.members.findIndex((member) => member.userId === email);
        if (index >= 0) row.members[index] = { userId: email, role: group.role };
        else if (row.members.length >= 500) return { ok: false as const, reason: "That group is full." };
        else row.members.push({ userId: email, role: group.role });
      }
      if (!commit(data)) return { ok: false as const, reason: UNSAVED };
      return { ok: true as const, email, grant: grant.data };
    },
  };
}

export type ForkHomes = ReturnType<typeof createForkHomes>;

const PEOPLE_LIST = "A people list isn't a home. Choose everyone or admins, then share the bot with a group.";

/** The home recorded for a bot a person just created. A list of only that person is their home. Any wider list is refused. */
export function homeForCreatedBot(
  visibility: unknown,
  actor: { userId: string; serverAdmin: boolean },
): { ok: true; home: Home } | { ok: false; reason: string } {
  if (visibility && typeof visibility === "object") {
    const raw = (visibility as { people?: unknown }).people;
    const people = Array.isArray(raw)
      ? raw.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim().toLowerCase()).filter(Boolean)
      : [];
    const userId = actor.userId.trim().toLowerCase();
    if (people.length > 0 && people.every((entry) => entry === userId)) return { ok: true, home: { kind: "user", userId } };
    return { ok: false, reason: PEOPLE_LIST };
  }
  if ((visibility === undefined || visibility === null || visibility === "everyone") && actor.serverAdmin) {
    return { ok: true, home: { kind: "server" } };
  }
  return { ok: true, home: { kind: "user", userId: actor.userId } };
}

export { PEOPLE_LIST };

export function mayClaimBot(
  bot: { createdBy?: string; reportsTo?: string; defaultBot?: { person?: string } } | null,
  person: Person,
): { ok: true } | { ok: false; reason: string } {
  if (!bot) return { ok: false, reason: "That bot does not exist." };
  if (person.serverAdmin) return { ok: true };
  const owner = botOwner(bot);
  if (owner && owner === person.userId.trim().toLowerCase()) return { ok: true };
  return { ok: false, reason: "Only a server admin can give an existing bot a home." };
}
