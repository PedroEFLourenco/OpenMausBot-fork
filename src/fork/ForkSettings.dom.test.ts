// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ sent: [] as Array<{ path: string; method: string; body?: unknown }>, state: "idle", fixer: null as unknown, fixConflicts: true, update: {} as Record<string, unknown>, fixerDefault: "Claude Code" }));
const FIXERS = [
  { instanceId: "codex", engine: "codex", name: "Codex", efforts: ["low", "high"], models: [
    { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"] },
    { id: "gpt-5.5-mini", label: "GPT-5.5 mini", efforts: [] },
  ] },
  { instanceId: "chatgpt", engine: "codex", name: "ChatGPT", reason: "Its sign-in is kept by the app.", efforts: [], models: [] },
];
vi.mock("@/state/api", () => ({
  api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    calls.sent.push({ path, method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(init.body) });
    if (path === "/api/bots") return { bots: [] };
    if (path !== "/api/fork") return { ok: true };
    return {
      build: true, effectiveMode: "log", approvedCount: 1, hosts: [], held: [], installed: null, versions: [], log: "",
      settings: { version: 1, egress: { mode: "auto", blockFrom: null, allowed: [] }, updates: { nightlyCheck: true, fixConflicts: calls.fixConflicts, fixer: calls.fixer, fixerBackups: [], repo: "/src/fork" } },
      update: { state: calls.state, updatedAt: "2026-12-11T03:30:00Z", ...calls.update },
      fixers: FIXERS,
      fixerDefault: calls.fixerDefault,
      fixerTakesOver: ["Codex"],
    };
  }),
}));

const { ForkSettings } = await import("./ForkSettings");

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  calls.sent = [];
  calls.fixer = null;
  calls.fixConflicts = true;
  calls.update = {};
  calls.fixerDefault = "Claude Code";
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
  return [...group.querySelectorAll<HTMLButtonElement>("button:not([data-select-trigger])")];
}

function selects() {
  const group = host.querySelector('[data-settings-block="fork-updates"]')!;
  return Object.fromEntries([...group.querySelectorAll("select")].map((select) => [select.getAttribute("aria-label"), select]));
}

async function pick(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const puts = () => calls.sent.filter((each) => each.method === "PUT").map((each) => each.body);

const labels = (buttons: HTMLButtonElement[]) => buttons.filter((button) => !button.hasAttribute("role")).map((button) => button.textContent);
const posts = () => calls.sent.filter((each) => each.method === "POST").map((each) => each.path);

describe("the fork's Updates settings", () => {
  it("offers Prepare update only when there is something to prepare", async () => {
    for (const state of ["available", "review", "conflict", "failed"]) expect(labels(await show(state)), state).toEqual(["Check for updates", "Prepare update", "Show"]);
    for (const state of ["idle", "current", "installed"]) expect(labels(await show(state)), state).toEqual(["Check for updates", "Show"]);
    expect(labels(await show("ready"))).toEqual(["Install and restart", "Show"]);
  });

  it("shows conflict fix and review progress while an update is preparing", async () => {
    calls.state = "running";
    calls.update = { conflictPhase: "reviewing", conflictTurn: 2, conflictRound: 1, prepareProgress: 50 };
    await show("running");
    const group = host.querySelector('[data-settings-block="fork-updates"]')!;
    expect(group.textContent).toContain("Reviewing merge conflicts · turn 2");
    const working = group.querySelector("button.ui-button[disabled]")!;
    expect(working.getAttribute("title")).toContain("Reviewing merge conflicts");
    const bar = group.querySelector('[role="progressbar"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    expect(bar.querySelector(".ui-progress-value")).not.toBeNull();
  });

  it("shows a progress bar while installing, and hides it when prepare is idle", async () => {
    calls.update = { prepareProgress: 97 };
    await show("installing");
    expect(host.querySelector('[data-settings-block="fork-updates"] [role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("97");
    await show("ready");
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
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

  it("chooses the AI, model and effort for conflicts from the AIs set up in the app", async () => {
    await show("idle");
    const ai = selects()["AI for conflicts"]!;
    expect([...ai.options].map((option) => [option.value, option.disabled])).toEqual([["", false], ["codex", false], ["chatgpt", true]]);
    expect(Object.keys(selects())).toEqual(["AI for conflicts"]);
    await pick(ai, "codex");
    expect(puts().at(-1)).toEqual({ updates: { fixer: { instanceId: "codex", model: null, effort: null } } });

    calls.fixer = { instanceId: "codex", engine: "codex", name: "Codex", cli: null, home: {}, model: "gpt-5.5", effort: "high" };
    await show("idle");
    const shown = selects();
    expect([...shown["Effort for conflicts"]!.options].map((option) => option.textContent)).toEqual(["Default effort", "Low", "Medium", "High", "X-High"]);
    await pick(shown["Model for conflicts"]!, "gpt-5.5-mini");
    expect(puts().at(-1)).toEqual({ updates: { fixer: { instanceId: "codex", model: "gpt-5.5-mini", effort: null } } });
    await pick(shown["Model for conflicts"]!, "");
    expect(puts().at(-1)).toEqual({ updates: { fixer: { instanceId: "codex", model: null, effort: "high" } } });
    await pick(selects()["AI for conflicts"]!, "");
    expect(puts().at(-1)).toEqual({ updates: { fixer: null } });
  });

  it("names the custom fixer command as the default choice when one is set", async () => {
    await show("idle");
    expect(selects()["AI for conflicts"]!.options[0]!.textContent).toBe("Claude Code on this Mac");
    calls.fixerDefault = "fix-it (custom command)";
    await show("idle");
    expect(selects()["AI for conflicts"]!.options[0]!.textContent).toBe("fix-it (custom command)");
  });

  it("shows no AI choice while conflict fixing is off", async () => {
    calls.fixConflicts = false;
    await show("idle");
    expect(Object.keys(selects())).toEqual([]);
  });

  it("says only the chosen AI fixes conflicts", async () => {
    await show("idle");
    expect(host.textContent).toContain("Only this AI fixes conflicts, with the model and effort you choose.");
    expect(host.textContent).not.toContain("takes over");
  });

  it("keeps a saved AI, model or effort that is gone visible, and says to choose again", async () => {
    calls.fixer = { instanceId: "removed", engine: "grok", name: "Old Grok", cli: null, home: {}, model: null, effort: null };
    await show("idle");
    expect(selects()["AI for conflicts"]!.value).toBe("removed");
    expect(host.textContent).toContain("Old Grok is no longer set up in this app. Choose another AI.");
    expect(host.textContent).not.toContain("takes over");

    calls.fixer = { instanceId: "chatgpt", engine: "codex", name: "ChatGPT", cli: null, home: {}, model: null, effort: null };
    await show("idle");
    expect(host.textContent).toContain("Its sign-in is kept by the app.");
    expect(host.textContent).not.toContain("takes over");

    calls.fixer = { instanceId: "codex", engine: "codex", name: "Codex", cli: null, home: {}, model: "gpt-4", effort: "high" };
    await show("idle");
    expect(selects()["Model for conflicts"]!.value).toBe("gpt-4");
    expect(host.textContent).toContain("Codex no longer offers gpt-4. Choose another model.");
    expect(selects()["Effort for conflicts"]).toBeUndefined();

    calls.fixer = { instanceId: "codex", engine: "codex", name: "Codex", cli: null, home: {}, model: "gpt-5.5-mini", effort: "high" };
    await show("idle");
    expect(selects()["Effort for conflicts"]!.value).toBe("high");
    expect(host.textContent).toContain("This model no longer offers High effort. Choose another.");
  });

  it("says which AI fixed the last update, and reads an older updater's status", async () => {
    calls.update = { fixedBy: "Codex, Grok" };
    await show("ready");
    expect(host.textContent).toContain("Codex, Grok fixed conflicts in this update.");
    calls.update = { fixedByClaude: true };
    await show("ready");
    expect(host.textContent).toContain("Claude Code fixed conflicts in this update.");
  });
});
