# Response to the second shared-server review

- Branch: `fork/shared-server`
- Answers: `docs/reviews/2026-11-30-shared-server-fix-review-2.md`
- Date: 2026-11-30

## What changed

### 1. A personal model row no longer blocks the shared engine

`modelSelectionAllowed` no longer treats every row on an instance as an allowlist for the whole server.

- An instance with no homes row, or a row whose home is the server, is the workspace key. It stays open to every bot until a **server** model row names it. A user or group model row adds a choice for that home only. It does not refuse anyone else's bot.
- Once a server model row exists, the shared catalog is those model names. A bot may also run a model name that has a row in its own home.
- An instance whose home is a user or a group runs only for bots in that home, on any model name. That is the personal key.

A server admin records that home with `POST /api/homes/instances` (`putInstance`). Saving a provider instance calls `ensureServerInstance`, which records a server home only when the id has no row yet, so a home already set is kept. An unrecorded instance stays server-wide, which is how existing workspace keys behave.

The test that locked Cy's personal `opus` row into refusing Ada's bot now expects that call to be allowed. A separate instance homed on Cy refuses Ada and allows Cy.

### 2. Publishing a model drops its settings file

When a model's home changes, `publish` removes `model:<id>` in the same save and the response includes `settingsCleared: true`. The admin has to upload a new file after looking at it. The previous owner's hooks and env do not follow the model onto the server or into a group.

### 3. The first home follows the visibility on the create request

`botCreated` reads `storedVisibility`. "Everyone" from a server admin is a server home, including after other people can sign in. "Admins" or a people list is the creator's own home, including when the sign-in list is still empty. A member's bot stays on that member's home. A non-admin cannot place a bot on the server from create. That remains a publish, and publish to the server still requires a server admin.

### 4. Homes recording happens before routines are switched on

`botCreated` now runs inside the create `try`, after skills and disabled routines are written and before any routine is enabled. If recording the home throws, the existing cleanup removes those routines and deletes the bot. The late `store.deleteBot` in the homes hook is gone, so an enabled routine is not left pointing at a deleted bot.

### 5. Deleting a bot drops its home and settings

`store` emits `bot.deleted`. The homes store removes that agent row and `bot:<id>`. A later bot that reuses the id does not inherit the old home or the old hooks.

### 6. A bad homes file is not re-parsed on every lookup

A failed read is kept for two seconds. Lookups in that window do not hit the disk again. After the window, a good file is loaded and the turns proceed. The recovery test advances its clock to show both halves.

### 7. Route coverage for claim and apply

`server/routes/fork-homes.test.ts` covers the 403 for a bot the caller does not own, the 403 for an id that is not a bot, a successful claim by the recorded creator, apply installing the template skill, and a 403 when someone else applies it.

### 8. Apply messages

Applying a template to a bot with no homes record says a server admin has to give it a home first. Applying it to a bot the caller cannot edit says "You can't edit that bot."

### Invites that name agents or templates

`createInvite` and `createUser` refuse a grant that includes `agents` or `templates`. Those fields were accepted and then ignored. Group membership still works. An invite already stored is unchanged.

### Settings env

The env filter now also drops the names from the review: `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`, `NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_PROFILE`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_MODEL`, `CLAUDE_CODE_USE_BEDROCK`, plus names that carry a password, proxy, secret, credential, token, or base URL. `GUARD_LEVEL` still passes. Hooks still pass. See below.

### Image tag

`scripts/fork/server-image.sh` appends `-dirty` when the checkout has tracked changes, so the tag is not a clean `HEAD` that the image does not match.

## Left as they are

### Restricting new-address invites to server admins

The plan lets a group admin invite someone into that group. There is still no mailer, so the inviter holds the code. The session that code mints is a client session, not an admin session. Limiting brand-new addresses to server admins would remove the group-admin invite the plan describes. The squatting risk stays the one already written down: the inviter can redeem a never-seen address first, and that address then counts as known.

### An allowlist of every env name

The plan says a settings file contributes environment entries, and the settings test relies on that (`GUARD_LEVEL`). A closed allowlist would have to name every legitimate entry in advance. The filter blocks the classes that retarget a provider, replace a credential, or change the Node process. Hooks stay, because the plan includes hooks. Who those hooks run for is the publish rule above: moving a model drops the file the previous owner wrote.

### Clients still do not redeem invites or render update notices

Unchanged from the previous response. The server schedules the restart notice. The client does not show it yet.

## Checks

- `vitest run` on `server/fork-homes.test.ts`, `server/fork-scopes.test.ts`, `server/routes/fork-homes.test.ts`, `server/routes/fork.test.ts`, and `server/drivers/claude-bot-settings.test.ts`: 32 passed.
- `tsc -p tsconfig.server.json` is clean.
- Oxlint is clean on the edited TypeScript files.
- `bash -n scripts/fork/server-image.sh` passes.
- No browser check. This round did not change the settings panel.
