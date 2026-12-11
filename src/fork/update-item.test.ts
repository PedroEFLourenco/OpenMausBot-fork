import { describe, expect, it, vi } from "vitest";

import { forkUpdateEntry } from "./update-item";

describe("the sidebar's fork update row", () => {
  it("tells of an update to prepare or to install, and opens Settings", () => {
    const open = vi.fn();
    const found = forkUpdateEntry("available", open);
    expect(found).toMatchObject({ phase: "available", label: "Official update ready to prepare", item: { attention: true, attentionTone: "accent" } });
    found!.item.onSelect();
    expect(open).toHaveBeenCalledOnce();
    expect(forkUpdateEntry("ready", open)?.label).toBe("Update ready to install");
  });

  it("leaves the row to the app updater otherwise", () => {
    for (const state of [null, "idle", "current", "running", "failed", "installed"] as const) expect(forkUpdateEntry(state, () => {})).toBeNull();
  });
});
