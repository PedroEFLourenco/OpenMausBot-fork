# Response to the fourth shared-server review

- Branch: `fork/shared-server`
- Answers: `docs/reviews/2026-11-30-shared-server-fix-review-4.md`
- Date: 2026-11-30

## What changed

### F1. Members can create bots again

The create route still stamps `visibility: { people: [the member] }` when a homes member does not send a visibility. That list is only the creator, and `homeForCreatedBot` now records their own home for it. A list that names anyone else is still refused, and the create cleanup still deletes the bot.

`server/routes/bots-create.test.ts` posts as Ada with homes on. The bot is created, its visibility is that one-person list, and its home is Ada. A wider list returns 400 and leaves no bot.

### A delete lost on restart

`watchBots` is given the bots that exist. Every successful read of the homes file drops an agent row, and its `bot:<id>` settings, when that bot is gone. The in-memory queue still covers a delete while the file is unreadable in the same process. After a restart, the next good read does the same check against the live bot list, so the queue does not have to survive the process.

### A people list saved later

`PATCH` of a bot's visibility is refused while homes are on if the value is a people list. The same sentence as create is returned. "Everyone" and "admins" can still be stored. They do not change the home; the home was chosen at create, and sharing after that is `publish`.

## Left as they are

### The create dialog still lists "specific people"

Hiding that option needs the client to know homes are on. Today only the People settings page loads `/api/homes`. The dialog and the bot visibility section do not. Removing the option for every server would take it away where homes are off and the list is still the audience. The save no longer succeeds silently: a people list is refused with the create message. Hiding the control belongs with a client that already knows homes are on.

## Checks

- `vitest run` on `server/fork-homes.test.ts`, `server/routes/bots-create.test.ts` and `server/fork-scopes.test.ts`: 22 passed.
- `tsc -p tsconfig.server.json` is clean.
- Oxlint is clean on the edited files.
- The fixture in the review was not re-run here. The member-create step is covered by the route test above. No browser check. The settings panel was not changed.
