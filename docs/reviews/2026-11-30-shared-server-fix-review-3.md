# Third review of the shared-server fixes

- Branch: `fork/shared-server` against `fork/main`, uncommitted work on top of `2f94f4a72`
- Scope: the changes made after `2026-11-30-shared-server-fix-review-2.md`, checked against the write-up in
  `2026-11-30-shared-server-fix-response-2.md`
- Date: 2026-11-30

## Verdict

All three items from the last round are fixed, and the reproductions now fail as they should:

- A member's personal model no longer blocks the shared engine.
- Publishing a model drops its settings file.
- The first home follows the visibility asked for at create.

Every smaller finding is fixed too.

The new engine-instance homes bring one blocking gap. Server instances are recorded with a placeholder owner,
`server-instance@example.com`, and the generic make-private route accepts instance rows. Anyone who holds a session for
that address can move the shared workspace key into their own home. After that, every other bot on the server is
refused and only theirs runs on the server's key. A group admin can get such a session through an invite. The fix is
small. Two medium gaps sit next to it: a model id can squat an instance id, and re-saving a model skips the
settings-file clearing.

## What was run

- 88 tests across 8 test files pass:
  - `fork-homes` and `fork-scopes`;
  - `routes/fork-homes` (new), `routes/fork` and `routes/bots-create`;
  - `drivers/claude-bot-settings`, `bot-visibility` and `bot-box/box`.
- Server and web type checks are clean, and lint is clean on the changed files. `bash -n` passes on the image script.
- New scratch reproductions were run against temporary stores (paths at the end).
- The verify-omb fixture, the end-to-end tests and a browser check were not run.

## How the fixes hold up

| # | Last review's finding | Status | Notes |
|---|---|---|---|
| 1 | One model row blocks every bot on the instance | **Fixed**, reproduced | Details below the table. |
| 2 | Publishing a model brings its settings file along | **Fixed for `publish`**, reproduced | The file is removed in the same save, and the response says `settingsCleared: true`. Re-saving the model with a new home through `POST /api/homes/models` keeps the file (new finding 3). |
| 3 | The home chosen at create ignores the visibility | **Fixed**, from reading | An admin's "everyone" bot gets a server home, and "admins" goes to the creator's home. The people-list case loses its audience (new finding 4). No test covers this rule. |
| 4 | Create rollback leaves routines behind | **Fixed**, from reading | `botCreated` now runs inside the create `try`, before any routine is switched on, so the existing cleanup covers it. No test drives a homes failure through the create route. |
| 5 | Homes records outlive deleted bots | **Fixed**, reproduced | `bot.deleted` now removes the agent row and `bot:<id>`. While the homes file is unreadable, `forgetAgent` does nothing and nothing retries it later, so that one row stays behind. |
| 6 | Unreadable store re-read on every lookup | **Fixed**, reproduced | A failed read is kept for two seconds. A fixed file is used once that window has passed. |
| 7 | Route branches untested | **Fixed** | The new `server/routes/fork-homes.test.ts` covers claim and apply. `POST /api/homes/instances` and the generic publish and make-private routes on instance rows have no route test. |
| 8 | Misleading refusal messages | **Fixed** | |
| 13 | Invite grants for agents and templates silently ignored | **Fixed**, reproduced | Now refused with a clear message. |
| 22 | Settings env filter | **Denylist widened, rationale accepted** | Details below the table. |
| 10 | Image tag on a modified checkout | **Fixed for tracked files** | Untracked files still go into the build context (`.dockerignore` doesn't exclude them) without adding `-dirty`. Nit. |
| 5 | Inviter holds the code for a brand-new address | **Rationale accepted** | This documented risk is what makes new finding 1 reachable. |

On finding 1, the probe checked each rule:

- An instance with no server model row stays open to everyone, whatever personal rows name it.
- Once a server row exists, only server names and the bot's own home's names run.
- An instance whose home is a person runs only that person's bots. Bots with no homes record are refused there too.
- Only a server admin can set an instance's home.
- The test that locked in the regression has been rewritten to cover two people.

On #22:

- The filter now drops the proxy, TLS, Node, AWS and credential names from the last round.
- I accept that hooks stay, since the plan includes them. Who can write settings that reach someone else's turns is now
  limited to admins, so the env filter is a second line of defence.
- Two kinds of names still pass:
  - `LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `BASH_ENV`, `ENV`, `GIT_SSH_COMMAND` and `CLAUDE_CONFIG_DIR`. They run
    code, but hooks already can, so this isn't a new opening.
  - The model-mapping names (new finding 5).

## New findings

### 1. High: the placeholder owner of server instances can take over the shared key

`server/fork-homes.ts` (`ensureServerInstance`, `makePrivate`), `server/routes/fork-homes.ts:136` · *reproduced in the
store; the route steps are from reading*

- `ensureServerInstance` records each new provider instance with `ownerId: "server-instance@example.com"`. `putInstance`
  keeps that owner when an admin later changes the home.
- `canEdit` lets a resource's owner edit it, and `POST /api/homes/private` calls `makePrivate` on any resource kind,
  instances included.
- The chain:
  1. A group admin invites `server-instance@example.com` into their group. The address is not yet known (`knownEmail` is
     false while no instance row exists), so the inviter gets the code. Redeeming it creates a client session for that
     address and puts it on the sign-in list.
  2. Later, a server admin saves a provider instance, such as `claude`. The new row is owned by the placeholder address.
  3. That session calls make-private on `claude`. The instance's home becomes the placeholder's own user home.
- Afterwards, Ada's bot and a bot with no homes record were refused on `claude`. A bot homed to the placeholder ran.
- The result is that every other bot on the server stops, and the server's key now runs only for the attacker.
- If the instance row already exists when the invite is redeemed, `knownEmail` is true and no session is created. So
  the order matters, but nothing prevents it.
- Fix, any one of these closes it, and the first two together are best:
  - Refuse `publish` and `makePrivate` on `instance` rows, so only `putInstance` changes an instance's home.
  - Record the admin who saved the provider as the owner. If no person is known, use a value that can never be a
    sign-in.
  - Refuse invites for the placeholder address.

### 2. Medium: a model id can squat an engine instance id

`server/fork-homes.ts` (`putModel`, `ensureServerInstance`, `putInstance`) · *reproduced in the store*

- Instances share one id space with models, templates and agents.
- `putModel` accepts any safe id from any member in their own home. Members can see instance ids such as `claude`,
  because bots carry them in `modelSelection`.
- If Bea saves a model with id `claude-2` first:
  - `ensureServerInstance("claude-2")` quietly records nothing;
  - the admin's `putInstance("claude-2", Ada's home)` is refused with "That id already belongs to another resource.";
  - the key the admin meant for Ada stays open to every bot, and Cy's bot ran on it.
- New instances from the routes I checked get their row at creation, and the ChatGPT ones have random ids. So this
  mostly applies to instances that existed before the branch.
- Fix: keep instances in their own id space, for example `instance:<id>` or a separate list. Or refuse model, template
  and agent ids that match a configured instance.

### 3. Medium: re-saving a model with a new home keeps its settings file

`server/fork-homes.ts` (`putModel`) · *reproduced in the store*

- `putModel` with an existing id lets the editor change `home`. That editor is the owner, or a server admin, for a
  server home.
- It doesn't clear `model:<id>` the way `publish` now does.
- An admin re-saving Bea's personal model with a server home kept Bea's file, and it then reached Ada's bot's turn
  settings.
- Fix: clear the settings file whenever the home changes, in `placeResource` or in a shared helper both paths use. Or
  make `putModel` refuse a home change and send it through `publish`.

### 4. Low: a people-list visibility becomes private to the creator

`server/index.ts:12033`

- "Admins" and a people list both map to the creator's own home. Homes have no people-list audience, so the listed
  people silently lose access, while the app still shows the list.
- This mapping is what my last review suggested, and it doesn't fit people lists.
- Fix: refuse a people list on create when homes are on. Or map it to a group and say so.

### 5. Low: model-mapping env names can move work off the server catalog

`server/drivers/claude-bot-settings.ts` · *names reproduced; the effect is from reading*

- These names still pass the filter:
  - `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_OPUS_MODEL`;
  - `ANTHROPIC_SMALL_FAST_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL`;
  - `CLAUDE_CODE_USE_VERTEX` and `ANTHROPIC_VERTEX_PROJECT_ID`.
- The driver passes `--model <selection>` (`server/drivers/claude.ts:929`). When the selection is an alias, or when the
  work runs in a subagent or a background call, these names can point it at a model the new catalog check never saw.
- A bot's owner can set them in the bot's own settings file, so the server-row narrowing can be bypassed for that
  bot's work.
- Fix: add `ANTHROPIC_DEFAULT_*_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL` and
  `CLAUDE_CODE_USE_*` to the blocked set.

## Suggested order

1. New finding 1. Refuse `publish` and `makePrivate` on instance rows, and stop recording a sign-in-able owner. Add a
   route test that make-private on an instance is refused.
2. New findings 2 and 3, both small changes in `fork-homes.ts`.
3. The low items.

None of the rest blocks once finding 1 is closed.

## Reproductions

The scratch script used for this review is in the session's temporary folder and may be gone:
`/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe6.ts`.
It covers:

- the model check;
- instance-id squatting;
- the placeholder-owner chain;
- settings clearing on publish and on re-save;
- `forgetAgent`;
- the reread window;
- invite grants;
- the env names.

Run it with `node --experimental-strip-types <script> <repo>`.
