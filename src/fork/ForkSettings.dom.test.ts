// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ sent: [] as Array<{ path: string; method: string }>, state: "idle" }));
vi.mock("@/state/api", () => ({
  api: vi.fn(async (path: string, init?: { method?: string }) => {
    calls.sent.push({ path, method: init?.method ?? "GET" });
    if (path === "/api/bots") return { bots: [] };
    if (path !== "/api/fork") return { ok: true };
    return {
      build: true, effectiveMode: "log", approvedCount: 1, hosts: [], held: [], installed: null, versions: [], log: "",
      settings: { version: 1, egress: { mode: "auto", blockFrom: null, allowed: [] }, updates: { nightlyCheck: true, fixConflicts: true, repo: "/src/fork" } },
      update: { state: calls.state, updatedAt: "2026-12-11T03:30:00Z" },
    };
  }),
}));

const { ForkSettings } = await import("./ForkSettings");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls.sent = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function show(state: string) {
  calls.state = state;
  act(() => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(createElement(ForkSettings)));
  const group = host.querySelector('[data-settings-block="fork-updates"]')!;
  return [...group.querySelectorAll("button")];
}

const labels = (buttons: HTMLButtonElement[]) => buttons.filter((button) => !button.hasAttribute("role")).map((button) => button.textContent);
const posts = () => calls.sent.filter((each) => each.method === "POST").map((each) => each.path);

describe("the fork's Updates settings", () => {
  it("offers Prepare update only when there is something to prepare", async () => {
    for (const state of ["available", "review", "conflict", "failed"]) expect(labels(await show(state)), state).toEqual(["Check for updates", "Prepare update", "Show"]);
    for (const state of ["idle", "current", "installed"]) expect(labels(await show(state)), state).toEqual(["Check for updates", "Show"]);
    expect(labels(await show("ready"))).toEqual(["Install and restart", "Show"]);
  });

  it("prepares only on the Prepare update click; every other button and switch posts something else", async () => {
    const buttons = await show("available");
    expect(buttons.filter((button) => button.getAttribute("role") === "switch")).toHaveLength(2);
    for (const button of buttons) {
      if (button.textContent === "Prepare update") continue;
      await act(async () => button.click());
    }
    expect(posts()).toEqual(["/api/fork/update/check"]);
    const prepare = (await show("available")).find((button) => button.textContent === "Prepare update")!;
    await act(async () => prepare.click());
    expect(posts()).toEqual(["/api/fork/update/check", "/api/fork/update/prepare"]);
  });
});
