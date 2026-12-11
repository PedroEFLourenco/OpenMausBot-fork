import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

/** Whether `dir` is no repository itself but holds two or more repositories one level down. Never throws. */
export async function holdsSeveralRepositories(dir: string): Promise<boolean> {
  if (existsSync(join(dir, ".git"))) return false;
  let repositories = 0;
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(dir, entry.name, ".git")) && ++repositories > 1) return true;
    }
  } catch {}
  return false;
}
