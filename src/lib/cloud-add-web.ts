import type { CloudSource } from "@/lib/cloud-plan";
import { WHATS_NEW_SOURCES } from "@/lib/whats-new";

export type CloudAddRequest = { source: CloudSource; signIn?: true };

/** The desktop's own MausBot Cloud sign-in, which Add a Cloud runs on: none in a browser or on a desktop showing another computer. */
export function cloudAccountBridge() {
  return window.ogb?.remoteClient?.active ? undefined : window.ogb?.cloudAccount;
}

/** Opened to start a team (What's new's Team slide, the account menu's Create a team): the Team plan is what was asked for. */
export function teamSource(source: CloudSource | undefined): boolean {
  return source === WHATS_NEW_SOURCES.team || source === "app_team_menu";
}
