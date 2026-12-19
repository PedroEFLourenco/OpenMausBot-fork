#!/usr/bin/env node
// The fork's updater: merges the official source into fork/main, keeps every fork feature, checks
// them, builds the macOS app and installs it.
//
//   node scripts/fork-update.mjs check           fetch the official source and say whether fork/main lacks any of it
//   node scripts/fork-update.mjs prepare-update  merge upstream, check, build, stage (no install); on the person's order
//   node scripts/fork-update.mjs build           check and build fork/main as it is, stage it
//   node scripts/fork-update.mjs install         install the staged build in /Applications and restart it
//   node scripts/fork-update.mjs rollback [id]   put an earlier build back (the newest saved one by default)
//   node scripts/fork-update.mjs versions        list the earlier builds kept for a rollback
//   node scripts/fork-update.mjs setup           record this checkout as the fork's source; sync the nightly check
//   node scripts/fork-update.mjs status          print the last status
//
// `prepare`, with or without --nightly, only checks: older builds send it.
//
// Progress goes to ~/.openmausbot/fork-update/update.log; the state to status.json beside it.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FORK_BRANCH, UPSTREAM_URL, defaultDataDir, forkPaths, readForkSettings, updateForkSettings } from "../electron/fork-build.mjs";
import { APPROVED_HOSTS, isBlockedHost } from "../electron/fork-egress-policy.mjs";
import { askInTurn, FIXER_PROGRAMS, fixerChain, fixerCommand, fixerLabel, fixerRunFailure } from "../electron/fork-fixers.mjs";
import { brokenVersions, checkOutcome, KEPT_VERSIONS, listVersions, needsHandOff, NIGHTLY_LABEL, PREPARE_ACTION, readInstalled, readUpdateStatus, RUN_JOB_ENV, RUN_LABEL, runJobPlist, scriptAction, syncNightlyJob, VERSION_ID } from "../electron/fork-update-control.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const SCRIPT_ROOT = join(dirname(SCRIPT), "..");
/** Tests point installs at a fake folder. The app never sets it: the script gets no OMB_* variable from the app. */
const APPLICATIONS = process.env.OMB_FORK_APPLICATIONS || "/Applications";
const APP_NAME = "OpenMausBot+.app";
/** Names this app had in /Applications before: the official app, and fork builds before the rename. */
const APP_NAMES = [APP_NAME, "OpenMausBot.app"];
const APP_FILE = /^OpenMausBot\+?\.app$/;
const BUNDLE_ID = "com.openmausbot.app";
/** Any copy, also one opened from the saved versions after an install was cut off. */
const RUNNING_APP = "OpenMausBot\\+?\\.app/Contents/MacOS/";
const APP_EXECUTABLE = /\/OpenMausBot\+?\.app\/Contents\/MacOS\/[^/]+$/;
const UPDATE_BRANCH = "fork/update";
const SIGNING_IDENTITY = "OpenMausBot Fork";
/** Written in the update worktree when a review pass certifies the merge; removed before the merge commit. */
const CONFLICT_REVIEW_FILE = ".omb-conflict-review";
const CHECK_WAIT_MS = 2 * 60 * 1000;
const LOCK_SETUP_MS = 10_000;
const BRIEF_HOLDERS = new Set(["check", "handoff"]);
/** Tests that prove the fork's own guarantees: token use, the guards, no Full access or bypass mode, the updater. */
const KEY_TESTS = [
  "server/fork-no-full-access.test.ts",
  "scripts/testing/fork-privacy-guard.test.ts",
  "scripts/testing/file-size-ratchet.test.ts",
  "server/drivers/held-instructions.test.ts",
  "server/drivers/claude.test.ts",
  "server/checkpoints.test.ts",
  "server/fork-egress-guard.test.ts",
  "server/routes/fork.test.ts",
  "server/fork-fixers.test.ts",
  "server/fork-routes.e2e.test.ts",
  "server/fork-transfer.e2e.test.ts",
  "src/fork/update-item.test.ts",
  "src/fork/ForkSettings.dom.test.ts",
  "src/components/settings/settings-index.test.ts",
];

const dataDir = defaultDataDir();
const paths = forkPaths(dataDir);
mkdirSync(paths.updates, { recursive: true });

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  appendFileSync(paths.log, line);
  if (process.stdout.isTTY) process.stdout.write(line);
}

function setStatus(patch, replace = false) {
  const next = { ...(replace ? {} : rawStatus()), notice: undefined, ...patch, pid: process.pid, updatedAt: new Date().toISOString() };
  writeFileSync(paths.status, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

class StepFailed extends Error {
  constructor(step, message, extra = {}) {
    super(message);
    this.step = step;
    this.extra = extra;
  }
}

/** Runs a command; its output goes to the log. Returns the exit code, or throws when `ok` is required. */
function run(command, args, { cwd, env, step, allowFail = false, capture = false, timeout } = {}) {
  log(`$ ${[command, ...args].join(" ")}${cwd ? `   (in ${cwd})` : ""}`);
  const fd = capture ? null : openSync(paths.log, "a");
  try {
    const result = spawnSync(command, args, {
      cwd, env: { ...process.env, ...env }, timeout, maxBuffer: 64 * 1024 * 1024,
      stdio: capture ? ["ignore", "pipe", "pipe"] : ["ignore", fd, fd], encoding: "utf8",
    });
    if (capture && (result.stderr ?? "").trim()) appendFileSync(paths.log, result.stderr);
    if (result.status !== 0 && !allowFail) throw new StepFailed(step ?? command, `${command} ${args[0] ?? ""} failed (exit ${result.status ?? result.signal})`);
    return { code: result.status ?? 1, timedOut: result.error?.code === "ETIMEDOUT", stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const git = (cwd, args, options = {}) => run("git", args, { cwd, capture: true, ...options });

/** The lock's owner: a live process, "starting" while a new owner has not written its pid yet, or null when stale. */
function lockOwner() {
  const read = (name) => {
    try {
      return readFileSync(join(paths.lock, name), "utf8").trim();
    } catch {
      return "";
    }
  };
  const pid = Number(read("pid") || 0);
  if (!pid) {
    try {
      return Date.now() - statSync(paths.lock).mtimeMs < LOCK_SETUP_MS ? "starting" : null;
    } catch {
      return "starting";
    }
  }
  try {
    process.kill(pid, 0);
    return { pid, action: read("action") };
  } catch (error) {
    return error?.code === "EPERM" ? { pid, action: read("action") } : null;
  }
}

/** The person learns why a click did nothing. The owner's pid stays, so its status still reads as running. */
function noteRefused(owner) {
  let raw = {};
  try {
    raw = JSON.parse(readFileSync(paths.status, "utf8"));
  } catch {}
  writeFileSync(paths.status, `${JSON.stringify({ ...raw, notice: `Another update action (${owner.action || "update"}) was running, so this one did not start.`, updatedAt: new Date().toISOString() }, null, 2)}\n`);
}

/** Removes a lock whose owner is gone. Only the holder of the `.clearing` folder removes one, and it looks again first,
 * so a lock another process has just taken is never removed. */
function clearStaleLock() {
  const clearing = `${paths.lock}.clearing`;
  try {
    mkdirSync(clearing);
  } catch {
    try {
      if (Date.now() - statSync(clearing).mtimeMs > LOCK_SETUP_MS) rmSync(clearing, { recursive: true, force: true });
    } catch {}
    return;
  }
  try {
    if (lockOwner() === null) rmSync(paths.lock, { recursive: true, force: true });
  } finally {
    rmSync(clearing, { recursive: true, force: true });
  }
}

/** mkdir is the only step that takes the lock, so two waiters never both hold it. A check and a hand-off to launchd
 * hold it for seconds: any other action waits for them. */
function acquireLock(lockAction) {
  const waitUntilTime = Date.now() + CHECK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(paths.lock);
      break;
    } catch {}
    const found = lockOwner();
    const timeUp = Date.now() >= waitUntilTime;
    if (found === null && !timeUp) {
      clearStaleLock();
      spawnSync("sleep", ["0.2"]);
      continue;
    }
    const owner = found === null || found === "starting" ? { pid: 0, action: "" } : found;
    if ((found === "starting" || (BRIEF_HOLDERS.has(owner.action) && owner.action !== lockAction)) && !timeUp) {
      spawnSync("sleep", ["1"]);
      continue;
    }
    log(`another update (${owner.action || "update"}${owner.pid ? `, pid ${owner.pid}` : ""}) holds the lock; this one stops`);
    if (action !== "check") noteRefused(owner);
    process.exit(0);
  }
  writeFileSync(join(paths.lock, "action"), lockAction);
  writeFileSync(join(paths.lock, "pid"), String(process.pid));
  process.on("exit", () => {
    try {
      if (readFileSync(join(paths.lock, "pid"), "utf8").trim() === String(process.pid)) rmSync(paths.lock, { recursive: true, force: true });
    } catch {}
  });
}

function repoRoot() {
  return readForkSettings(dataDir).updates.repo ?? SCRIPT_ROOT;
}

const WINDOWS = process.platform === "win32";
const LOGIN_SHELL = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";

/** Windows runs a program by name from the PATH; elsewhere a login shell gives it the person's own PATH. Security: the
 * program and its arguments reach the shell as arguments, never as shell text it would run. */
const launch = (program, args) => (WINDOWS ? [program, args] : [LOGIN_SHELL, ["-lc", 'exec "$@"', "fork-update", program, ...args]]);

function onThisComputer(program) {
  if (isAbsolute(program)) return existsSync(program);
  const [command, args] = WINDOWS ? ["where", [program]] : [LOGIN_SHELL, ["-lc", 'command -v "$1"', "fork-update", program]];
  return run(command, args, { capture: true, allowFail: true }).code === 0;
}

/** The one AI that may fix this update: the one chosen in Settings, or while none is chosen the custom command or
 * Claude Code on this Mac. Only when its program is on this computer; none while conflict fixing is off. */
function fixers(settings) {
  return fixerChain(settings.updates, (fixer) => {
    const program = fixer.cli ?? FIXER_PROGRAMS[fixer.engine];
    const found = onThisComputer(program);
    if (!found) log(`${fixer.name} (${program}) was not found on this computer`);
    return found;
  });
}

const noFixerReason = (settings) => settings.updates.fixConflicts
  ? `${fixerChain(settings.updates, () => true)[0].name} was not found on this computer. Choose another AI for conflict fixing, or merge by hand.`
  : "Turn on conflict fixing, or merge by hand.";

const usageStopped = (fixer, run) => `${fixerLabel(fixer)} could not fix conflicts because ${fixerRunFailure(run)}. Try again later, or merge by hand.`;

const usedUp = (chain) => {
  const fixer = chain[0];
  return fixer
    ? `${fixerLabel(fixer)} could not fix conflicts because its usage, credit or rate limit ran out. Try again later, or merge by hand.`
    : "No AI could fix conflicts. Turn on conflict fixing and choose an AI, or merge by hand.";
};

/** The AIs that answered during this run, for the status. */
const answeredBy = new Set();

/** One AI's CLI, headless in the update worktree. Edits only; no commits, no network tools, no pushes. */
function askFixer(fixer, cwd, prompt) {
  const { program, args, env } = fixerCommand(fixer, prompt, cwd);
  log(`asking ${fixer.name}${fixer.model ? ` (${fixer.model}${fixer.effort ? `, ${fixer.effort}` : ""})` : ""}`);
  const result = run(...launch(program, args), { cwd, env, allowFail: true, capture: true });
  appendFileSync(paths.log, `${result.stderr.slice(-8_000)}${result.stdout.slice(-20_000)}`);
  log(result.timedOut ? `${fixer.name} ran out of time` : `${fixer.name} finished with exit ${result.code}`);
  return result;
}

const stoppedEarly = ({ fixer, run }) => `${fixerLabel(fixer)} stopped before it finished: ${fixerRunFailure(run)}`;

/** Asks the fixer in `chain` with the fork's invariants as its brief. `restart` undoes its edits when usage runs out.
 * Returns that AI and its run, or the same with `usageExhausted` when usage ran out, or null when no fixer ran. */
function askFixers(chain, cwd, task, restart) {
  const prompt = [
    "You are updating a fork of OpenMausBot with the official source. Read docs/fork/INVARIANTS.md first and keep every",
    "rule in it. Keep every fork feature. Upstream's other changes must be kept as upstream wrote them, unless that would",
    "drop or break a fork feature. Never re-add analytics, PostHog, cloud.openmausbot.com calls, the Composio broker or",
    "@devs reports. Do not commit, push, fetch, install packages or change git history.",
    "",
    task,
  ].join("\n");
  const answer = askInTurn(chain, (each) => askFixer(each, cwd, prompt), { log: (line) => log(line), restart });
  if (answer && !answer.usageExhausted) answeredBy.add(answer.fixer.name);
  return answer;
}

/** Drops every edit since the last commit; ignored files such as node_modules and the build stay. */
function discardEdits(cwd) {
  git(cwd, ["reset", "--hard", "--quiet"], { allowFail: true });
  git(cwd, ["clean", "-fdq", "-e", "node_modules"], { allowFail: true });
}

function unmergedFiles(cwd) {
  return git(cwd, ["diff", "--name-only", "--diff-filter=U"]).stdout.split("\n").filter(Boolean);
}

function conflictMarkers(cwd) {
  const found = git(cwd, ["grep", "-l", "-E", "^(<<<<<<< |>>>>>>> )"], { allowFail: true }).stdout;
  return found.split("\n").filter(Boolean);
}

function conflictFiles(cwd) {
  return [...new Set([...unmergedFiles(cwd), ...conflictMarkers(cwd)])].sort();
}

/** Files the fixer cleaned but git still lists as unmerged until they are staged. */
function stageCleanConflicts(cwd) {
  const marked = new Set(conflictMarkers(cwd));
  for (const file of unmergedFiles(cwd)) {
    if (!marked.has(file)) git(cwd, ["add", "--", file], { allowFail: true });
  }
}

function conflictFixBrief(files, { pass, started }) {
  const list = (paths, limit = 40) => {
    const shown = paths.slice(0, limit);
    const more = paths.length > limit ? `\n… and ${paths.length - limit} more.` : "";
    return `${shown.map((file) => `- ${file}`).join("\n")}${more}`;
  };
  if (pass === 1) {
    return [
      "A `git merge upstream/main` stopped with conflicts in these files:",
      list(files),
      "Resolve every conflict: keep upstream's new behaviour and every fork feature together. Where upstream changed a",
      "file the fork deleted, keep it deleted unless the fork's code now needs it; then remove the analytics or Cloud parts.",
      "Work through the whole list. Run `pnpm typecheck` when you can. Leave no `<<<<<<<` markers.",
      "Stage nothing; the updater commits when every conflict is gone.",
    ].join("\n");
  }
  return [
    `After pass ${pass - 1} of conflict fixing, ${files.length} of the original ${started} files still have conflict`,
    "markers or are unmerged. Finish them now:",
    list(files),
    "Do not stop until every file above is clean. Stage nothing; the updater commits when all are resolved.",
  ].join("\n");
}

function conflictReviewBrief({ certifyRound, started }) {
  return [
    `Review pass ${certifyRound}: the fixer reported no conflict markers or unmerged paths left.`,
    `The merge started with ${started} conflicted files. Read docs/fork/INVARIANTS.md and verify every fork feature is still`,
    "present and works with upstream's new behaviour. If a fork feature was dropped or broken, restore it now.",
    `If everything is correct, write exactly ok to ${CONFLICT_REVIEW_FILE} in the repo root (one line, nothing else).`,
    "Do not stage or commit. The updater continues only after that file contains ok and git still shows no conflict markers.",
  ].join("\n");
}

function cleanReviewBrief({ certifyRound }) {
  return [
    `Review pass ${certifyRound}: the official source merged with no conflicts.`,
    "Read docs/fork/INVARIANTS.md and verify every fork feature is still present and works with upstream's new behaviour.",
    "If a fork feature was dropped or broken, restore it now.",
    `If everything is correct, write exactly ok to ${CONFLICT_REVIEW_FILE} in the repo root (one line, nothing else).`,
    "Do not stage or commit. The updater continues only after that file contains ok and git still shows no conflict markers.",
  ].join("\n");
}

function restoreForkFeaturesBrief() {
  return [
    "The merge review did not certify that every fork feature is still present.",
    "Read docs/fork/INVARIANTS.md. Restore every fork feature that is missing or broken, and keep upstream's new behaviour.",
    "Leave no conflict markers. Stage nothing; the updater continues after the next review.",
  ].join("\n");
}

function reviewCertified(cwd) {
  try {
    return readFileSync(join(cwd, CONFLICT_REVIEW_FILE), "utf8").trim() === "ok";
  } catch {
    return false;
  }
}

function clearConflictReview(cwd) {
  rmSync(join(cwd, CONFLICT_REVIEW_FILE), { force: true });
}

function ensureUpstream(repo) {
  if (git(repo, ["remote", "get-url", "upstream"], { allowFail: true }).code !== 0) git(repo, ["remote", "add", "upstream", UPSTREAM_URL]);
  git(repo, ["fetch", "--quiet", "upstream", "main"], { step: "fetch" });
}

/** A clean worktree on fork/update, starting at fork/main. */
function prepareWorktree(repo) {
  git(repo, ["worktree", "prune"], { allowFail: true });
  if (existsSync(join(paths.work, ".git"))) {
    git(paths.work, ["merge", "--abort"], { allowFail: true });
    git(paths.work, ["reset", "--hard", "--quiet"], { allowFail: true });
    git(paths.work, ["clean", "-fdq", "-e", "node_modules"], { allowFail: true });
    git(paths.work, ["checkout", "--quiet", "-B", UPDATE_BRANCH, FORK_BRANCH], { step: "worktree" });
  } else {
    rmSync(paths.work, { recursive: true, force: true });
    git(repo, ["worktree", "add", "--quiet", "-B", UPDATE_BRANCH, paths.work, FORK_BRANCH], { step: "worktree" });
  }
}

function startMerge() {
  const upstream = git(paths.work, ["rev-parse", "upstream/main"]).stdout.trim();
  return git(paths.work, ["merge", "--no-edit", "--no-ff", "-m", `Merge upstream ${upstream.slice(0, 9)} into the fork`, "upstream/main"], { allowFail: true });
}

function abortMerge() {
  git(paths.work, ["merge", "--abort"], { allowFail: true });
  discardEdits(paths.work);
}

function reviewCleanMerge(settings) {
  const chain = fixers(settings);
  if (!chain.length) {
    log(settings.updates.fixConflicts
      ? "no AI reviews this update: every fork feature is not certified"
      : "conflict fixing is off: the merge is not reviewed");
    return false;
  }
  let certifyRound = 0;
  while (true) {
    certifyRound += 1;
    clearConflictReview(paths.work);
    log(`merge review ${certifyRound}: certifying every fork feature`);
    setStatus({
      step: certifyRound === 1 ? "merge (review)" : `merge (review ${certifyRound})`,
      conflictPhase: "reviewing",
      conflictTurn: certifyRound,
      conflictRound: certifyRound,
    });
    const review = askFixers(chain, paths.work, cleanReviewBrief({ certifyRound }), () => discardEdits(paths.work));
    if (!review || review.usageExhausted) {
      discardEdits(paths.work);
      const reason = review?.usageExhausted ? usageStopped(review.fixer, review.run) : usedUp(chain);
      throw new StepFailed("merge", `Merge review stopped before certification finished. ${reason}`, { state: "failed" });
    }
    if (review.run.code !== 0) {
      discardEdits(paths.work);
      throw new StepFailed("merge", `Merge review stopped before certification finished: ${stoppedEarly(review)}; see the log.`, { state: "failed" });
    }
    const afterReview = conflictFiles(paths.work);
    if (!afterReview.length && reviewCertified(paths.work)) {
      clearConflictReview(paths.work);
      if (git(paths.work, ["status", "--porcelain"]).stdout.trim()) {
        git(paths.work, ["add", "-A"]);
        git(paths.work, ["commit", "--quiet", "-m", "Keep every fork feature after the upstream merge"]);
      }
      log(`merge review ${certifyRound}: certified`);
      return true;
    }
    log(`merge review ${certifyRound}: not certified yet`);
    const restore = askFixers(chain, paths.work, restoreForkFeaturesBrief(), () => discardEdits(paths.work));
    if (!restore || restore.usageExhausted) {
      discardEdits(paths.work);
      const reason = restore?.usageExhausted ? usageStopped(restore.fixer, restore.run) : usedUp(chain);
      throw new StepFailed("merge", `The update could not restore every fork feature. ${reason}`, { state: "failed" });
    }
    if (restore.run.code !== 0) {
      discardEdits(paths.work);
      throw new StepFailed("merge", `${stoppedEarly(restore)}; see the log.`, { state: "failed" });
    }
    stageCleanConflicts(paths.work);
  }
}

function mergeUpstream(settings) {
  if (startMerge().code === 0) return reviewCleanMerge(settings);
  const started = conflictFiles(paths.work);
  if (!started.length) throw new StepFailed("merge", "git merge failed without conflicts; see the log");
  log(`conflicts in ${started.length} files: ${started.join(", ")}`);
  setStatus({ step: "conflicts", conflicts: started });
  const chain = fixers(settings);
  if (!chain.length) {
    abortMerge();
    throw new StepFailed("conflicts", `The update has conflicts. ${noFixerReason(settings)}`, { state: "conflict", conflicts: started });
  }
  const resetMerge = () => {
    abortMerge();
    startMerge();
  };
  let certifyRound = 0;
  while (true) {
    certifyRound += 1;
    clearConflictReview(paths.work);
    let passes = 0;
    while (true) {
      const files = conflictFiles(paths.work);
      if (!files.length) break;
      passes += 1;
      log(`conflict-fix pass ${passes} (round ${certifyRound}): ${files.length} files still need work`);
      setStatus({
        step: certifyRound === 1 && passes === 1 ? "conflicts" : `conflicts (fix pass ${passes}, round ${certifyRound})`,
        conflictPhase: "fixing",
        conflictTurn: passes,
        conflictRound: certifyRound,
        conflicts: files,
      });
      const answer = askFixers(chain, paths.work, conflictFixBrief(files, { pass: passes, started: started.length }), certifyRound === 1 && passes === 1 ? resetMerge : () => {});
      if (!answer || answer.usageExhausted) {
        abortMerge();
        const reason = answer?.usageExhausted ? usageStopped(answer.fixer, answer.run) : usedUp(chain);
        throw new StepFailed("conflicts", `The update has conflicts. ${reason}`, { state: "conflict", conflicts: files });
      }
      if (answer.run.code !== 0) {
        abortMerge();
        throw new StepFailed("conflicts", `${stoppedEarly(answer)}; see the log.`, { state: "conflict", conflicts: files });
      }
      stageCleanConflicts(paths.work);
      const after = conflictFiles(paths.work);
      if (!after.length) break;
      log(`pass ${passes} finished with exit 0; ${after.length} files still conflicted — asking again`);
    }
    log(`conflict review ${certifyRound}: certifying the resolution`);
    setStatus({
      step: certifyRound === 1 ? "conflicts (review)" : `conflicts (review ${certifyRound})`,
      conflictPhase: "reviewing",
      conflictTurn: certifyRound,
      conflictRound: certifyRound,
      conflicts: started,
    });
    clearConflictReview(paths.work);
    const review = askFixers(chain, paths.work, conflictReviewBrief({ certifyRound, started: started.length }), () => {});
    if (!review || review.usageExhausted) {
      abortMerge();
      const reason = review?.usageExhausted ? usageStopped(review.fixer, review.run) : usedUp(chain);
      throw new StepFailed("conflicts", `Conflict review stopped before certification finished. ${reason}`, { state: "conflict", conflicts: conflictFiles(paths.work) });
    }
    if (review.run.code !== 0) {
      abortMerge();
      throw new StepFailed("conflicts", `Conflict review stopped before certification finished: ${stoppedEarly(review)}; see the log.`, { state: "conflict", conflicts: conflictFiles(paths.work) });
    }
    stageCleanConflicts(paths.work);
    const afterReview = conflictFiles(paths.work);
    if (afterReview.length) {
      log(`review ${certifyRound} left ${afterReview.length} conflicted files; fixing again`);
      continue;
    }
    if (reviewCertified(paths.work)) {
      log(`review ${certifyRound}: certified`);
      break;
    }
    log(`review ${certifyRound}: not certified yet (missing ${CONFLICT_REVIEW_FILE}); fixing again`);
  }
  clearConflictReview(paths.work);
  git(paths.work, ["add", "-A"]);
  git(paths.work, ["commit", "--no-edit", "--quiet"], { step: "merge" });
  return true;
}

const HELD_FILE = join("electron", "fork-held-hosts.json");

function heldHosts(cwd) {
  try {
    return JSON.parse(readFileSync(join(cwd, HELD_FILE), "utf8")).hosts ?? [];
  } catch {
    return [];
  }
}

/** Hosts the merged source names that nobody reviewed. A host on the block list is not one: the guard stops it anyway,
 * and the privacy guard check has the code that calls it removed. */
async function newHosts(cwd) {
  const { scanHosts } = await import(join(cwd, "scripts", "fork", "scan-hosts.mjs"));
  const known = new Set([...APPROVED_HOSTS, ...readForkSettings(dataDir).egress.allowed, ...heldHosts(cwd).map((entry) => entry.host)]);
  return [...scanHosts(cwd).keys()].filter((host) => !known.has(host) && !isBlockedHost(host)).sort();
}

/** Records the hosts as held, so the guard blocks them until the person unblocks one, and commits the record. */
function holdHosts(cwd, hosts, upstream) {
  const heldAt = new Date().toISOString().slice(0, 10);
  const entries = [...heldHosts(cwd), ...hosts.map((host) => ({ host, heldAt, upstream: upstream.slice(0, 9) }))];
  writeFileSync(join(cwd, HELD_FILE), `${JSON.stringify({ hosts: entries.sort((a, b) => a.host.localeCompare(b.host)) }, null, 2)}\n`);
  git(cwd, ["add", HELD_FILE]);
  git(cwd, ["commit", "--quiet", "-m", `Hold new upstream hosts blocked: ${hosts.join(", ")}`]);
  log(`held new outbound hosts (blocked until unblocked in Custom settings): ${hosts.join(", ")}`);
}

/** The chosen AI makes the desktop app work with the held hosts blocked, where it calls them at all. */
function keepWorkingWithout(cwd, hosts, settings) {
  const chain = fixers(settings);
  if (!chain.length) {
    log("no AI fixes this update: the held hosts stay blocked with no code change");
    return false;
  }
  setStatus({ step: "held hosts" });
  const answer = askFixers(chain, cwd, [
    `The official source now names these hosts, which the fork has not reviewed: ${hosts.join(", ")}.`,
    "They are recorded in electron/fork-held-hosts.json, and the fork's network guard refuses every request to them from",
    "the desktop app and its server, in every guard mode except off.",
    "Find each place the code reaches them (git grep each host). For each, decide whether the desktop app runs it.",
    "Where it does, make the feature work without the host, or let it fail once and quietly: no retry loop, no error",
    "banner, no lost data, nothing that blocks a conversation. Leave code that the desktop app never runs (hosted Cloud",
    "homes, the relay and Cloudflare servers, tests) as upstream wrote it, so later merges stay clean.",
    "Never add the hosts to electron/fork-approved-hosts.json and never edit electron/fork-held-hosts.json.",
    "If nothing in the desktop app needs a change, change nothing.",
  ].join("\n"), () => discardEdits(cwd));
  if (!answer || answer.usageExhausted || answer.run.code !== 0) {
    const reason = answer?.usageExhausted ? usageStopped(answer.fixer, answer.run) : answer ? stoppedEarly(answer) : usedUp(chain);
    log(`${reason}: the held hosts stay blocked with no code change`);
    discardEdits(cwd);
    return false;
  }
  if (!git(cwd, ["status", "--porcelain"]).stdout.trim()) return false;
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "--quiet", "-m", `Keep the app working without held hosts: ${hosts.join(", ")}`]);
  return true;
}

/** The checks every build must pass. Returns the name and output tail of the first that fails, or null. */
function runChecks(cwd) {
  const env = { CI: "1", FORK_APPROVED_HOSTS: readForkSettings(dataDir).egress.allowed.join(",") };
  const checks = [
    ["privacy guard", "pnpm", ["exec", "vitest", "run", "scripts/testing/fork-privacy-guard.test.ts"]],
    ["typecheck", "pnpm", ["typecheck"]],
    ["lint", "pnpm", ["lint"]],
    ["translations", "pnpm", ["i18n:check"]],
    ["key tests", "pnpm", ["exec", "vitest", "run", ...KEY_TESTS.filter((file) => existsSync(join(cwd, file)))]],
    ["desktop tests", "/bin/zsh", ["-c", "node --test electron/fork-*.node-test.mjs"]],
  ];
  for (const [name, command, args] of checks) {
    setStatus({ step: name });
    const result = run(command, args, { cwd, env, allowFail: true, capture: true });
    appendFileSync(paths.log, result.stdout.slice(-20_000));
    if (result.code !== 0) return { name, output: `${result.stdout}${result.stderr}`.slice(-6_000) };
  }
  return null;
}

function checkOrRepair(cwd, settings) {
  const failed = runChecks(cwd);
  if (!failed) return false;
  log(`check failed: ${failed.name}`);
  const chain = fixers(settings);
  if (!chain.length) throw new StepFailed(failed.name, `The ${failed.name} check failed; see the log.`);
  const answer = askFixers(chain, cwd, [
    `After merging upstream, the "${failed.name}" check fails. Its output ends with:`,
    "```", failed.output, "```",
    "Fix the cause without dropping a fork feature, without weakening a test, a lint rule or the privacy guard, and without breaking upstream behaviour.",
    "If upstream added a new tracker, analytics or vendor cloud call, remove or stub it instead of approving it.",
  ].join("\n"), () => discardEdits(cwd));
  if (!answer || answer.usageExhausted || answer.run.code !== 0) {
    discardEdits(cwd);
    const reason = answer?.usageExhausted ? usageStopped(answer.fixer, answer.run) : answer ? stoppedEarly(answer) : usedUp(chain);
    throw new StepFailed(failed.name, `The ${failed.name} check failed, and ${reason}; see the log.`);
  }
  if (git(cwd, ["status", "--porcelain"]).stdout.trim()) {
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "--quiet", "-m", `Keep the fork's guarantees after the upstream merge (${failed.name})`]);
  }
  const again = runChecks(cwd);
  if (again) throw new StepFailed(again.name, `The ${again.name} check still fails after ${fixerLabel(answer.fixer)} tried to fix it; see the log.`);
  return true;
}

function packageMacCommand(cwd) {
  const scripts = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")).scripts ?? {};
  const original = scripts["package:mac"];
  if (typeof original !== "string" || !original.includes("electron-builder --mac")) throw new StepFailed("build", "package.json has no package:mac script with electron-builder --mac");
  const arch = process.arch === "arm64" ? "--arm64" : "--x64";
  return original.replace("electron-builder --mac", `electron-builder --mac dir ${arch} -c.mac.identity=null -c.mac.notarize=false`);
}

function findBuiltApp(cwd) {
  const release = join(cwd, "release");
  if (!existsSync(release)) return null;
  const found = readdirSync(release).flatMap((dir) => {
    try {
      return readdirSync(join(release, dir)).filter((name) => APP_FILE.test(name)).map((name) => join(release, dir, name));
    } catch {
      return [];
    }
  });
  return found.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

function sign(app) {
  const identities = run("security", ["find-identity", "-p", "codesigning"], { capture: true, allowFail: true }).stdout;
  const identity = identities.includes(`"${SIGNING_IDENTITY}"`) ? SIGNING_IDENTITY : "-";
  if (identity === "-") log(`no "${SIGNING_IDENTITY}" certificate in the keychain: signing ad hoc (run scripts/fork/signing-cert.sh once to keep macOS permissions between updates)`);
  run("codesign", ["--force", "--deep", "--sign", identity, app], { step: "sign" });
  run("codesign", ["--verify", "--deep", "--strict", app], { step: "sign" });
}

function build(cwd) {
  setStatus({ step: "install packages" });
  run("pnpm", ["install", "--frozen-lockfile"], { cwd, env: { CI: "1" }, step: "install packages" });
  return cwd;
}

function buildApp(cwd) {
  setStatus({ step: "build" });
  run("pnpm", ["exec", "/bin/zsh", "-c", packageMacCommand(cwd)], { cwd, env: { CSC_IDENTITY_AUTO_DISCOVERY: "false" }, step: "build" });
  const app = findBuiltApp(cwd);
  if (!app) throw new StepFailed("build", "The build finished but no OpenMausBot.app was found under release/.");
  setStatus({ step: "sign" });
  sign(app);
  rmSync(paths.ready, { recursive: true, force: true });
  mkdirSync(paths.ready, { recursive: true });
  const staged = join(paths.ready, basename(app));
  run("ditto", [app, staged], { step: "stage" });
  return staged;
}

/** The installed build holds `upstream` while fork/main does not: install left the branch move pending. */
function pendingMove(repo, upstream) {
  const commit = readInstalled(dataDir)?.commit;
  if (typeof commit !== "string" || !/^[0-9a-f]{7,40}$/.test(commit)) return false;
  return git(repo, ["merge-base", "--is-ancestor", upstream, commit], { allowFail: true }).code === 0;
}

async function check() {
  if (await finishInterrupted()) return;
  const repo = repoRoot();
  let found;
  try {
    ensureUpstream(repo);
    const upstream = git(repo, ["rev-parse", "upstream/main"], { step: "compare" }).stdout.trim();
    const upstreamSubject = git(repo, ["log", "-1", "--format=%s", "upstream/main"], { step: "compare" }).stdout.trim();
    const behind = Number(git(repo, ["rev-list", "--count", `${FORK_BRANCH}..${upstream}`], { step: "compare" }).stdout.trim());
    found = { upstream, upstreamSubject, behind, checkedAt: new Date().toISOString(), pendingMove: behind > 0 && pendingMove(repo, upstream) };
  } catch (error) {
    log(`check failed: ${error instanceof Error ? error.message : String(error)}`);
    found = { failedStep: error instanceof StepFailed ? error.step : "compare" };
  }
  const { patch, replace } = checkOutcome(readUpdateStatus(dataDir), found);
  if (!("failedStep" in found)) log(`checked upstream ${found.upstream.slice(0, 9)}: ${patch.state ?? `the ${readUpdateStatus(dataDir).state} update stays`}${patch.behind ? `, ${patch.behind} new commits` : ""}`);
  return setStatus(patch, replace);
}

async function prepare() {
  if (refuseOverCutOffInstall()) return;
  const settings = readForkSettings(dataDir);
  const repo = repoRoot();
  setStatus({ state: "running", step: "fetch", startedAt: new Date().toISOString() }, true);
  ensureUpstream(repo);
  const upstream = git(repo, ["rev-parse", "upstream/main"]).stdout.trim();
  const upstreamSubject = git(repo, ["log", "-1", "--format=%s", "upstream/main"]).stdout.trim();
  if (git(repo, ["merge-base", "--is-ancestor", upstream, FORK_BRANCH], { allowFail: true }).code === 0) {
    log(`fork/main already contains upstream ${upstream.slice(0, 9)}`);
    return setStatus({ state: "current", step: undefined, upstream, upstreamSubject, finishedAt: new Date().toISOString() });
  }
  setStatus({ step: "merge", upstream, upstreamSubject });
  prepareWorktree(repo);
  const resolved = mergeUpstream(settings);
  build(paths.work);
  const hosts = await newHosts(paths.work);
  let adapted = false;
  if (hosts.length) {
    holdHosts(paths.work, hosts, upstream);
    adapted = keepWorkingWithout(paths.work, hosts, settings);
  }
  const repaired = checkOrRepair(paths.work, settings);
  const appPath = buildApp(paths.work);
  const merged = git(paths.work, ["rev-parse", "HEAD"]).stdout.trim();
  const version = JSON.parse(readFileSync(join(paths.work, "package.json"), "utf8")).version;
  log(`ready: ${version} (${merged.slice(0, 9)}), staged at ${appPath}`);
  const fixedBy = resolved || repaired || adapted ? [...answeredBy].join(", ") || undefined : undefined;
  return setStatus({
    state: "ready", step: undefined, merged, version, appPath, fixedBy, heldHosts: hosts, finishedAt: new Date().toISOString(),
    conflicts: undefined, conflictPhase: undefined, conflictTurn: undefined, conflictRound: undefined,
  });
}

/** fork/main as it is, checked and built in the update worktree. */
async function buildCurrent() {
  if (refuseOverCutOffInstall()) return;
  const repo = repoRoot();
  setStatus({ state: "running", step: "worktree", startedAt: new Date().toISOString() }, true);
  prepareWorktree(repo);
  build(paths.work);
  const failed = runChecks(paths.work);
  if (failed) throw new StepFailed(failed.name, `The ${failed.name} check failed; see the log.`);
  const appPath = buildApp(paths.work);
  const merged = git(paths.work, ["rev-parse", "HEAD"]).stdout.trim();
  const version = JSON.parse(readFileSync(join(paths.work, "package.json"), "utf8")).version;
  return setStatus({ state: "ready", step: undefined, merged, version, appPath, finishedAt: new Date().toISOString() });
}

/** The app's main processes, wherever the bundle is: pgrep finds candidates, and ps keeps those whose executable is
 * the bundle's own, so a process that only names the path (a `tail` of a log) is left alone. Not logged: it polls. */
function appPids() {
  const found = spawnSync("pgrep", ["-f", RUNNING_APP], { encoding: "utf8" }).stdout ?? "";
  return found.split("\n").map(Number).filter((pid) => pid > 0 && pid !== process.pid)
    .filter((pid) => APP_EXECUTABLE.test((spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "").trim()));
}

let quitByUs = false;

/** osascript first: the app runs its normal quit. A consent prompt nobody answers must not hold the install, so it gets
 * 30 s. Then SIGTERM by pid (Electron quits normally on it), and pkill last. */
function quitApp() {
  if (!appPids().length) return;
  quitByUs = true;
  run("osascript", ["-e", `tell application id "${BUNDLE_ID}" to quit`], { allowFail: true, capture: true, timeout: 30_000 });
  if (waitUntil(() => !appPids().length, 60_000)) return;
  for (const pid of appPids()) {
    log(`the app (pid ${pid}) did not quit; sending SIGTERM`);
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  if (waitUntil(() => !appPids().length, 20_000)) return;
  run("pkill", ["-TERM", "-f", RUNNING_APP], { allowFail: true, capture: true });
  waitUntil(() => !appPids().length, 10_000);
}

/** After an install or a rollback fails, the app it quit opens again: the one in the Applications folder, else the
 * newest saved version. Without it, the person is left with no app and no Settings to read why. */
function reopenAfterFailure() {
  if (!quitByUs) return;
  const inPlace = appsInPlace()[0];
  const newest = listVersions(dataDir)[0];
  const app = inPlace ? join(APPLICATIONS, inPlace) : newest ? join(paths.versions, newest.id, newest.appName) : null;
  if (!app) return log("the update failed and no app is left to open");
  log(`the update failed; opening ${app} again`);
  run("open", [app], { allowFail: true });
}

function plistVersion(app) {
  return run("plutil", ["-extract", "CFBundleShortVersionString", "raw", join(app, "Contents", "Info.plist")], { capture: true, allowFail: true }).stdout.trim() || "unknown";
}

function isForkBuild(app) {
  return run("/bin/zsh", ["-c", `codesign -dvv ${JSON.stringify(app)} 2>&1 | grep -q "Authority=${SIGNING_IDENTITY}"`], { capture: true, allowFail: true }).code === 0;
}

/** The status file as written, without readUpdateStatus's reading of a dead run as failed. */
function rawStatus() {
  try {
    return JSON.parse(readFileSync(paths.status, "utf8"));
  } catch {
    return { state: "idle" };
  }
}

/** Moves `app` into a new saved version. version.json goes first, so a cut leaves either the app where it was or a
 * complete saved version. The slow reads (plutil, codesign) happen before the move. */
function saveVersion(app, known = {}) {
  const name = basename(app);
  const version = known.version ?? plistVersion(app);
  const label = known.label ?? (isForkBuild(app) ? null : "official");
  const savedAt = new Date().toISOString();
  const id = `${savedAt.replace(/[:.]/g, "-")}_${version}`.replace(/[^A-Za-z0-9._-]/g, "-");
  const target = join(paths.versions, id);
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "version.json"), `${JSON.stringify({ id, version, commit: known.commit ?? null, label, appName: name, savedAt, installedAt: known.installedAt ?? null }, null, 2)}\n`);
  moveApp(app, join(target, name));
  log(`kept ${app} as the saved version ${version} (${id})`);
  return id;
}

/** Run only once the new app is in place: drops saved versions a cut-off run left unusable, then the oldest past
 * KEPT_VERSIONS. */
function pruneVersions() {
  for (const id of brokenVersions(dataDir)) {
    rmSync(join(paths.versions, id), { recursive: true, force: true });
    log(`removed the unusable saved version ${id}`);
  }
  for (const old of listVersions(dataDir).slice(KEPT_VERSIONS)) {
    rmSync(join(paths.versions, old.id), { recursive: true, force: true });
    log(`dropped the saved version ${old.version} (${old.id})`);
  }
}

function appsInPlace() {
  return APP_NAMES.filter((name) => existsSync(join(APPLICATIONS, name)));
}

/** Every copy of the app in the Applications folder goes to the saved versions; the one the last install recorded keeps
 * its commit. */
function saveInstalled() {
  const installed = readInstalled(dataDir);
  for (const name of appsInPlace()) saveVersion(join(APPLICATIONS, name), installed?.appName === name ? installed : {});
}

/** A build kept by an earlier updater in fork-update/previous joins the saved versions. */
function adoptPrevious() {
  if (!existsSync(paths.previous)) return;
  for (const name of readdirSync(paths.previous).filter((each) => APP_FILE.test(each))) saveVersion(join(paths.previous, name));
  rmSync(paths.previous, { recursive: true, force: true });
}

function recordInstalled(entry) {
  writeFileSync(paths.installed, `${JSON.stringify({ ...entry, installedAt: new Date().toISOString() }, null, 2)}\n`);
}

function waitUntil(test, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (test()) return true;
    spawnSync("sleep", ["1"]);
  }
  return test();
}

/** A rename where it can. Across volumes, ditto copies to a side folder first, so a cut never leaves half an app at `to`. */
function moveApp(from, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch {
    const partial = `${to}.partial`;
    rmSync(partial, { recursive: true, force: true });
    run("ditto", [from, partial], { step: "install" });
    renameSync(partial, to);
    rmSync(from, { recursive: true, force: true });
  }
}

/** fork/main follows the installed build, so the next update starts from it. */
function advanceForkBranch(merged) {
  const repo = repoRoot();
  const current = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
  if (current !== FORK_BRANCH) {
    git(repo, ["branch", "-f", FORK_BRANCH, merged]);
    return "moved";
  }
  if (git(repo, ["status", "--porcelain", "--untracked-files=no"]).stdout.trim()) {
    log(`${FORK_BRANCH} is checked out with uncommitted changes; run \`git merge --ff-only ${UPDATE_BRANCH}\` in ${repo} later`);
    return "pending";
  }
  return git(repo, ["merge", "--ff-only", "--quiet", merged], { allowFail: true }).code === 0 ? "moved" : "pending";
}

function readyApp() {
  return existsSync(paths.ready) ? readdirSync(paths.ready).find((each) => APP_FILE.test(each)) : undefined;
}

/** Installs the prepared build. Each step looks at what is on disk, so the same code finishes an install that was cut
 * off: a build still in ready/ goes in, and one already in the Applications folder stays. */
async function install({ resume = false } = {}) {
  const status = rawStatus();
  const name = readyApp();
  if (!resume && (status.state !== "ready" || !name)) throw new StepFailed("install", "There is no prepared build to install.");
  setStatus({ state: "installing", installing: "install", step: "swap" });
  let target;
  if (name) {
    quitApp();
    saveInstalled();
    target = join(APPLICATIONS, name);
    moveApp(join(paths.ready, name), target);
  } else {
    const inPlace = appsInPlace()[0];
    if (!inPlace) throw new StepFailed("install", "The prepared build is gone and no app is installed. Roll back to a saved version in Terminal: node scripts/fork-update.mjs rollback");
    target = join(APPLICATIONS, inPlace);
  }
  log(`the new build is in ${target}`);
  setStatus({ step: "record" });
  recordInstalled({ version: status.version ?? plistVersion(target), commit: status.merged ?? null, label: null, appName: basename(target) });
  adoptPrevious();
  pruneVersions();
  const branch = status.merged ? advanceForkBranch(status.merged) : "unchanged";
  await setup();
  setStatus({ state: "installed", step: undefined, installing: undefined, branch, installedAt: new Date().toISOString() });
  log(`installed ${status.version ?? ""} in ${target}`);
  run("open", [target], { allowFail: true });
}

function chooseRollback() {
  const wanted = flags.find((flag) => !flag.startsWith("--"));
  if (wanted !== undefined && !VERSION_ID.test(wanted)) throw new StepFailed("rollback", "That version does not exist.");
  const chosen = wanted ? listVersions(dataDir).find((each) => each.id === wanted) : listVersions(dataDir)[0];
  if (!chosen) throw new StepFailed("rollback", "There is no saved version to put back.");
  return chosen;
}

/** Puts a saved version back in the Applications folder. The build it replaces is saved too, so the rollback can be
 * undone. Like install, it finishes a rollback that was cut off. */
function rollback({ resume = false } = {}) {
  const chosen = resume ? rawStatus().rollback : chooseRollback();
  if (!chosen?.appName || !VERSION_ID.test(chosen.id ?? "")) throw new StepFailed("rollback", "A rollback stopped before it finished, and the version it was putting back is not recorded. Roll back again in Settings.");
  setStatus({ state: "installing", installing: "rollback", rollback: chosen, step: "rollback", ...(resume ? {} : { startedAt: new Date().toISOString() }) }, !resume);
  const saved = join(paths.versions, chosen.id, chosen.appName);
  const target = join(APPLICATIONS, chosen.appName);
  if (existsSync(saved)) {
    quitApp();
    saveInstalled();
    moveApp(saved, target);
  } else if (!existsSync(target)) {
    throw new StepFailed("rollback", `Version ${chosen.version} is no longer saved and is not installed. Roll back to another version.`);
  }
  log(`version ${chosen.version} is in ${target}`);
  recordInstalled({ version: chosen.version, commit: chosen.commit, label: chosen.label, appName: chosen.appName });
  pruneVersions();
  setStatus({ state: "installed", step: undefined, installing: undefined, rollback: undefined, message: `Version ${chosen.version} is back.`, version: chosen.version, installedAt: new Date().toISOString() });
  log(`rolled back to ${chosen.version} (${chosen.id})`);
  run("open", [target], { allowFail: true });
}

/** Finishes an install or a rollback that a quit, a crash or a restart cut off. It never prepares. */
async function resume() {
  const status = rawStatus();
  if (status.state !== "installing") return log("nothing to finish");
  const kind = status.installing === "rollback" || status.step === "rollback" ? "rollback" : "install";
  log(`finishing the ${kind} that stopped at ${status.step ?? "its start"}`);
  return kind === "rollback" ? rollback({ resume: true }) : install({ resume: true });
}

const CUT_OFF = "An install was cut off before it finished.";

/** Holding the lock, a status still "installing" means that run was cut off. A check finishes it, outside the app. The
 * nightly check leaves a running app alone: the person finishes it with Check for updates. launchd names the job in
 * XPC_SERVICE_NAME. */
async function finishInterrupted() {
  if (rawStatus().state !== "installing") return false;
  if (process.env.XPC_SERVICE_NAME === NIGHTLY_LABEL && appPids().length) {
    log(`${CUT_OFF} The app is open, so the nightly check leaves it. Click Check for updates to finish it: the app quits and the new build opens.`);
    setStatus({ notice: `${CUT_OFF} Click Check for updates to finish it: the app quits and the new build opens.` });
    return true;
  }
  if (needsHandOff("resume", [], process.env, process.platform)) handOff("resume", []);
  else await resume();
  return true;
}

/** Prepare and build never start the end of a cut-off install, and never run over one. */
function refuseOverCutOffInstall() {
  if (rawStatus().state !== "installing") return false;
  log(`${CUT_OFF} Check for updates finishes it; prepare or build after that.`);
  setStatus({ notice: `${CUT_OFF} Click Check for updates to finish it first, then try again.` });
  return true;
}

/** Starts `next` as a one-shot launchd job and returns: the job runs in its own coalition, so the app's quit or a force
 * quit of the app cannot stop it. Run while holding the lock as "handoff"; the job waits for this process to exit. */
function handOff(next, nextFlags) {
  const domain = `gui/${process.getuid()}`;
  const plist = join(paths.updates, "run.plist");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG, OMB_DATA_DIR: dataDir, OMB_FORK_APPLICATIONS: process.env.OMB_FORK_APPLICATIONS };
  writeFileSync(plist, runJobPlist({ node: process.execPath, script: SCRIPT, args: [next, ...nextFlags], cwd: SCRIPT_ROOT, env, log: paths.log }));
  run("launchctl", ["bootout", `${domain}/${RUN_LABEL}`], { capture: true, allowFail: true });
  const bootstrap = () => run("launchctl", ["bootstrap", domain, plist], { capture: true, allowFail: true }).code === 0;
  if (!bootstrap() && !(spawnSync("sleep", ["1"]) && bootstrap())) {
    log(`launchd refused the ${next} job`);
    setStatus({ notice: `Could not start the ${next} outside the app. Quit the app, then run node scripts/fork-update.mjs ${next === "resume" ? "resume" : next} --here in Terminal.` });
    process.exitCode = 1;
    return;
  }
  log(`handed ${next} to launchd (${RUN_LABEL}): quitting the app cannot stop it`);
}

/** The job removes itself. AbandonProcessGroup keeps this shell alive after the script exits. It boots out the label
 * only while launchd shows no process for it or this one, so a newer job started meanwhile stays. */
function removeRunJob() {
  const target = `gui/${process.getuid()}/${RUN_LABEL}`;
  const command = `p=$(launchctl print ${target} 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }'); if [ -z "$p" ] || [ "$p" = ${process.pid} ]; then launchctl bootout ${target}; fi`;
  spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" }).unref();
}

async function setup() {
  adoptPrevious();
  updateForkSettings({ updates: { repo: SCRIPT_ROOT } }, dataDir);
  const job = await syncNightlyJob(dataDir);
  log(`fork source: ${SCRIPT_ROOT}; nightly check: ${job}`);
}

const { action, flags } = scriptAction(process.argv.slice(2));
const actions = {
  check,
  [PREPARE_ACTION]: prepare,
  build: buildCurrent,
  install: () => (rawStatus().state === "installing" ? resume() : install()),
  rollback: () => rollback(),
  resume,
  setup,
  status: () => console.log(JSON.stringify(readUpdateStatus(dataDir), null, 2)),
  versions: () => console.log(JSON.stringify({ installed: readInstalled(dataDir), versions: listVersions(dataDir) }, null, 2)),
};
if (!actions[action]) {
  console.error(`Unknown action "${action}". Use one of: ${Object.keys(actions).join(", ")}.`);
  process.exit(2);
}
const quiet = action === "status" || action === "versions";
const handing = needsHandOff(action, flags, process.env, process.platform);
if (!quiet && action !== "setup") acquireLock(handing ? "handoff" : action);
if (!process.stdout.isTTY && !quiet) log(`fork-update ${action} ${flags.join(" ")}`.trim());
else if (!quiet) console.log(`Progress: ${paths.log}`);
try {
  if (handing) handOff(action, flags);
  else await actions[action]();
} catch (error) {
  const step = error instanceof StepFailed ? error.step : action;
  const extra = error instanceof StepFailed ? error.extra : {};
  log(`failed at ${step}: ${error instanceof Error ? error.message : String(error)}`);
  setStatus({ state: "failed", step, installing: undefined, message: error instanceof Error ? error.message : String(error), finishedAt: new Date().toISOString(), ...extra });
  process.exitCode = 1;
  reopenAfterFailure();
} finally {
  if (process.env[RUN_JOB_ENV] === RUN_LABEL) removeRunJob();
}
