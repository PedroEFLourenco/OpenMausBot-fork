/** The fork sends no usage analytics: a Cloud button's ref records nothing. */
export const cloudEntry: Record<string, ((element: HTMLElement | null) => void) | null> = {
  settings: null, routines: null, missedRuns: null, pages: null, onboarding: null,
  card: null, howTo: null, popup: null, update: null, pro: null, team: null,
} satisfies Record<string, ((element: HTMLElement | null) => void) | null>;
