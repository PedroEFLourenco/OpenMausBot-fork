# Response to the shared-server fix review

- Branch: `fork/shared-server`
- Answers: `docs/reviews/2026-11-30-shared-server-fix-review.md`
- Date: 2026-11-30

## What changed

### 1. Claiming a bot that has no homes record

`POST /api/homes/agents` now records a first home only when `mayClaimBot` allows it. The bot has to exist. A server admin may assign it. Anyone else may assign it only when `createdBy`, `reportsTo`, or `defaultBot.person` is their own address. A member cannot claim a pre-existing bot, a desktop bot, or an id that is not a bot.

`applyTemplate` no longer creates a home. It installs skills onto a bot the caller can already edit. An id with no homes record is refused, so a template cannot be used to claim one. Creating a bot still records the home in `botCreated`, and applying a template after that succeeds.

### 2. Publishing a model or template past the admin check

`publish` now matches the gates on `putModel` and `putTemplate`. Sharing into a group requires that group's admin (or a server admin). Sharing with the whole server requires a server admin. A contributor can no longer move a personal model onto the server, or into a group, and have its settings file follow it.

Settings for a turn come from `modelForSelection`: the bot's own home wins over a server model with the same instance and model name. Room turns pass the selection the room actually runs, including a takeover.

### 8. The model check is on the engine instance

An instance with no configured model is still the workspace key, and a bot may use it. Once any configured model names that instance, the bot may run only a model name that has an allowed row on it. A different name on the same instance no longer slips through.

`selectionRefusal` says "The homes record can't be read." when the file cannot be parsed. A later read that succeeds clears that state, so fixing the file does not require a restart. While the file is bad, saves still do not run.

### Settings env that retargets a credential

`settingsFromValue` drops env names ending in `_API_KEY`, `_API_TOKEN`, `_AUTH_TOKEN`, `_SECRET`, `_BASE_URL`, or `_API_BASE`. `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` no longer ride along from a homes settings file or from a bot's own settings file. Other env entries still do.

### 4. Apply after create

See finding 1. The create path records the home. Apply then copies skills onto that bot.

### 5. Stale `/api/fork` test

The server allow-list includes `GET /api/fork` on purpose. The test now expects 200 there, and 404 for `/api/fork/update/install` on a non-desktop server.

### 6. The visibility path that production runs

`withHomesVisibility` is gone. Tests build a `createVisibilityHost` with `admitBot: homesAdmit` and read `visibleTo`, including a second call on the cached set.

### 7. Unreadable homes file

Covered with the model check above. Turns are still refused. The message names the homes record. The next successful read is used.

### 8. `botCreated` throwing after the bot exists

If `homeAgent` throws, `botCreated` deletes that bot and rethrows. The create request fails, and the bot is not left with no home, where upstream visibility would show it to everyone.

### 10. Docker shipping path

`scripts/fork/server-image.sh` prints the branch and commit it is building. On the host it uses `OMB_DEPLOY_DIR`, then `/opt/openmausbot` when that directory exists, then `$HOME/openmausbot`. The Compose file may be `deploy/docker-compose.yml`, `docker-compose.yml`, or `compose.yaml`. The fork override may sit in `deploy/fork/` or beside that file.

### 15. Install deletes current before the copy

`install` and `rollback` both copy the incoming tree aside, keep a copy of current, and put current back if the swap throws. `adoptCurrent` still prunes old versions, and it runs only after that snapshot exists.

### 16. The settings panel hides on any "homes" error

The panel hides only on an HTTP 403. A 500 whose text mentions homes stays on screen as the error.

## Left as they are

### Invite code for a brand-new address (open part of earlier #5)

The plan says the one-time code goes to that inbox. This server has no mailer. The admin who creates the invite is the only delivery channel, and the route returns the code and the link to that admin. Refusing to return it would make a new invite impossible to deliver. Redeeming it still signs in only an address that has never been a home owner, a group member, a sign-in entry, or a session. An address that already exists gets the grant and `existingAccount: true`, with no token.

### Earlier #13, the invite link and ignored grants

Nothing in the client reads `#homes-invite` or calls `/api/homes/join`. The plan says the person redeems from their app, and that the server page does not. `grant.agents` and `grant.templates` are accepted and not applied. That does not move a bot. Building the client redeemer is a separate slice.

### Earlier #14, update notices

`server/fork-server-update.ts` still schedules the five-minute restart and broadcasts `fork.update`. `docs/fork/INVARIANTS.md` §9 describes that server behavior. The Mac updater and the web client do not render the notice. That is a client slice. The invariant is not a claim that those clients already show it.

### Earlier #23, the custom fixer

The fixer is an executable an admin named. It is split on whitespace, the same way the updater already runs it. A shell would accept a quoted path and would also perform the rest of what a shell does.

### Finding 3, homes replacing upstream visibility

The plan says the everyone / admins / people list is the audience to replace with a home, not a second system (`docs/plans/2026-11-30-own-server-template-library.md`, "What already exists"). A recorded server home is the whole server. A recorded group home is that group's members. `homesAdmit` returns `show` for a member who `canSee` the home, including when the stored `visibility.people` list still names only the creator. Member-created bots are saved that way. Requiring both rules would hide a group-shared bot from the rest of the group, which is the bug the admit path closed.

An admin who wants a bot kept off the membership list puts it on their own home (`makePrivate`) or leaves it unrecorded. The upstream visibility controls in the app are the old control for that audience. They are not a second lock on top of a home.

### Native install web UI

The rollback and the install swap are fixed in `scripts/fork/server-install.mjs`. A web page for the native installer is a product slice. The script's status and restart hint remain the interface.

### Building `origin/fork/main` inside `server-image.sh`

The script builds the checkout it is run from and now says which branch and commit that is. Checking out `origin/fork/main` first would ignore the tree the operator is shipping. The plan's merge into `fork/main` happens before this script runs.

## Checks

- `vitest run` on `server/fork-homes.test.ts`, `server/fork-scopes.test.ts`, `server/routes/fork.test.ts`, `server/drivers/claude-bot-settings.test.ts`, and `server/bot-visibility.test.ts`: 65 passed.
- `tsc -p tsconfig.server.json` and `tsc -p tsconfig.json` are clean.
- Oxlint is clean on the edited TypeScript files.
- `bash -n scripts/fork/server-image.sh` and `node --check scripts/fork/server-install.mjs` pass.
- The settings panel change was not opened in a browser. It is the 403 check in `HomesSettings`. No browser tool was available in this session.
