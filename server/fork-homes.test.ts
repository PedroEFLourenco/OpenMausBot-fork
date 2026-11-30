import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createForkHomes } from "./fork-homes.ts";
import { withHomesVisibility } from "./fork-homes-visibility.ts";
import type { Person } from "./fork-scopes.ts";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-fork-homes-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const owner: Person = { userId: "owner@example.com", serverAdmin: true, groups: [] };

describe("fork homes store", () => {
  it("creates a group, homes an agent, and hides it from outsiders", () => {
    const homes = createForkHomes(dir);
    const group = homes.createGroup({ name: "Research", adminId: "ada@example.com" }, owner);
    expect(group.ok).toBe(true);
    if (!group.ok) return;
    homes.setMember(group.group.id, "bea@example.com", "contributor", {
      userId: "ada@example.com", groups: [{ groupId: group.group.id, role: "admin" }],
    });
    homes.homeAgent("bot-1", "ada@example.com", { kind: "group", groupId: group.group.id }, "Alpha");
    const bea = homes.personOf({ email: "bea@example.com" })!;
    const cy = homes.personOf({ email: "cy@example.com" })!;
    expect(homes.seesAgent(bea, "bot-1")).toBe(true);
    expect(homes.seesAgent(cy, "bot-1")).toBe(false);
    expect(homes.enabled()).toBe(true);
  });

  it("keeps invites hashed, single use, email-bound and lockout-backed", () => {
    const homes = createForkHomes(dir);
    const group = homes.createGroup({ name: "Research", adminId: "ada@example.com" }, owner);
    expect(group.ok).toBe(true);
    if (!group.ok) return;
    const invite = homes.createInvite({
      email: "bea@example.com",
      grant: { groups: [{ groupId: group.group.id, role: "contributor" }] },
    }, owner);
    expect(invite.ok).toBe(true);
    if (!invite.ok) return;
    expect(invite.code.length).toBeGreaterThan(8);
    expect(JSON.stringify(homes.listInvites(owner))).not.toContain(invite.code);
    expect(homes.redeemInvite(invite.code, "wrong@example.com", "1.1.1.1").ok).toBe(false);
    const first = homes.redeemInvite(invite.code, "bea@example.com", "1.1.1.1");
    expect(first.ok).toBe(true);
    expect(homes.redeemInvite(invite.code, "bea@example.com", "1.1.1.1").ok).toBe(false);
    expect(homes.personOf({ email: "bea@example.com" })?.groups).toEqual([
      { groupId: group.group.id, role: "contributor" },
    ]);
    for (let i = 0; i < 5; i++) homes.redeemInvite("bogus", "bea@example.com", "2.2.2.2");
    const locked = homes.redeemInvite("still-bogus", "bea@example.com", "2.2.2.2");
    expect(locked).toMatchObject({ ok: false, status: 429 });
  });

  it("creates a user with a grant and scopes models and folders by home", () => {
    const homes = createForkHomes(dir);
    const group = homes.createGroup({ name: "Research", adminId: "ada@example.com" }, owner);
    expect(group.ok).toBe(true);
    if (!group.ok) return;
    const user = homes.createUser({
      email: "bea@example.com",
      grant: { groups: [{ groupId: group.group.id, role: "contributor" }] },
    }, owner);
    expect(user).toEqual({ ok: true, email: "bea@example.com", grant: { groups: [{ groupId: group.group.id, role: "contributor" }] } });
    const personal = homes.putModel({
      name: "Ada Claude", instanceId: "claude", model: "sonnet", home: { kind: "user", userId: "ada@example.com" },
    }, { userId: "ada@example.com", groups: [{ groupId: group.group.id, role: "admin" }] });
    expect(personal.ok).toBe(true);
    const shared = homes.putModel({
      name: "Server Claude", instanceId: "claude", model: "opus", home: { kind: "server" },
    }, owner);
    expect(shared.ok).toBe(true);
    homes.homeAgent("ada-bot", "ada@example.com");
    homes.homeAgent("group-bot", "ada@example.com", { kind: "group", groupId: group.group.id });
    expect(homes.modelAllowed("ada-bot", personal.ok ? personal.resource.id : "")).toBe(true);
    expect(homes.modelAllowed("group-bot", personal.ok ? personal.resource.id : "")).toBe(false);
    expect(homes.modelAllowed("group-bot", shared.ok ? shared.resource.id : "")).toBe(true);
    expect(homes.folderVisible("ada-bot", "group-bot")).toBe(false);
    expect(homes.folderVisible("group-bot", "group-bot")).toBe(true);
  });

  it("applies a template as a private agent and merges settings files", () => {
    const homes = createForkHomes(dir);
    const template = homes.putTemplate({
      name: "Researcher", slug: "researcher", home: { kind: "server" },
    }, owner);
    expect(template.ok).toBe(true);
    if (!template.ok) return;
    const applied = homes.applyTemplate(template.resource.id, "new-bot", {
      userId: "bea@example.com", groups: [],
    }, "Bea's copy");
    expect(applied.ok && applied.home).toEqual({ kind: "user", userId: "bea@example.com" });
    const model = homes.putModel({
      name: "Server", instanceId: "claude", model: "opus", home: { kind: "server" },
    }, owner);
    expect(model.ok).toBe(true);
    if (!model.ok) return;
    expect(homes.putSettingsFile(`model:${model.resource.id}`, { env: { TOOL: "model", SHARED: "m" } }, owner).ok).toBe(true);
    expect(homes.putSettingsFile("bot:new-bot", { env: { TOOL: "bot" } }, {
      userId: "bea@example.com", groups: [],
    }).ok).toBe(true);
    expect(homes.settingsForTurn("new-bot", model.resource.id)).toEqual({
      env: { TOOL: "bot", SHARED: "m" },
    });
  });

  it("wraps VisibleSet so a private agent stays hidden", () => {
    const homes = createForkHomes(dir);
    homes.homeAgent("secret", "ada@example.com");
    const person: Person = { userId: "bea@example.com", groups: [] };
    const base = {
      bot: (id: string) => id === "secret" || id === "open",
      everything: false,
    };
    const wrapped = withHomesVisibility(base as never, homes, person);
    expect(wrapped.bot("secret")).toBe(false);
    expect(wrapped.bot("open")).toBe(true);
  });
});
