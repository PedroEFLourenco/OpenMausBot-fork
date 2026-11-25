export type ConnectedAppsMode = "self-hosted" | "unavailable";

/** A Composio auth config id as the Composio dashboard shows it (ac_…). */
export const AUTH_CONFIG_ID = /^ac_[A-Za-z0-9_-]{4,64}$/;

/**
 * A toolkit Composio has no managed sign-in for connects only through an auth config holding the person's own OAuth
 * app, which lives in their own Composio project.
 */
export function ownAuthConfigReason(slug: string): string {
  return `${slug} needs your own OAuth app. Add your Composio project key in Settings → AI → Other services; OpenMausBot then uses your ${slug} auth config from that project. Connect again.`;
}
