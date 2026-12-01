// Who may see, use and change a resource on a shared server, and which model and folder a bot may touch.
// An agent and a model have one home. A template may also be offered more widely. A bot uses a model from its own
// home or from the server, never another person's key or another group's.

export type UserId = string;
export type GroupId = string;

/** Where a resource lives. The server home is what everyone on the server may use. */
export type Home =
  | { readonly kind: "user"; readonly userId: UserId }
  | { readonly kind: "group"; readonly groupId: GroupId }
  | { readonly kind: "server" };

export type ResourceKind = "agent" | "agentTeam" | "template" | "model" | "instance";

export type Resource = {
  readonly id: string;
  readonly kind: ResourceKind;
  /** The one audience of an agent, an agent team or a model. A template's own home, before its offers. */
  readonly home: Home;
  /** The user who can edit this resource and make it private, besides an admin of its home. */
  readonly ownerId: UserId;
  /** Templates only. Ignored on every other kind, so a model cannot be widened by an offer list. */
  readonly offers?: readonly Home[];
};

export type GroupRole = "contributor" | "admin";

export type Person = {
  readonly userId: UserId;
  readonly serverAdmin?: boolean;
  readonly groups: readonly { readonly groupId: GroupId; readonly role: GroupRole }[];
};

export type Settings = Record<string, unknown>;

export type Allowed<T extends Record<string, unknown>> = { readonly ok: true } & T;
export type Refused = { readonly ok: false; readonly reason: string };

const isObject = (value: unknown): value is Settings => typeof value === "object" && value !== null && !Array.isArray(value);

export function sameHome(a: Home, b: Home): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "server") return true;
  if (a.kind === "user" && b.kind === "user") return a.userId === b.userId;
  return a.kind === "group" && b.kind === "group" && a.groupId === b.groupId;
}

function membership(person: Person, groupId: GroupId) {
  return person.groups.find((group) => group.groupId === groupId);
}

function seesHome(person: Person, home: Home): boolean {
  if (person.serverAdmin) return true;
  if (home.kind === "server") return true;
  if (home.kind === "user") return home.userId === person.userId;
  return membership(person, home.groupId) !== undefined;
}

/** Templates are visible at their home and at every place they are offered. Other kinds are visible at their home only. */
export function canSee(person: Person, resource: Resource): boolean {
  if (seesHome(person, resource.home)) return true;
  return resource.kind === "template" && (resource.offers ?? []).some((home) => seesHome(person, home));
}

/** Using a resource is seeing it. Changing it is `canEdit`. */
export function canUse(person: Person, resource: Resource): boolean {
  return canSee(person, resource);
}

export function canEdit(person: Person, resource: Resource): boolean {
  if (person.serverAdmin || person.userId === resource.ownerId) return true;
  return resource.home.kind === "group" && membership(person, resource.home.groupId)?.role === "admin";
}

export function canInvite(person: Person, groupId: GroupId): boolean {
  if (person.serverAdmin) return true;
  return membership(person, groupId)?.role === "admin";
}

function refuse(reason: string): Refused {
  return { ok: false, reason };
}

/** Moves an agent, an agent team or a model to `target`. Adds `target` to a template's offers and leaves its home. */
export function publish(resource: Resource, person: Person, target: Home): Allowed<{ resource: Resource }> | Refused {
  if (resource.kind === "instance") return refuse("An engine instance's home is set by a server admin.");
  if (target.kind === "user") return refuse("Publish to a group or to the server. Making a resource private is a separate step.");
  if (!canEdit(person, resource)) return refuse("Only the owner or an admin of this resource can share it.");
  if (target.kind === "group" && !canInvite(person, target.groupId)) {
    return refuse("Only a group admin can share into that group.");
  }
  if (target.kind === "server" && !person.serverAdmin) {
    return refuse("Only a server admin can share with the whole server.");
  }
  if (resource.kind === "template") {
    if (sameHome(resource.home, target) || (resource.offers ?? []).some((home) => sameHome(home, target))) return { ok: true, resource };
    return { ok: true, resource: { ...resource, offers: [...(resource.offers ?? []), target] } };
  }
  if (sameHome(resource.home, target)) return { ok: true, resource: { ...resource, offers: undefined } };
  return { ok: true, resource: { ...resource, home: target, offers: undefined } };
}

/** Puts the resource back on its owner's home and drops every offer. */
export function makePrivate(resource: Resource, person: Person): Allowed<{ resource: Resource }> | Refused {
  if (resource.kind === "instance") return refuse("An engine instance's home is set by a server admin.");
  if (!canEdit(person, resource)) return refuse("Only the owner or an admin of this resource can make it private.");
  return { ok: true, resource: { ...resource, home: { kind: "user", userId: resource.ownerId }, offers: undefined } };
}

/** The home of an agent created by applying a template. The template itself stays where it is. */
export function instantiateHome(template: Resource, person: Person): Allowed<{ home: Home }> | Refused {
  if (template.kind !== "template") return { ok: false, reason: "Only a template creates a new agent." };
  if (!canUse(person, template)) return { ok: false, reason: "This template is not available to you." };
  return { ok: true, home: { kind: "user", userId: person.userId } };
}

/** A bot runs on a model from its own home, or on a server model. Never on another user's or another group's. */
export function modelAllowed(botHome: Home, model: Resource): boolean {
  if (model.kind !== "model") return false;
  if (model.home.kind === "server") return true;
  return sameHome(botHome, model.home);
}

/** Bots with the same home read each other's folders. A different home does not. */
export function folderVisible(ownerHome: Home, readerHome: Home): boolean {
  return sameHome(ownerHome, readerHome);
}

function overlay(base: Settings, over: Settings): Settings {
  const out: Settings = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const previous = out[key];
    out[key] = isObject(value) && isObject(previous) ? overlay(previous, value) : value;
  }
  return out;
}

/** The model's file, then the bot's file. A field set on both keeps the bot's value. */
export function effectiveSettings(modelSettings: Settings | null, botSettings: Settings | null): Settings {
  return overlay(modelSettings ?? {}, botSettings ?? {});
}
