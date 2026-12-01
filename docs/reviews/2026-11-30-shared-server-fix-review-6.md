# Sixth review of the shared-server fixes

- Branch: `fork/shared-server` against `fork/main`, uncommitted work on top of `2f94f4a72`
- Scope: the changes made after `2026-11-30-shared-server-fix-review-5.md`, checked against the write-up in
  `2026-11-30-shared-server-fix-response-5.md`
- Date: 2026-12-01

## Verdict

The blocker from the last review is fixed, and I confirmed it on a live server. An unreadable `bots.json` no longer
erases any homes records, and restoring it brings back the same visibility as before.

The new delete queue also closes the earlier lost-delete item:

- A bot deleted while the homes file can't be read is saved to a small file next to it.
- The queued delete survives a restart.
- It is applied on the next good read of the homes file.

Nothing in this round blocks merging. There is one new low item, a damaged queue file, which doesn't block.

## What changed

The change is small and confined to `server/fork-homes.ts`, `server/index.ts` and one test:

- `watchBots` and its full sweep are removed, and so is the `index.ts` line that set it up.
- `forgetAgent` adds the id to `fork-homes-forgets.json`, written atomically with mode `0600`, and then tries to apply
  it.
- `settle` removes only the queued ids: the agent row and the `bot:<id>` settings file. Once the save succeeds, it
  clears the queue and deletes the queue file. When nothing matched, it clears the queue without saving.
- The queue is read back when the homes store is created, and applied on the first good read of the homes file.
- The process creates one homes store (`server/index.ts:1134`), so no second copy can overwrite the queue file.

With the sweep gone, the cleanup relies on `bot.deleted` alone, so I checked every way a bot leaves the store:

- Every caller removes bots through `store.deleteBot`, which emits the event:
  - the delete route and lifecycle;
  - team setup and its undo;
  - package import and the org library;
  - team backup restore;
  - a member's own bot;
  - a team member leaving.
- The create rollback also emits it.
- Team setup's direct write to the bot list only creates and updates bots.
- Moving a bot out hides it and keeps it in the store, so it keeps its homes record, and that's right for a bot that
  can come back.

No path drops a bot without the event.

## What was run

- 137 tests across 9 test files pass:
  - `fork-homes` and `fork-scopes`;
  - `routes/fork-homes`, `routes/fork`, `routes/bots-create` and `routes/bot-patch`;
  - `drivers/claude-bot-settings`, `bot-visibility` and `bot-box/box`.
- The server type check is clean, and lint is clean on `fork-homes.ts`, its test and `index.ts`.
- An isolated server fixture ran the real `server/index.ts` with a temporary `HOME` and the repository's fake ACP engine
  (next section). It was stopped afterwards, and its temporary home was removed.
- Seven end-to-end suites around visibility, create, delete and sign-in ran: `bot-visibility`, `bot-api`,
  `bot-api-as-owner`, `bot-api-team`, `create-bot-model`, `delete-bot-memory` and `cloud-sign-in`.
  - 24 tests pass and 6 fail.
  - The same 6 fail on a clean checkout of `2f94f4a72`, without the uncommitted work.
  - All six expect "Full access" to be settable. The fork forbids it since `f964175aa`, which is already on `fork/main`,
    so the cause predates the branch. These tests should be updated or skipped in the fork.
- A store-level reproduction of a damaged queue file (new low item 1).
- No browser check.

## Fixture run on a live server

Same setup as last round: one admin (Boss), three members (Ada, Bob, Cy), and the fake engine on `grok`. The fixture
first repeated the whole last round, then added the cases below.

### The previous round's steps

| Step | Result |
|---|---|
| Ada (member) creates a bot | 201. Ada's home. Bob doesn't see it. |
| Ada publishes it into the group "Research"; Bob is a contributor there | 200. Bob sees it, and Cy doesn't. |
| Ada uploads the bot's settings file; Bob sends the group bot a message | 200, 202 |
| Admin `PATCH` with a people list | 400 |
| Admin `PATCH` to "everyone" on his admins-home bot | 200. The home is unchanged, and Ada doesn't see it. |

### Restart with an unreadable `bots.json`, last round's blocker

| Step | Homes file | Who sees what |
|---|---|---|
| Before | 2 agents, 1 bot settings file | |
| Restart with `{ not json` in `bots.json` | **Unchanged**: 2 agents, 1 settings file | |
| Restore `bots.json`, restart | **Unchanged** | Bob still sees Ada's group bot, and Cy doesn't. Ada still doesn't see Boss's admins-home bot. |

### Delete while `fork-homes.json` is unreadable, then a restart

| Step | Result |
|---|---|
| Ada creates "Ada Temp" and uploads its settings file | 201, 200. 3 agents, 2 settings files. |
| Stop, write `{` into `fork-homes.json`, start, Boss deletes "Ada Temp" | 200. The homes file is untouched. The queue file holds that one id. |
| Stop | The queue file is still there. |
| Restore `fork-homes.json`, start, read the bots once | "Ada Temp"'s row and settings file are gone. The other two records are intact. The queue file is removed. |
| The group bot and Boss's bot afterwards | Same homes. Bob still sees the group bot, and Ada still doesn't see Boss's bot. |
| A normal delete with the homes file readable | The row is gone at once, and no queue file is left. |

## How the fixes hold up

| # | Last review's finding | Status | Notes |
|---|---|---|---|
| 1 | An unreadable `bots.json` erases every homes record | **Fixed**, live fixture | The sweep is gone. Only bots deleted through `bot.deleted` lose their record. |
| L1 (r4) | A queued delete is lost on restart | **Fixed**, live fixture | The queue lives in `fork-homes-forgets.json` and is applied on the next good read. |
| L2 | People lists still offered after create | **Accepted** | `PATCH` refuses a people list. "Everyone" and "admins" are saved but have no effect while the bot has a home. Now that records aren't lost, that saved value no longer comes back into force. Hiding the dialog option can wait for the client. |

The new store test is the right shape:

1. It corrupts the homes file and deletes a bot in a separate store.
2. It checks that the homes file is untouched.
3. It restores the homes file in a third store, and checks that only the deleted bot's row and settings file are gone.

## New finding

### 1. Low: a damaged queue file silently drops the queued deletes

`server/fork-homes.ts` (`readForgets`, `saveForgets`) · *reproduced in the store*

- `readForgets` returns an empty list when the queue file can't be parsed or fails the schema, and logs nothing.
- The next `forgetAgent` then overwrites that file with only the new id.
- In the probe:
  1. "gone" was queued while the homes file was broken.
  2. The queue file was truncated, and "other" was deleted after a restart.
  3. Once the homes file was fixed, "other" was removed, but "gone" kept its row.
- A bot that later reuses that id would inherit the old home and settings file. Bot ids are random UUIDs, but an id
  can come back when a caller chooses one (`OWN_ID` in `server/routes/bots-create.ts:73`) or when a bot is imported
  with its id.
- A failed write of the queue file is swallowed silently as well, so a delete can stay in memory only, as before this
  round, with nothing in the log.
- It needs a corrupt homes file, a damaged or unwritten queue file and a reused id, all together. The file is written
  atomically, so damage is unlikely.
- Possible fix:
  - Log a warning when the queue file can't be read, and another when it can't be written.
  - Leave a damaged file in place, for example renamed aside, instead of overwriting it.
- The schema also caps the queue at 5,000 ids. A longer queue would fail to read the same way, but that needs 5,000
  deletes while the homes file is broken.
- Doesn't block.

### Nit

`saveForgets` has the comment "A failed sidecar write must not fail the bot delete that asked for it." `AGENTS.md` says
rules like this belong in a test, not a comment. A test where the queue file can't be written and the delete still
succeeds would carry it.

## Suggested order

Nothing blocks merging. These can be done now or as follow-ups:

1. New low item 1: log read and write failures, and keep a damaged queue file.
2. The six end-to-end tests that expect Full access. Their cause, `f964175aa`, is on `fork/main`, so they aren't
   specific to this branch.
3. Hiding "specific people" in the app when homes are on.

## Reproductions

The scratch files are in the session's temporary folder and may be gone:

- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture3.ts`
  covers the member flows, the restart with an unreadable `bots.json`, and a delete while `fork-homes.json` is
  unreadable followed by a restart.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture3.txt`
  is its output.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture3.server.log`
  is the server log.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe8.ts`
  is the damaged queue file, against a temporary store.

Run the fixture with `node --experimental-strip-types <script> <repo> <output.txt>`, and the probe with
`node --experimental-strip-types <script> <repo>`. The fixture writes only inside its own temporary `HOME`, which it
prints and leaves behind. Remove that one folder afterwards. The probe removes its own folder.
