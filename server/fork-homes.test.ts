import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createForkHomes, homeForCreatedBot, INSTANCE_OWNER_EMAIL, mayClaimBot } from "./fork-homes.ts";
import { homesAdmit } from "./fork-homes-visibility.ts";
import { createVisibilityHost, type VisibilityHostDeps } from "./host/visibility-host.ts";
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
      files: {
        "skills/cite/SKILL.md": "---\nname: cite\ndescription: Cite sources.\n---\n\nAlways cite.\n",
        "skills/cite/notes.md": "Prefer primary sources.\n",
      },
    }, owner);
    expect(template.ok).toBe(true);
    if (!template.ok) return;
    homes.homeAgent("new-bot", "bea@example.com", { kind: "user", userId: "bea@example.com" });
    const applied = homes.applyTemplate(template.resource.id, "new-bot", {
      userId: "bea@example.com", groups: [],
    }, "Bea's copy");
    expect(applied.ok && applied.home).toEqual({ kind: "user", userId: "bea@example.com" });
    expect(applied.ok && applied.skills).toEqual([
      expect.objectContaining({
        name: "cite",
        source: "package:researcher",
        files: expect.arrayContaining([
          expect.objectContaining({ path: "SKILL.md" }),
          expect.objectContaining({ path: "notes.md", content: "Prefer primary sources.\n" }),
        ]),
      }),
    ]);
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

  it("keeps template files inside their own id and refuses another kind or owner", () => {
    const homes = createForkHomes(dir);
    const skill = (body: string) => `---\nname: cite\ndescription: Cite sources.\n---\n\n${body}\n`;
    const first = homes.putTemplate({
      id: "template-a", name: "A", slug: "shared-slug", home: { kind: "server" },
      files: { "skills/cite/SKILL.md": skill("Alpha") },
    }, owner);
    const second = homes.putTemplate({
      id: "template-b", name: "B", slug: "shared-slug", home: { kind: "server" },
      files: { "skills/cite/SKILL.md": skill("Beta") },
    }, owner);
    expect(first.ok && second.ok).toBe(true);
    expect(readFileSync(join(homes.templatesRoot(), "template-a", "skills/cite/SKILL.md"), "utf8")).toContain("Alpha");
    expect(readFileSync(join(homes.templatesRoot(), "template-b", "skills/cite/SKILL.md"), "utf8")).toContain("Beta");
    const escaped = join(dir, "escaped.txt");
    const attack = homes.putTemplate({
      id: "template-a", name: "A", slug: "shared-slug", home: { kind: "server" },
      files: { "../../escaped.txt": "nope", "skills/../secret.md": "nope" },
    }, owner);
    expect(attack.ok).toBe(false);
    expect(existsSync(escaped)).toBe(false);
    expect(readFileSync(join(homes.templatesRoot(), "template-a", "skills/cite/SKILL.md"), "utf8")).toContain("Alpha");

    homes.homeAgent("bot-9", "ada@example.com");
    expect(homes.putModel({
      id: "bot-9", name: "Stolen", instanceId: "claude", model: "sonnet", home: { kind: "server" },
    }, owner).ok).toBe(false);
    expect(homes.resource("bot-9")).toMatchObject({ kind: "agent", ownerId: "ada@example.com" });
    const ada: Person = { userId: "ada@example.com", groups: [] };
    const bea: Person = { userId: "bea@example.com", groups: [] };
    expect(homes.putModel({
      id: "m-own", name: "Ada", instanceId: "claude", model: "sonnet", home: { kind: "user", userId: "ada@example.com" },
    }, ada).ok).toBe(true);
    expect(homes.putModel({
      id: "m-own", name: "Bea", instanceId: "claude", model: "sonnet", home: { kind: "user", userId: "bea@example.com" },
    }, bea).ok).toBe(false);
    expect(homes.resource("m-own")?.ownerId).toBe("ada@example.com");
    expect(() => homes.homeAgent("m-own", "ada@example.com")).toThrow(/another resource/);
    expect(() => homes.homeAgent("bot-9", "bea@example.com")).toThrow(/already has a home/);
    const template = homes.putTemplate({ name: "Copy", slug: "copy", home: { kind: "server" } }, owner);
    expect(template.ok).toBe(true);
    if (!template.ok) return;
    expect(homes.applyTemplate(template.resource.id, "missing-bot", bea)).toMatchObject({
      ok: false, reason: "A server admin has to give that bot a home before a template can be applied.",
    });
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "claude", model: "sonnet" })).toBe(true);
    expect(homes.putModel({
      id: "m-cy", name: "Cy", instanceId: "claude", model: "opus", home: { kind: "user", userId: "cy@example.com" },
    }, owner).ok).toBe(true);
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "claude", model: "opus" })).toBe(true);
    expect(homes.putModel({
      id: "m-server-opus", name: "Server opus", instanceId: "claude", model: "opus", home: { kind: "server" },
    }, owner).ok).toBe(true);
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "claude", model: "opus" })).toBe(true);
    expect(homes.putModel({
      id: "m-ada-opus", name: "Ada opus", instanceId: "claude", model: "opus", home: { kind: "user", userId: "ada@example.com" },
    }, ada).ok).toBe(true);
    expect(homes.putSettingsFile("model:m-server-opus", { env: { FROM: "server" } }, owner).ok).toBe(true);
    expect(homes.putSettingsFile("model:m-ada-opus", { env: { FROM: "ada" } }, ada).ok).toBe(true);
    expect(homes.modelForSelection("bot-9", { instanceId: "claude", model: "opus" })?.id).toBe("m-ada-opus");
    expect(homes.settingsForTurn("bot-9", "m-ada-opus")).toEqual({ env: { FROM: "ada" } });
    const moved = homes.putModel({
      id: "m-ada-opus", name: "Ada opus", instanceId: "claude", model: "opus", home: { kind: "server" },
    }, owner);
    expect(moved.ok && moved.settingsCleared).toBe(true);
    expect(homes.settingsFile("model:m-ada-opus")).toBeNull();
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "claude", model: "haiku" })).toBe(false);
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "other-engine", model: "haiku" })).toBe(true);
    expect(homes.putInstance({ instanceId: "cy-claude", home: { kind: "user", userId: "cy@example.com" } }, bea).ok).toBe(false);
    expect(homes.putInstance({ instanceId: "cy-claude", home: { kind: "user", userId: "cy@example.com" } }, owner).ok).toBe(true);
    homes.homeAgent("cy-bot", "cy@example.com");
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "cy-claude", model: "opus" })).toBe(false);
    expect(homes.modelSelectionAllowed("cy-bot", { instanceId: "cy-claude", model: "haiku" })).toBe(true);
    expect(homes.putSettingsFile("model:m-own", { env: { FROM: "ada" }, hooks: { PreToolUse: [] } }, ada).ok).toBe(true);
    const sharedModel = homes.publish("m-own", { kind: "server" }, owner);
    expect(sharedModel.ok && sharedModel.settingsCleared).toBe(true);
    expect(homes.settingsFile("model:m-own")).toBeNull();
    expect(homes.applyTemplate(template.resource.id, "bot-9", bea)).toMatchObject({ ok: false, reason: "You can't edit that bot." });
    expect(mayClaimBot(null, bea)).toEqual({ ok: false, reason: "That bot does not exist." });
    expect(mayClaimBot({ createdBy: "ada@example.com" }, bea).ok).toBe(false);
    expect(mayClaimBot({ createdBy: "bea@example.com" }, bea).ok).toBe(true);
    expect(mayClaimBot({}, owner).ok).toBe(true);
    expect(homes.settingsAccess("nope", ada)).toMatchObject({ ok: false, status: 400 });
    expect(homes.settingsAccess("bot:missing", ada)).toMatchObject({ ok: false, status: 403 });
    expect(homes.settingsAccess("bot:bot-9", bea)).toMatchObject({ ok: false, status: 403 });
    expect(homes.settingsAccess("bot:bot-9", ada).ok).toBe(true);
    expect(homes.knownEmail("ada@example.com")).toBe(true);
    expect(homes.knownEmail("not-an-email")).toBe(true);
    expect(homes.knownEmail("new@example.com")).toBe(false);
    expect(homes.putModel({
      id: "claude-2", name: "Squat", instanceId: "claude", model: "sonnet", home: { kind: "user", userId: "bea@example.com" },
    }, bea).ok).toBe(true);
    homes.ensureServerInstance("claude-2");
    expect(homes.putInstance({ instanceId: "claude-2", home: { kind: "user", userId: "ada@example.com" } }, owner).ok).toBe(true);
    expect(homes.modelSelectionAllowed("cy-bot", { instanceId: "claude-2", model: "sonnet" })).toBe(false);
    expect(homes.modelSelectionAllowed("bot-9", { instanceId: "claude-2", model: "sonnet" })).toBe(true);
    expect(homes.makePrivate("instance:claude-2", owner)).toMatchObject({ ok: false, reason: "An engine instance's home is set by a server admin." });
    expect(homes.publish("instance:claude-2", { kind: "server" }, owner)).toMatchObject({ ok: false, reason: "An engine instance's home is set by a server admin." });
    homes.forgetAgent("bot-9");
    expect(homes.resource("bot-9")).toBeNull();
    expect(homes.createInvite({ email: "new@example.com", grant: { agents: ["bot-9"] } }, owner).ok).toBe(false);
    expect(homes.createInvite({ email: INSTANCE_OWNER_EMAIL, grant: { groups: [] } }, owner)).toMatchObject({ ok: false, reason: "That address can't be invited." });
    expect(homeForCreatedBot("everyone", { userId: "owner@example.com", serverAdmin: true })).toMatchObject({ ok: true, home: { kind: "server" } });
    expect(homeForCreatedBot("admins", { userId: "owner@example.com", serverAdmin: true })).toMatchObject({ ok: true, home: { kind: "user", userId: "owner@example.com" } });
    expect(homeForCreatedBot({ people: ["bea@example.com"] }, { userId: "owner@example.com", serverAdmin: true }).ok).toBe(false);
    expect(homeForCreatedBot({ people: ["Ada@Example.com"] }, { userId: "ada@example.com", serverAdmin: false })).toMatchObject({ ok: true, home: { kind: "user", userId: "ada@example.com" } });
    expect(homeForCreatedBot({ people: ["ada@example.com", "bob@example.com"] }, { userId: "ada@example.com", serverAdmin: false }).ok).toBe(false);
    homes.homeAgent("kept", "ada@example.com");
    homes.homeAgent("gone", "ada@example.com");
    expect(homes.putSettingsFile("bot:gone", { a: 1 }, ada).ok).toBe(true);
    const saved = readFileSync(homes.file(), "utf8");
    expect(createForkHomes(dir).resource("gone")?.id).toBe("gone");
    writeFileSync(homes.file(), "{");
    createForkHomes(dir).forgetAgent("gone");
    expect(readFileSync(homes.file(), "utf8")).toBe("{");
    writeFileSync(homes.file(), saved);
    const restored = createForkHomes(dir);
    expect(restored.resource("gone")).toBeNull();
    expect(restored.resource("kept")?.id).toBe("kept");
    expect(restored.settingsFile("bot:gone")).toBeNull();
  });

  it("refuses a full invite list and a corrupt record without wiping either", () => {
    const homes = createForkHomes(dir);
    const group = homes.createGroup({ name: "Research", adminId: "ada@example.com" }, owner);
    expect(group.ok).toBe(true);
    if (!group.ok) return;
    const raw = JSON.parse(readFileSync(homes.file(), "utf8")) as { invites: unknown[] };
    raw.invites = Array.from({ length: 1000 }, (_, index) => ({
      id: `invite-${index}`,
      email: `person${index}@example.com`,
      codeHash: "ab".repeat(32),
      grant: { groups: [{ groupId: group.group.id, role: "contributor" }] },
      createdBy: "owner@example.com",
      createdAt: 1,
      expiresAt: Date.now() + 86_400_000,
    }));
    writeFileSync(homes.file(), `${JSON.stringify(raw)}\n`);
    const full = createForkHomes(dir);
    const refused = full.createInvite({
      email: "new@example.com",
      grant: { groups: [{ groupId: group.group.id, role: "contributor" }] },
    }, owner);
    expect(refused.ok).toBe(false);
    expect(full.listGroups().map((one) => one.name)).toEqual(["Research"]);
    const used = JSON.parse(readFileSync(full.file(), "utf8")) as { invites: Array<{ usedAt?: number }> };
    for (const invite of used.invites) invite.usedAt = 1;
    writeFileSync(full.file(), `${JSON.stringify(used)}\n`);
    const pruned = createForkHomes(dir);
    expect(pruned.createInvite({
      email: "new@example.com",
      grant: { groups: [{ groupId: group.group.id, role: "contributor" }] },
    }, owner).ok).toBe(true);
    expect(pruned.listGroups()).toHaveLength(1);

    writeFileSync(join(dir, "fork-homes.json"), "{");
    let clock = 1_000;
    const broken = createForkHomes(dir, () => clock);
    const person: Person = { userId: "bea@example.com", groups: [] };
    expect(broken.readable()).toBe(false);
    expect(broken.enabled()).toBe(true);
    expect(broken.seesAgent(person, "bot-9")).toBe(false);
    expect(broken.createGroup({ name: "Wiped", adminId: "ada@example.com" }, owner).ok).toBe(false);
    expect(readFileSync(join(dir, "fork-homes.json"), "utf8")).toBe("{");
    expect(broken.selectionRefusal("open", { instanceId: "claude", model: "sonnet" })).toBe("The homes record can't be read.");
    broken.forgetAgent("kept-bot");
    expect(visibleTo(broken, [{ id: "open", threadId: "t-open" }], { kind: "member", email: "bea@example.com" }).bot("open")).toBe(false);
    writeFileSync(join(dir, "fork-homes.json"), `${JSON.stringify({
      v: 1, groups: [], invites: [],
      resources: [{ id: "kept-bot", kind: "agent", home: { kind: "user", userId: "ada@example.com" }, ownerId: "ada@example.com" }],
      settingsFiles: [{ key: "bot:kept-bot", body: { a: 1 }, uploadedBy: "ada@example.com", uploadedAt: 1 }],
    })}\n`);
    expect(broken.readable()).toBe(false);
    clock += 2_000;
    expect(broken.readable()).toBe(true);
    expect(broken.resource("kept-bot")).toBeNull();
    expect(broken.settingsFile("bot:kept-bot")).toBeNull();
    expect(broken.selectionRefusal("open", { instanceId: "claude", model: "sonnet" })).toBeNull();
  });

  it("hides a recorded agent on a real VisibleSet and shows one shared with the group", () => {
    const homes = createForkHomes(dir);
    const group = homes.createGroup({ name: "Research", adminId: "ada@example.com" }, owner);
    expect(group.ok).toBe(true);
    if (!group.ok) return;
    homes.setMember(group.group.id, "bea@example.com", "contributor", {
      userId: "ada@example.com", groups: [{ groupId: group.group.id, role: "admin" }],
    });
    homes.homeAgent("secret", "ada@example.com");
    homes.homeAgent("shared", "ada@example.com", { kind: "group", groupId: group.group.id });
    const beaViewer = { kind: "member" as const, email: "bea@example.com" };
    const openBots = [
      { id: "secret", threadId: "t-secret", tasks: [{ threadId: "t-secret" }] },
      { id: "open", threadId: "t-open", tasks: [{ threadId: "t-open" }] },
    ];
    const hidden = visibleTo(homes, openBots, beaViewer);
    expect(hidden.everything).toBe(false);
    expect(hidden.bot("secret")).toBe(false);
    expect(hidden.thread("t-secret")).toBe(false);
    expect(hidden.hides("t-secret")).toBe(true);
    expect(hidden.level("secret")).toBe("none");
    expect(hidden.bot("open")).toBe(true);
    expect(hidden.thread("t-open")).toBe(true);

    const sharedBots = [
      ...openBots,
      { id: "shared", threadId: "t-shared", visibility: { people: ["ada@example.com"] }, tasks: [{ threadId: "t-shared" }] },
    ];
    const shown = visibleTo(homes, sharedBots, beaViewer);
    expect(shown.bot("shared")).toBe(true);
    expect(shown.thread("t-shared")).toBe(true);
    expect(shown.level("shared")).toBe("chat");
    expect(shown.hides("t-shared")).toBe(false);
    expect(shown.bot("secret")).toBe(false);
    expect(visibleTo(homes, sharedBots, { kind: "all" }).bot("secret")).toBe(true);

    const host = visibilityHost(homes, sharedBots);
    expect(host.visibleTo(beaViewer).bot("secret")).toBe(false);
    expect(host.visibleTo({ kind: "member" }).bot("secret")).toBe(false);
    expect(host.visibleTo({ kind: "member" }).bot("open")).toBe(true);
  });
});

type ListedBot = { id: string; threadId: string; visibility?: unknown; tasks?: Array<{ threadId: string }> };

function visibilityHost(homes: ReturnType<typeof createForkHomes>, bots: ListedBot[]) {
  return createVisibilityHost({
    store: (() => ({
      get bots() { return bots; },
      get groups() { return []; },
      bot: (id: string) => bots.find((bot) => bot.id === id),
      group: () => undefined,
      botByThread: (threadId: string) => bots.find((bot) => bot.threadId === threadId || bot.tasks?.some((task) => task.threadId === threadId)),
      groupByThread: () => undefined,
      patchGroup: () => undefined,
    })) as unknown as VisibilityHostDeps["store"],
    routines: () => null,
    team: false,
    audiencesFor: () => undefined,
    threadsReferencing: () => [],
    admitBot: (viewer) => homesAdmit(homes, viewer, { cloudTeam: false, hosted: false }),
  });
}

function visibleTo(homes: ReturnType<typeof createForkHomes>, bots: ListedBot[], viewer: { kind: "all" | "member"; email?: string }) {
  return visibilityHost(homes, bots).visibleTo(viewer);
}
