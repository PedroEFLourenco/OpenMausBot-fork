// The fork's network guard in the server process: global fetch and node:http(s) requests go through
// electron/fork-egress-policy.mjs. Engine CLIs and other child processes are separate programs and keep their own network.
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

import { createEgressPolicy, type EgressPolicy } from "../electron/fork-egress-policy.mjs";

export class EgressBlockedError extends Error {
  readonly code = "OMB_EGRESS_BLOCKED";
  readonly host: string;
  constructor(host: string) {
    super(`${host} is blocked by the fork's network guard (Settings > Custom settings)`);
    this.host = host;
  }
}

function requestHost(first: unknown): string | null {
  if (typeof first === "string" || first instanceof URL) {
    try {
      return new URL(String(first)).hostname;
    } catch {
      return null;
    }
  }
  if (first && typeof first === "object") {
    const options = first as { hostname?: unknown; host?: unknown };
    const host = typeof options.hostname === "string" ? options.hostname : typeof options.host === "string" ? options.host : null;
    return host ? host.replace(/:\d+$/, "") : "localhost";
  }
  return null;
}

type RequestFunction = (...args: unknown[]) => http.ClientRequest;

/** A request to a blocked host still returns a ClientRequest; its name lookup fails, so the caller gets an `error` event
 * as for any unreachable host. */
function guardRequest(original: RequestFunction, policy: EgressPolicy): RequestFunction {
  return function guarded(this: unknown, ...args: unknown[]) {
    const host = requestHost(args[0]);
    const decision = host ? policy.check(host) : null;
    if (!decision || decision.allow || isIP(decision.host)) return original.apply(this, args);
    const blocked = new EgressBlockedError(decision.host);
    const lookup = (_hostname: string, _options: unknown, callback: (error: Error) => void) => callback(blocked);
    const optionsIndex = args.findIndex((arg, index) => index > 0 ? arg !== null && typeof arg === "object" && !(arg instanceof URL) : false);
    if (typeof args[0] === "string" || args[0] instanceof URL) {
      if (optionsIndex > 0) args[optionsIndex] = { ...(args[optionsIndex] as object), lookup, agent: false };
      else args.splice(1, 0, { lookup, agent: false });
    } else {
      args[0] = { ...(args[0] as object), lookup, agent: false };
    }
    return original.apply(this, args);
  };
}

const EGRESS_BLOCKED_CODE = "OMB_EGRESS_BLOCKED";
let installed: EgressPolicy | null = null;

/** Whether the server guard lets `target` through now, without recording it. Before the guard is installed, true. */
export function egressAllows(target: string): boolean {
  return installed ? installed.allows(target) : true;
}

/** Whether `error` is a request the guard refused, including the TypeError fetch wraps it in. */
export function isEgressBlocked(error: unknown): boolean {
  for (let current: unknown = error; current && typeof current === "object"; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === EGRESS_BLOCKED_CODE) return true;
  }
  return false;
}

export function installServerEgressGuard(dataDir: string): EgressPolicy {
  if (installed) return installed;
  const policy = createEgressPolicy({ dataDir, source: "server" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const decision = policy.check(url);
    if (!decision.allow && !isIP(decision.host)) return Promise.reject(new TypeError("fetch failed", { cause: new EgressBlockedError(decision.host) }));
    return originalFetch(input, init);
  };
  for (const module of [http, https]) {
    const target = module as unknown as { request: RequestFunction; get: RequestFunction };
    target.request = guardRequest(target.request, policy);
    target.get = guardRequest(target.get, policy);
  }
  installed = policy;
  return policy;
}
