import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import * as cloudAccount from "./cloud-account.mjs";

const { checkoutDestination, cloudOrigin, cloudTarget, createCloudAccountClient } = cloudAccount;

test("OMB_CLOUD_STAGING=1, and only that, keeps a separate set of files; no set names an address", () => {
  assert.deepEqual(cloudTarget({}), { file: "cloud-account.bin", saved: "cloud-accounts.bin", places: "account-places.json", environments: "environments.json", sync: "cloud-sync", look: "cloud-home-look.json" });
  assert.deepEqual(cloudTarget({ OMB_CLOUD_STAGING: "1" }), { file: "cloud-account-staging.bin", saved: "cloud-accounts-staging.bin", places: "account-places-staging.json",
    environments: "environments-staging.json", sync: "cloud-sync-staging", look: "cloud-home-look-staging.json" });
  const production = Object.values(cloudTarget({})), staging = Object.values(cloudTarget({ OMB_CLOUD_STAGING: "1" }));
  assert.ok(staging.every(name => !production.includes(name)), "no file shared with the default set");
  for (const value of ["0", "true", "yes", " 1", "1 ", "01", "2", "", "https://evil.example.test"]) {
    assert.deepEqual(cloudTarget({ OMB_CLOUD_STAGING: value }), cloudTarget({}), JSON.stringify(value));
  }
  assert.deepEqual(cloudTarget({ OMB_CLOUD_ORIGIN: "https://evil.example.test", OMB_CLOUD_STAGING_URL: "https://evil.example.test" }), cloudTarget({}), "no address is ever read from the environment");
});

test("this build knows no Cloud address: only a test's loopback fixture makes a client", () => {
  assert.equal("CLOUD_ORIGIN" in cloudAccount, false);
  assert.equal("STAGING_CLOUD_ORIGIN" in cloudAccount, false);
  for (const value of [undefined, "https://cloud.example.test", "http://127.0.0.1:1234", "https://evil.fly.dev"]) {
    assert.throws(() => cloudOrigin(value), String(value));
  }
  assert.equal(cloudOrigin("http://127.0.0.1:1234", true), "http://127.0.0.1:1234");
  const options = { fetch: async () => { throw new Error("no request may leave"); }, deviceName: "Mac", platform: "darwin",
    store: { read: async () => null, write: async () => {} }, openBrowser: async () => {}, setTimer: () => 1, clearTimer: () => {} };
  assert.throws(() => createCloudAccountClient(options));
  assert.throws(() => createCloudAccountClient({ ...options, origin: "https://cloud.example.test" }));
});

test("checkouts open only Dodo's live page, and its test page only for fixtures", () => {
  const testPage = "https://test.checkout.dodopayments.com/session/cks_1", live = "https://checkout.dodopayments.com/session/cks_1";
  assert.equal(checkoutDestination(testPage), null, "a real build never opens a test checkout");
  assert.equal(checkoutDestination(live), live);
  assert.equal(checkoutDestination(testPage, { fixture: true }), testPage);
  assert.equal(checkoutDestination(`${live}#x`), null);
});

test("main keeps the sign-in, saved servers, Files state and Cloud name in cloudTarget's files, and never gives a Cloud client an address", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.match(main, /function environmentsFile\(\) \{\n  return path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.environments\);/);
  assert.match(main, /stateDir: cloudTarget\(process\.env\)\.sync,/);
  assert.match(main, /lookFile\(\(\) => path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.look\), fs\)/);
  for (const name of ['"environments.json"', '"cloud-home-look.json"']) assert.equal(main.includes(name), false, `no fixed ${name}`);
  assert.match(main, /const cloudAccountStore = \(\) => \(activeSignIn \?\?= createCloudAccountStore\(\{ file: path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.file\)/);
  assert.match(main, /createCloudAccountStore\(\{ file: path\.join\(app\.getPath\("userData"\), cloudTarget\(process\.env\)\.saved\)/);
  const ensure = main.slice(main.indexOf("function ensureCloudAccount() {"), main.indexOf("\n}\n", main.indexOf("function ensureCloudAccount() {")));
  assert.equal(/origin:/.test(ensure), false, "the client is given no address, so making one always fails");
  assert.match(main, /createDesktopRing\(\{ allowed: \(\) => false,/);
  assert.equal(main.includes(".origin, makeClient"), false);
  assert.equal(main.includes('"cloud-account.bin"'), false, "no second, fixed token file");
});
