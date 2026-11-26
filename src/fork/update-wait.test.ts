import { describe, expect, it } from "vitest";

import { START_WAIT_MS, waitingForStart } from "./update-wait";

describe("waitingForStart", () => {
  const started = { updatedAt: "2026-11-26T18:30:00.000Z", at: 1_000 };

  it("keeps asking after a click until the updater writes a new status", () => {
    expect(waitingForStart(started, started.updatedAt, 2_000)).toBe(true);
    expect(waitingForStart(started, "2026-11-26T18:58:53.691Z", 2_000)).toBe(false);
  });

  it("stops asking after a minute without a new status, and never without a click", () => {
    expect(waitingForStart(started, started.updatedAt, 1_000 + START_WAIT_MS)).toBe(false);
    expect(waitingForStart(null, undefined, 2_000)).toBe(false);
  });

  it("waits for the first status ever written too", () => {
    expect(waitingForStart({ updatedAt: undefined, at: 1_000 }, undefined, 2_000)).toBe(true);
    expect(waitingForStart({ updatedAt: undefined, at: 1_000 }, "2026-11-26T18:58:53.691Z", 2_000)).toBe(false);
  });
});
