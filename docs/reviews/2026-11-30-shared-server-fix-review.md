# Review of the shared-server fixes

- Branch: `fork/shared-server` against `fork/main`
- Scope: the uncommitted work on top of `2f94f4a72`, checked against the first review of the same day
- Date: 2026-11-30

## Verdict

Most of the first review's critical and high findings are fixed, and the original reproductions now fail as they
should. The branch still isn't safe for a shared server: there are four new gaps, the worst being that any member can
claim the bots that already exist on a server, which hides them from everyone else.

## What was run

- 89 tests across the 7 affected test files: 88 pass. The failure is a stale test (new finding 5).
- Server and web type checks are clean, and lint is clean on the changed files.
- The earlier reproductions plus new ones were re-run with scratch scripts against temporary data.
- The verify-omb fixture and the end-to-end tests were not run.

## How the fixes hold up

| # | Earlier finding | Status | Notes |
|---|---|---|---|
| 1 | Template path traversal | **Fixed**, reproduced | Each segment is checked, then the resolved path. |
| 2 | Takeover by id | **Fixed for bots that have a homes record**, reproduced | A row can't change kind, and an existing row needs edit rights. Bots with no record are still open (new finding 1). |
| 3 | Settings readable by anyone | **Fixed** | Reading now needs edit rights. |
| 4 | Template slug collision | **Fixed**, reproduced | Files live under the template's id, not its slug. |
| 5 | Invite lets a group admin sign in as anyone | **Partly fixed** | Addresses that already exist (in homes, the sign-in list or a session) no longer get a session. For a brand-new address the inviter still receives the code and can redeem it first (reproduced). The plan says the code goes to the invitee's inbox. |
| 6 | Visibility only hid the bot list | **Fixed**, reproduced | The filter now sits inside the visibility check itself, so conversations, access levels and rooms follow it. Sessions with no email now see nothing that has a home. |
| 7 | Publishing into any group | **Fixed for groups** | It now requires membership. Moving to the server home still has no admin check (new finding 2). |
| 8 | Model gate checked the wrong model | **Partly fixed** | It now checks the model the turn actually runs on, rooms included. Two parts remain open (below). |
| 9 | Store failing open and wiping itself | **Fixed**, reproduced | A bad file now fails closed, every save is validated, the limits are enforced, used and expired invites are pruned, and the email check matches the schema. |
| 10 | Docker override | **Partly fixed** | The service is now `omb`. The script still expects `$HOME/openmausbot/deploy/…` while the installer uses `/opt/openmausbot`, and it still prints "from fork/main" while building the current checkout. |
| 11 | `update.sh` guard | **Fixed** | It now checks `$DIR`, after the install folder is resolved. |
| 12 | Settings saved before the 400 | **Fixed** | Comes with a test. |
| 13 | Invites can't be redeemed; agent and template grants ignored | **Not fixed** | |
| 14 | Server update notices not wired | **Not fixed** | `INVARIANTS.md §9` still describes the five-minute restart as working. |
| 15 | Rollback deletes the oldest version | **Fixed**, reproduced | The native install still ships no web UI, and installs still delete before copying. |
| 16 | Settings panel picks the wrong group | **Fixed** | Any error mentioning "homes" still hides the panel. |
| 17 | Lockout spoofable through `X-Forwarded-For` | **Fixed** | Uses `requestSource`, which trusts the header only from a same-machine proxy. |
| 18 | Three definitions of server admin | **Fixed** | |
| 19 | Email compared to a bot id | **Fixed** | |
| 20 | File re-read on every check | **Fixed** | The store is now cached in memory. |
| 21 | Folders mounted read-write | **Fixed** | Mounted read-only, own folder excluded. Tested. |
| 22 | Settings can set `ANTHROPIC_BASE_URL` | **Not fixed** | New finding 2 makes this reach other people's bots. |
| 23 | Custom fixer has no tool limits | **Not fixed** | |

On #8, two parts are still open:

- A model id that no configured model names, on the same engine instance, still passes (`server/fork-homes.ts:495`).
  The credential belongs to the engine instance, so that is where the check belongs.
- The settings lookup still takes the first match (`server/index.ts:1138`). In room turns it uses the bot's own model
  rather than the model the room turn runs on.

## New findings

### 1. High: any member can claim a bot that has no homes record

`server/routes/fork-homes.ts:139`, `server/fork-homes.ts:414` · *reproduced in the store; the route is from reading*

- `POST /api/homes/agents` refuses only ids that already have a record. It never checks that the bot exists or that the
  caller created it.
- Bots without a record include every bot that existed before this branch. They also include bots made by the desktop
  app, the owner token or the loopback service, plus moved-in and default bots.
- Claiming one hides it from every other member and makes the claimer its editor, with rights to upload its hooks and
  `env`.
- `templates/apply` has the same gap (`server/fork-homes.ts:538`).
- Fix: accept only bot ids that exist in the store and that the caller created, or that a server admin is assigning.

### 2. High: a contributor can push settings into everyone's turns through a server model

`server/fork-scopes.ts:86`, `server/index.ts:1138` · *reproduced in the store*

- Bea, a contributor, adds a model in her own home and uploads settings for it, such as `env.ANTHROPIC_BASE_URL`. She
  then publishes the model to the server.
- `putModel` refuses a server home for a non-admin, but `publish` doesn't.
- Ada's bot, using the same engine and model, then picked up Bea's settings, because the lookup takes the first match.
- The same mismatch applies to groups: a contributor can't add a group model or template directly, but can publish one
  in.
- Fix: publishing to the server needs a server admin, and publishing into a group needs that group's admin, matching
  `putModel` and `putTemplate`.

### 3. Medium: homes now overrides restrictive upstream visibility

`server/fork-homes-visibility.ts:19` · *reproduced*

- For any bot with a homes record, the homes answer replaces the upstream visibility setting.
- A bot with a server home that an admin set to "admins only" is hidden from members by upstream rules, but shown once
  homes is on.
- Admin bots created while no members were on the sign-in list are saved with a server home, so this applies to them.
- The upstream visibility controls stay in the app but silently stop applying.
- Fix: let homes hide but never show, or combine both rules.

### 4. Medium: template apply doesn't work with the normal create flow

`server/fork-homes.ts:538` · *reproduced in the store*

- `botCreated` records every bot made from a signed-in session, and `applyTemplate` refuses any bot that already has a
  record ("That bot already has a home.").
- So creating a bot and then applying a template always fails. The only path left installs skills onto a bot id that
  doesn't exist yet.

### 5. Medium: a stale test fails

`server/routes/fork.test.ts:45` · *ran*

It still expects `/api/fork` to answer 404 on a server, which this branch changed on purpose. A new test was added to
the same file without updating this assertion.

### 6. Medium: the production visibility path has no tests

- `homesAdmit` and the visibility host's `admitBot` hook (applied on every cache hit) are not tested.
- The new visibility tests exercise `withHomesVisibility` (`server/fork-homes-visibility.ts:24`), a duplicate that
  production no longer calls. The tests can pass while the code that actually runs drifts.
- Fix: delete the duplicate and test `homesAdmit` through `createVisibilityHost`.

### 7. Low: an unreadable store blocks every turn until restart, with the wrong message

- When `fork-homes.json` can't be read, `modelSelectionAllowed` refuses every turn on the server, admins' included,
  with "This bot cannot use a model from another home."
- The broken state stays in memory until a restart, even after the file is fixed (`server/fork-homes.ts:224–233`,
  `:491–493`).
- Failing closed is right; the message should say the homes record can't be read.

### 8. Low: `botCreated` can now throw after the bot exists

`server/index.ts:12030`

`homeAgent` now throws when a save fails. The create request then returns 500, but the bot has already been made and is
left without a homes record, so upstream visibility applies to it, "everyone" for an admin's bot.

## Suggested order

New findings 1 and 2 are the remaining ways for one member to reach another's bots. After them come the open part of
#5 (deliver the code to the invitee, don't return it to the inviter) and the stale test.

## Reproductions

The scratch scripts used for this review lived in the session's temporary folder and may be gone:
`/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe2.ts`
and
`/private/tmp/claude-501/-Users-pedrolourenco-Documents-software-projects-OpenMausBot-fork/df8d6b22-e45a-42f5-bd82-0a4a072db4ab/scratchpad/probe3.ts`.
