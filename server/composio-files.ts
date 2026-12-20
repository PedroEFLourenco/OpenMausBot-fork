// Where to put one file's bytes so a connected-app tool can read it by `s3key`: Composio's one-time upload link, asked
// for with the person's own project key.
import { z } from "zod";

import type { AppConfig } from "./config.ts";
import { apiBase, projectHeaders, responseError } from "./composio-project.ts";
import { projectApiKey } from "./composio-session.ts";
import { composioUploadLink } from "../shared/composio-storage.ts";
import { freshConnectionHeaders } from "./transient-retry.ts";

function loopback(link: string | undefined): boolean {
  try {
    const url = new URL(link ?? "");
    return (url.protocol === "http:" || url.protocol === "https:") && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}

function sameOrigin(link: string | undefined, other: string | undefined): boolean {
  try { return Boolean(link && other) && new URL(link!).origin === new URL(other!).origin; } catch { return false; }
}

function hostOf(link: string | undefined): string {
  try { return new URL(link ?? "").host || "no host"; } catch { return "no link"; }
}

export interface FileUploadRequest {
  toolkit_slug: string;
  tool_slug: string;
  filename: string;
  mimetype: string;
  md5: string;
}

const projectAnswerSchema = z.object({ key: z.string().min(1), new_presigned_url: z.string().optional(), newPresignedUrl: z.string().optional() });

export async function requestFileUpload(cfg: AppConfig, request: FileUploadRequest): Promise<{ key: string; url: string }> {
  const apiKey = projectApiKey(cfg);
  if (!apiKey) throw new Error("connected apps are unavailable");
  const response = await fetch(`${apiBase()}/files/upload/request`, {
    method: "POST",
    headers: freshConnectionHeaders(projectHeaders(apiKey, true)),
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(await responseError(response, `the upload service answered HTTP ${response.status}`));
  const answer = projectAnswerSchema.parse(await response.json());
  const link = answer.new_presigned_url ?? answer.newPresignedUrl;
  // Composio's storage; or a link on the origin of an explicitly named Composio backend (OMB_COMPOSIO_API), as
  // trustedSessionMcpUrl allows its Sessions.
  const url = composioUploadLink(link)
    ?? (sameOrigin(link, process.env.OMB_COMPOSIO_API) && (link!.startsWith("https:") || loopback(link)) ? new URL(link!) : null);
  if (!url) throw new Error(`Composio returned an upload link that is not on its storage (${hostOf(link)})`);
  return { key: answer.key, url: url.toString() };
}
