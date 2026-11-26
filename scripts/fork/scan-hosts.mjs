// Lists the URL hosts that the app's source code names, for the fork's privacy guard.
// Usage: node scripts/fork/scan-hosts.mjs [--write]
// --write records them as the approved baseline in electron/fork-approved-hosts.json.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const APPROVED_FILE = join(ROOT, "electron", "fork-approved-hosts.json");
export const HELD_FILE = join(ROOT, "electron", "fork-held-hosts.json");
const SOURCE_DIRS = ["server", "src", "shared", "electron", "companion", "enterprise"];
const SOURCE_FILE = /\.(?:ts|tsx|mts|mjs|cjs|js)$/;
const SKIPPED_FILE = /(?:\.test\.|\.node-test\.|\.spec\.|\.e2e\.|\.d\.ts$|\.d\.mts$)/;
const SKIPPED_DIR = new Set(["node_modules", "dist", "testing", "fixtures", "vendor", "__snapshots__", "evals"]);
const URL_HOST = /\b(?:https?|wss?):\/\/([a-z0-9.-]+\.[a-z]{2,})(?=[/:"'`?#)\s\\]|$)/gi;
/** Hosts that only document an example, never a destination. */
const EXAMPLE_HOST = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/;

function* sourceFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIR.has(entry.name)) yield* sourceFiles(path);
    } else if (SOURCE_FILE.test(entry.name) && !SKIPPED_FILE.test(entry.name) && statSync(path).size < 2_000_000) {
      yield path;
    }
  }
}

/** Every host the source names, with the first file that names it. */
export function scanHosts(root = ROOT) {
  const hosts = new Map();
  for (const dir of SOURCE_DIRS) {
    for (const file of sourceFiles(join(root, dir))) {
      for (const match of readFileSync(file, "utf8").matchAll(URL_HOST)) {
        const host = match[1].toLowerCase().replace(/\.$/, "");
        if (EXAMPLE_HOST.test(host) || hosts.has(host)) continue;
        hosts.set(host, relative(root, file));
      }
    }
  }
  return hosts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const hosts = scanHosts();
  const held = new Set(JSON.parse(readFileSync(HELD_FILE, "utf8")).hosts.map((entry) => entry.host));
  const sorted = [...hosts.keys()].filter((host) => !held.has(host)).sort();
  if (process.argv.includes("--write")) {
    writeFileSync(APPROVED_FILE, `${JSON.stringify({ hosts: sorted }, null, 2)}\n`);
    console.log(`recorded ${sorted.length} hosts in ${relative(ROOT, APPROVED_FILE)}`);
  } else {
    for (const host of sorted) console.log(`${host}\t${hosts.get(host)}`);
  }
}
