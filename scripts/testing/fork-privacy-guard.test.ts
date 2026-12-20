// The fork's privacy guarantees, checked on every update (scripts/fork-update.mjs) and in CI.
// FORK_APPROVED_HOSTS: hosts the person approved in Settings, comma-separated.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { APPROVED_HOSTS, BLOCKED_HOSTS, HELD_HOST_NAMES, isBlockedHost } from "../../electron/fork-egress-policy.mjs";
import { ROOT, scanHosts } from "../fork/scan-hosts.mjs";

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const personApproved = (process.env.FORK_APPROVED_HOSTS ?? "").split(",").map((host) => host.trim()).filter(Boolean);

/** Source that would send usage data, reports or work data to the vendor or a tracker. */
const FORBIDDEN: Array<[string, RegExp]> = [
  ["PostHog", /posthog-js|posthog-node|posthog\.init\(|new PostHog\(|i\.posthog\.com/],
  ["the hosted Cloud", /cloud\.openmausbot\.com/],
  ["the Composio broker", /composio-broker|milindsoni201\.workers\.dev|composioBroker(?:Url|Token)\b/],
  ["@devs reports", /devs-report|bugReportEndpoint|devsReportSender/],
  ["usage analytics", /\bcaptureEvent\(|\btrackEvent\(|analytics\.track\(|from "@\/lib\/analytics"/],
];

/** Files allowed to name what the guard blocks: the guard itself, its tests and its docs. */
const GUARD_FILES = /(?:^|\/)fork-|(?:^|\/)fork\/|no-analytics/;

function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSafe(join(ROOT, dir))) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!["node_modules", "dist", "vendor", "testing", "fixtures", "evals"].includes(entry.name)) walk(path);
      } else if (/\.(?:ts|tsx|mts|mjs|cjs|js)$/.test(entry.name) && !/\.(?:test|node-test|e2e|spec)\./.test(entry.name) && !GUARD_FILES.test(path)) {
        files.push(path);
      }
    }
  };
  for (const dir of ["server", "src", "shared", "electron", "companion", "enterprise"]) walk(dir);
  return files;
}

function readdirSafe(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

describe("the fork's privacy guarantees", () => {
  it("sends nothing to trackers, the vendor's Cloud, the Composio broker or @devs", () => {
    const hits: string[] = [];
    for (const file of sourceFiles()) {
      const text = readFileSync(join(ROOT, file), "utf8");
      for (const [what, pattern] of FORBIDDEN) if (pattern.test(text)) hits.push(`${file}: ${what}`);
    }
    expect(hits).toEqual([]);
  });

  it("depends on no analytics package", () => {
    const manifest = JSON.parse(read("package.json")) as Record<string, Record<string, string> | undefined>;
    const names = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies });
    expect(names.filter((name) => /posthog|segment|mixpanel|amplitude|sentry|datadog|bugsnag|logrocket|hotjar/i.test(name))).toEqual([]);
  });

  it("names no outbound host the fork has neither approved nor held blocked", () => {
    const approved = new Set([...APPROVED_HOSTS, ...personApproved, ...HELD_HOST_NAMES]);
    const unapproved = [...scanHosts().entries()].filter(([host]) => !approved.has(host)).map(([host, file]) => `${host} (${file})`);
    expect(unapproved, "Review each host. Approve it in Settings > Custom settings, or remove the code that calls it.").toEqual([]);
  });

  it("never approves a host on the block list", () => {
    expect([...APPROVED_HOSTS, ...personApproved].filter((host) => isBlockedHost(host))).toEqual([]);
    expect(HELD_HOST_NAMES.filter((host) => APPROVED_HOSTS.includes(host) || isBlockedHost(host))).toEqual([]);
    expect(BLOCKED_HOSTS).toEqual(expect.arrayContaining(["posthog.com", "cloud.openmausbot.com", "milindsoni201.workers.dev"]));
  });

  it("keeps the fork's guards and its own updater wired in", () => {
    expect(read("electron/updater.mjs")).toMatch(/!app\.isPackaged \|\| FORK_BUILD/);
    expect(read("electron/main.mjs")).toMatch(/installDesktopEgressGuard\(session\.defaultSession/);
    expect(read("server/index.ts")).toMatch(/installServerEgressGuard\(DATA_DIR\)/);
    expect(read("server/index.ts")).toMatch(/createForkRoutes\(\{ dataDir: DATA_DIR, desktop: DESKTOP_MANAGED, shareFiles: \(id\) => share\.host\.files\(id\), routines: /);
    expect(read("vite.config.ts")).toMatch(/"posthog-js": .*no-analytics/);
    expect(read("src/components/settings/pages/SettingsPageBody.tsx")).toMatch(/custom: CustomSettingsPage/);
    expect(read("src/components/settings/settings-index.ts")).toMatch(/id: "custom", owner: "app"/);
    expect(read("src/components/settings/settings-pages.ts")).toMatch(/"custom"/);
    expect(read("docs/fork/INVARIANTS.md")).toMatch(/Every update keeps every feature this fork added/);
    expect(read("scripts/fork-update.mjs")).toMatch(/Keep every fork feature/);
    expect(read("scripts/fork-update.mjs")).toMatch(/certifying every fork feature/);
    expect(read("electron/build-pointer-helper.mjs")).toMatch(/pointer-helper-\$\{arch\}/);
    expect(read("electron/build-pointer-helper.mjs")).toMatch(/copyFileSync\(binary, slice\)/);
  });

  it("keeps routine and deep hand-offs, the reader and the economy rules wired in", () => {
    expect(read("server/runtime/runtime.ts")).toMatch(/noteHandoffCreated\(node\.id\)/);
    expect(read("server/index.ts")).toMatch(/const bot = withHandoffModel\(store\.projectBotForTask\(botId, threadId\), opts\?\.coordination\?\.id/);
    expect(read("server/index.ts")).toMatch(/withHandoffDepth\(depth, \(\) => handoffFiles\.coordinate\(/);
    expect(read("server/index.ts")).toMatch(/reader: createForkReader\(/);
    expect(read("server/routes/internal-tools.ts")).toMatch(/createReaderRoutes\(deps\.reader\)/);
    expect(read("server/drivers/agents-catalog.ts")).toMatch(/name: "ask_document"/);
    expect(read("server/drivers/agents-catalog.ts")).toMatch(/depth: \{ type: "string", enum: \["routine", "deep"\]/);
    expect(read("server/drivers/agents-catalog.ts")).toMatch(/if only the person can give something still missing, ask them/);
    expect(read("server/index.ts")).toMatch(/\$\{CONSENT_RULE\} \$\{WORK_ECONOMICALLY\}/);
    expect(read("src/components/bot-settings/ModelSection.tsx")).toMatch(/<RoutineModelSetting bot=\{bot\} \/>/);
  });

  it("names the packaged app OpenMausBot+", () => {
    expect(read("electron-builder.yml")).toMatch(/^productName: OpenMausBot\+$/m);
    expect(read("electron/fork-build.mjs")).toMatch(/APP_DISPLAY_NAME = "OpenMausBot\+"/);
    expect(read("src/lib/brand.ts")).toMatch(/PRODUCT_NAME = import\.meta\.env\.PROD \? "OpenMausBot\+"/);
    expect(read("server/brand.ts")).toMatch(/Contents\\\/Resources\\\/server.*\? "OpenMausBot\+"/);
  });

  it("keeps the token-saving held instructions in the Claude driver", () => {
    const driver = read("server/drivers/claude.ts");
    expect(driver).toMatch(/heldStore\(\)/);
    expect(driver).toMatch(/turnInstructions\(heldBySession\.get\(live\.sessionId\)/);
    expect(driver).toMatch(/keepKey = currentHeld \? spawnKey\(currentHeld\.key\) : argsKey/);
  });
});
