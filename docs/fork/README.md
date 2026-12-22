# Build, install and update the fork

This fork is OpenMausBot with these changes:

- **Lower token use and faster turns.** A running Claude Code process keeps its system prompt when the prompt changes.
  Only the changed parts go with the next message.
- **No data for the vendor or trackers.** No usage analytics, no hosted Cloud, no Composio broker, no `@devs` reports.
- **A network guard.** The app reaches only hosts that the reviewed source names, the hosts you set up yourself, and
  hosts you approve.
- **Its own updater.** It takes the official source, keeps every fork feature, checks them, and builds the app on your Mac.

The rules that every update keeps are in [INVARIANTS.md](INVARIANTS.md). Every update keeps every feature this fork added.

## What you need

- macOS on Apple silicon or Intel, with the Xcode command line tools (`xcode-select --install`).
- Node.js 24 or later, and pnpm 10 (`corepack enable`).
- Git, with this checkout on the `fork/main` branch.
- Optional: an AI command-line program, signed in, to fix update conflicts by itself: Claude Code, Codex, Gemini CLI,
  Grok, Cursor (`cursor-agent`) or OpenCode.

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
   `OpenMausBot+.app`, signs it, quits the running app, keeps the old app as an earlier version, installs the new one
   in `/Applications` and opens it. It also records this
   folder as the fork's source and sets up the nightly check. The first build takes a long time (30–60 minutes):
   it downloads the browser engine, DuckDB and other native parts.

4. Grant the permissions again when macOS asks: Screen Recording, Accessibility and the microphone. The new app has a
   different signature from the official app, so macOS asks once.

Only committed work goes into a build. Commit your changes on `fork/main` first.

### Install a build that is already prepared

When Settings or `pnpm fork:update` has prepared a build, install it:

```bash
node scripts/fork-update.mjs install
```

The command quits the running app, keeps it as an earlier version, installs the prepared build in `/Applications` and
opens it.

## Update

**From the app.** Open Settings > **Custom settings** > **Updates**. Custom settings sits under This app, beside
Appearance; search Settings for "custom" to find it.

- **Check for updates** fetches the official source and compares it with your fork. It merges, builds and runs
  nothing else, so it costs no AI tokens. When the official source has changes your fork lacks, the status
  says "An official update is ready to be prepared".
- **Prepare update** appears when a check found an update, or when an earlier preparation stopped. It merges the
  official source into your fork, runs the checks and builds the app. It does not install it. Only this button, or
  `pnpm fork:update` in Terminal, prepares an update.
- **Install and restart** appears when a build is ready. The app quits, the new build replaces it, and it opens again.
  The install runs as its own launchd job, outside the app, so quitting the app cannot stop it halfway. The same
  goes for a rollback.
- **Check for updates every night** runs the check at 03:30. When it finds an update, Settings and the sidebar's
  account menu show it. It never prepares or installs an update.
- **Fix conflicts with AI** lets an AI keep every fork feature while you prepare an update: it reviews a clean merge,
  resolves a merge conflict, and repairs a failed check under the fork's rules. Every check must pass again before a
  build is offered.
- **AI for conflicts**, **Model** and **Effort** choose that AI. The list holds the AIs set up in Settings > AI whose
  program the updater can run on this Mac: Claude Code, Codex, Gemini CLI, Grok, Cursor and OpenCode. The default is
  Claude Code on this Mac. The updater runs the program with its own sign-in. An account that signs in with a key, a
  token or an endpoint that the app keeps shows as unavailable: the updater never gets those secrets.
- Gemini CLI runs with edits approved, but the updater does not turn off its web tools, as it does for the other AIs.
  Its web search may stay on and send parts of the code in search queries. Choose another AI if that matters to you.
- To use another program, set `updates.fixerCommand` (in `fork.json`, or with `PUT /api/fork/settings`): a command of
  up to 300 characters. The updater runs it with the task as its last argument. It runs only while no AI is chosen,
  in place of Claude Code. The updater does not limit its tools, so choose a command you trust.
- When the chosen AI's usage runs out (its program fails, and its last output names a usage, credit, quota or rate
  limit), the update stops. Official updates names the AI and model you chose and quotes the reason from its last
  output. Try again later, or merge by hand.
- If a pass finishes but some files still have conflict markers, the updater asks the same AI again with the list that
  remains. It does not stop after a fixed number of passes: it keeps fixing until markers and unmerged paths are gone
  or the fixer fails.
- After a clean merge, and again when conflict fixing finishes, a separate review pass in a new session certifies that
  every fork feature is still present. Preparation continues only after the reviewer writes `ok` to
  `.omb-conflict-review` and git still shows no conflicts. If certification fails, fixing runs again. While this runs,
  Settings shows whether the updater is fixing or reviewing and the current turn number (hover **Working…** for the
  same detail). The turn counts every ask to the chosen AI in this prepare, so it keeps rising after the first fix
  pass and does not reset when a new review round starts. Custom settings → Updates also shows a progress bar that
  moves during prepare and install.
- An AI that fails for another reason does not hand the task on: the updater drops its edits and the update stops. A fix
  or review session has no wall-clock limit; the updater does not stop it because an hour passed.

Older builds send `prepare` from their **Check for updates** button and `prepare --nightly` from their nightly job.
The updater treats both as a check: only `prepare-update` prepares. The next install, or a change to the nightly
switch, rewrites the job.

When you roll back to an older build and change a setting there, that build writes its own default for the nightly
switch. If you had turned the nightly check off, turn it off again after you come back. The job only checks, so this
costs no AI tokens.

**From Terminal.**

```bash
pnpm fork:check
```

```bash
pnpm fork:update
```

```bash
node scripts/fork-update.mjs install
```

When an update names a host that the fork has not reviewed, the updater holds it: it records the host in
`electron/fork-held-hosts.json`, and the guard blocks it in every mode except Off. With **Fix conflicts with AI**
on, the chosen AI then makes the app work without the host, where the app calls it at all. The update goes on,
and the host shows under **Network guard** with an **Unblock** button.

### If something goes wrong

- Read the log in Settings (**Update log > Show**) or in `~/.openmausbot/fork-update/update.log`.
- Roll back to an earlier version (see below).
- If an install or a rollback stopped halfway (the app was force quit, the Mac restarted), click **Check for
  updates**: the app quits and the new build opens. The nightly check finishes it by itself only when the app is not
  open; when it is open, the check leaves it and the status (or, in an older build, the update log) says to click
  **Check for updates**. **Prepare update** waits until it is finished. To finish it from Terminal, quit the app, then
  run:

  ```bash
  node scripts/fork-update.mjs resume --here
  ```

  Finishing an install only moves the prepared build into place. It never prepares an update.

- See the state:

  ```bash
  pnpm fork:status
  ```

### Roll back to an earlier version

Each install keeps the builds it replaces: the last 3, in `~/.openmausbot/fork-update/versions`. The first one kept is
the official app you had before the fork.

- **In the app:** Settings > **Custom settings** > **Earlier versions**. Click **Roll back…** beside a version, then
  **Quit and roll back**. The app quits, that version opens, and the build you left is kept, so you can come back.
- **In Terminal:** list the versions, then roll back to one by its id. Without an id, the newest kept version comes
  back.

  ```bash
  node scripts/fork-update.mjs versions
  ```

  ```bash
  node scripts/fork-update.mjs rollback <id>
  ```

An older version may refuse data that a newer one has already changed. If it does, roll forward again.

## Routine and deep work

Each bot has two levels of work. Set them in the bot's settings, under **Model**:

- **Deep:** the model and effort above it, as before. New design, analysis and hard reasoning run here.
- **Routine work:** a cheaper model and effort from the same engine, for edits, format changes, re-renders and small
  follow-ups. An engine with only effort levels gets an effort choice alone. An engine with neither has no routine
  setting.

How the bots use them:

- **The Chief picks the level** of each hand-off. If it does not pick one, the bot runs at deep.
- **The Chief agrees the brief with you first.** Before it hands anything on or tells the team anything, it says in
  your conversation what it will send and to whom, lists what is missing or assumed, and waits for your OK. Tell it to
  go ahead without checking when you want to skip this.
- **A notice stays where it lands.** A bot that gets a one-way notice cannot send the same notice on to other bots. It
  can still hand on new work the notice needs. A rule for every bot goes to memory once.
- **Delegated work edits in place.** For a small change, a bot edits the file and checks only what changed. It does not
  rebuild and re-verify the whole deliverable.
- **ask_document** reads a long document a bot will not edit on its routine model (else the engine's own small model),
  and returns only the passages asked for, quoted with line numbers. It works on any engine with a one-shot model
  call. Its spend appears in the usage log.

## Export and import bots and departments

Settings > **Custom settings** > **Export and import** saves one bot, or one department with all its bots, to a file
(`<name>.ombot.json`). Give the file to someone; they import it in the same place. Nothing goes over the network.

**What the file carries**

- Each bot's name, title, description and instructions (soul), its look and its picture.
- Its skills (with their files) and which skills were on.
- Its model (matched to an engine of the same kind on the other computer), voice, reply style, notifications, memory
  switches and habits (voice notes, parked messages, browser steps, checks).
- Its permissions: approval mode, always-allowed actions, tool scope, browser, outbound messages, connected-app tools
  and MCP servers.
- For a department: its brief, its Chief of Staff, its rooms, its routines and which routines were on.

**What the file never carries**

- API keys, tokens, passwords, connected-app credentials and MCP server secrets. Connected apps arrive as slots to
  connect again.
- Chats, memory notes, folders and paths on your computer, email addresses and access lists.

**When you import**

- The bots arrive beside yours, in a new department. Nothing of yours is replaced.
- The preview lists every bot, its model, its settings and its permissions.
- **Apply the file's permissions** is off by default. Tick it only for a file you trust: permissions decide what the
  bots may do without asking you.
- **Turn on the routines that were on** is off by default. Otherwise routines arrive paused.
- The result lists every setting that was applied and every one that was not, with the reason.

## The network guard

Settings > **Custom settings** > **Network guard** has four modes:

| Mode | What it does |
|---|---|
| Log for a week, then block (default) | Records unknown hosts for 7 days from the first start, then blocks them. |
| Log only | Records unknown hosts and never blocks them. |
| Block unknown hosts | Blocks every host that is not reviewed, set up by you, or approved by you. |
| Off | No checks. |

- Trackers and the vendor's Cloud stay blocked in every mode except Off. You cannot approve them.
- Hosts you set up yourself (providers, MCP servers, webhooks in your settings) are allowed without approval.
- Hosts an official update held stay blocked until you click **Unblock**. **Block again** undoes it.
- **Hosts the guard saw** lists the hosts it logged or blocked, with an **Approve** button.
- The guard covers the app's server and its own windows. It does not cover engine CLIs such as Claude Code, which talk
  to their own providers, or the bots' browser windows, which visit the sites you ask them to.
- The log keeps host names only, never paths or content: `~/.openmausbot/fork-egress.jsonl`.

## Run as a server

A shared server is the same Node process this repo builds (`pnpm build:server` →
`dist-server`). Prefer a **native** install on Ubuntu, macOS or Windows. Docker
(`scripts/fork/server-image.sh`, `deploy/fork/docker-compose.fork.yml`) is
optional for hosts that already run containers. The Mac `.app` updater above
stays desktop-only.

### Launch from this checkout

The server is this Node process, not a menu inside the desktop app. Build the
server and the browser UI, then start it with a **way in** (`serve` accepts
`--lan`, `--public-url`, `--domain`, `--tailscale`, and `--tunnel`; `service
install` takes the same options). More background is in
[self-hosting.md](../self-hosting.md).

**Same private network.** Use `--lan` when every client sits on the same LAN or
VPN as this machine. `--lan` binds plain HTTP on your private addresses and
never accepts a connection from the public internet (each connection is held
unless both ends are private).

```bash
pnpm install
pnpm build:server
pnpm exec vite build
node dist-server/openmausbot.js serve --lan
```

The process prints a pairing link like
`http://<private-ip>:8799/pair#code=…`. That link works only on that private
network (the same idea as the app’s “this link works only on the same Wi-Fi”
hint).

Keep the process running. Ctrl-C stops the server, not the data under
`~/.openmausbot` (or `OMB_DATA_DIR`).

**A client outside that network.** Do not use `--lan` alone. Pick one way in that
prints an **https** link:

- `run serve --domain <host>` when DNS for that host points at this machine
  (the CLI runs Caddy; the link is `https://<host>/pair#code=…`), or
- `run serve --public-url https://<host>` when a proxy you already run
  terminates TLS and forwards to the server’s loopback port, or
- `run serve --tailscale` when both computers are on the same tailnet.

From this checkout, put the same flag on `node dist-server/openmausbot.js
serve …`. Do not publish the loopback port by itself and expect remote clients
to reach it.

### Native install and update

```bash
pnpm fork:server-prepare   # build and stage
pnpm fork:server-install   # install into ~/.openmausbot/server-install/current and restart if a service is known
pnpm fork:server-status
```

Override the install root with `OMB_SERVER_DIR`. The last three installs stay
under `versions/` for `node scripts/fork/server-install.mjs rollback [id]`.

After `pnpm fork:server-prepare` and `pnpm fork:server-install`, start the
staged server (or use your systemd / launchd unit from `service install` with
the same way-in flags):

```bash
~/.openmausbot/server-install/current/run serve --lan
# Windows: run.cmd serve --lan
```

Use the **Same private network** and **A client outside that network** choices
above; swap `run` / `run.cmd` for `node dist-server/openmausbot.js` when you
serve from a checkout instead of the install tree.

### Optional Docker

```bash
docker build -t openmausbot-fork:local .
# or ship to a remote host: scripts/fork/server-image.sh user@host
```

Publish a port only when you intend clients to reach it (for example
`18799:8799` with `OMB_LAN=1` and `OMB_PUBLIC_URL`). Never expose the loopback
listener without a way in and pairing. Mint codes from inside the container:

```bash
docker compose exec omb openmausbot pair
```

## Connect a client to the server

Every remote client (desktop app, browser, phone) must **pair**. The server
prints one link and a one-time code when it starts with a way in, or when you
run:

```bash
npx openmausbot pair
# or, from this checkout after build:
node dist-server/openmausbot.js pair
```

### Desktop app (OpenMausBot+)

On the **other** computer, open **OpenMausBot+** (the client), choose **＋**
then **Connect to another computer…**, and paste the link the server printed
(or type the address and the one-time code in their own fields). Confirm the
server name and connect. A one-time code is always required. A browser on the
server machine is not a substitute for this desktop client.

- Same private network: paste the `http://<private-ip>:8799/pair#code=…` link
  from `serve --lan` (LAN-only; not reachable from the public internet).
- Outside that network: paste the **https** link from `serve --domain`,
  `serve --public-url`, or `serve --tailscale` — not a bare `--lan` HTTP link.

### Browser

1. Open the server’s `/pair` page (the same host as the pairing link), or open
   the full link the server printed.
2. Enter the pairing code (and the device label if asked).
3. Click **Connect**.

A tab on `http://127.0.0.1:…` that reaches a **Docker** or remote publish is
still remote: the browser is not the container’s loopback, so it needs a code
(mint with `openmausbot pair` or `docker compose exec … openmausbot pair`).

### Email sign-in and groups

If the server has a sign-in allow list (`OMB_SIGNIN_EMAILS` /
`OMB_SIGNIN_MEMBER_EMAILS`, or Settings → People), use **Sign in with email**
on the pair page when invited that way.

On a shared server, Settings → **People** → **Groups and invites** manages
groups and email-bound invites after you are signed in with an email.

## Files

| Path | What it holds |
|---|---|
| `~/.openmausbot/fork.json` | The guard mode, approved hosts and update switches. |
| `~/.openmausbot/fork-update/` | The update worktree, the staged build, the previous build, the log and the state. |
| `~/.openmausbot/server-install/` | Native server builds: staged, current and earlier versions. |
| `~/Library/LaunchAgents/com.openmausbot.fork-update.plist` | The nightly check, while it is on. |
| `~/.openmausbot/fork-update/run.plist` | The one-shot launchd job (`com.openmausbot.fork-update.run`) that runs an install or a rollback. |
