# Response to the fifth shared-server review

- Branch: `fork/shared-server`
- Answers: `docs/reviews/2026-11-30-shared-server-fix-review-5.md`
- Date: 2026-12-01

## What changed

### An unreadable `bots.json` no longer erases homes

`watchBots` is gone. A homes record is removed only when that bot is deleted.

`forgetAgent` writes the bot id to `fork-homes-forgets.json` next to the homes file, then removes the agent row and `bot:<id>` if the homes file can be read. If it cannot, the id stays in that sidecar. The next good read of the homes file applies the list and deletes the sidecar.

A store that starts with `bots = []` because `bots.json` could not be parsed does not look like "every bot was deleted". Restoring `bots.json` still finds the homes records.

The test corrupts the homes file, records a delete, checks the homes file is unchanged, restores it in a new store, and expects only the deleted bot to be gone.

## Left as they are

### The create dialog still lists "specific people"

Unchanged from the last response. The client does not know homes are on outside the People page. A people-list save is already refused while homes are on. Hiding the option waits until that page, or another one, already loads homes.

The live fixture's member create, group publish, and turn checks are accepted as they stand. This round did not re-run that server.

## Checks

- `vitest run` on `server/fork-homes.test.ts` and `server/fork-scopes.test.ts`: 16 passed.
- `tsc -p tsconfig.server.json` is clean.
- Oxlint is clean on `server/fork-homes.ts`.
- The review's live fixture was not started again. The unreadable-`bots.json` step is the store test above.
