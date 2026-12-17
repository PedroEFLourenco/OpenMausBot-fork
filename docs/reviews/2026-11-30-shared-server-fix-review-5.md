# Fifth review of the shared-server fixes

- Branch: `fork/shared-server` against `fork/main`, uncommitted work on top of `2f94f4a72`
- Scope: the changes made after `2026-11-30-shared-server-fix-review-4.md`, checked against the write-up in
  `2026-11-30-shared-server-fix-response-4.md`
- Date: 2026-11-30

## Verdict

The blocker from the last review is fixed. Members can create bots again, which I confirmed on a live server, and the
member flows that couldn't run last time now work end to end.

The fix for the lost-delete item introduced a new blocking bug, which I also reproduced on a live server:

- `watchBots` deletes every homes record whose bot isn't in `store.bots`.
- When `bots.json` can't be read, the store deliberately starts with an empty list (`server/store.ts:297`), so that this
  isn't read as "every bot was deleted".
- The homes store reads that empty list at startup and erases every agent's home and every bot settings file.
- Restoring `bots.json` doesn't bring them back.

## What was run

- 137 tests across 9 test files pass:
  - `fork-homes` and `fork-scopes`;
  - `routes/fork-homes`, `routes/fork`, `routes/bots-create` and `routes/bot-patch`;
  - `drivers/claude-bot-settings`, `bot-visibility` and `bot-box/box`.
- Server and web type checks are clean, and lint is clean on the changed files.
- An isolated server fixture ran the real `server/index.ts` with a temporary `HOME`, the repository's fake ACP engine,
  one admin (Boss) and three members (Ada, Bob, Cy). It was stopped afterwards, and its temporary home was removed.
- The repository's end-to-end suites and a browser check were not run.

## How the fixes hold up

| # | Last review's finding | Status | Notes |
|---|---|---|---|
| F1 | Members can't create bots | **Fixed**, live fixture | Ada's create returned 201 and landed in her own home. A list naming anyone besides the creator is still refused, and there's a route test for both cases. |
| L1 | A queued delete is lost on restart | **Fixed, but the fix introduced new finding 1** | The new rule drops any record whose bot isn't currently loaded. It does clean up after a restart, but it can't tell a deleted bot from a store that failed to load. |
| L2 | People lists still offered after create | **Partly fixed**, live fixture | Details below the table. |

On L2:

- `PATCH` with a people list now gets a 400 while homes are on.
- "Everyone" and "admins" are still saved, but have no effect while the bot has a home: Boss's admins-home bot stayed
  hidden from Ada after he set it to "everyone".
- That saved value comes back into force as soon as the record is gone, which new finding 1 makes possible.
- I accept that hiding the dialog option needs a client that knows homes are on.

### Member flows on the live fixture

These couldn't run last time:

| Step | Result |
|---|---|
| Ada (member) creates a bot | 201. Ada's home. Bob doesn't see it. |
| Admin creates group "Research" with Ada as its admin; Ada adds Bob as a contributor | 201, 200 |
| Ada publishes her own bot into the group | 200. Group home. |
| Who sees it | Bob (group) sees it. Cy (not in the group) doesn't. |
| Ada uploads the bot's settings file | 200 |
| Bob sends the group bot a message | 202 |
| Admin `PATCH` with a people list | 400 |
| Admin `PATCH` to "everyone" on an admins-home bot | 200. The home is unchanged and Ada still doesn't see it. |

## New finding

### 1. High: an unreadable `bots.json` erases every homes record, for good

`server/fork-homes.ts` (`watchBots`, `settle`), `server/index.ts:2756`, `server/store.ts:297–303` · *reproduced on the
live fixture*

- The store treats an unreadable `bots.json` as "nothing loaded", not "everything deleted". It starts with `bots = []`
  and keeps the file untouched.
- `forkHomes.watchBots(() => store.bots.map(...))` runs right after the store is built. `settle` then drops every agent
  row and `bot:<id>` settings file whose id isn't in that list, and saves.
- `settle` also runs on every `forgetAgent`, so the same full sweep follows every bot deletion.
- Steps on the fixture:
  1. Two recorded bots and one bot settings file: Ada's bot in the Research group, and Boss's admins-home bot.
  2. Stop the server, write `{ not json` into `bots.json`, and start it again. The homes file now holds no agents and no
     settings files.
  3. Stop it, put back the original `bots.json`, and start it again. The records are still gone.
- What that does:
  - Bob, a group member, no longer sees Ada's group bot.
  - Boss's private bot fell back to the "everyone" saved by the `PATCH` above. Ada can now see it.
  - Ada's bot settings file is deleted.
  - Any bot assigned to a personal engine instance is now treated as a server bot and refused there.
- Fix, using a narrower rule:
  - Have the store report whether its bots actually loaded, and skip the sweep when they didn't. Don't sweep when the
    live list is empty but records exist.
  - Better still, drop the sweep and keep the per-deletion path (`bot.deleted` → `forgetAgent`), saving the queued
    deletes to disk next to the homes file so they survive a restart. That removes only bots known to be deleted.
- Add a test that a store whose bots failed to load leaves the homes records alone.

## Suggested order

1. New finding 1. It blocks merging, because it silently loses data and changes who sees what after a recoverable
   failure.
2. Then re-run the restart step of the fixture below. The rest of the fixture already passes.

## Reproductions

The scratch files are in the session's temporary folder and may be gone:

- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture2.ts`
  is the member flows, `PATCH` with homes on, and the restart with an unreadable `bots.json`.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture2.txt`
  is its output.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture2.server.log`
  is the server log.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture.ts`
  is the previous round's admin, publish, instance and turn checks.

Run either fixture with `node --experimental-strip-types <script> <repo> <output.txt>`. Each one writes only inside its
own temporary `HOME`, which it prints and leaves behind. Remove that one folder afterwards.
