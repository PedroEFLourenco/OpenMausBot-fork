import { createServer } from "node:http";
import http from "node:http";
import https from "node:https";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { defaultForkSettings, writeForkSettings } from "../electron/fork-build.mjs";
import { readEgressLog } from "../electron/fork-egress-policy.mjs";
import { EgressBlockedError, installServerEgressGuard } from "./fork-egress-guard.ts";

const dir = mkdtempSync(join(tmpdir(), "omb-fork-guard-"));
const local = createServer((_req, res) => res.end("local ok"));
let port = 0;

beforeAll(async () => {
  writeForkSettings({ ...defaultForkSettings(), egress: { mode: "block", blockFrom: null, allowed: [] } }, dir);
  installServerEgressGuard(dir);
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  port = (local.address() as { port: number }).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => local.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

const failure = (request: http.ClientRequest) => new Promise<Error>((resolve, reject) => {
  request.on("error", resolve);
  request.on("response", () => reject(new Error("the request reached a server")));
  request.end();
});

describe("the server's network guard", () => {
  it("lets this computer's own servers through", async () => {
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("local ok");
    const body = await new Promise<string>((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, (res) => { let text = ""; res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve(text)); }).on("error", reject);
    });
    expect(body).toBe("local ok");
  });

  it("stops fetch to a tracker and to an unknown host before any connection", async () => {
    const tracker = await fetch("https://us.i.posthog.com/e/").catch((error: unknown) => error);
    expect(tracker).toBeInstanceOf(TypeError);
    expect((tracker as TypeError).cause).toBeInstanceOf(EgressBlockedError);
    const unknown = await fetch("https://unknown-host.never-approved.net/").catch((error: unknown) => error);
    expect(((unknown as TypeError).cause as EgressBlockedError).host).toBe("unknown-host.never-approved.net");
  });

  it("fails node:http(s) requests to blocked hosts with an error event", async () => {
    const viaGet = await failure(https.get("https://cloud.openmausbot.com/api/x"));
    expect(viaGet).toBeInstanceOf(EgressBlockedError);
    const viaOptions = await failure(https.request({ hostname: "unknown-host.never-approved.net", path: "/", method: "POST" }));
    expect((viaOptions as EgressBlockedError).host).toBe("unknown-host.never-approved.net");
    const viaUrlAndOptions = await failure(http.request("http://unknown-host.never-approved.net/", { method: "GET" }));
    expect(viaUrlAndOptions).toBeInstanceOf(EgressBlockedError);
  });

  it("records blocked hosts, without paths", () => {
    const hosts = readEgressLog(dir).map((entry) => entry.host);
    expect(hosts).toEqual(expect.arrayContaining(["us.i.posthog.com", "unknown-host.never-approved.net", "cloud.openmausbot.com"]));
  });
});
