import { describe, expect, it } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import { createTeamAction } from "./teams-whats-new";

const anywhere = { team: false, account: null, canAddCloud: true, branded: false, organization: false, promotions: true, remote: false };
const verified = { status: "connected", account: { id: "a", email: "ada@example.com" }, verifiedAt: Date.now(), verifiedUntil: Date.now() + 60_000 };
const ownPlan = { ...verified, entitlement: { plan: "pro", tier: "pro", status: "active", expiresAt: null, version: 1 } } as CloudAccountState;
const inTeam = { ...ownPlan, teams: [{ id: "t" }] } as unknown as CloudAccountState;

describe("the account menu's Create a team", () => {
  it("starts what What's new's Team slide starts: Add a Cloud, in the app", () => {
    expect(createTeamAction(anywhere)).toEqual({ inApp: true });
    expect(createTeamAction({ ...anywhere, account: ownPlan })).toEqual({ inApp: true });
  });

  it("is not offered to someone in a team, nor where Add a Cloud cannot open or What's new keeps the slide out", () => {
    for (const patch of [{ team: true }, { account: inTeam }, { canAddCloud: false }, { branded: true }, { organization: true }, { organization: null }, { promotions: false }, { remote: true }]) {
      expect(createTeamAction({ ...anywhere, ...patch }), JSON.stringify(patch)).toBeNull();
    }
  });
});
