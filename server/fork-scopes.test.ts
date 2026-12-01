import { describe, expect, it } from "vitest";

import {
  canEdit, canInvite, canSee, canUse, effectiveSettings, folderVisible, instantiateHome, makePrivate, modelAllowed, publish,
  type Home, type Person, type Resource,
} from "./fork-scopes.ts";

const user = (userId: string): Home => ({ kind: "user", userId });
const group = (groupId: string): Home => ({ kind: "group", groupId });
const server: Home = { kind: "server" };

const ada: Person = { userId: "ada@example.com", groups: [{ groupId: "research", role: "admin" }] };
const bea: Person = { userId: "bea@example.com", groups: [{ groupId: "research", role: "contributor" }] };
const cy: Person = { userId: "cy@example.com", groups: [{ groupId: "sales", role: "admin" }] };
const owner: Person = { userId: "owner@example.com", serverAdmin: true, groups: [] };

function resource(partial: Partial<Resource> & Pick<Resource, "kind" | "home">): Resource {
  return { id: partial.id ?? partial.kind, ownerId: partial.ownerId ?? "ada@example.com", ...partial };
}

describe("who can see and edit", () => {
  const privateAgent = resource({ kind: "agent", home: user("ada@example.com") });
  const researchAgent = resource({ kind: "agent", home: group("research"), ownerId: "bea@example.com" });
  const serverAgent = resource({ kind: "agent", home: server, ownerId: "owner@example.com" });

  it("keeps a user's agent to that user, and a group's agent to its members", () => {
    expect(canSee(ada, privateAgent)).toBe(true);
    expect(canSee(bea, privateAgent)).toBe(false);
    expect(canSee(cy, privateAgent)).toBe(false);
    expect(canSee(ada, researchAgent)).toBe(true);
    expect(canSee(bea, researchAgent)).toBe(true);
    expect(canSee(cy, researchAgent)).toBe(false);
    expect(canSee(cy, serverAgent)).toBe(true);
  });

  it("lets a server admin see every home without making a group admin one", () => {
    expect(canSee(owner, privateAgent)).toBe(true);
    expect(canSee(owner, researchAgent)).toBe(true);
    expect(canEdit(ada, resource({ kind: "agent", home: group("sales"), ownerId: "cy@example.com" }))).toBe(false);
  });

  it("lets the owner and a group admin edit, and a contributor only use", () => {
    expect(canEdit(bea, researchAgent)).toBe(true);
    expect(canEdit(ada, researchAgent)).toBe(true);
    expect(canEdit(bea, resource({ kind: "agent", home: group("research"), ownerId: "ada@example.com" }))).toBe(false);
    expect(canUse(bea, researchAgent)).toBe(true);
    expect(canInvite(ada, "research")).toBe(true);
    expect(canInvite(bea, "research")).toBe(false);
    expect(canInvite(ada, "sales")).toBe(false);
    expect(canInvite(owner, "sales")).toBe(true);
  });
});

describe("publishing and private copies", () => {
  it("moves an agent to one home and does not leave it in the previous one", () => {
    const agent = resource({ kind: "agent", home: user("ada@example.com") });
    const shared = publish(agent, ada, group("research"));
    expect(shared.ok && shared.resource.home).toEqual(group("research"));
    const moved = shared.ok ? publish(shared.resource, ada, group("sales")) : shared;
    expect(moved).toEqual({ ok: false, reason: "Only a group admin can share into that group." });
    const byAdmin = shared.ok ? publish(shared.resource, owner, group("sales")) : shared;
    expect(byAdmin.ok && byAdmin.resource.home).toEqual(group("sales"));
    expect(byAdmin.ok && byAdmin.resource.offers).toBeUndefined();
    expect(publish(agent, ada, server)).toEqual({ ok: false, reason: "Only a server admin can share with the whole server." });
    const toServer = publish(agent, owner, server);
    expect(toServer.ok && toServer.resource.home).toEqual(server);
    const beaModel = resource({ kind: "model", home: user("bea@example.com"), ownerId: "bea@example.com" });
    expect(publish(beaModel, bea, group("research"))).toEqual({ ok: false, reason: "Only a group admin can share into that group." });
    expect(publish(beaModel, bea, server)).toEqual({ ok: false, reason: "Only a server admin can share with the whole server." });
    const team = publish(resource({ kind: "agentTeam", home: user("ada@example.com") }), ada, group("research"));
    expect(team.ok && team.resource.home).toEqual(group("research"));
    expect(publish(agent, bea, server)).toEqual({ ok: false, reason: "Only the owner or an admin of this resource can share it." });
  });

  it("offers a template to several places and applies it as a private agent", () => {
    const template = resource({ kind: "template", home: user("ada@example.com") });
    const toResearch = publish(template, ada, group("research"));
    expect(publish(toResearch.ok ? toResearch.resource : template, ada, server)).toEqual({ ok: false, reason: "Only a server admin can share with the whole server." });
    const toServer = toResearch.ok ? publish(toResearch.resource, owner, server) : toResearch;
    expect(toServer.ok && toServer.resource.home).toEqual(user("ada@example.com"));
    expect(toServer.ok && toServer.resource.offers).toEqual([group("research"), server]);
    expect(toServer.ok && canSee(bea, toServer.resource)).toBe(true);
    expect(toServer.ok && canSee(cy, toServer.resource)).toBe(true);
    const created = toServer.ok ? instantiateHome(toServer.resource, bea) : toServer;
    expect(created).toEqual({ ok: true, home: user("bea@example.com") });
    expect(toServer.ok && toServer.resource.home).toEqual(user("ada@example.com"));
  });

  it("moves a model instead of offering it, and makes a resource private again", () => {
    const model = resource({ kind: "model", home: user("ada@example.com"), offers: [server] });
    const shared = publish(model, ada, group("research"));
    expect(shared.ok && shared.resource).toMatchObject({ home: group("research"), offers: undefined });
    const privately = shared.ok ? makePrivate(shared.resource, ada) : shared;
    expect(privately.ok && privately.resource.home).toEqual(user("ada@example.com"));
    expect(makePrivate(model, cy)).toEqual({ ok: false, reason: "Only the owner or an admin of this resource can make it private." });
  });
});

describe("models, folders and settings", () => {
  const personal = resource({ kind: "model", home: user("ada@example.com") });
  const research = resource({ kind: "model", home: group("research"), ownerId: "ada@example.com" });
  const shared = resource({ kind: "model", home: server, ownerId: "owner@example.com" });

  it("lets a bot use its own home's models and the server's models", () => {
    expect(modelAllowed(user("ada@example.com"), personal)).toBe(true);
    expect(modelAllowed(user("bea@example.com"), personal)).toBe(false);
    expect(modelAllowed(group("research"), personal)).toBe(false);
    expect(modelAllowed(group("research"), research)).toBe(true);
    expect(modelAllowed(group("sales"), research)).toBe(false);
    expect(modelAllowed(user("ada@example.com"), research)).toBe(false);
    expect(modelAllowed(user("cy@example.com"), shared)).toBe(true);
    expect(modelAllowed(group("sales"), shared)).toBe(true);
    expect(modelAllowed(user("ada@example.com"), resource({ kind: "template", home: server }))).toBe(false);
  });

  it("shares a folder only inside one home", () => {
    expect(folderVisible(group("research"), group("research"))).toBe(true);
    expect(folderVisible(group("research"), group("sales"))).toBe(false);
    expect(folderVisible(user("ada@example.com"), group("research"))).toBe(false);
    expect(folderVisible(server, server)).toBe(true);
  });

  it("applies the model's settings, then the bot's, with the bot winning on a clash", () => {
    expect(effectiveSettings(
      { env: { TOOL: "model", SHARED: "model" }, permissions: { deny: ["Read"] } },
      { env: { TOOL: "bot" }, permissions: { allow: ["Edit"] } },
    )).toEqual({
      env: { TOOL: "bot", SHARED: "model" },
      permissions: { deny: ["Read"], allow: ["Edit"] },
    });
    expect(effectiveSettings(null, { hooks: { Stop: [] } })).toEqual({ hooks: { Stop: [] } });
    expect(effectiveSettings({ env: { TOOL: "model" } }, null)).toEqual({ env: { TOOL: "model" } });
  });
});
