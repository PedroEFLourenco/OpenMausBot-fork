import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "build-pointer-helper.mjs"), "utf8");

test("the release pointer helper keeps one binary per architecture before lipo joins them", () => {
  assert.match(script, /pointer-helper-\$\{arch\}/);
  assert.match(script, /built\(\[\.\.\.base, "--arch", arch\], arch\)/);
  assert.match(script, /copyFileSync\(binary, slice\)/);
  assert.doesNotMatch(script, /\["arm64", "x86_64"\]\.map\(\(arch\) => built\(\[\.\.\.base, "--arch", arch\]\)\)/);
});
