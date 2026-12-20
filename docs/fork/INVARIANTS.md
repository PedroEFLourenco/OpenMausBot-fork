# Fork invariants

This fork takes every official update, but these rules always hold. `scripts/fork-update.mjs` gives this file to the AI
chosen for conflict fixing when it resolves a merge conflict or a failed check. `scripts/testing/fork-privacy-guard.test.ts` checks most of
them.

## 1. No data leaves for the vendor or a tracker

- Never add usage analytics: no PostHog (`posthog-js`, `posthog-node`), no `@/lib/analytics`, no `track(...)` events.
  `vite.config.ts` points both names at `src/fork/no-analytics.ts`, a stub that does nothing.
- Never call the vendor's hosted Cloud: `cloud.openmausbot.com`, `device.openmausbot.com` or `c-*.openmausbot.com`.
  The Cloud sign-in, Cloud promotions and Cloud links stay removed.
- Never restore the Composio broker (`cloudflare/composio-broker`, `*.milindsoni201.workers.dev`). Connected apps use
  the person's own Composio key.
- Never restore `@devs` bug reports or anything that sends logs, transcripts or summaries off this computer.
- Kept on purpose: `accounts.openmausbot.com` (phone pairing), `admin.openmausbot.com` (organization defaults),
  `relayn.openmausbot.com` (phone relay), docs and website links, the GitHub update check for server installs.
- When upstream changes a file the fork deleted, keep it deleted. When the fork's code then needs part of it, take only
  that part, without the analytics or Cloud calls.

## 2. The network guard stays in place

- `electron/main.mjs` calls `installDesktopEgressGuard(session.defaultSession, ...)`.
- `server/index.ts` calls `installServerEgressGuard(DATA_DIR)` and registers `createForkRoutes(...)`.
- `electron/fork-egress-policy.mjs` keeps its block list. Never add a host to `electron/fork-approved-hosts.json`
  yourself, and never edit `electron/fork-held-hosts.json`: the updater holds each new upstream host there, the guard
  blocks it, and only the person unblocks it in Settings.
- With a held host blocked, the desktop app must still work: a feature that called it works without it, or fails
  once and quietly. Code the desktop app never runs stays as upstream wrote it.

## 3. The fork builds and updates itself

- `electron/updater.mjs` keeps `if (!app.isPackaged || FORK_BUILD)`, so the official binary updater never replaces
  this build.
- Settings keeps its **Custom settings** page: the `custom` page in `src/components/settings/settings-index.ts`,
  `src/components/settings/settings-pages.ts` (`SETTINGS_PAGE_IDS`), `SettingsNav.tsx` and
  `pages/SettingsPageBody.tsx` (`CustomSettingsPage`), with its label in every catalog.
- Each install keeps the builds it replaces in `~/.openmausbot/fork-update/versions` (the last 3) for a rollback.
- The Mac pointer helper is universal: `electron/build-pointer-helper.mjs` copies each `--arch` build to
  `pointer-helper-<arch>` before `lipo` joins them, because SwiftPM writes every architecture into the same folder.

## 4. Token use stays low

- `server/drivers/claude.ts` keeps a live Claude CLI process when its system prompt changes, and sends only the changed
  parts (`server/drivers/held-instructions.ts`: `heldStore`, `turnInstructions`, `keepKey`). A relaunch takes the
  current prompt.
- `server/drivers/claude.ts` must stay within its line limit in `scripts/testing/file-size-ratchet.test.ts`. Move new
  code into `held-instructions.ts` or another module.
- The warm summary books its cost from the fork's own base (`claude-cost-history.ts`, `forkCostBase`).
- Checkpoints skip a folder that holds several repositories (`folderRefusal` in `server/checkpoints.ts`).

## 5. Routine and deep work

- `server/fork-handoffs.ts` keeps each bot's routine model in `fork-bots.json`. `coordinate_bots` takes
  `depth`; `server/runtime/runtime.ts` calls `noteHandoffCreated(node.id)`, and `beginTurn` in
  `server/index.ts` runs `withHandoffModel(...)` so a routine hand-off runs on the routine model.
- `ask_document` (`server/routes/fork-reader.ts`) reads only from the bot's own folders, on its routine model.
- The `coordinate_bots` description tells the Chief to ask the person for what only they can give.
- The Chief's prompt (`server/chief-of-staff.ts`) carries `CHIEF_CONFIRMS_FIRST`: it agrees each brief with the person
  in their conversation before it hands anything on.
- A hand-off from a bot tells its reader that its task is only the brief, not the person's whole request
  (`server/runtime/envelope.ts`). A one-way notice says not to forward it, and `RuntimeCoordinator.enqueue` refuses
  a brief that repeats the notice its sender is handling (`repeatsNotice`, `server/fork-notice.ts`).
- Delegated work carries `WORK_ECONOMICALLY` (`server/fork-prompts.ts`) in its instructions.
- The bot's Model settings keep `<RoutineModelSetting />`.

## 6. Export and import stay local

- `src/fork/transfer.ts` and `src/fork/TransferSettings.tsx` export a bot or a department to one file and import it
  back, with no network. They build on `/api/share/export`, `/api/share/import` and `GET /api/fork/share/<id>/files`.
- An export never carries keys, tokens, passwords or paths on this computer. An import applies permissions and turns
  on routines only when the person ticks those boxes.

## 7. No Full access and no bypass mode

No bot runs at Full access, and no engine runs in its own bypass mode. `server/fork-no-full-access.test.ts` checks it.

- `supportsApprovalMode` (`packages/phone-protocol/src/approval-mode.ts`) is false for `full` on every engine, so no
  selector, route, hand-off or desktop grant offers or applies it. A stored or default Full access reads as Approve
  for me (`DEFAULT_APPROVAL_MODE` is `auto`).
- `autoVerdict` (`server/auto-approve.ts`) approves nothing for `full`.
- `server/harness/registry.ts` wraps every engine in `withNoFullAccess` (a `full` turn runs as Ask) and calls
  `refuseBypassConfig` (an engine with `fullAuto` or `bypassPermissions` in its settings stays unavailable).
- `server/drivers/claude.ts` never passes `bypassPermissions`, always passes `--permission-prompt-tool`, and writes
  `permissions.disableBypassPermissionsMode: "disable"` into its settings file.
- `withResolvedSandbox` (`server/drivers/codex-approval-config.ts`) refuses a Codex thread that resolves to
  `dangerFullAccess`, whatever a Custom `config.toml` or permission profile says.
- When upstream adds an engine or a new way to reach its bypass mode, close it the same way and extend the test.
- Upstream tests that expect Full access or a bypass mode fail in this fork on purpose. Leave them as upstream wrote
  them (§8), and never bring Full access back to make them pass.

## 8. Every fork feature stays

Every update keeps every feature this fork added. A clean merge, a conflict resolution, a held-host change and a
failed-check repair all keep those features working with upstream's new behaviour.

Keep upstream's new features, fixes and tests as upstream wrote them, unless keeping them would drop or break a fork
feature. When a fork feature and an upstream change meet in the same code, keep both: restore the fork feature and take
upstream's new behaviour.

Never weaken a test, a lint rule or a check to make an update pass.

## 9. Shared-server homes stay scoped

When `fork-homes.json` has groups or non-server homes (`server/fork-homes.ts`, `server/fork-scopes.ts`):

- A person who is not a server admin never sees another user's home or another group's home.
- A group admin's session does not carry the server admin scope. Group invites and edits stay inside that group.
- A bot never runs on a model from another user or another group. Server models are the shared exception.
- A bot never reads a folder from another home. When the bot box is on, `botBox.lend` is the mount list for that turn; with homes on it only adds same-home workspaces (`homeFolders`).
- A settings file cannot turn bypass mode on or replace the model's credential. Uploads go through
  `settingsFromValue` / `botSettingsFor`, and the harness still forces `disableBypassPermissionsMode`.
- An invite code is hashed at rest, single use, bound to one email, and uses the pairing lockout on wrong codes.
- A failed server update does not restart the process. Only a successful fix and build schedule the five-minute
  restart notice (`server/fork-server-update.ts`).
