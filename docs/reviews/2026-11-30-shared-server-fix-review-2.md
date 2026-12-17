# Second review of the shared-server fixes

- Branch: `fork/shared-server` against `fork/main`, uncommitted work on top of `2f94f4a72`
- Scope: the changes made after `2026-11-30-shared-server-fix-review.md`, checked against the write-up in
  `2026-11-30-shared-server-fix-response.md`
- Date: 2026-11-30

## Verdict

Most of the last review's findings are fixed, and the reproductions now fail as they should:

- Claiming a bot is closed.
- The publish shortcut is closed for contributors.
- Template apply works after a normal create.
- The stale test is fixed.
- The production visibility path is now tested.
- An unreadable store now recovers once the file is fixed.

The new engine-instance model check is a regression, though. If any member saves one personal model, every bot on that
engine instance is refused, the admin's bots included. The branch still isn't safe for a shared server until that is
changed. My last review suggested moving the check onto the engine instance, and that advice was incomplete: model rows
don't record who owns an instance, so a rule keyed on any row lets any member effectively take over a shared instance.

## What was run

- 82 tests across 6 test files pass: `fork-homes`, `fork-scopes`, `routes/fork`, `drivers/claude-bot-settings`,
  `bot-visibility` and `bot-box/box`.
- Server and web type checks are clean. Lint is clean on the changed files. `bash -n` and `node --check` pass on the
  two scripts.
- New scratch reproductions were run against temporary stores (paths at the end).
- The verify-omb fixture, the end-to-end tests and a browser check of the settings panel were not run.

## How the fixes hold up

### Findings from the last review

| # | Last review's finding | Status | Notes |
|---|---|---|---|
| 1 | A member can claim a bot with no homes record | **Fixed**, reproduced | The bot must exist. Only a server admin, or the bot's owner, may give it a first home. Template apply no longer creates a home. Note: off a Team Cloud `createdBy` is never set (`server/routes/bots-create.ts:243`), so the owner path never applies and only an admin can assign. That fails safe, but the write-up overstates it. |
| 2 | A contributor pushes settings to everyone through a server model | **Fixed for contributors**, reproduced | Publishing into a group needs that group's admin, and publishing to the server needs a server admin. The owner loses settings access once the model is on the server. When an admin publishes, the settings file goes with the model unseen (new finding 2). |
| 3 | Homes overrides restrictive upstream visibility | **Rationale accepted, narrower bug left** | The plan does say homes replace the upstream audience (`docs/plans/2026-11-30-own-server-template-library.md:104`). The remaining problem is that the home chosen at creation ignores the visibility the creator asked for (new finding 3). |
| 4 | Template apply fails after a normal create | **Fixed**, reproduced | Apply now needs an existing record the caller can edit, and the template must be visible to the caller. Apply on a bot that exists with no record says "Create the bot first", which is misleading. |
| 5 | Stale `/api/fork` test | **Fixed**, ran | |
| 6 | The production visibility path has no tests | **Fixed** | `withHomesVisibility` is deleted. Tests now go through `createVisibilityHost` with `admitBot: homesAdmit` (`server/fork-homes.test.ts:295`). |
| 7 | An unreadable store blocks turns with the wrong message | **Fixed**, reproduced | It now says "The homes record can't be read." Saves still refuse while the file is broken, and fixing the file clears the state without a restart. While broken, every lookup re-reads and re-parses the file (new finding 6). |
| 8 | `botCreated` can throw after the bot exists | **Partly fixed** | The bot is now deleted, but with a bare `store.deleteBot` after its routines are already switched on (new finding 4). |

### Earlier findings that were still open

| # | Earlier finding | Status | Notes |
|---|---|---|---|
| 5 | Invite code goes to the inviter for a brand-new address | **Accepted as a documented risk** | The server has no mailer, so the inviter is the only channel. That holds, but group admins can also invite. Any group admin can therefore create a sign-in and a session for any address the server hasn't seen. Restricting invites of new addresses to server admins would narrow this. |
| 8 | Model gate: unnamed model on the same instance | **Changed, and regressed** | New finding 1. |
| 8 | Settings lookup takes the first match | **Fixed** | `modelForSelection` prefers the bot's own home, then the server. Room turns pass the selection the room actually runs. |
| 10 | Docker shipping path | **Fixed** | The script now names the branch and commit, and finds the deploy folder and Compose file. Nit: it builds the working tree, uncommitted edits included, but tags the image with the `HEAD` commit. |
| 13 | Invites can't be redeemed; agent and template grants ignored | **Deferred as a client slice** | Reasonable. `grant.agents` and `grant.templates` are still accepted and silently do nothing, so the route should refuse them until they work. |
| 14 | Server update notices not wired | **Deferred as a client slice** | Reasonable. |
| 15 | Install deletes before copying | **Fixed** | Current is copied aside and restored if the swap throws. A killed process can still leave `current` missing, but `adoptCurrent` has already saved it under `versions/`, so `rollback` brings it back. The web UI for the native install is deferred. |
| 16 | The settings panel hides on any "homes" error | **Fixed** | Only a 403 hides it. |
| 22 | Settings can set `ANTHROPIC_BASE_URL` | **Partly fixed**, reproduced | The filter is a suffix denylist. It drops `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_BEDROCK_BASE_URL`. It lets through `HTTPS_PROXY`, `HTTP_PROXY`, `NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_CODE_USE_BEDROCK`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `ANTHROPIC_MODEL`. Hooks still come through too, so whoever writes a settings file runs commands in that turn. An allowlist of env names would be the sturdier rule. Who can put settings into whose turns (new finding 2) matters more than env filtering. |
| 23 | Custom fixer has no tool limits | **Accepted** | |

## New findings

### 1. High: one model row from any member blocks every bot on that engine instance

`server/fork-homes.ts:493–500` · *reproduced in the store*

- `modelSelectionAllowed` now treats an instance as limited to configured models as soon as any configured model row
  names it, whatever that row's home.
- Bea, a plain member, saves a personal model with `instanceId: "claude"`, which any member may do in their own home.
- After that, three bots on `claude/sonnet` are refused with "This bot cannot use a model from another home.":
  - Ada's bot;
  - an admin's server-home bot;
  - a bot that has no homes record.
- A group admin's group model does the same to the whole server. Ada's personal bot was refused on both `sonnet` and
  `opus`.
- The same row also turns homes on for the whole server, through `enabled()`.
- The test at `server/fork-homes.test.ts:169–186` asserts this behaviour: Cy's personal `opus` row makes `bot-9`'s
  `opus` fail. The suite passes because it locks in the regression.
- Fix: the rows can't tell a shared instance from a personal one, so give the instance itself a home.
  - Engine instances are created only by admins: the `/api/instances/*` routes fall to the admin scope in
    `requiredScope`. The admin who creates one can therefore record that home.
  - A server instance is open to every bot. Server rows may narrow it, and personal or group rows only add choices for
    their own home, never narrowing other bots.
  - An instance with a user or group home runs only for bots in that home.
- "Only server-home rows switch on allowlist mode" alone would not do. An instance holding Bea's personal key, with only
  Bea's row on it, would then be open to every bot on any model. That is the old #8 concern, made worse.

### 2. Medium: publishing a model brings its settings file along unseen

`server/fork-homes.ts:443`, `:509` · *reproduced in the store*

- Bea uploads a settings file to her personal model, with a `PreToolUse` hook and an env entry. A server admin then
  publishes the model to the server.
- Bea can no longer edit the file. That part is right.
- But the file she wrote is now the settings for every bot on the server that runs that model. Her hook showed up in
  Ada's bot's turn settings.
- Nothing in `publish` or its response tells the admin a settings file is attached.
- Fix: clear the settings file on publish, or refuse the publish until the admin has re-saved or reviewed it.

### 3. Medium: the home chosen at creation ignores the visibility asked for

`server/index.ts:12027–12028` · *from reading, plus the previous review's reproduction B*

- `botCreated` picks a server home for an admin when the sign-in list has no members yet. Otherwise it picks the
  creator's own home. It never reads the `visibility` sent in the create request.
- So an admin's "admins only" bot made before anyone is invited becomes visible to every member once they join.
- An admin's "everyone" bot made after members exist stays private to the admin.
- Both are the opposite of what the admin chose.
- Fix: derive the first home from the requested visibility: "everyone" to the server, "admins" or a people list to the
  creator's home. Or refuse visibility values that homes won't honour.

### 4. Low to Medium: the create rollback leaves the bot's routines and other state behind

`server/index.ts:12029–12034`, `server/routes/bots-create.ts:296–313` · *from reading*

- `botCreated` runs last, after:
  - the template's routines are switched on;
  - Chief of Staff is set;
  - memory and skills are written.
- When `homeAgent` throws, the new code calls a bare `store.deleteBot`. That is not the lifecycle delete, and it
  removes none of the routines.
- Enabled routines are then left pointing at a bot that no longer exists. That contradicts the create route's own rule
  that activation errors must not delete a bot whose routine may have run.
- It happens when:
  - a save fails;
  - the store is unreadable, which makes every create from a session fail this way;
  - a moved-in bot keeps an id whose stale record belongs to someone else (finding 5).
- Fix: record the home inside the create `try` block before routines are switched on, so the existing cleanup covers
  it. Or roll back through the lifecycle delete and remove the created routines.

### 5. Low: homes records and settings files outlive deleted bots

- Nothing removes an agent's homes record or its `bot:<id>` settings file when the bot is deleted.
- The lent folders are mounted with `--ro-bind-try`, so a missing workspace doesn't break turns.
- But a bot moved in with the same id inherits the old home and settings file, hooks included. If the old record
  belongs to someone else, the create fails as in finding 4.
- Stale rows also count toward the 5,000-resource limit.

### 6. Low: an unreadable store is re-read on every lookup

`server/fork-homes.ts:228–238`

While the file can't be parsed, `load()` reads and parses it again on every call, because the failure isn't cached.
`homesAdmit` then answers "hide" for every bot after one check, so the cost isn't per bot. Each visibility build still
reads the file twice (`enabled()`, then `readable()`), and each turn reads it about three times (`selectionRefusal`). A
short retry interval would keep recovery without the repeated reads.

### 7. Low: the new route branches have no tests

- The claim rule and template apply are tested at the store level only.
- The route paths aren't tested: the 403 for an id held by someone else, the 500 vs 403 split, and apply installing
  skills with warnings.

### 8. Nit: misleading refusal messages

- Applying a template to someone else's bot answers "That bot already has a home."
- Applying one to an existing bot that has no record answers "Create the bot first."
- Saying the caller can't edit that bot, and that a server admin must give it a home first, would be clearer.

## Suggested order

1. New finding 1 is the blocker. Give engine instances a home, and rewrite the test at
   `server/fork-homes.test.ts:169–186` to cover two people.
2. New findings 2 and 3 decide whose settings and which audience a bot actually gets.
3. Then new finding 4, and an env allowlist for #22.

## Reproductions

The scratch scripts used for this review are in the session's temporary folder and may be gone:

- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe4.ts`
  covers the model check, the publish gates, the settings handover, template apply, the claim rule and store recovery.
- `/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe5.ts`
  covers the env filter.

Run each with `node --experimental-strip-types <script> <repo>`.
