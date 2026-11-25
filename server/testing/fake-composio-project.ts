// A loopback stand-in for a person's or a team's own Composio project, as OMB_COMPOSIO_API names it: Tool Router Sessions,
// connect links, connected accounts, file uploads and each Session's MCP endpoint, kept per Composio user. Every request
// is recorded with the user it was made for, so a test can say whose connection a call used. Nothing leaves the machine.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeComposioAccount { id: string; user_id: string; toolkit: { slug: string }; status: string; updated_at: string; alias?: string }

export interface FakeComposioProject {
  /** What OMB_COMPOSIO_API is set to. */
  api: string;
  /** What OMB_COMPOSIO_TOOLKITS_API is set to: it has no catalog, so the app shows its own list. */
  catalog: string;
  origin: string;
  accounts: FakeComposioAccount[];
  /** Session id → the Composio user it was made for. */
  sessions: Map<string, string>;
  /** Every request, in order: `user` is the Composio user it named or whose Session it used. */
  requests: Array<{ method: string; path: string; apiKey: string | null; user?: string }>;
  /** Each tools/call that reached a Session's MCP endpoint, with the multi-execute tool's items as sent. */
  toolCalls: Array<{ user: string; tool: string; slugs: string[]; items: Array<Record<string, unknown>> }>;
  /** The data a tool run through the multi-execute tool gives a user, or undefined for the default answer. A thrown error
   * is that tool's own failure, as Composio passes an app's error on. */
  answer?: (user: string, slug: string, args: unknown) => unknown;
  /** Each file a tool call was to read: the upload request, then the bytes put to its link. */
  uploads: Array<{ request: unknown; key: string; bytes?: Buffer; contentType?: string }>;
  /** Each connect link asked for. */
  links: Array<{ user: string; toolkit: string }>;
  /** The person finished the sign-in: an active account for that user. */
  connect(userId: string, toolkit: string, alias?: string): string;
  /** Google Calendar event resources of a user's primary calendar, as the multi-execute tool answers them. */
  calendarEvents: Record<string, unknown[]>;
  /** While true, every request answers 503. */
  down: boolean;
  /** A request answers 503 while this says so. */
  failing?: (request: { method: string; path: string; query: URLSearchParams }) => boolean;
  close(): Promise<void>;
}

async function bytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  try { return JSON.parse((await bytes(req)).toString("utf8") || "{}") as Record<string, unknown>; } catch { return {}; }
}

export async function startFakeComposioProject(apiKey: string): Promise<FakeComposioProject> {
  let serial = 0;
  const fake: Omit<FakeComposioProject, "api" | "catalog" | "origin" | "close"> = {
    accounts: [], sessions: new Map(), requests: [], toolCalls: [], uploads: [], links: [], calendarEvents: {}, down: false,
    connect(userId, toolkit, alias) {
      const id = `ca_fake${String(++serial).padStart(4, "0")}`;
      fake.accounts.push({ id, user_id: userId, toolkit: { slug: toolkit }, status: "ACTIVE", updated_at: new Date(serial * 1000).toISOString(), ...(alias ? { alias } : {}) });
      return id;
    },
  };
  /** A calendar read for a user with events set, in the multi-execute answer's shape; undefined for any other call. */
  const calendarData = (user: string, slug: string) => {
    if (!fake.calendarEvents[user]) return undefined;
    if (slug === "GOOGLECALENDAR_EVENTS_LIST") return { items: fake.calendarEvents[user] };
    if (slug === "GOOGLECALENDAR_LIST_CALENDARS") return { items: [{ id: "primary", primary: true, accessRole: "owner", selected: true }] };
    return undefined;
  };
  /** One tool's answer for a user, as the multi-execute tool passes it on; undefined when nothing answers it. */
  const response = (user: string, slug: string, args: unknown) => {
    try {
      const data = fake.answer?.(user, slug, args) ?? calendarData(user, slug);
      return data === undefined ? undefined : { successful: true, data, error: null };
    } catch (error) {
      return { successful: false, data: null, error: error instanceof Error ? error.message : String(error) };
    }
  };
  let origin = "";
  const session = (id: string) => ({
    session_id: id, mcp: { type: "http", url: `${origin}/mcp/${id}` },
    config: { user_id: fake.sessions.get(id), multi_account: { enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: true } },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    const path = url.pathname.replace(/^\/api\/v3\.1/, "");
    const key = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : null;
    const record: FakeComposioProject["requests"][number] = { method: req.method ?? "GET", path, apiKey: key };
    fake.requests.push(record);
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (fake.down || fake.failing?.({ method: record.method, path, query: url.searchParams })) return send(503, { message: "Composio is unavailable" });
    const upload = req.method === "PUT" ? /^\/upload\/(\d+)$/.exec(path) : null;
    if (upload && fake.uploads[Number(upload[1]) - 1]) {
      Object.assign(fake.uploads[Number(upload[1]) - 1]!, { bytes: await bytes(req), contentType: req.headers["content-type"] });
      return send(200, {});
    }
    if (key !== apiKey) return send(401, { message: "Invalid API key" });
    const body = req.method === "POST" || req.method === "PATCH" ? await json(req) : {};

    if (path === "/auth_configs") return send(200, { items: [] });
    if (path === "/files/upload/request" && req.method === "POST") {
      const stored = `fake-files/${fake.uploads.length + 1}`;
      fake.uploads.push({ request: body, key: stored });
      return send(200, { key: stored, new_presigned_url: `${origin}/upload/${fake.uploads.length}` });
    }
    if (path === "/tool_router/session" && req.method === "POST") {
      const id = `trs_fake${++serial}`;
      record.user = String(body.user_id);
      fake.sessions.set(id, record.user);
      return send(201, session(id));
    }
    const routed = /^\/tool_router\/session\/([^/]+)(\/toolkits|\/link)?$/.exec(path);
    if (routed) {
      const id = decodeURIComponent(routed[1]!), user = fake.sessions.get(id);
      if (!user) return send(404, { message: "Session not found" });
      record.user = user;
      if (!routed[2]) return send(200, session(id));
      if (routed[2] === "/link") {
        fake.links.push({ user, toolkit: String(body.toolkit) });
        return send(200, { redirect_url: `https://backend.composio.dev/link/lk_fake${++serial}` });
      }
      const wanted = url.searchParams.get("toolkits")?.split(",").filter(Boolean);
      const items = fake.accounts.filter((account) => account.user_id === user && (!wanted || wanted.includes(account.toolkit.slug)))
        .map((account) => ({ slug: account.toolkit.slug, connected_account: { id: account.id, status: account.status } }));
      return send(200, { items });
    }
    if (path === "/connected_accounts" && req.method === "GET") {
      const user = url.searchParams.get("user_ids"), slugs = url.searchParams.get("toolkit_slugs")?.split(",").filter(Boolean);
      if (user) record.user = user;
      return send(200, { items: fake.accounts.filter((account) => (!user || account.user_id === user) && (!slugs || slugs.includes(account.toolkit.slug))) });
    }
    const account = /^\/connected_accounts\/([^/]+)$/.exec(path);
    if (account && req.method === "DELETE") {
      const index = fake.accounts.findIndex((entry) => entry.id === decodeURIComponent(account[1]!));
      if (index < 0) return send(404, { message: "Connected account not found" });
      record.user = fake.accounts[index]!.user_id;
      fake.accounts.splice(index, 1);
      return send(200, { success: true });
    }
    const mcp = /^\/mcp\/([^/]+)$/.exec(url.pathname);
    if (mcp && req.method === "POST") {
      const user = fake.sessions.get(decodeURIComponent(mcp[1]!));
      if (!user) return send(404, { message: "Session not found" });
      record.user = user;
      const frame = body as { id?: unknown; method?: string; params?: { name?: string; arguments?: { tools?: Array<Record<string, unknown>> } } };
      if (frame.id === undefined) { res.writeHead(202); return res.end(); }
      if (frame.method === "initialize") return send(200, { jsonrpc: "2.0", id: frame.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-composio", version: "1" } } });
      if (frame.method === "tools/list") return send(200, { jsonrpc: "2.0", id: frame.id, result: { tools: [{ name: "COMPOSIO_MULTI_EXECUTE_TOOL", inputSchema: { type: "object" } }] } });
      if (frame.method === "tools/call") {
        const items = frame.params?.arguments?.tools ?? [];
        const slugs = items.map((tool) => String(tool.tool_slug));
        fake.toolCalls.push({ user, tool: String(frame.params?.name), slugs, items });
        const answers = items.map((item, at) => response(user, slugs[at]!, item.arguments));
        if (answers.length && answers.every(Boolean)) {
          const results = answers.map((answer, at) => ({ tool_slug: slugs[at], response: answer }));
          return send(200, { jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { results }, error: null }) }] } });
        }
        const mine = fake.accounts.filter((entry) => entry.user_id === user).map((entry) => entry.id);
        return send(200, { jsonrpc: "2.0", id: frame.id, result: { content: [{ type: "text", text: JSON.stringify({ successful: true, data: { as: user, accounts: mine } }) }] } });
      }
      return send(200, { jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not found" } });
    }
    return send(404, { message: `no fake for ${req.method} ${path}` });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(fake, {
    api: `${origin}/api/v3.1`, catalog: `${origin}/api/v3`, origin,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  });
}
