// "Share usage data and fetch website icons" as it stands on this page: this page's own choice, under the server's say
// (GET /api/config `privacy`). Website icons and Settings read it.
import type { PrivacyStatus, UsageDataForcedBy } from "../../shared/privacy";

export const OPT_OUT_KEY = "omb-analytics-opt-out";

// Outranks storage, so a rejected write cannot lose an opt-out.
let choice: boolean | undefined;
/** The server's switches: undefined until its settings arrive, null from an older server, which holds nothing off. */
let server: PrivacyStatus | null | undefined;
const listeners = new Set<() => void>();
const changed = () => { for (const listener of listeners) listener(); };

/** This page's own choice; on until turned off. */
export function localUsageChoice(): boolean {
  if (choice !== undefined) return choice;
  try {
    return localStorage.getItem(OPT_OUT_KEY) !== "1";
  } catch {
    return true;
  }
}

export function usageDataOn(): boolean {
  return server?.usageData !== false && localUsageChoice();
}

/** Off the grid is on for this page's server: MausBot sends nothing about the person, whatever the detailed switches say. */
export const offTheGrid = (): boolean => server?.offTheGrid === true;

/** The server's environment variable holding usage data off for every page of it, if one does. */
export const usageDataForcedBy = (): UsageDataForcedBy | undefined => server?.usageDataForcedBy ?? undefined;

/** Website icons may be fetched: the switch is on, and the server has said it does not hold it off. */
export const remoteIconsAllowed = (): boolean => server !== undefined && usageDataOn();

/** Called whenever the choice or the server's say changes. */
export function onUsageDataChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** A choice this page already made and kept. */
export function choiceSaved(): boolean {
  if (choice !== undefined) return true;
  try {
    return localStorage.getItem(OPT_OUT_KEY) !== null;
  } catch {
    return false;
  }
}

/** Keeps this page's choice. */
export function setUsageDataOn(enabled: boolean): void {
  choice = enabled;
  try {
    localStorage.setItem(OPT_OUT_KEY, enabled ? "0" : "1");
  } catch {
  }
  changed();
}

/** The server's settings arrived (GET /api/config `privacy`; absent from an older server). */
export function serverPrivacyArrived(privacy: PrivacyStatus | undefined) {
  server = privacy ?? null;
  changed();
}

/** The welcome finished without asking: with no choice kept yet, the default (on) is kept as its answer. */
export function settleAnalyticsChoice() {
  if (!choiceSaved()) setUsageDataOn(true);
}
