# Build, install and update the fork

This fork is OpenMausBot with these changes:

- **Lower token use and faster turns.** A running Claude Code process keeps its system prompt when the prompt changes.
  Only the changed parts go with the next message.
- **No data for the vendor or trackers.** No usage analytics, no hosted Cloud, no Composio broker, no `@devs` reports.
- **A network guard.** The app reaches only hosts that the reviewed source names, the hosts you set up yourself, and
  hosts you approve.
- **Its own updater.** It takes the official source, keeps these changes, checks them, and builds the app on your Mac.

The rules that every update keeps are in [INVARIANTS.md](INVARIANTS.md).

## What you need

- macOS on Apple silicon or Intel, with the Xcode command line tools (`xcode-select --install`).
- Node.js 24 or later, and pnpm 10 (`corepack enable`).
- Git, with this checkout on the `fork/main` branch.
- Optional: Claude Code, signed in, to fix update conflicts by itself.

## Install the first time

Do these steps once, in this folder.

1. Create the signing certificate. Builds signed with it keep one identity, so macOS keeps your permissions between
   updates.

   ```bash
   scripts/fork/signing-cert.sh
   ```

2. Install the packages.

   ```bash
   pnpm install
   ```

3. Build and install the app.

   ```bash
   pnpm fork:install
   ```

   This command builds `fork/main` in a separate folder (`~/.openmausbot/fork-update/work`), runs the checks, builds
   `OpenMausBot.app`, signs it, quits the running app, moves the old app to
   `~/.openmausbot/fork-update/previous`, installs the new one in `/Applications` and opens it. It also records this
   folder as the fork's source and sets up the nightly job. The first build takes a long time (30–60 minutes):
   it downloads the browser engine, DuckDB and other native parts.

4. Grant the permissions again when macOS asks: Screen Recording, Accessibility and the microphone. The new app has a
   different signature from the official app, so macOS asks once.

Only committed work goes into a build. Commit your changes on `fork/main` first.

## Update

**From the app.** Open Settings > General > **Privacy and updates**.

- **Check and prepare** merges the newest official source into your fork, runs the checks and builds the app. It does
  not install it.
- **Install and restart** appears when a build is ready. The app quits, the new build replaces it, and it opens again.
- **Prepare updates every night** runs the same preparation at 03:30. It never installs by itself.
- **Fix conflicts with Claude Code** lets Claude Code resolve a merge conflict or a failed check under the fork's
  rules. Every check must pass again before a build is offered.

**From Terminal.**

```bash
pnpm fork:update
```

```bash
node scripts/fork-update.mjs install
```

When an update names a host that the fork has not reviewed, the update stops in the state *review*. The host shows in
Settings. Approve it only if you trust it, then click **Check and prepare** again.

### If something goes wrong

- Read the log in Settings (**Update log > Show**) or in `~/.openmausbot/fork-update/update.log`.
- Put the previous build back:

  ```bash
  node scripts/fork-update.mjs rollback
  ```

- See the state:

  ```bash
  pnpm fork:status
  ```

## The network guard

Settings > General > Privacy and updates > **Network guard** has four modes:

| Mode | What it does |
|---|---|
| Log for a week, then block (default) | Records unknown hosts for 7 days from the first start, then blocks them. |
| Log only | Records unknown hosts and never blocks them. |
| Block unknown hosts | Blocks every host that is not reviewed, set up by you, or approved by you. |
| Off | No checks. |

- Trackers and the vendor's Cloud stay blocked in every mode except Off. You cannot approve them.
- Hosts you set up yourself (providers, MCP servers, webhooks in your settings) are allowed without approval.
- **Hosts the guard saw** lists the hosts it logged or blocked, with an **Approve** button.
- The guard covers the app's server and its own windows. It does not cover engine CLIs such as Claude Code, which talk
  to their own providers, or the bots' browser windows, which visit the sites you ask them to.
- The log keeps host names only, never paths or content: `~/.openmausbot/fork-egress.jsonl`.

## Files

| Path | What it holds |
|---|---|
| `~/.openmausbot/fork.json` | The guard mode, approved hosts and update switches. |
| `~/.openmausbot/fork-update/` | The update worktree, the staged build, the previous build, the log and the state. |
| `~/Library/LaunchAgents/com.openmausbot.fork-update.plist` | The nightly job, while it is on. |
