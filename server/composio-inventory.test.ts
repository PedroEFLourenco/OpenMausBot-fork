import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { inventoryAccountSchema, toolkitInventoryPageSchema } from "./composio-inventory-schema.ts";
import * as composio from "./composio.ts";
import type { AppConfig } from "./config.ts";
import { createTeamConnectionsHost } from "./host/team-connections-host.ts";

const directories: string[] = [];
let backend = 0;
const capability = { threadId: "room", generation: "g" };
const opaqueCalls = [{ slug: "COMPOSIO_PROXY_EXECUTE" }];

function guard(cfg: AppConfig) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-inventory-"));
  directories.push(dataDir);
  const host = createTeamConnectionsHost({
    team: { id: "fixture", name: "Fixture" }, dataDir, cfg: () => cfg,
    adminOrigin: null, harnessUrl: "http://127.0.0.1:1", audienceOf: () => "room:fixture", requester: () => null,
    mint: () => "fixture", mcpOAuth: { onFirstSignInNeed: () => {} } as never, botMcp: () => ({}), isOwnerLive: () => true, composio,
  });
  host.scopes.set("app", "gmail", "person");
  return host;
}

function project(): AppConfig {
  vi.stubEnv("OMB_COMPOSIO_API", "http://127.0.0.1:9876/api/v3.1");
  return { composio: { apiKey: `ak_inventory_${++backend}`, userId: "fixture", sessionId: "trs_inventory" } };
}

function sessionAnswer(url: URL): Response | null {
  if (url.pathname.endsWith("/auth_configs")) return Response.json({ items: [] });
  if (url.pathname.endsWith("/tool_router/session/trs_inventory")) return Response.json({
    session_id: "trs_inventory", mcp: { type: "http", url: "http://127.0.0.1:9876/mcp" },
    config: { user_id: "fixture", multi_account: { enable: true } },
  });
  return null;
}

afterEach(async () => {
  await composio.serviceSlugsReadSettled();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("inventory completeness", () => {
  it.each(["unavailable", "incomplete", "malformed"])("keeps display and bridge slugs but refuses opaque calls after an %s refresh", async (failure) => {
    const cfg = project();
    let broken = false;
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const answer = sessionAnswer(url);
      if (answer) return answer;
      if (url.pathname.endsWith("/connected_accounts")) {
        if (broken && failure === "incomplete") return Response.json({ error: "connected-account read not granted" }, { status: 403 });
        return Response.json({ items: [{ id: "ca_slack", toolkit: { slug: "slack" }, status: "ACTIVE" }] });
      }
      if (url.pathname.endsWith("/toolkits")) {
        if (broken && failure === "unavailable") throw new Error("synthetic inventory timeout");
        if (broken && failure === "malformed") return Response.json({ items: {} });
        return Response.json({ items: [{ slug: "slack", connected_account: { id: "ca_slack", status: "ACTIVE" } }] });
      }
      throw new Error(`Unexpected inventory request: ${url}`);
    });
    const context = { harnessUrl: "http://127.0.0.1:1", commsToken: "fixture", botId: "bot", threadId: "room", connectorTools: { slack: { tools: "*" as const } } };
    const host = guard(cfg);
    const initialBridge = await composio.mcpIntegration(cfg, context);
    await expect(composio.connectedServiceSlugs(cfg)).resolves.toEqual(["slack"]);
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
    broken = true;
    // A fresh display cache cannot prove that a person's app is absent now.
    await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await expect(composio.connectedServiceSlugs(cfg)).resolves.toEqual(["slack"]);
      expect(await composio.mcpIntegration(cfg, context)).toEqual(initialBridge);
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));
      broken = false;
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
    } finally {
      now.mockRestore();
    }
  });
});

describe.each(["connected_accounts", "toolkits"])("self-hosted %s inventory", (walker) => {
  it.each(["repeated cursor", "cursor cycle", "page cap", "missing items", "invalid items", "missing item identity",
    "missing account id", "invalid account id", "missing slug", "empty slug", "invalid slug",
    ...(walker === "toolkits" ? ["missing selected account", "missing selected id", "invalid selected id"] : [])])(
    "refuses opaque calls on %s and recovers on the same backend", async (failure) => {
      const cfg = project();
      let broken = true;
      vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        const url = new URL(String(input));
        const answer = sessionAnswer(url);
        if (answer) return answer;
        if (url.pathname.endsWith("/connected_accounts") || url.pathname.endsWith("/toolkits")) {
          if (broken && url.pathname.endsWith(`/${walker}`)) {
            const malformed: Record<string, unknown> = walker === "connected_accounts" ? {
              "missing item identity": {}, "missing account id": { toolkit: { slug: "gmail" } },
              "invalid account id": { id: "bad id", toolkit: { slug: "gmail" } },
              "missing slug": { id: "ca_gmail", toolkit: {} },
              "empty slug": { id: "ca_gmail", toolkit: { slug: "" } },
              "invalid slug": { id: "ca_gmail", toolkit: { slug: " " } },
            } : {
              "missing item identity": {}, "missing slug": { is_no_auth: true },
              "empty slug": { slug: "", is_no_auth: true }, "invalid slug": { slug: " ", is_no_auth: true },
              "missing selected account": { slug: "gmail" },
              "missing selected id": { slug: "gmail", connected_account: {} },
              "invalid selected id": { slug: "gmail", connected_account: { id: "bad id" } },
              "missing account id": { slug: "gmail", connected_account: null },
              "invalid account id": { slug: "gmail", is_no_auth: true, connected_account: { id: "bad id" } },
            };
            if (Object.hasOwn(malformed, failure)) return Response.json({ items: [malformed[failure]] });
            const cursor = url.searchParams.get("cursor");
            if (failure === "missing items") return Response.json({});
            if (failure === "invalid items") return Response.json({ items: {} });
            const next = failure === "page cap" ? `${Number(cursor ?? 0) + 1}`
              : failure === "cursor cycle" && cursor === "a" ? "b" : "a";
            return Response.json({ items: [], next_cursor: next });
          }
          return Response.json({ items: [] });
        }
        throw new Error(`Unexpected inventory request: ${url}`);
      });
      const host = guard(cfg);
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toEqual(expect.stringMatching(/inventory could not be verified/));
      await expect(composio.verifiedConnectedServiceSlugs(cfg)).rejects.toThrow();
      broken = false;
      await expect(host.callRefusal(capability, opaqueCalls)).resolves.toBeNull();
      await expect(composio.connectedServiceSlugs(cfg)).resolves.toEqual([]);
    },
  );
});

it.each(["_1password", "_1PASSWORD", "a".repeat(200)])("accepts inventory toolkit %s without adding a length or case restriction", (slug) => {
  expect(inventoryAccountSchema.safeParse({ id: "ca_fixture", toolkit: { slug } }).success).toBe(true);
  expect(toolkitInventoryPageSchema.safeParse({ items: [{ slug, connected_account: { id: "ca_fixture" } }] }).success).toBe(true);
});
it.each(["", "-x", "Bad Slug", "a/b", "__proto__"])("rejects invalid inventory toolkit %s", (slug) => {
  expect(inventoryAccountSchema.safeParse({ id: "ca_fixture", toolkit: { slug } }).success).toBe(false);
  expect(toolkitInventoryPageSchema.safeParse({ items: [{ slug, is_no_auth: true }] }).success).toBe(false);
});
it("still rejects leading underscores in account ids", () => {
  expect(inventoryAccountSchema.safeParse({ id: "_account", toolkit: { slug: "_1password" } }).success).toBe(false);
  expect(toolkitInventoryPageSchema.safeParse({ items: [{ slug: "_1password", connected_account: { id: "_account" } }] }).success).toBe(false);
});
