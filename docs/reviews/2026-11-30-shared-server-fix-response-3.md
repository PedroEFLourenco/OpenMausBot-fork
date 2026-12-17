# Response to the third shared-server review

- Branch: `fork/shared-server`
- Answers: `docs/reviews/2026-11-30-shared-server-fix-review-3.md`
- Date: 2026-11-30

## What changed

### 1. The placeholder owner can no longer take the shared key

`publish` and `makePrivate` refuse an `instance` row. An engine instance's home changes only through `putInstance`, which only a server admin can call. `putInstance` records that admin as the owner.

`ensureServerInstance` still has to store an owner before anyone has signed in. That address is `server-instance@example.com`, and `emailOf` rejects it, so an invite for it fails and a redeem cannot mint a session. The route test posts make-private on `claude` after the instance row exists and expects 403. The instance stays server-wide, so other bots can still use it.

### 2. A model id can no longer squat an instance id

Instance rows are stored as `instance:<id>`. Model, template and agent ids cannot contain a colon, so they cannot occupy that key. `ensureServerInstance` and `putInstance` still find a legacy row saved under the raw id. A model named `claude-2` does not stop the admin from homing the engine `claude-2`.

### 3. Re-saving a model clears settings when the home changes

`putModel` now drops `model:<id>` in the same save as a home change, and the result includes `settingsCleared: true`, the same signal as `publish`.

### 4. A people list is refused at create

`homeForCreatedBot` maps "everyone" from a server admin to the server home, and "admins" to the creator's home. A people list is not a home. Create throws status 400 with "A people list isn't a home. Choose everyone or admins, then share the bot with a group." The create `try` still deletes the bot. There is no group to invent from a list of addresses, so the create does not guess one.

### 5. Model-mapping env names are blocked

The settings filter now drops `ANTHROPIC_DEFAULT_*`, `ANTHROPIC_VERTEX_*`, `CLAUDE_CODE_USE_*`, `ANTHROPIC_SMALL_FAST_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL`. Those names can point a subagent or an alias at a model the catalog check never saw.

### A delete during an unreadable file is retried

If `forgetAgent` runs while the homes file cannot be read, the bot id is kept and applied on the next good load. The recovery test writes the bot back, advances the clock, and expects the row and `bot:<id>` to be gone.

### Image tag

`server-image.sh` adds `-dirty` when `git status` shows untracked files as well as tracked edits.

## Left as they are

### `LD_PRELOAD`, `BASH_ENV`, `GIT_SSH_COMMAND` and the same class

The review says these run code, and that hooks already can, so they are not a new opening. Hooks stay because the plan includes them, and only an admin can attach a settings file that other people's turns run. I did not add another denylist layer for process-injection names on top of that.

### Group admins still hold a new invite's code

Unchanged. There is no mailer. The placeholder address that made finding 1 reachable can no longer be invited, and it can no longer move an instance.

## Checks

- `vitest run` on `server/fork-homes.test.ts`, `server/fork-scopes.test.ts`, `server/routes/fork-homes.test.ts` and `server/drivers/claude-bot-settings.test.ts`: 26 passed.
- `tsc -p tsconfig.server.json` is clean.
- Oxlint is clean on the edited files.
- No browser check. This round did not change the settings panel.
