// The fork's stand-in for posthog-js and @/lib/analytics (vite.config.ts aliases both here): every call does nothing,
// so code that an upstream update brings back still builds but sends nothing.
const nothing = () => undefined;

export const analyticsEnabled = () => false;
export const optAction = () => "none" as const;
export const setAnalyticsEnabled = nothing;
export const initAnalytics = () => Promise.resolve();
export const locationProperty = () => false;
export const withoutLocation = () => null;
export const analyticsSurface = () => "local" as const;
export const track = nothing;
export const emailGateDone = () => true;
export const setEmailGateDone = nothing;

const posthog = new Proxy({}, { get: () => nothing });
export { posthog as PostHog };
export default posthog;
