import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetInventories } from "./composio-inventory-cache.ts";
import { authorizeService, connectionChanges, connectionStartedAt, connectedServicesInventory, connectionStatus, removeAccount, removeService, sharedConnectedInventory } from "./composio.ts";
import type { AppConfig } from "./config.ts";
import { startFakeCatalogService, waitedOnService, type FakeCatalogService } from "./testing/fake-catalog-service.ts";

let fake: FakeCatalogService;
let serial = 0;
let key = "";
let clock = 0;
const later = (ms: number) => { clock += ms; };
const reads = () => fake.requests.connected;
const project = (): AppConfig => ({ composio: { apiKey: key, userId: "openmausbot_fixture", sessionId: "trs_fixture" } });

beforeAll(async () => {
  fake = await startFakeCatalogService();
  process.env.OMB_COMPOSIO_API = fake.url;
});
afterAll(async () => {
  delete process.env.OMB_COMPOSIO_API;
  await fake.close();
});
beforeEach(() => {
  const start = Date.now();
  clock = 0;
  vi.spyOn(Date, "now").mockImplementation(() => start + clock);
  Object.assign(fake, { down: false, connected: { gmail: { connected: true, status: "ACTIVE" } }, accountsDenied: false });
  serial += 1;
  key = `ak_inventory_${serial}`;
  fake.requests.connected = 0;
});
afterEach(() => {
  forgetInventories();
  vi.restoreAllMocks();
});

describe("the connected-apps inventory the Apps page reads", () => {
  it("is read once for readers one after another, and once for readers asking together", async () => {
    for (let read = 0; read < 5; read += 1) {
      expect(await sharedConnectedInventory(project())).toMatchObject({ complete: true, services: { gmail: { connected: true } } });
    }
    expect(reads()).toBe(1);

    later(21_000);
    const together = await waitedOnService(fake, () => Promise.all(Array.from({ length: 5 }, () => sharedConnectedInventory(project()))));
    expect(together.waited).toBe(true);
    expect(reads()).toBe(2);
  });

  it("reads again for Refresh, and leaves the plain read uncached for a bot's own checks", async () => {
    await sharedConnectedInventory(project());
    await sharedConnectedInventory(project(), { fresh: true });
    expect(reads()).toBe(2);
    await sharedConnectedInventory(project());
    expect(reads()).toBe(2);
    await connectedServicesInventory(project());
    await connectedServicesInventory(project());
    expect(reads()).toBe(4);
  });

  it.each([
    ["a connection is started", () => authorizeService(project(), "slack")],
    ["an app is removed", () => removeService(project(), "gmail")],
    ["an account is removed", () => removeAccount(project(), "gmail", "ca_gmail")],
  ])("reads again once %s, and counts it as a connection change", async (_name, change) => {
    await sharedConnectedInventory(project());
    const before = connectionChanges();
    await change();
    expect(connectionChanges()).toBeGreaterThan(before);
    fake.connected = { gmail: { connected: true, status: "ACTIVE" }, slack: { connected: false, status: "INITIATED" } };
    expect((await sharedConnectedInventory(project())).services).toHaveProperty("slack");
    expect(reads()).toBe(2);
  });

  it("marks when a connection was started, and not when one is removed", async () => {
    await removeService(project(), "gmail");
    const before = connectionStartedAt();
    expect(before === null || before < Date.now()).toBe(true);
    later(1_000);
    await authorizeService(project(), "slack");
    expect(connectionStartedAt()).toBe(Date.now());
    later(1_000);
    await removeAccount(project(), "gmail", "ca_gmail");
    expect(connectionStartedAt()).toBe(Date.now() - 1_000);
  });

  it("reads again when a status check says other than it holds, and not when it says the same", async () => {
    await sharedConnectedInventory(project());
    await connectionStatus(project(), ["gmail", "slack"]);
    await sharedConnectedInventory(project());
    expect(reads()).toBe(1);

    fake.connected = { gmail: { connected: true, status: "ACTIVE" }, slack: { connected: true, status: "ACTIVE" } };
    expect((await sharedConnectedInventory(project())).services).not.toHaveProperty("slack");
    await connectionStatus(project(), ["slack"]);
    expect((await sharedConnectedInventory(project())).services).toMatchObject({ slack: { connected: true } });
    expect(reads()).toBe(2);

    fake.connected = { slack: { connected: true, status: "ACTIVE" } };
    await connectionStatus(project(), ["gmail"]);
    expect((await sharedConnectedInventory(project())).services).not.toHaveProperty("gmail");
    expect(reads()).toBe(3);
  });

  it("does not keep a read that was running when a connection changed", async () => {
    const open = fake.hold();
    const arrival = fake.arrival();
    const running = sharedConnectedInventory(project());
    await arrival;
    open();
    await removeService(project(), "gmail");
    await running;
    fake.connected = {};
    expect((await sharedConnectedInventory(project())).services).toEqual({});
    expect(reads()).toBe(2);
  });

  it("keeps neither an incomplete inventory nor a failed read", async () => {
    fake.accountsDenied = true;
    expect(await sharedConnectedInventory(project())).toMatchObject({ complete: false });
    fake.accountsDenied = false;
    expect(await sharedConnectedInventory(project())).toMatchObject({ complete: true });
    expect(reads()).toBe(2);

    later(21_000);
    fake.down = true;
    await expect(sharedConnectedInventory(project())).rejects.toThrow();
    fake.down = false;
    expect(await sharedConnectedInventory(project())).toMatchObject({ complete: true });
    expect(reads()).toBe(4);
  });

  it("keeps one project's inventory from another's", async () => {
    await sharedConnectedInventory(project());
    key = "ak_inventory_other";
    await sharedConnectedInventory(project());
    expect(reads()).toBe(2);
  });
});
