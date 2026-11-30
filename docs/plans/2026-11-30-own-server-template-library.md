# Plan: A shared server, with private copies

## Goal

People use a server you run (Ubuntu, macOS or Windows). Each person has a private space. A group is a set of people who share the resources assigned to that group. The server itself holds what everyone on the server may use.

Applying a template creates a new agent for the person who applied it. Their chats, instruction edits and files stay on that copy. Another person applying the same template gets a different copy.

## Names

| Word | Meaning |
|---|---|
| User | A person, identified by email. |
| Group | People who share one set of resources. This is not a room. In the current code a "group" is a room: one conversation among bots. A room stays a room. |
| Agent | One bot. |
| Agent team | A roster of bots that work together and share one home. A room is a conversation inside that roster. |
| Template | A recipe (`bot.md` or `team.md`, skills, pictures) that creates a new agent or agent team. |
| Configured model | An engine choice plus its credential, ready to use. |
| Settings file | An engine file such as Claude's `settings.json`, attached to a model or to a bot. |

## Hierarchy

A resource has one home: a user, one group, or the server.

```
Server
  Users
    Agent teams, agents, configured models, templates
  Groups
    Users (assigned), agent teams, agents, configured models, templates
  Agent teams, agents, templates, configured models
```

The server row is what everyone on the server can use. There is no extra public flag.

## Who may do what

- A user owns their home. They see and edit only what is homed on them, plus anything offered or homed where they are a member, plus the server's own resources.
- A group contributor uses the group's resources and cannot change them, invite, or delete.
- A group admin edits the group's resources and invites people into that group. A group admin is not a server admin and does not see other groups or other users' private resources.
- A server admin sees and edits the whole server, and can create a user or an invite.

These rules live in `server/fork-scopes.ts`. Routes and turns call them. They do not grow a second copy of the logic.

## Sharing and copies

- An agent and an agent team have one audience, their home. Publishing one moves that home to a group or to the server. It does not sit in two groups. Two groups with different people would share one transcript.
- A template keeps its home and may also be offered to several groups and to the server. Applying it creates a new agent homed on the person who applied it.
- A configured model has one home, like an agent. Its credential is that home's. Publishing it moves the home. It is not copied.
- Making a resource private again sets its home back to its owner and clears offers. Access ends then. Text already copied into a chat, a memory or another bot's files stays where it was copied.
- The second person who can sign in turns **Make this server my home** off (`server/own-home.ts`, `sharedMembership` in `server/index.ts`). The desktop is a client. Privacy is the per-user and per-group homes above, not a server that stays empty of other people.

## Files

A bot's folder is readable by bots with the same home, and downloadable by people who can use those bots. A private bot's folder stays with that user. A bot homed on a group is readable by the bots homed on that group, so a vault one of them creates is visible to that agent team and to the people who can use those bots. Other groups and the rest of the server stay out.

Hiding a bot in the list is not enough. Today every bot's shell can read the same disk (`docs/self-hosting.md`, "Who can see a bot"). The folder has to be closed to bots from other homes. The bot box is the existing mechanism to build on.

## Models and keys

A bot uses a model homed on the same place as the bot, or a model homed on the server. A private bot uses that user's models and the server's models. A group bot uses that group's models and the server's models. It never uses another user's model, or another group's.

A user sets the credential when they configure their own model. A group admin configures the group's models. A server admin configures the server's models. A personal key is never attached to a shared bot.

Today a provider key in Settings is for the whole workspace (`docs/self-hosting.md`, "Provider keys"). That stays the server-level model. User and group models are added beside it.

## Settings files

A settings file is uploaded onto a configured model or onto a bot.

- A model's file applies to every bot that uses that model, inside that model's home only.
- A bot's file applies to that bot alone. Where the two set the same field, the bot's value wins.
- The file contributes hooks, plugins, permission rules and environment entries, the same set `botSettingsFor` already keeps (`server/drivers/claude-bot-settings.ts`). Bypass mode stays off. An entry cannot replace a credential the model already carries.
- A hook is a command. Only a server admin uploads a file onto a server model. A group admin uploads onto a group model. A user uploads onto their own models and their own bots.

## Getting onto the server

Two ways, both bound to an email:

- An admin creates an invite link. The link names the address and the resources the person receives (templates they may apply, agents they may use, groups they join, and the role). The one-time code goes to that inbox. Opening the link signs that address in and applies the grant. The server page does not read the link or redeem the code. The person redeems it from their app.
- An admin creates the user directly, with the same kind of grant.

A group admin's invite adds someone to that group only. Access is raised later by editing the grant or the resource's home. A link that anyone can open and then reach a running bot is not this feature.

## Updates

The server updates the way the desktop fork already updates (`scripts/fork-update.mjs`, `docs/fork/README.md`).

1. Merge the newest official source into `fork/main`.
2. Keep `docs/fork/INVARIANTS.md`. A new host the fork has not reviewed stays blocked.
3. Conflict fixing is a setting: off, Claude Code, or another coding agent the admin names. The rules in the prompt stay the same. Today the updater always runs `claude` through `/bin/zsh` when the switch is on.
4. The checks pass before a build is offered. The last three builds stay for a rollback. A failed fix or a failed build does not restart the running server.
5. Connected apps hear two notices on the event stream. When conflict fixing starts, a notice says so and nothing restarts. When the fix and the build have both succeeded, a notice says the server will restart in five minutes. When that window ends, open connections close and the new build replaces the running one.

The desktop updater only installs a Mac app (`OpenMausBot+.app`, `launchd`, `/bin/zsh`). The server install step has to grow the same sequence for Ubuntu, macOS and Windows. Alpine is out of scope. On Ubuntu the server is the Node process this repo already builds. The container image is Debian and is not the only install path.

The fork settings API (`/api/fork`) currently answers 404 on a server for the whole tree, including routine models (`server/routes/fork.ts`). The updater's install step is server-side. Routine routes stay available, because the bots run on the server. The network guard on a server must block unknown hosts the way the desktop app does after its first week. Today a server only logs them, because only the desktop sets `blockFrom`.

The merge runs in a checkout of `fork/main`, not on the live server process. The build needs several gigabytes (`Dockerfile`).

## What already exists

- Email invites and roles: Settings → People (`docs/self-hosting.md`, "Inviting people"). Adding a member sets `sharedMembership` and turns **Make my home** off.
- Who sees a bot: everyone, admins, or a list of addresses (`server/bot-visibility.ts`). That is the audience to replace with a home, not a second system.
- Creating a bot requires the admin scope on a self-hosted server. A non-admin can create one only on a Team Cloud (`server/routes/bots-create.ts`).
- Templates are checked again on import, routines arrive paused, and the export strips keys and paths (`server/routes/share.ts`, `server/package-import.ts`, `server/share.ts`).
- The template library storage (`server/team-templates.ts`) turns on only when `createShareWiring` is given a team (`server/host/share.ts`). Passing a fake team also clears the publisher's name. The library turns on through its own hook. `config.team` stays unset, because that flag turns on the Team Cloud screens.

## Phases

Each phase ends with passing tests. Server behaviour is checked on an isolated fixture (`docs/verification/README.md`). New code lives in fork modules. Upstream files get a thin hook only.

### Phase 1: The scope rules

`server/fork-scopes.ts` decides who can see, use, edit, invite, publish and make private, which model a bot may use, which bots share a folder, and how a model's settings and a bot's settings combine.

**Done when** `server/fork-scopes.test.ts` passes. Nothing in the running server calls it yet.

### Phase 2: Homes on the running server

Persist groups, membership and each resource's home. A member's new agent is homed on that member. Bot lists, threads, files and the event stream answer from `canSee`. A group admin is not given the server admin scope.

### Phase 3: Invites and users

Email-bound invites and admin-created users carry a grant. Joining applies it. A group admin invites into that group only. Codes are hashed, single use, and use the pairing lockout.

### Phase 4: Templates and models

Templates and models can be homed on a user, a group or the server. Applying a template creates a private agent. Starting a turn refuses a model `modelAllowed` rejects.

### Phase 5: Folders

A bot can read and write only folders of its home. People who can use the bot can download that folder. Bots from other homes cannot read it.

### Phase 6: Settings files

Upload a settings file onto a model or a bot. The turn applies the model's file, then the bot's file, through the existing settings filter.

### Phase 7: Updates on the server

The desktop update sequence grows an install step for Ubuntu, macOS and Windows. Conflict fixing chooses the agent. The two notices and the five-minute restart run on the server. The network guard blocks. Routine routes stay. The Mac app updater stays the desktop install path.

## Invariants to add when the routes enforce them

These go in `docs/fork/INVARIANTS.md` once a phase is wired, each with a test.

- A person who is not a server admin never sees another user's home or another group's home.
- A group admin's session does not carry the server admin scope.
- A bot never runs on a model from another user or another group.
- A bot never reads a folder from another home.
- A settings file cannot turn bypass mode on or replace the model's credential.
- An invite code is hashed, single use, and bound to one email.
- A failed update does not restart the server.
