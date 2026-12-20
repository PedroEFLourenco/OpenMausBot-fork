import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppTriggerRequestService, type AppTriggerRequestCard, type AppTriggerRequestStore } from "./app-trigger-requests.ts";
import { eventCount } from "./app-events.ts";
import { BrokerError, type AppTriggerBroker, type BrokerEvent, type BrokerTriggerType } from "./app-trigger-broker.ts";
import { APP_EVENTS_OFF, AppTriggerManager, type AppTriggerManagerOptions } from "./app-triggers.ts";
import { eventRouter } from "./routine-events.ts";
import { createRoutineScripts, isolatedTools, withRoutineScripts } from "./host/routine-scripts.ts";
import { RoutineManager } from "./routines.ts";

const TYPES: Record<string, BrokerTriggerType> = {
  GMAIL_NEW_GMAIL_MESSAGE: {
    slug: "GMAIL_NEW_GMAIL_MESSAGE", toolkit: "gmail", name: "New Gmail message", description: "Fires on a new message", type: "poll",
    config: { type: "object", properties: { query: { type: "string" }, interval: { type: "number" } } },
    payload: { type: "object", properties: { sender: { type: "string" }, subject: { type: "string" } } },
  },
  SLACK_CHANNEL_MESSAGE_RECEIVED: { slug: "SLACK_CHANNEL_MESSAGE_RECEIVED", toolkit: "slack", name: "Slack message", description: "", type: "webhook", config: {}, payload: {} },
};
const NEEDS_SETUP = "GMAIL_OWN_ENDPOINT can't be used yet: this event needs webhook setup on our side first. Pick another event this app offers.";

type Instance = { slug: string; accountId: string; config: Record<string, unknown>; enabled: boolean; dropped: Record<string, { count: number; lastAt: number }> };

/** An app-event service in memory, with the Composio behaviour the manager relies on: an identical copy is shared and
 *  switched back on, the poll's cursor acknowledges the queue, and events past the daily limit are dropped and counted. */
function fakeAppEventService() {
  const instances = new Map<string, Instance>();
  const queue: BrokerEvent[] = [];
  const calls: string[] = [];
  const usage = { eventsPerDay: 500, eventsToday: 0 };
  const state = { reachable: true };
  let next = 0, seq = 0, acked = 0;
  const reach = (call: string) => {
    calls.push(call);
    if (!state.reachable) throw new BrokerError("connect ECONNREFUSED 127.0.0.1:9", 0);
  };
  const push = (kind: BrokerEvent["kind"], triggerId: string | null, data: Record<string, unknown>, id = `msg_${randomUUID()}`) => {
    queue.push({ seq: ++seq, id, kind, triggerId, receivedAt: Date.now(), event: { id, data } });
  };
  const broker: AppTriggerBroker = {
    async triggerType(slug) {
      reach(`triggerType ${slug}`);
      if (slug === "GMAIL_OWN_ENDPOINT") throw new BrokerError(NEEDS_SETUP, 400);
      return TYPES[slug] ?? null;
    },
    async create({ slug, connectedAccountId, config }) {
      reach(`create ${slug}`);
      const same = [...instances].find(([, instance]) =>
        instance.slug === slug && instance.accountId === connectedAccountId && JSON.stringify(instance.config) === JSON.stringify(config));
      if (same) {
        same[1].enabled = true;
        return { triggerId: same[0] };
      }
      const triggerId = `ti_${++next}`;
      instances.set(triggerId, { slug, accountId: connectedAccountId, config: structuredClone(config), enabled: true, dropped: {} });
      return { triggerId };
    },
    async setEnabled(triggerId, enabled) {
      reach(`setEnabled ${triggerId} ${enabled}`);
      const instance = instances.get(triggerId);
      if (!instance) throw new BrokerError("Trigger not found", 404);
      instance.enabled = enabled;
    },
    async remove(triggerId) {
      reach(`remove ${triggerId}`);
      instances.delete(triggerId);
    },
    async inventory() {
      reach("inventory");
      return {
        triggers: [...instances].map(([triggerId, instance]) => ({
          triggerId, slug: instance.slug, toolkit: TYPES[instance.slug]?.toolkit ?? "", connectedAccountId: instance.accountId,
          enabled: instance.enabled, remote: { state: instance.enabled ? "enabled" : "disabled" }, dropped: structuredClone(instance.dropped),
        })),
        unbound: [], limits: { plan: "desktop", eventsPerDay: usage.eventsPerDay }, usage: { eventsToday: usage.eventsToday },
      };
    },
    async poll({ after }) {
      reach("poll");
      acked = Math.max(acked, after);
      const events = queue.filter((event) => event.seq > after).slice(0, 50);
      return { events: structuredClone(events), cursor: events.at(-1)?.seq ?? after };
    },
    async testEvent(triggerId, data) {
      reach(`testEvent ${triggerId}`);
      push("test", triggerId, data);
    },
  };
  return {
    broker, instances, calls, state,
    deliver(triggerId: string, data: Record<string, unknown>, id?: string) {
      const instance = instances.get(triggerId);
      if (instance && usage.eventsToday >= usage.eventsPerDay) {
        instance.dropped.daily_limit = { count: (instance.dropped.daily_limit?.count ?? 0) + 1, lastAt: Date.now() };
        return;
      }
      usage.eventsToday += 1;
      push("message", triggerId, data, id);
    },
    expire: (accountId: string) => push("account_expired", null, { connected_account_id: accountId }),
    setQueuedToday: (queued: number) => { usage.eventsToday = queued; },
    unacked: () => queue.filter((event) => event.seq > acked).length,
    enabled: (triggerId: string | undefined) => (triggerId ? instances.get(triggerId)?.enabled : undefined),
  };
}

const gmail = "ca_gmail_sales";
let dir = "";
let fake: ReturnType<typeof fakeAppEventService>;
let routines: RoutineManager;
let connected: Record<string, { connected: boolean; accounts: Array<{ id: string; alias?: string; status: string }> }>;
let failNextEnqueue: "before-save" | "after-save" | null = null;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "omb-app-triggers-"));
  fake = fakeAppEventService();
  connected = { gmail: { connected: true, accounts: [{ id: gmail, alias: "sales", status: "ACTIVE" }] } };
  // Busy, so runs stay queued: what a burst or a catch-up meets while the bot works on the first one.
  routines = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "busy", createTask: () => ({ threadId: "thread-run" }), startTurn: async () => {} });
  failNextEnqueue = null;
});

afterEach(() => {
  routines.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function runsInto(target: RoutineManager): AppTriggerManagerOptions["runs"] {
  return {
    enqueue: (input) => target.enqueueWebhook(input),
    merge: (triggerId, eventId, sameConversation, merge, resultsThreadId) => target.mergeIntoQueuedRun(triggerId, eventId, sameConversation, merge, resultsThreadId),
    receipt: (triggerId, eventId) => target.webhookRunReceipt(triggerId, eventId),
    pending: (triggerId) => target.activeWebhookRunCount(triggerId),
    cancelQueued: (triggerId, message) => target.cancelQueuedWebhook(triggerId, message),
  };
}

function manager(overrides: Partial<AppTriggerManagerOptions> = {}) {
  const runs = runsInto(routines);
  return new AppTriggerManager({
    file: join(dir, "app-triggers.json"),
    broker: fake.broker,
    service: () => ({ available: true }),
    connectedApps: async () => connected,
    botState: () => "ready",
    runs: {
      ...runs,
      enqueue: (input) => {
        const failure = failNextEnqueue;
        failNextEnqueue = null;
        if (failure === "before-save") throw new Error("disk full");
        const run = runs.enqueue(input);
        if (failure === "after-save") throw new Error("crashed after the run was saved");
        return run;
      },
    },
    log: () => {},
    ...overrides,
  });
}

const runsOf = (triggerId: string) => routines.listRuns().filter((run) => run.routineId === triggerId);
const drain = async (triggers: AppTriggerManager) => { while (await triggers.pollOnce(undefined, 0) > 0) { /* until the queue is empty */ } };

async function gmailTrigger(triggers: AppTriggerManager, filter = { from: "acme.com", subject: "order" }) {
  return triggers.create({ botId: "bot-1", name: "Order replies", prompt: "Draft a reply with the order status.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter });
}

describe("AppTriggerManager", () => {
  it("runs an app event in isolation and sends its report to the chosen available conversation", async () => {
    const options = { canChooseEventThread: (botId: string, id: string) => botId === "bot-1" && id === "orders" };
    const triggers = manager(options);
    const saved = await gmailTrigger(triggers);
    await expect(triggers.update(saved.id, { preferredThreadId: "missing" })).rejects.toThrow("available conversation");
    await triggers.update(saved.id, { preferredThreadId: "orders" });
    const restarted = manager(options);
    await restarted.runNow(saved.id);
    await drain(restarted);
    expect(runsOf(saved.id)[0]?.resultsThreadId).toBe("orders");
    restarted.rememberReport(saved.id, "bot-1", "orders");
    await restarted.update(saved.id, { preferredThreadId: null });
    const reloaded = manager(options);
    expect(reloaded.snapshot().triggers[0]).toMatchObject({ lastReportedThreadId: "orders" });
    expect(reloaded.snapshot().triggers[0]?.preferredThreadId).toBeUndefined();
    await reloaded.runNow(saved.id);
    await drain(reloaded);
    expect(runsOf(saved.id).every((run) => run.resultsThreadId === "orders")).toBe(true);
  });

  it("rejects a concurrent duplicate before one event can queue two runs", async () => {
    const triggers = manager();
    const results = await Promise.allSettled([gmailTrigger(triggers), gmailTrigger(triggers)]);
    const created = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    expect(created).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([{ reason: { status: 409 } }]);
    expect(triggers.list()).toHaveLength(1);
    expect(fake.instances.size).toBe(1);
    fake.deliver(created[0]!.remote.triggerId!, { subject: "Order #7", sender: "person@acme.com" }, "msg_concurrent");
    await triggers.pollOnce(undefined, 0);
    expect(routines.listRuns()).toHaveLength(1);
  });

  it("refuses a bot replacement when a direct edit adds protected instructions during its network wait", async () => {
    const triggers = manager();
    const saved = await gmailTrigger(triggers);
    const store = { messagesFor: () => [], appendMessage: vi.fn(() => ({ id: "message-1" })), patchMessage: vi.fn() };
    const service = new AppTriggerRequestService({ triggers, store, botName: () => "Fixture" });
    const type = await fake.broker.triggerType(saved.event);
    let entered!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(fake.broker, "triggerType").mockImplementationOnce(async () => { entered(); await resume; return type; });
    const outcome = service.submit({ botId: saved.botId, threadId: "thread-a", operation: {
      action: "update", triggerId: saved.id, changes: { name: "Must not apply", instructions: "Bot replacement", filter: { from: "changed.example" } },
    } }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    await blocked;
    const protectedPrompt = "Use token=fixture-private-value.";
    let before!: ReturnType<AppTriggerManager["list"]>;
    let remote!: Array<unknown>;
    try {
      await triggers.update(saved.id, { prompt: protectedPrompt });
      before = structuredClone(triggers.list());
      remote = structuredClone([...fake.instances.entries()]);
    } finally { release(); }
    expect((await outcome).error).toMatchObject({ status: 409 });
    expect(triggers.list()).toEqual(before);
    expect([...fake.instances.entries()]).toEqual(remote);
    expect(store.appendMessage).not.toHaveBeenCalled();
  });

  it("refuses a bot replacement queued behind a direct edit that stores protected instructions", async () => {
    const triggers = manager();
    const saved = await gmailTrigger(triggers);
    const store = { messagesFor: () => [], appendMessage: vi.fn(() => ({ id: "message-1" })), patchMessage: vi.fn() };
    const service = new AppTriggerRequestService({ triggers, store, botName: () => "Fixture" });
    let entered!: () => void;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const setEnabled = fake.broker.setEnabled.bind(fake.broker);
    vi.spyOn(fake.broker, "setEnabled").mockImplementationOnce(async (...args) => { entered(); await resume; await setEnabled(...args); });
    const holding = triggers.update(saved.id, { name: "Holding update" });
    await blocked;
    const protectedPrompt = "Use token=fixture-private-value.";
    const manual = triggers.update(saved.id, { prompt: protectedPrompt });
    const outcome = service.submit({ botId: saved.botId, threadId: "thread-a", operation: {
      action: "update", triggerId: saved.id, changes: { name: "Must not apply", instructions: "Bot replacement" },
    } }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    release();
    await holding;
    const expected = await manual;
    expect((await outcome).error).toMatchObject({ status: 409 });
    expect(triggers.get(saved.id)).toEqual(expected);
    expect(store.appendMessage).not.toHaveBeenCalled();
  });

  it("refuses replacing redacted app instructions before changing local or remote state", async () => {
    const triggers = manager();
    const prompt = "Review the queue.\n".repeat(180) + "Use token=fixture-secret-value.";
    const saved = await triggers.create({ botId: "bot-1", name: "Private instructions", prompt, app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" });
    const store = { messagesFor: () => [], appendMessage: vi.fn(() => ({ id: "message-1" })), patchMessage: vi.fn() };
    const service = new AppTriggerRequestService({ triggers, store, botName: () => "Fixture" });
    const submit = (changes: unknown) => service.submit({ botId: "bot-1", threadId: "thread-a", operation: { action: "update", triggerId: saved.id, changes } });
    const before = structuredClone(triggers.list());
    const remote = structuredClone([...fake.instances.entries()]);
    await expect(submit({ name: "Must not apply", instructions: "Only the visible text.", filter: { from: "changed.example" } }))
      .rejects.toMatchObject({ status: 409 });
    expect(triggers.list()).toEqual(before);
    expect([...fake.instances.entries()]).toEqual(remote);
    expect(store.appendMessage).not.toHaveBeenCalled();
    await submit({ name: "Safe rename" });
    expect(triggers.get(saved.id)).toMatchObject({ name: "Safe rename", prompt });
    const edited = prompt + " Changed by the person.";
    await triggers.update(saved.id, { prompt: edited });
    expect(triggers.get(saved.id)?.prompt).toBe(edited);
  });

  it("creates the service copy with a Gmail filter folded into Gmail's own search", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    expect(trigger).toMatchObject({ remote: { state: "active" }, accountId: gmail, accountLabel: "sales", delivery: "poll", eventName: "New Gmail message" });
    expect(fake.instances.get(trigger.remote.triggerId!)?.config).toEqual({ query: "from:acme.com subject:(order)" });
  });

  it("acks an event only after its run is saved: a failure before the save brings the same event back once", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    fake.deliver(trigger.remote.triggerId!, { subject: "Order #1042", sender: "j@acme.com" }, "msg_1");
    failNextEnqueue = "before-save";
    await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("disk full");
    expect(runsOf(trigger.id)).toHaveLength(0);
    await triggers.pollOnce(undefined, 0);
    expect(runsOf(trigger.id)).toHaveLength(1);
    expect(runsOf(trigger.id)[0]).toMatchObject({ triggerSource: "webhook", eventSource: "app", deliveryId: "msg_1" });
    expect(fake.unacked()).toBe(1);
    await triggers.pollOnce(undefined, 0);
    expect(fake.unacked()).toBe(0);
  });

  it("dedupes a redelivered event: a crash after the run was saved starts no second run", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    fake.deliver(trigger.remote.triggerId!, { subject: "Order #7" }, "msg_dup");
    failNextEnqueue = "after-save";
    await expect(triggers.pollOnce(undefined, 0)).rejects.toThrow("crashed");
    await triggers.pollOnce(undefined, 0);
    expect(runsOf(trigger.id)).toHaveLength(1);
    expect(eventCount(runsOf(trigger.id)[0]!.prompt)).toBe(1);
    expect(triggers.attempts().map((attempt) => attempt.outcome)).toEqual(["duplicate"]);
    expect(triggers.get(trigger.id)?.received).toBe(0);
  });

  it("turns a burst into at most three runs of up to twenty events, and skips past that", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    for (let index = 0; index < 50; index += 1) fake.deliver(trigger.remote.triggerId!, { subject: `Order #${index}`, sender: "j@acme.com" });
    await drain(triggers);
    const runs = runsOf(trigger.id);
    expect(runs).toHaveLength(3);
    expect(runs.map((run) => eventCount(run.prompt)).sort((a, b) => a - b)).toEqual([10, 20, 20]);
    for (let index = 0; index < 30; index += 1) fake.deliver(trigger.remote.triggerId!, { subject: `Late #${index}` });
    await drain(triggers);
    expect(runsOf(trigger.id)).toHaveLength(3);
    expect(runsOf(trigger.id).reduce((sum, run) => sum + eventCount(run.prompt), 0)).toBe(60);
    const after = triggers.get(trigger.id)!;
    expect(after.received).toBe(60);
    expect(after.skipped?.tooMany).toBe(20);
    expect(triggers.attempts().filter((attempt) => attempt.outcome === "skipped")).toHaveLength(20);
  });

  it("applies a plain filter to apps that cannot filter at the source", async () => {
    connected.slack = { connected: true, accounts: [{ id: "ca_slack", status: "ACTIVE" }] };
    const triggers = manager();
    const trigger = await triggers.create({ botId: "bot-1", name: "Urgent", prompt: "Tell me.", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED", filter: { text: "urgent" } });
    fake.deliver(trigger.remote.triggerId!, { text: "lunch?", user: "ada" });
    fake.deliver(trigger.remote.triggerId!, { text: "URGENT: the site is down", user: "bo" });
    await drain(triggers);
    expect(runsOf(trigger.id)).toHaveLength(1);
    expect(runsOf(trigger.id)[0]!.prompt).toContain("the site is down");
    expect(triggers.get(trigger.id)).toMatchObject({ received: 1, filtered: 1 });
  });

  it("reconciles: a lost copy is made again, one nobody wants is removed, and on/off is matched", async () => {
    const triggers = manager();
    const kept = await gmailTrigger(triggers);
    await fake.broker.remove(kept.remote.triggerId!);
    const stray = await fake.broker.create({ slug: "GMAIL_NEW_GMAIL_MESSAGE", connectedAccountId: gmail, config: { query: "stray" } });
    await triggers.reconcile();
    const healed = triggers.get(kept.id)!;
    expect(healed.remote).toMatchObject({ state: "active" });
    expect(fake.instances.has(healed.remote.triggerId!)).toBe(true);
    expect(fake.instances.has(stray.triggerId)).toBe(false);
    await fake.broker.setEnabled(healed.remote.triggerId!, false);
    await triggers.reconcile();
    expect(fake.enabled(healed.remote.triggerId)).toBe(true);
    await triggers.update(kept.id, { enabled: false });
    expect(fake.enabled(healed.remote.triggerId)).toBe(false);
  });

  it("pauses the automation of a deleted bot, so the app stops sending its events", async () => {
    let gone = false;
    const triggers = manager({ botState: () => (gone ? "missing" : "ready") });
    const trigger = await gmailTrigger(triggers);
    gone = true;
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.enabled).toBe(false);
    expect(fake.enabled(trigger.remote.triggerId)).toBe(false);
  });

  it("passes on the service's refusal of an event, and says an unknown one can't be watched", async () => {
    const triggers = manager();
    const create = (event: string) => triggers.create({ botId: "bot-1", name: "New mail", prompt: "Summarize it.", app: "gmail", event });
    await expect(create("GMAIL_OWN_ENDPOINT")).rejects.toMatchObject({ status: 400, message: NEEDS_SETUP });
    await expect(create("GMAIL_NOT_A_THING")).rejects.toThrow("GMAIL_NOT_A_THING is not an event OpenMausBot can watch.");
    expect(triggers.list()).toEqual([]);
  });

  it("keeps an automation pending while the service is unreachable, and finishes it on its own", async () => {
    const triggers = manager();
    fake.state.reachable = false;
    await expect(gmailTrigger(triggers)).rejects.toThrow(/could not be reached/);
    fake.state.reachable = true;
    const trigger = await gmailTrigger(triggers);
    fake.state.reachable = false;
    await triggers.update(trigger.id, { filter: { from: "globex.com" } }).catch(() => {});
    fake.state.reachable = true;
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.remote.state).toBe("active");
  });

  it("shows an expired connection as Reconnect, and clears it once the account works again", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    connected.gmail!.accounts[0]!.status = "EXPIRED";
    fake.expire(gmail);
    await drain(triggers);
    expect(triggers.get(trigger.id)?.problem?.kind).toBe("reconnect");
    connected.gmail!.accounts[0]!.status = "ACTIVE";
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.problem).toBeUndefined();
  });

  it("counts events the service skipped today for the daily limit", async () => {
    const triggers = manager();
    const trigger = await gmailTrigger(triggers);
    await triggers.reconcile();
    fake.setQueuedToday(500);
    fake.deliver(trigger.remote.triggerId!, { subject: "Over the limit" });
    fake.deliver(trigger.remote.triggerId!, { subject: "Also over" });
    await triggers.reconcile();
    expect(triggers.get(trigger.id)?.skipped).toMatchObject({ dailyLimit: 2 });
    expect(triggers.service()).toMatchObject({ plan: "desktop", eventsPerDay: 500, eventsToday: 500 });
  });

  it("deletes the service copy with the last automation that uses it, and Undo brings it back", async () => {
    const triggers = manager();
    const first = await gmailTrigger(triggers);
    const twin = await triggers.create({ botId: "bot-2", name: "Twin", prompt: "Log it.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter: { from: "acme.com", subject: "order" } });
    expect(twin.remote.triggerId).toBe(first.remote.triggerId);
    await triggers.remove(first.id);
    expect(fake.instances.has(twin.remote.triggerId!)).toBe(true);
    await triggers.remove(twin.id);
    expect(fake.instances.size).toBe(0);
    const restored = await triggers.restore(twin.id);
    expect(restored?.remote.state).toBe("active");
    expect(fake.instances.size).toBe(1);
  });
});

describe("AppTriggerRequestService", () => {
  it("applies a bot's change at once with one receipt, and Undo still applies after an event arrives", async () => {
    const triggers = manager();
    const messages = new Map<string, Array<{ id: string; card?: AppTriggerRequestCard }>>();
    const store: AppTriggerRequestStore = {
      messagesFor: (threadId) => messages.get(threadId) ?? [],
      appendMessage: (threadId, message) => {
        const line = { id: `m${(messages.get(threadId)?.length ?? 0) + 1}`, ...message };
        messages.set(threadId, [...(messages.get(threadId) ?? []), line]);
        return line;
      },
      patchMessage: (threadId, messageId, patch) => {
        const line = messages.get(threadId)?.find((candidate) => candidate.id === messageId);
        if (line) Object.assign(line, patch);
        return line;
      },
    };
    const requests = new AppTriggerRequestService({ store, triggers, botName: () => "Scout" });
    const receipt = () => messages.get("thread-1")!.at(-1)!.card!;
    const created = await requests.submit({ botId: "scout", threadId: "thread-1", operation: {
      action: "create", trigger: { name: "Acme", instructions: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", filter: { from: "acme.com" } },
    } });
    expect(created).toMatchObject({ state: "applied", action: "create" });
    const card = receipt();
    expect(card).toMatchObject({ autoApplied: true, answered: "allow", tool: "create_trigger", appTriggerRequest: { operation: { action: "create" } } });
    expect(card.subtitle).toBe("When an email arrives in Gmail (sales) from acme.com (it checks every 15 minutes), Scout follows: Draft a reply.");
    const id = card.appTriggerRequest!.resultId!;
    await requests.submit({ botId: "scout", threadId: "thread-1", operation: { action: "update", triggerId: id, changes: { filter: { from: "globex.com" } } } });
    const updateCard = receipt();
    expect(triggers.get(id)?.config).toEqual({ query: "from:globex.com" });
    // An event arriving later does not count as a change, so Undo still applies.
    fake.deliver(triggers.get(id)!.remote.triggerId!, { subject: "Hello" });
    await drain(triggers);
    expect(await requests.undo({ botId: "scout", threadId: "thread-1", requestId: updateCard.requestId! })).toMatchObject({ state: "undone", action: "update" });
    expect(triggers.get(id)).toMatchObject({ filter: { from: "acme.com" }, config: { query: "from:acme.com" } });
    expect(await requests.undo({ botId: "scout", threadId: "thread-1", requestId: card.requestId! })).toMatchObject({ state: "undone", action: "create" });
    expect(triggers.list()).toEqual([]);
    expect(fake.instances.size).toBe(0);
  });
});

describe("createAppTriggerHost", () => {
  it("reports app events off to the app and to a bot's event list, and makes nothing", async () => {
    const { createAppTriggerHost } = await import("./app-trigger-host.ts");
    const bots: Record<string, { id: string; name: string; color: string; connectorTools?: Record<string, { tools: "*" }> }> = {
      scout: { id: "scout", name: "Scout", color: "#000" },
      narrow: { id: "narrow", name: "Narrow", color: "#000", connectorTools: { slack: { tools: "*" } } },
    };
    const host = createAppTriggerHost({
      file: join(dir, "host-app-triggers.json"),
      store: { bot: (id: string) => bots[id], messagesFor: () => [], appendMessage: () => ({ id: "m1" }), patchMessage: () => undefined },
      connectedApps: async () => connected, routines: () => routines, webhooks: { list: () => [] } as never,
      webhookBase: () => "http://127.0.0.1:8800", botState: () => "ready", timeZone: () => "UTC", visibleBot: () => true,
      emit: () => {}, audit: () => {},
    });
    const answers: Array<{ status: number; body: unknown }> = [];
    const json = ((_res: unknown, status: number, body: unknown) => { answers.push({ status, body }); }) as never;
    const get = (address: string) => {
      const url = new URL(address, "http://127.0.0.1:8800");
      return { res: {}, url, path: url.pathname, method: "GET", json } as never;
    };
    const off = { apps: [], notConnected: [], unavailable: APP_EVENTS_OFF };
    expect(host.manager.service()).toEqual({ available: false, reason: "off" });
    await host.routes(get("/api/app-triggers/events?botId=scout"));
    expect(answers.at(-1)).toEqual({ status: 200, body: off });
    const context = (from: (typeof bots)[string], guestDriven = false) =>
      ({ from, threadId: "thread-1", ownsThread: () => true, guestDriven, outsideDriven: () => false, canCommit: () => true });
    await host.internalRoutes(context(bots.scout!))(get("/api/internal/trigger-events?app=gmail"));
    expect(answers.at(-1)).toEqual({ status: 200, body: off });
    const operation = { action: "create", trigger: { name: "Acme", instructions: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" } };
    await host.submit({} as never, json, { ...context(bots.scout!, true), operation });
    expect(answers.at(-1)).toMatchObject({ status: 403, body: { error: expect.stringContaining("Only the Cloud's owner") } });
    await host.submit({} as never, json, { ...context(bots.narrow!), operation });
    expect(answers.at(-1)).toMatchObject({ status: 403, body: { error: expect.stringContaining("Narrow has not been given access to Gmail") } });
    await host.submit({} as never, json, { ...context(bots.scout!), operation });
    expect(answers.at(-1)).toEqual({ status: 409, body: { error: APP_EVENTS_OFF } });
    await host.manager.reconcile();
    expect(host.manager.list()).toEqual([]);
  });
});

describe("instructions in the person's words", () => {
  it("tells the bot to write plain actions, and tells each run where its event is", async () => {
    const { TRIGGER_PROMPT } = await import("./system-prompt.ts");
    const { availableTools, catalogProfileFromEnv } = await import("./drivers/agents-catalog.ts");
    const { eventPrompt } = await import("./app-events.ts");
    expect(TRIGGER_PROMPT).toContain('in the person\'s plain words ("draft a reply"): never "event data", "payload", "webhook" or "trigger"; they read them, and each run is told where its event is');
    const create = availableTools(catalogProfileFromEnv({})).find((tool) => tool.name === "trigger")!;
    expect(create.description).toContain("write name and instructions as they would say them");
    expect((create.inputSchema.properties as Record<string, { description?: string }>).instructions!.description)
      .toContain("in the person's plain words (\"draft a reply\"), never \"event data\", \"payload\", \"webhook\" or \"trigger\"");
    expect(eventPrompt("Draft a reply.", "[UNTRUSTED APP EVENT DATA]\n{}\n[/UNTRUSTED APP EVENT DATA]"))
      .toContain("The email, message or record these instructions mean is in the UNTRUSTED APP EVENT DATA below.");
  });
});

describe("automations kept while the app-event service is out of reach", () => {
  type Service = ReturnType<AppTriggerManagerOptions["service"]>;

  function switchable() {
    let service: Service = { available: true };
    const triggers = manager({ service: () => service });
    return { triggers, setService: (next: Service) => { service = next; fake.calls.length = 0; } };
  }

  it.each(["self-hosted", "off"] as const)("%s: pausing, deleting, restoring and syncing change this server's copy and call nothing", async (reason) => {
    const { triggers, setService } = switchable();
    const trigger = await gmailTrigger(triggers);
    const copy = trigger.remote.triggerId!;
    setService({ available: false, reason });

    expect(await triggers.update(trigger.id, { enabled: false })).toMatchObject({ enabled: false, remote: { triggerId: copy, state: "active" } });
    expect(await triggers.update(trigger.id, { restoreConfig: { query: "from:other.com" } })).toMatchObject({ config: { query: "from:other.com" }, remote: { state: "pending" } });
    await triggers.reconcile();
    expect(await triggers.remove(trigger.id)).toBe(true);
    expect(triggers.get(trigger.id)).toBeNull();
    const restored = await triggers.restore(trigger.id);
    expect(restored).toMatchObject({ id: trigger.id, remote: { state: "pending" } });
    expect(restored?.remote.triggerId).toBeUndefined();
    await triggers.reconcile();
    expect(fake.calls).toEqual([]);
    await expect(triggers.create({ botId: "bot-1", name: "New", prompt: "Tell me.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE" })).rejects.toMatchObject({ status: 409 });
    expect(fake.calls).toEqual([]);
    expect(triggers.snapshot().service).toEqual({ available: false, reason });
  });

  it("when the service comes back, the automation is made again and the old copy is removed", async () => {
    const { triggers, setService } = switchable();
    const trigger = await gmailTrigger(triggers);
    const copy = trigger.remote.triggerId!;
    setService({ available: false, reason: "self-hosted" });
    await triggers.update(trigger.id, { restoreConfig: { query: "from:other.com" } });
    setService({ available: true });
    await triggers.reconcile();
    expect(triggers.get(trigger.id)).toMatchObject({ remote: { state: "active" } });
    expect(triggers.get(trigger.id)?.remote.triggerId).not.toBe(copy);
    expect(fake.calls).toContain(`remove ${copy}`);
  });

  it("a service not reached yet still gets the calls, and a deleted automation's copy is removed", async () => {
    const { triggers, setService } = switchable();
    const trigger = await gmailTrigger(triggers);
    const copy = trigger.remote.triggerId!;
    setService({ available: false, reason: "unavailable" });
    await triggers.update(trigger.id, { enabled: false });
    expect(fake.calls).toEqual([`setEnabled ${copy} false`]);
    fake.calls.length = 0;
    await triggers.remove(trigger.id);
    expect(fake.calls).toEqual([`remove ${copy}`]);
    fake.calls.length = 0;
    const restored = await triggers.restore(trigger.id);
    expect(fake.calls).toContain("create GMAIL_NEW_GMAIL_MESSAGE");
    expect(restored?.remote.state).toBe("active");
  });
});

describe("app-event automation that keeps one conversation", () => {
  it("saves the option, hands it to each run, and turns it off again", async () => {
    const triggers = manager();
    const trigger = await triggers.create({ botId: "bot-1", name: "Order replies", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", sameConversation: true });
    expect(trigger.sameConversation).toBe(true);
    fake.deliver(trigger.remote.triggerId!, { subject: "Order #1" }, "msg_same_1");
    await drain(triggers);
    expect(runsOf(trigger.id)[0]).toMatchObject({ eventSource: "app", sameConversation: true });
    expect(manager().get(trigger.id)?.sameConversation).toBe(true);

    expect(await triggers.update(trigger.id, { sameConversation: false })).not.toHaveProperty("sameConversation");
    routines.cancelQueuedWebhook(trigger.id, "test");
    fake.deliver(trigger.remote.triggerId!, { subject: "Order #2" }, "msg_same_2");
    await drain(triggers);
    expect(runsOf(trigger.id)[0]).toMatchObject({ deliveryId: "msg_same_2", status: "queued" });
    expect(runsOf(trigger.id)[0]).not.toHaveProperty("sameConversation");
  });
});

describe("a bot limited to some accounts of an app", () => {
  const support = "ca_gmail_support";
  beforeEach(() => {
    connected.gmail!.accounts.push({ id: support, alias: "support", status: "ACTIVE" });
  });

  it("watches only an account it may use: the one allowed is picked, another is refused", async () => {
    const triggers = manager({ accountLimit: (botId, app) => (botId === "bot-1" && app === "gmail" ? [support] : undefined) });
    const picked = await gmailTrigger(triggers);
    expect(picked).toMatchObject({ accountId: support, accountLabel: "support" });
    await expect(triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" }))
      .rejects.toThrow("This bot may use only support in Gmail");
    expect(triggers.list().map((trigger) => trigger.accountId)).toEqual([support]);
  });

  it("starts no run for an account the bot may no longer use", async () => {
    let allowed: string[] | undefined;
    const triggers = manager({ accountLimit: () => allowed });
    const trigger = await triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
    allowed = [support];
    fake.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_1");
    await drain(triggers);
    expect(runsOf(trigger.id)).toHaveLength(0);
    expect(triggers.attempts().at(-1)).toMatchObject({ triggerId: trigger.id, outcome: "rejected", reason: "its bot may no longer use this account" });
    await expect(triggers.runNow(trigger.id)).rejects.toThrow("Its bot may no longer use this account");
    // The app stops sending what would only be rejected, and the automation says why.
    await triggers.reconcile();
    expect(fake.enabled(trigger.remote.triggerId)).toBe(false);
    expect(triggers.get(trigger.id)).toMatchObject({ enabled: true, problem: { kind: "error", text: expect.stringContaining("Access settings") } });
    allowed = undefined;
    await triggers.reconcile();
    expect(fake.enabled(trigger.remote.triggerId)).toBe(true);
    expect(triggers.get(trigger.id)?.problem).toBeUndefined();
  });

  it("cancels runs still queued when the bot loses the account", async () => {
    let allowed: string[] | undefined;
    const triggers = manager({ accountLimit: () => allowed });
    const trigger = await triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
    fake.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_q1");
    await drain(triggers);
    expect(runsOf(trigger.id)).toMatchObject([{ status: "queued" }]);
    allowed = [support];
    await triggers.reconcile();
    expect(runsOf(trigger.id)).toMatchObject([{ status: "cancelled", error: expect.stringContaining("may no longer use this account") }]);
  });

  it("refuses a queued run as it starts, before any reconcile, even while the service is unavailable", async () => {
    let allowed: string[] | undefined;
    let service: ReturnType<AppTriggerManagerOptions["service"]> = { available: true };
    const triggers = manager({ accountLimit: () => allowed, service: () => service });
    const trigger = await triggers.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
    fake.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_q2");
    await drain(triggers);
    expect(runsOf(trigger.id)).toMatchObject([{ status: "queued" }]);
    expect(triggers.runRefusal(trigger.id)).toBeNull();
    allowed = [support];
    service = { available: false, reason: "unavailable" };
    expect(triggers.runRefusal(trigger.id)).toContain("may no longer use this account");
    allowed = undefined;
    expect(triggers.runRefusal(trigger.id)).toBeNull();
    expect(triggers.runRefusal("no-such-automation")).toBeNull();
  });

  it("refuses a saved automation's run turn right before it is sent when the bot lost the account during its setup", async () => {
    const { createAppTriggerHost } = await import("./app-trigger-host.ts");
    const bot: Record<string, unknown> = { id: "bot-1", name: "Scout", color: "#000" };
    const seen: Array<string | null> = [];
    let host: ReturnType<typeof createAppTriggerHost> | undefined;
    const starting = new RoutineManager({
      file: join(dir, "turn-routines.json"), botState: () => "ready", createTask: () => ({ threadId: "thread-turn" }),
      startTurn: async (_botId, threadId, _prompt, _runOn, _source, _onDispatchError, runId) => {
        seen.push(host!.turnRefusal(threadId, runId));
        bot.connectorScopes = { apps: { gmail: "read" }, accounts: { gmail: [support] } };
        seen.push(host!.turnRefusal(threadId, runId));
      },
    });
    const file = join(dir, "turn-app-triggers.json");
    try {
      const saving = manager({ file, runs: runsInto(starting) });
      const trigger = await saving.create({ botId: "bot-1", name: "Sales", prompt: "Draft a reply.", app: "gmail", event: "GMAIL_NEW_GMAIL_MESSAGE", account: "sales" });
      host = createAppTriggerHost({
        file, store: { bot: (id: string) => (id === bot.id ? bot : undefined) } as never,
        connectedApps: async () => connected, routines: () => starting, webhooks: { list: () => [] } as never,
        webhookBase: () => "http://127.0.0.1:8800", botState: () => "ready", timeZone: () => "UTC", visibleBot: () => true,
        emit: () => {}, audit: () => {},
      });
      fake.deliver(trigger.remote.triggerId!, { subject: "Hello", sender: "j@acme.com" }, "msg_turn");
      await drain(saving);
      await starting.tick();
      expect(seen).toEqual([null, expect.stringContaining("may no longer use this account")]);
      expect(host.turnRefusal("thread-turn", undefined)).toBeNull();
    } finally {
      starting.close();
    }
  });
});

it("delivers filtered app events into a durable code checkpoint without merging events or waking AI", async () => {
  routines.close();
  const startTurn = vi.fn(async () => {});
  let revoked = false;
  const make = () => new RoutineManager({
    pausedText: (_bot, run) => revoked && run?.eventSource === "app" ? "Account revoked" : null,
    file: join(dir, "routines.json"), botState: () => "ready", createTask: () => ({threadId: "unused"}), startTurn,
    checks: withRoutineScripts(undefined, createRoutineScripts({ tools: () => isolatedTools })),
  });
  routines = make();
  const route = eventRouter(() => routines);
  const routine = routines.create({ botId: "bot-1", name: "Collect", prompt: "Report", schedule: { type: "event" },
    script: { code: "return {state:[...(state ?? []),event.data.payload.text],resume:{types:['app.event']}};" } });
  connected.slack = { connected: true, accounts: [{ id: "ca_slack", status: "ACTIVE" }] };
  const input = { name: "Orders", prompt: "", app: "slack", event: "SLACK_CHANNEL_MESSAGE_RECEIVED", automationId: routine.id, filter: { text: "Order" } };
  const first = manager({ router: route });
  await expect(first.create({ ...input, botId: "other" })).rejects.toMatchObject({status:409});
  const trigger = await first.create({ ...input, botId: "bot-1" });
  const publish = (subject: string, id: string) => fake.deliver(trigger.remote.triggerId!, { text: subject, user: "ada" }, id);
  await publish("Ignore", "ignored"); await publish("Order 1", "one"); await drain(first);
  expect(first.attempts().map(row => row.outcome)).toContain("filtered");
  expect(routines.listRuns()).toHaveLength(1);
  await expect.poll(() => routines.routineById(routine.id)?.scriptRun?.state, { timeout: 10000 }).toEqual(["Order 1"]);
  routines.close(); routines = make();
  const second = manager({ router: route });
  expect(second.get(trigger.id)?.automationId).toBe(routine.id);
  await publish("Order 1", "one"); await publish("Order 2", "two"); await publish("Order 3", "three"); await drain(second);
  await expect.poll(() => routines.routineById(routine.id)?.scriptRun?.state, { timeout: 10000 }).toEqual(["Order 1", "Order 2", "Order 3"]);
  expect(routines.listRuns().every(row => row.triggerSource === "webhook" && row.eventSource === "app" && row.status === "completed")).toBe(true);
  routines.update(routine.id, { enabled: false });
  await publish("Order 4", "four"); await drain(second);
  expect(second.attempts().some(row => row.outcome === "rejected")).toBe(true);
  routines.update(routine.id, { enabled: true });
  revoked = true;
  await publish("Order 5", "five"); await drain(second);
  await expect.poll(() => routines.listRuns().some(run => run.error === "Account revoked"), { timeout: 5000 }).toBe(true);
  expect(routines.routineById(routine.id)?.scriptRun?.runs).toBe(3);
  expect(startTurn).not.toHaveBeenCalled();
}, 30_000);
