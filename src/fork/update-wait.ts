/** How long the page keeps asking after a click for the updater to write its first status. */
export const START_WAIT_MS = 60_000;

/** The status the page saw when the person clicked, and when. */
export interface StartedFrom {
  updatedAt: string | undefined;
  at: number;
}

/** Whether the page should keep asking for the updater's status: the click started it in the background, and its first
 * status lands a moment after the click's answer. */
export function waitingForStart(started: StartedFrom | null, updatedAt: string | undefined, now: number): boolean {
  return started !== null && updatedAt === started.updatedAt && now - started.at < START_WAIT_MS;
}
