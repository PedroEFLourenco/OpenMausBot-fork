# Fourth review of the shared-server fixes

- Branch: `fork/shared-server` against `fork/main`, uncommitted work on top of `2f94f4a72`
- Scope: the changes made after `2026-11-30-shared-server-fix-review-3.md`, checked against the write-up in
  `2026-11-30-shared-server-fix-response-3.md`
- Date: 2026-11-30

## Verdict

Every finding from the last round is fixed in the store, and the reproductions now fail as they should:

- The placeholder owner can no longer take over the shared key.
- A model id can no longer squat an instance id.
- Re-saving a model with a new home clears its settings file.
- People lists are refused at create.
- The model-mapping env names are blocked.

**Running the server in an isolated fixture found one blocking regression (finding F1 below): members can no longer
create bots.** The create route gives a member's bot a people list naming only its creator, and the new people-list
refusal rejects it. My last review recommended refusing people lists at create without noticing that the server adds
one itself, so this is partly on my advice. Everything else the fixture exercised worked on the running server.

## What was run

- 89 tests across 8 test files pass:
  - `fork-homes` and `fork-scopes`;
  - `routes/fork-homes`, `routes/fork` and `routes/bots-create`;
  - `drivers/claude-bot-settings`, `bot-visibility` and `bot-box/box`.
- Server and web type checks are clean. Lint is clean on the changed files. `bash -n` passes on the image script.
- A new scratch reproduction was run against temporary stores (path at the end).
- An isolated server fixture ran the real `server/index.ts` with a temporary `HOME` and the repository's fake ACP
  engine (next section).
- The repository's end-to-end suites and a browser check were not run.

## Fixture run on a live server

### Setup

- Same setup as `server/bot-visibility.e2e.test.ts`: a temporary `HOME` with its own `.openmausbot` data folder.
- The sign-in list has one admin, Boss, and two members, Ada and Bob.
- There are two engine instances, `grok` and `grokbob`, both backed by `server/testing/fake-acp-cli.ts`.
- Sessions were issued with `SessionRegistry` into that temporary data folder. Everything ran over HTTP on a loopback
  port chosen by `freePortBlock`.
- No live app, account or data was touched. The fixture server was stopped afterwards, and its temporary home was
  removed.

### What happened

| Step | Request | Result |
|---|---|---|
| Admin creates a bot, no visibility | `POST /api/bots` as Boss | 201. Server home. Ada sees it. |
| Admin creates a bot, "admins" | `POST /api/bots` as Boss | 201. Boss's own home. Neither member sees it. |
| Admin creates a bot, people list | `POST /api/bots` as Boss | 400 "A people list isn't a home…". No bot left behind. |
| **Member creates a bot** | `POST /api/bots` as Ada, `{ name }` only | **400 "A people list isn't a home…"** (F1) |
| Member asks for "everyone" | `POST /api/bots` as Ada | 403: `visibility` is an admin's field, so a member has no way round F1. |
| Group with Ada as admin, Bob as contributor | `POST /api/homes/groups`, `PUT …/members` | 201, 200 |
| Contributor publishes a bot into the group | `POST /api/homes/publish` as Bob | 403 |
| Admin publishes Boss's admins-only bot into the group | as Boss | 200. Bob goes from not seeing it to seeing it. |
| Group admin publishes to the server | as Ada | 403 "Only a server admin can share with the whole server." |
| Member sets an instance's home | `POST /api/homes/instances` as Ada | 403 |
| Admin homes `grokbob` to Bob | as Boss | 200. Row `instance:grokbob`, owner Boss. |
| Make-private on the instance | `POST /api/homes/private` as Boss | 403 |
| Owner-token bot assigned to Bob's home | `POST /api/homes/agents` as Boss | 201 |
| Member claims the admin's recorded bot | as Ada | 403 |
| **Turn: Bob's bot on Bob's instance** | `POST /api/bots/:id/messages` | 202. The fake engine replied. |
| **Turn: server-home bot on Bob's instance** | same | **403 "This bot cannot use a model from another home."** |
| Turn: the same bot on the shared `grok` instance | same | 202. The fake engine replied. |

The full output and the server log were written to the scratch folder (paths at the end).

## New finding from the fixture

### F1. High: members can't create bots

`server/routes/bots-create.ts:148`, `server/fork-homes.ts` (`homeForCreatedBot`), `server/index.ts` (`botCreated`) ·
*reproduced on the live fixture*

- When a homes member creates a bot without a visibility, the create route sets
  `visibility: { people: [<member's email>] }`. Members may not send `visibility` themselves.
- `homeForCreatedBot` refuses every people list, so `botCreated` throws a 400 and the create cleanup deletes the bot.
- The result is that no member can create a bot on a shared server.
- Last round's code accepted that list and put the bot in the member's home. The regression came in this round.
- No test runs a member's create through the route with homes on, so the 89 tests pass.
- Fix, either of these:
  - Treat a people list that names only the creator as the creator's home, and refuse any other list.
  - Stop adding that list for homes members, because their bot goes to their own home anyway.
- Either way, add a route test in which a member's create succeeds and lands in their own home.

## How the fixes hold up

| # | Last review's finding | Status | Notes |
|---|---|---|---|
| 1 | Placeholder owner takes over the shared key | **Fixed**, reproduced | Details below the table. |
| 2 | A model id squats an instance id | **Fixed**, reproduced | Instance rows live under `instance:<id>`. Model and template ids can't hold a colon, and bot ids can't either (`OWN_ID`). A legacy model row with the raw id no longer stops `putInstance`. Once the admin homed `claude-2` to Ada, Cy's bot was refused on it. A legacy instance row stored under the raw id is still found and isn't duplicated. |
| 3 | Re-saving a model keeps its settings file | **Fixed**, reproduced | A home change through `putModel` clears `model:<id>` and returns `settingsCleared: true`. An edit within the same home keeps the file, as it should. |
| 4 | A people list becomes private to the creator | **Fixed at create**, reproduced | `homeForCreatedBot` refuses a people list with a 400, and the create cleanup deletes the bot. The mapping is right for admins and members. What remains is low item 2 below. |
| 5 | Model-mapping env names pass | **Fixed**, reproduced | The `ANTHROPIC_DEFAULT_*`, `ANTHROPIC_VERTEX_*`, `CLAUDE_CODE_USE_*`, `ANTHROPIC_SMALL_FAST_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL` names are now dropped. Region and token-limit names such as `CLOUD_ML_REGION` and `MAX_THINKING_TOKENS` still pass. That's fine: they don't choose the model or the credential. |
| 5 (r2) | Delete lost while the homes file is unreadable | **Fixed within one process**, reproduced | The forget is queued and applied on the next good load. The queue lives only in memory (low item 1). |
| 10 | Untracked files built without `-dirty` | **Fixed** | `git status --porcelain` now counts untracked files. |
| 22 | Process-injection env names (`LD_PRELOAD` and the like) | **Rationale accepted** | Hooks give the same power. Settings that reach other people's turns can now be attached only by an admin, and are cleared when a model changes home. |
| 5 (r1) | Inviter holds the code for a brand-new address | **Rationale accepted** | The address that made the last round's takeover possible can no longer be invited. |

On finding 1:

- Invites for the placeholder address are refused, in any case and with surrounding spaces. `personOf` returns `null`
  for it, so a session for that address gets a 403 from every homes route. `knownEmail` treats it as taken, and it
  can't own a bot.
- `publish` and `makePrivate` refuse instance rows, including a legacy row stored under the raw id. The route test posts
  make-private on `claude` and expects 403.
- `putInstance` now records the admin as the owner.

## Remaining low items

### 1. A queued delete is lost on restart

`server/fork-homes.ts` (`forgetAgent`, `flushForgets`)

- The queued forgets are held in memory only.
- If the server restarts after a bot is deleted while the homes file was unreadable, and before the file is fixed, that
  bot's row and `bot:<id>` settings file stay behind.
- The earlier problem then comes back for that one id: a bot that later reuses it inherits the old home and file.
- This needs a bad file, a delete and a restart, in that order. Persisting the queue beside the store, or comparing rows
  with the bots that exist on load, would close it.

### 2. People lists are still offered after create

- The create dialog (`src/components/NewBotDialog.tsx:128`) and the bot's visibility settings still offer "specific
  people".
- On a server using homes, the create now fails with a clear message.
- A people list set later in settings is stored, but homes ignore it for a recorded bot: the bot stays in its home's
  audience.
- Hiding that option when homes are on, or refusing the change the same way the create does, would stop the app showing
  a control that has no effect.

## Suggested order

1. F1. It blocks merging. Then re-run the fixture's member-create step, followed by a member publishing their own bot
   into a group. That step couldn't run this time, so the fixture published an admin's bot instead.
2. The two low items, either now or as follow-ups. Neither blocks.

## Reproductions

The scratch script used for this review is in the session's temporary folder and may be gone:
`/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe7.ts`.
It covers:

- the placeholder owner;
- legacy instance rows;
- instance-id squatting;
- settings clearing on re-save;
- the create home rule;
- a delete while the file is unreadable;
- the env names.

Run it with `node --experimental-strip-types <script> <repo>`.

The fixture script, its output and the server log are in the same folder:

- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture.ts`
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture.txt`
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/homes-fixture.server.log`

Run the script with `node --experimental-strip-types homes-fixture.ts <repo> <output.txt>`. It writes nothing outside
its own temporary `HOME`, which it prints and leaves behind. Remove that one folder afterwards.
