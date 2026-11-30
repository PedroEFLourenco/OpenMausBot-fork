import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { conflictFixCommand, createForkServerUpdate, serverInstallKind } from "./fork-server-update.ts";

let dir = "";
let now = 1_000;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-fork-update-")); now = 1_000; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("server update notices", () => {
  it("notifies on conflict fixing and schedules a five-minute restart only after success", () => {
    const notices: string[] = [];
    const updates = createForkServerUpdate(dir, () => now, "linux");
    updates.onNotice((notice) => notices.push(notice.kind));
    updates.setFixer({ command: "opencode -p" });
    expect(conflictFixCommand(updates.state().fixer)).toEqual({ command: "opencode", args: ["-p"] });
    expect(updates.conflictsStarted().status).toBe("conflicts");
    expect(notices).toEqual(["conflicts_started"]);
    expect(updates.failed("merge broke").status).toBe("failed");
    expect(updates.state().restartAt).toBeNull();
    expect(updates.restartDue()).toBe(false);
    updates.scheduleRestart(5);
    expect(updates.state()).toMatchObject({ status: "ready", restartAt: now + 5 * 60_000 });
    expect(notices.at(-1)).toBe("restart_scheduled");
    now += 5 * 60_000;
    expect(updates.restartDue()).toBe(true);
    expect(updates.beginRestart().status).toBe("restarting");
    expect(serverInstallKind("linux")).toBe("node-server");
    expect(serverInstallKind("darwin")).toBe("node-server");
    expect(serverInstallKind("win32")).toBe("node-server");
  });

  it("turns conflict fixing off without a command", () => {
    expect(conflictFixCommand("off")).toBeNull();
    expect(conflictFixCommand("claude")).toEqual({ command: "claude", args: ["-p"] });
  });
});
