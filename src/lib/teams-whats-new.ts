import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import { teamPeoplePage } from "@/lib/app-links";
import { whatsNewAudience } from "@/lib/whats-new";
import type { WelcomeViewer } from "@/lib/onboarding";

/** What the Teams popup offers this person: on a Team Cloud, its Owner and Admins invite people from the team's People
 * page and its members are only told, as is a desktop whose Cloud sign-in is already in a team; everyone else starts a
 * team in the app's own Add a Cloud. */
export type TeamsAction =
  | { kind: "invite"; url: string }
  | { kind: "got-it" }
  | { kind: "start" };

export function teamsAction({ team, viewer, account }: {
  team: { id: string; cloudPage?: string } | null | undefined;
  viewer: Pick<WelcomeViewer, "canSave" | "teamRole"> | null;
  /** This desktop's MausBot Cloud sign-in, on its own page; null elsewhere. */
  account: CloudAccountState | null;
}): TeamsAction {
  if (team) {
    const admin = viewer?.teamRole === "owner" || viewer?.teamRole === "admin" || (viewer?.teamRole === undefined && viewer?.canSave === true);
    const url = admin ? teamPeoplePage(team, "invite") : null;
    return url ? { kind: "invite", url } : { kind: "got-it" };
  }
  const audience = account === null ? null : whatsNewAudience(account);
  if (audience === "team") return { kind: "got-it" };
  return { kind: "start" };
}

/** The account menu's Create a team, for someone with no team: the app's own Add a Cloud, which What's new's Team slide
 * starts too, wherever that slide may show and Add a Cloud can open (`canAddCloud`). Null where it may not. */
export function createTeamAction({ team, account, canAddCloud, branded, organization, promotions, remote }: {
  team: boolean;
  account: CloudAccountState | null;
  canAddCloud: boolean;
  branded: boolean;
  /** An organization runs this desktop; null while that is read. */
  organization: boolean | null;
  promotions: boolean;
  remote: boolean;
}): { inApp: true } | null {
  if (team || !canAddCloud || branded || organization !== false || !promotions || remote) return null;
  return teamsAction({ team: null, viewer: null, account }).kind === "start" ? { inApp: true } : null;
}
