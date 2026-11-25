// The fork's network guard in the desktop app's default session, where the app's own windows run.
// Other sessions (the bots' browser panes) are the bots' work for the person and keep their own rules.
import { createEgressPolicy, isLocalHost } from "./fork-egress-policy.mjs";

/** A page the app serves itself (its own windows), as opposed to a sign-in page or a site the app opened. */
export function isAppPage(pageUrl) {
  if (!pageUrl) return true;
  try {
    const page = new URL(pageUrl);
    return !page.protocol.startsWith("http") || isLocalHost(page.hostname);
  } catch {
    return true;
  }
}

/** Blocked hosts are cancelled everywhere in the session. An unknown host is cancelled in block mode only when the app's
 * own page asks for it, so a provider's sign-in page still loads what it needs. */
export function installDesktopEgressGuard(session, { dataDir }) {
  const policy = createEgressPolicy({ dataDir, source: "desktop" });
  session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, callback) => {
    const decision = policy.check(details.url);
    if (decision.allow) return callback({});
    if (decision.reason === "blocklist") return callback({ cancel: true });
    let page = "";
    try {
      page = details.webContents?.getURL() ?? "";
    } catch {
      // The page closed while its request was on the way.
    }
    callback({ cancel: isAppPage(page) });
  });
  return policy;
}
