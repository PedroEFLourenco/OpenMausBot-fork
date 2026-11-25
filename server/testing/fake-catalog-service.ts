// A loopback stand-in for a Composio project's catalog and connected apps, as OMB_COMPOSIO_API and
// OMB_COMPOSIO_TOOLKITS_API name it. It counts what reaches it and can hold, fail or drop a catalog page, so a test asserts
// on requests made and on whether a read waited, never on time. Any Session id it is asked for exists.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeCatalogService {
  url: string;
  /** Toolkits per page, in order. */
  pages: number[];
  /** Renames every toolkit, so the next walk brings a different list. */
  edition: number;
  /** `connected` counts inventory reads: a Session's connected toolkits, listed without naming any. */
  requests: { catalog: number; connected: number };
  /** The catalog page (from 1) answered with HTTP 500, or whose connection is dropped. */
  failPage: number;
  dropPage: number;
  /** The catalog page (from 1) answered HTTP 200 with a body that is not JSON. */
  garblePage: number;
  /** Whether pages report the catalog's totals; without them a walk can only end on a page with no cursor. */
  totals: boolean;
  /** Every request but a Session's own read answers HTTP 503. */
  down: boolean;
  /** One account per app, `ca_<slug>`, in this order. */
  connected: Record<string, { connected: boolean; status: string }>;
  /** The key may not list connected accounts, so an inventory comes up incomplete. */
  accountsDenied: boolean;
  /** Holds every answer until the returned function is called. */
  hold(): () => void;
  /** Resolves when the next request arrives. */
  arrival(): Promise<void>;
  close(): Promise<void>;
}

export async function startFakeCatalogService(): Promise<FakeCatalogService> {
  let gate: Promise<void> | null = null;
  let arrived = () => {};
  let origin = "";
  const fake: Omit<FakeCatalogService, "url" | "close"> = {
    pages: [3, 3, 2], edition: 0, requests: { catalog: 0, connected: 0 }, failPage: 0, dropPage: 0, garblePage: 0, totals: true, down: false,
    connected: { gmail: { connected: true, status: "ACTIVE" } }, accountsDenied: false,
    hold() {
      let open = () => {};
      gate = new Promise<void>((resolve) => { open = () => { gate = null; resolve(); }; });
      return open;
    },
    arrival: () => new Promise<void>((resolve) => { arrived = resolve; }),
  };
  const accounts = (slugs: string[] | undefined) => Object.entries(fake.connected)
    .filter(([slug]) => !slugs || slugs.includes(slug))
    .map(([slug, state]) => ({ id: `ca_${slug}`, user_id: "openmausbot_fixture", toolkit: { slug }, status: state.status }));
  const toolkit = (slug: string) => {
    const state = fake.connected[slug];
    return state?.connected ? { slug, connected_account: { id: `ca_${slug}`, status: state.status } } : { slug };
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const session = /^\/tool_router\/session\/([^/]+)(\/toolkits|\/link)?$/.exec(url.pathname);
    const listed = url.searchParams.get("toolkits")?.split(",").filter(Boolean);
    if (url.pathname === "/toolkits") fake.requests.catalog += 1;
    if (session?.[2] === "/toolkits" && !listed) fake.requests.connected += 1;
    arrived();
    if (gate) await gate;
    res.setHeader("content-type", "application/json");
    const send = (body: unknown) => res.end(JSON.stringify(body));
    if (session && !session[2]) {
      return send({
        session_id: session[1], mcp: { type: "http", url: `${origin}/mcp/${session[1]}` },
        config: { user_id: "openmausbot_fixture", multi_account: { enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: true } },
      });
    }
    if (fake.down) {
      res.statusCode = 503;
      return send({ error: "down" });
    }
    if (url.pathname === "/toolkits") {
      const page = Number((url.searchParams.get("cursor") ?? "p1").slice(1));
      if (fake.failPage === page) {
        res.statusCode = 500;
        return send({ error: "page unavailable" });
      }
      if (fake.dropPage === page) return void req.socket.destroy();
      if (fake.garblePage === page) return res.end("<html>bad gateway</html>");
      const start = fake.pages.slice(0, page - 1).reduce((sum, size) => sum + size, 0);
      const items = Array.from({ length: fake.pages[page - 1] ?? 0 }, (_, index) => ({ slug: `app${start + index}`, name: `App ${start + index} v${fake.edition}` }));
      return send({
        items,
        ...(fake.totals ? { total_items: fake.pages.reduce((sum, size) => sum + size, 0), current_page: page, total_pages: fake.pages.length } : {}),
        ...(page < fake.pages.length ? { next_cursor: `p${page + 1}` } : {}),
      });
    }
    if (session?.[2] === "/toolkits") {
      return send({ items: listed ? listed.map(toolkit) : Object.keys(fake.connected).filter((slug) => fake.connected[slug]!.connected).map(toolkit) });
    }
    if (session?.[2] === "/link" && req.method === "POST") return send({ redirect_url: "https://connect.composio.dev/fake" });
    if (url.pathname === "/connected_accounts") {
      if (fake.accountsDenied) {
        res.statusCode = 403;
        return send({ error: "connected-account read not granted" });
      }
      return send({ items: accounts(url.searchParams.get("toolkit_slugs")?.split(",").filter(Boolean)) });
    }
    if (url.pathname.startsWith("/connected_accounts/") && req.method === "DELETE") return send({ success: true });
    if (url.pathname === "/auth_configs") return send({ items: [] });
    res.statusCode = 404;
    return send({ error: "not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(fake, {
    url: origin,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  });
}

/** Whether `read` was still waiting once the stand-in held a request of its; the stand-in answers before this returns. */
export async function waitedOnService<T>(fake: FakeCatalogService, read: () => Promise<T>): Promise<{ waited: boolean; value: T }> {
  const open = fake.hold();
  const arrival = fake.arrival();
  let settled = false;
  const pending = read().then((value) => {
    settled = true;
    return value;
  });
  await Promise.race([pending, arrival]);
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  const waited = !settled;
  open();
  return { waited, value: await pending };
}
