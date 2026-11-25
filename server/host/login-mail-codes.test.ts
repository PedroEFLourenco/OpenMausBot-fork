import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../config.ts";
import { GMAIL_FETCH_TOOL, GMAIL_MESSAGE_TOOL, OUTLOOK_LIST_TOOL, OUTLOOK_MESSAGE_TOOL } from "../connected-reads.ts";
import type { EmailAccount } from "../email/store.ts";
import type { EmailCodeAsk } from "../login-fill.ts";
import { createLoginMailCodes, MAIL_CARD_FILE, type LoginMailCodesDeps } from "./login-mail-codes.ts";

const NOW = 1_700_000_000_000;
const CODE = "483920";
const turn = { botId: "b1", threadId: "t1", generation: "g1" };
const bot = { id: "b1", name: "Ada" };
const ada = { composio: { apiKey: "team-project-key", userId: "omb_team_p_ada" } };

type Frame = { id?: unknown; method?: string; params?: { name?: string; arguments?: { tools?: Array<Record<string, unknown>> } } };
type Relayed = Awaited<ReturnType<LoginMailCodesDeps["composio"]["relayMcp"]>>;
// Google's own answer for a message that is gone, as Composio passes it on.
const NOT_FOUND = "Requested entity was not found.";
const field = (value: unknown, name: string): unknown => (value && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined);

/** Connected Gmail and Outlook mailboxes behind the app tools' MCP endpoint, answered as Composio's multi-execute tool does. */
function fakeMailboxes() {
  const mail = {
    connected: { gmail: true } as Record<string, boolean>,
    /** Composio GMAIL_FETCH_EMAILS messages. */
    emails: [] as unknown[],
    /** Microsoft Graph message resources, as Composio's Outlook tools pass them on. */
    outlook: [] as unknown[],
    calls: [] as Array<{ tool: string; arguments: unknown; item: Record<string, unknown> }>,
  };
  const answer = (slug: string, args: unknown): { data: unknown } | { error: string } => {
    if (slug === GMAIL_FETCH_TOOL) {
      const after = Number(/after:(\d+)/.exec(String(field(args, "query")))?.[1] ?? 0) * 1000;
      return { data: { messages: mail.emails.filter((message) => Date.parse(String(field(message, "messageTimestamp"))) >= after) } };
    }
    if (slug === GMAIL_MESSAGE_TOOL) {
      const message = mail.emails.find((one) => field(one, "messageId") === field(args, "message_id"));
      return message ? { data: message } : { error: NOT_FOUND };
    }
    if (slug === OUTLOOK_LIST_TOOL) {
      const after = Date.parse(String(field(args, "received_date_time_ge")));
      return { data: { value: mail.outlook.filter((message) => Date.parse(String(field(message, "receivedDateTime"))) >= after) } };
    }
    if (slug === OUTLOOK_MESSAGE_TOOL) {
      const message = mail.outlook.find((one) => field(one, "id") === field(args, "message_id"));
      return message ? { data: message } : { error: NOT_FOUND };
    }
    return { data: { id: `fake-${slug.toLowerCase()}` } };
  };
  const result = (frame: Frame): unknown => {
    if (frame.method === "initialize") return { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake-mailboxes", version: "1" } };
    if (frame.method === "tools/list") return { tools: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object" } }] };
    if (frame.method !== "tools/call") return {};
    const item = frame.params?.arguments?.tools?.[0] ?? {};
    const slug = String(item.tool_slug ?? "");
    mail.calls.push({ tool: slug, arguments: item.arguments, item });
    const outcome = answer(slug, item.arguments);
    const response = "data" in outcome ? { successful: true, data: outcome.data, error: null } : { successful: false, data: null, error: outcome.error };
    return { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results: [{ tool_slug: slug, response }] }, error: null }) }] };
  };
  const relay = (payload: unknown): Relayed => {
    const frame = payload as Frame;
    if (frame.id === undefined) return { status: 202, bytes: new Uint8Array(), contentType: "application/json" };
    const bytes = new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: result(frame) }));
    return { status: 200, bytes, contentType: "application/json", ...(frame.method === "initialize" ? { transportSessionId: "fake-session" } : {}) };
  };
  return Object.assign(mail, { relay });
}

function ask(over: Partial<EmailCodeAsk> = {}): EmailCodeAsk {
  let clock = NOW;
  return { site: "acme.test", boxes: 1, askedAt: NOW, via: "email", now: () => clock, sleep: async (ms) => { clock += ms; }, ...over };
}

const gmailMail = (over: Record<string, unknown> = {}) => ({
  messageId: "m1", threadId: "t", messageTimestamp: new Date(NOW + 2_000).toISOString(), sender: "Acme <no-reply@acme.test>", subject: "Your code",
  payload: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: Buffer.from(`Your verification code is ${CODE}`).toString("base64url") } }] },
  ...over,
});

function setup(over: Partial<LoginMailCodesDeps> = {}) {
  const fake = fakeMailboxes();
  /** The Composio user of each relayed call made as a member rather than as the team. */
  const relayed: string[] = [];
  const connectCard = vi.fn<LoginMailCodesDeps["connectCard"]>(async () => ({ status: 200, body: { messageIds: ["c1"] } }));
  const deps: LoginMailCodesDeps = {
    dataDir: mkdtempSync(join(tmpdir(), "omb-mail-codes-")),
    cfg: () => ({}) as AppConfig,
    composio: {
      configured: () => true,
      connectedServices: async () => Object.fromEntries(Object.entries(fake.connected).map(([slug, connected]) => [slug, { connected, accounts: [] }])) as never,
      relayMcp: async (cfg, payload) => {
        if (cfg.composio?.userId) relayed.push(cfg.composio.userId);
        return fake.relay(payload);
      },
    },
    personApps: () => [],
    turnPerson: () => null,
    appsAccess: () => null,
    appAllowed: () => true,
    imapAccounts: () => [],
    imapGuard: async ({ host }) => ({ host }),
    unattended: () => false,
    connectCard,
    ...over,
  };
  return { codes: createLoginMailCodes(deps), deps, relayed, connectCard, fake };
}

describe("emailed codes through a connected Gmail", () => {
  it("reads a full message only for a matching sender, and returns the code", async () => {
    const { codes, fake } = setup();
    fake.emails = [gmailMail()];
    expect(await codes.find(bot, turn, ask(), () => true)).toMatchObject({ kind: "code", code: CODE });
    expect(fake.calls.find((call) => call.tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID")?.arguments).toMatchObject({ format: "full" });
  });

  it("does not open the body of a message from another site", async () => {
    const { codes, fake } = setup();
    fake.emails = [gmailMail({ sender: "no-reply@evil.test" })];
    expect(await codes.find(bot, turn, ask(), () => true)).toEqual({ kind: "miss", why: "wrong-sender" });
    expect(fake.calls.some((call) => call.tool === "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID")).toBe(false);
  });

  it("will not hand the same code out twice", async () => {
    const { codes, fake } = setup();
    fake.emails = [gmailMail()];
    const first = await codes.find(bot, turn, ask(), () => true);
    if (first.kind !== "code") throw new Error("expected a code");
    first.typed();
    expect(await codes.find(bot, turn, ask({ askedAt: NOW }), () => true)).toEqual({ kind: "miss", why: "used" });
  });

  it("treats a Gmail answer of another shape as unreadable, never as a code", async () => {
    const { codes, fake } = setup();
    fake.emails = [gmailMail({ payload: undefined })];
    expect(await codes.find(bot, turn, ask(), () => true)).toEqual({ kind: "miss", why: "unreadable" });
  });
});

describe("emailed codes through a connected Outlook", () => {
  it("reads the list and the message", async () => {
    const { codes, fake } = setup();
    fake.connected = { gmail: false, outlook: true };
    fake.outlook = [{ id: "o1", subject: "Code", receivedDateTime: new Date(NOW + 2_000).toISOString(), from: { emailAddress: { name: "Acme", address: "no-reply@acme.test" } }, body: { contentType: "html", content: `<p>Your code is <b>${CODE}</b></p>` } }];
    expect(await codes.find(bot, turn, ask(), () => true)).toMatchObject({ kind: "code", code: CODE });
    expect(fake.calls.find((call) => call.tool === "OUTLOOK_LIST_MESSAGES")?.arguments).toMatchObject({ user_id: "me", folder: "inbox", top: 20 });
    expect(fake.calls.find((call) => call.tool === "OUTLOOK_GET_MESSAGE")?.arguments).toMatchObject({ user_id: "me", message_id: "o1" });
  });
});

describe("emailed codes through an IMAP mailbox", () => {
  it("lists by arrival and reads only the matching message", async () => {
    const account = { address: "ada@acme.test" } as EmailAccount;
    const readMessage = vi.fn(async () => ({ text: `Your code is ${CODE}` }) as never);
    const { codes } = setup({
      composio: { configured: () => false, connectedServices: async () => ({}), relayMcp: async () => { throw new Error("no relay"); } },
      imapAccounts: () => [account],
      run: { recentInbox: async () => [{ uid: 7, at: NOW + 2_000, from: "no-reply@acme.test", subject: "Code" }, { uid: 8, at: NOW + 2_000, from: "x@evil.test", subject: "Hello" }], readMessage },
    });
    expect(await codes.find(bot, turn, ask(), () => true)).toMatchObject({ kind: "code", code: CODE });
    expect(readMessage).toHaveBeenCalledOnce();
    expect(readMessage.mock.calls[0]![2 as never]).toMatchObject({ uid: 7, mailbox: "INBOX" });
  });
});

describe("no mailbox connected", () => {
  it("answers no-mailbox, and shows the Gmail card once ever for this person", async () => {
    const { codes, fake, deps, connectCard } = setup();
    fake.connected = { gmail: false };
    expect(await codes.find(bot, turn, ask(), () => true)).toEqual({ kind: "no-mailbox" });
    expect(await codes.offerConnect(bot, turn)).toEqual({ shown: true });
    expect(connectCard).toHaveBeenCalledWith(turn, expect.objectContaining({ items: ["gmail"], botId: "b1", threadId: "t1" }));
    expect(await codes.offerConnect(bot, turn)).toEqual({ shown: false });
    expect(connectCard).toHaveBeenCalledOnce();
    expect(existsSync(join(deps.dataDir, MAIL_CARD_FILE))).toBe(true);
    expect(readFileSync(join(deps.dataDir, MAIL_CARD_FILE), "utf8")).toContain("home");
    const after = createLoginMailCodes({ ...deps });
    expect(await after.offerConnect(bot, turn)).toEqual({ shown: false });
    expect(connectCard).toHaveBeenCalledOnce();
  });

  it("does not ask when the page did not say the code was emailed", async () => {
    const { codes, fake } = setup();
    fake.connected = { gmail: false };
    expect(await codes.find(bot, turn, ask({ via: "unknown" }), () => true)).toEqual({ kind: "skip" });
  });

  it("offers no card to a routine, where nobody is there to press it", async () => {
    const { codes, connectCard } = setup({ unattended: () => true });
    expect(await codes.offerConnect(bot, turn)).toEqual({ shown: false });
    expect(connectCard).not.toHaveBeenCalled();
  });

  it("does not claim none is connected when the lookup failed", async () => {
    const { codes, deps } = setup();
    deps.composio.connectedServices = async () => { throw new Error("Composio is unavailable"); };
    expect(await codes.find(bot, turn, ask(), () => true)).toEqual({ kind: "miss", why: "unreadable" });
  });
});

describe("whose mailbox", () => {
  it("never reads a person's own Gmail on a Team Cloud turn that does not act for them", async () => {
    const { codes, fake, relayed } = setup({ personApps: () => ["gmail"], turnPerson: () => null, appsAccess: () => ada });
    fake.connected = { gmail: true };
    fake.emails = [gmailMail()];
    const answer = await codes.find(bot, turn, ask({ via: "unknown" }), () => true);
    expect(answer).toEqual({ kind: "skip" });
    expect(fake.calls).toEqual([]);
    expect(relayed).toEqual([]);
  });

  it("reads it as that person's own connection when the turn acts for them", async () => {
    const connected = vi.fn(async () => ({ gmail: { connected: true, accounts: [] } }) as never);
    const { codes, fake, relayed, deps } = setup({ personApps: () => ["gmail"], turnPerson: () => "p_ada", appsAccess: () => ada });
    deps.composio.connectedServices = connected;
    fake.emails = [gmailMail()];
    expect(await codes.find(bot, turn, ask(), () => true)).toMatchObject({ kind: "code", code: CODE });
    expect(connected).toHaveBeenCalledWith({ composio: ada.composio });
    expect(new Set(relayed)).toEqual(new Set([ada.composio.userId]));
  });

  it("passes on the team's plain line for a person's own Gmail, instead of a card", async () => {
    const line = 'Reply with this: "Connect your Gmail here: https://x"';
    const { codes } = setup({ personApps: () => ["gmail"], turnPerson: () => "p_ada", connectCard: async () => ({ status: 409, body: { error: line } }) });
    expect(await codes.offerConnect(bot, turn)).toEqual({ shown: false, line });
  });

  it("reads only the accounts a bot's limit allows, naming each, in an app with an account limit", async () => {
    const { codes, deps, fake } = setup();
    deps.composio.connectedServices = async () => ({ gmail: { connected: true, accounts: [{ id: "ca_work", status: "ACTIVE" }, { id: "ca_home", status: "ACTIVE" }] } }) as never;
    fake.emails = [gmailMail()];
    const limited = { ...bot, connectorScopes: { apps: { gmail: "read" as const }, accounts: { gmail: ["ca_home"] } } };
    expect(await codes.find(limited, turn, ask(), () => true)).toMatchObject({ kind: "code", code: CODE });
    expect(fake.calls.length).toBeGreaterThan(0);
    expect(new Set(fake.calls.map((call) => call.item.account))).toEqual(new Set(["ca_home"]));
  });

  it("names the allowed account even when it is the app's only one", async () => {
    const { codes, deps, fake } = setup();
    deps.composio.connectedServices = async () => ({ gmail: { connected: true, accounts: [{ id: "ca_home", status: "ACTIVE" }] } }) as never;
    fake.emails = [gmailMail()];
    const limited = { ...bot, connectorScopes: { apps: { gmail: "read" as const }, accounts: { gmail: ["ca_home"] } } };
    expect(await codes.find(limited, turn, ask(), () => true)).toMatchObject({ kind: "code", code: CODE });
    expect(new Set(fake.calls.map((call) => call.item.account))).toEqual(new Set(["ca_home"]));
  });

  it("reads nothing when none of the allowed accounts is connected", async () => {
    const { codes, deps, fake } = setup();
    deps.composio.connectedServices = async () => ({ gmail: { connected: true, accounts: [{ id: "ca_work", status: "ACTIVE" }] } }) as never;
    fake.emails = [gmailMail()];
    const limited = { ...bot, connectorScopes: { apps: { gmail: "read" as const }, accounts: { gmail: ["ca_home"] } } };
    expect(await codes.find(limited, turn, ask({ via: "unknown" }), () => true)).toEqual({ kind: "skip" });
    expect(fake.calls).toEqual([]);
  });

  it("respects a bot's own switches", async () => {
    const { codes, fake } = setup();
    fake.emails = [gmailMail()];
    expect(await codes.find({ ...bot, composio: false }, turn, ask({ via: "unknown" }), () => true)).toEqual({ kind: "skip" });
    expect(await codes.find({ ...bot, connectorTools: {} }, turn, ask({ via: "unknown" }), () => true)).toEqual({ kind: "skip" });
    expect(fake.calls).toEqual([]);
  });
});
