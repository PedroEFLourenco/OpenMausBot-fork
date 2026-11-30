# Plan: Your own server, with a template library

## Goal

1. Your bots run on a server you control, so your computer can be off.
2. The server keeps a library of bot and department templates.
3. People you invite can see that library and add a template to their own MausBot. They do not see your bots, chats or
   files.

## What exists today

**The server.** `openmausbot serve` runs a complete MausBot on a VPS or a home machine
([self-hosting.md](../self-hosting.md)). Bots, rooms, routines, connected apps and the bots' browser all run on it.
**Make <server> my home** moves this computer's bots there, but only while the server is yours alone
(`server/own-home.ts:20-31`). One admin, no `signIn.members`, no Team Cloud.

**Templates.** **Share** builds a template folder (`bot.md` or `team.md`, skills, pictures). The export removes keys,
paths, emails, phone numbers and names (`server/share.ts:422`). **Import…** adds a folder from a GitHub link, a local
folder, a `{files}` body or a library slug (`server/routes/share.ts:67-86`). The target always checks the folder again
(`shared/share-folder.ts`).

**The library.** `server/team-templates.ts` keeps templates in `team-files/templates/<slug>/`, with an index in
`share/team-library.json`. Replacing or removing a template keeps the old one as `<slug>.previous/`.

## What is missing

| Gap | Where |
|---|---|
| The library exists only on a Team Cloud. This fork removed the hosted Cloud, so the library is never on. | `server/host/share.ts:71`, `server/index.ts:12153` |
| Every `/api/share/*` route needs the admin scope, so members cannot read the library. | `server/request-auth.ts:539-546` |
| No route returns a library template's files. Only the importer on that same server reads them. | `server/team-templates.ts:96`, `server/routes/share.ts:104` |
| No access is narrow enough for "browse templates only". A member sees every bot whose visibility is "everyone". A non-empty members list also turns off **Make my home**. | `server/bot-visibility.ts:73-81`, `server/index.ts:853-855` |
| A page reaches only its own server. The Import dialog cannot list another server's library or write to another place. | `src/lib/relay-server.ts:56-60`, `electron/preload.cjs:96` |
| The standard Docker setup runs upstream's image, not this fork. `docker compose pull` and `deploy/update.sh` pin `ghcr.io/milind-soni/openmausbot`. | `deploy/docker-compose.yml:24`, `deploy/update.sh:40-41` |
| The fork's updater builds only the Mac app. The fork's routes (network guard, updates) answer only on the desktop. | `scripts/fork-update.mjs`, `server/routes/fork.ts:68` |

## Decisions

**D1. The server runs this fork's build.** Upstream's image has Full access, the hosted Cloud calls and no network
guard. Build the image from `fork/main` and never pull upstream's image on the server.

**D2. The library is on every self-hosted server of this fork.** A new switch, `features.templateLibrary`, is on by
default. The library takes the server's name ("From hetzner-1's templates"). It is never on in the desktop app, a
Cloud home or a hosted workspace.

**D3. A new access: library reader.** A reader's sign-in reaches the library's read routes and nothing else. This copies
the bot-link pattern (`server/routes/bot-link.ts:46-49`): a session with `userId` `library:<inviteId>`, the `client`
scope, and a refusal function in the `restricted` hook. A reader is not a member, so the server stays yours alone and
**Make my home** still works.

**D4. Who reads, who writes.** Admins add, replace and remove templates (as today). Admins, members and readers list
templates and read their files.

**D5. Cross-place work runs in Electron main.** Main already does this for **Make my home** and the two-places
bridge (`electron/own-home-main.mjs`, `electron/two-places-main.mjs`). Main reads the library list and files and gives
them to This computer's page. The page previews and adds them on its own server with the existing `{files}` import. No
server calls another server, so the server's network guard needs no new host.

**D6. Two kinds of library source in the desktop app.**
- A server you already connected to. Main uses that place's session cookie.
- A library you were invited to. Main exchanges the invite for a reader token and keeps the token. A page never sees
  it. This source never appears on the rail.

**D7. Keep upstream's code.** New code goes in fork modules. Upstream files get one-line hooks only. Upstream's Team
Cloud library keeps working as it is.

## Phases

Each phase ends with passing tests, updated docs and a check on an isolated fixture
([verification](../verification/README.md)).

### Phase 0: Run the fork on the server

1. Add `deploy/fork/docker-compose.fork.yml`. It sets `image: openmausbot-fork:<git sha>` and `pull_policy: never`, so
   Compose never pulls upstream.
2. Add `scripts/fork/server-image.sh`.
   - It builds the image from a clean `fork/main` checkout, after the fork's checks pass.
   - It builds for the server's CPU (`docker buildx build --platform linux/amd64`).
   - It ships the image with `docker save | ssh <host> docker load`, then restarts with the override.
   - It keeps the last 3 images on the server for a rollback.
3. Make `deploy/update.sh` refuse to run on a fork install. It must say: "This server runs the fork. Update it with
   scripts/fork/server-image.sh."
4. Let server admins see the network guard. Split the `desktop` gate in `server/routes/fork.ts`. The updater stays
   desktop-only. The guard's log, mode and approved hosts open to the server's admin. Today the guard on a server only
   logs, because only the desktop app sets `blockFrom` (`electron/fork-build.mjs:108-109`, `electron/main.mjs:2824`).
5. Document it in `docs/fork/README.md` under "Run the fork on a server".

**Done when** a VPS runs the fork's image, a desktop pairs with it, **Make my home** moves the bots, and the server
refuses to start a Full access turn.

### Phase 1: The library on a self-hosted server

1. Add `server/fork-library.ts`. It exports `templateLibrary(cfg, place)`, which gives `{ name }` when D2 holds, else
   null.
2. In `server/index.ts`, pass `team: CLOUD_TEAM ?? templateLibrary(...)` to `createShareWiring`. This is a one-line
   hook. `personOf` stays null off a Team Cloud.
3. Add `features.templateLibrary` to `featureConfigSchema` and `AppConfig.features` (`server/config.ts:200-229, 470`),
   with a reader `templateLibraryEnabled`. Document it in `docs/feature-flags.md`.
4. Send `templateLibrary: { name }` in the config status. Do not set `config.team`, because `config.team` turns on the
   Team Cloud screens.
5. Make `useTeamTemplatesOwner` (`src/components/TemplateCard.tsx:234`) read `config.team?.name ??
   config.templateLibrary?.name`. **Add to {name}'s templates** and **From {name}'s templates** then show for the
   server's admins.

**Done when** an admin on the server adds a bot to the library, sees it under Import, adds it again from there, and
removes it.

### Phase 2: Library readers and read routes

1. Add `server/routes/fork-library.ts`, with these routes:

   | Route | Who | Answer |
   |---|---|---|
   | `GET /api/library` | admin, member, reader | `{ name, environmentId, templates: [{ slug, name, scope, tagline, addedAt, version, faces }] }` |
   | `GET /api/library/<slug>/files` | admin, member, reader | `{ slug, files }`, pictures as `data:` URLs (`textFiles` in `server/routes/fork.ts:40`) |
   | `POST /api/library/invites` | admin | `{ code, link, expiresAt }`. The link is `https://<server>/library#invite=<code>`. |
   | `GET /api/library/readers` | admin | each reader's label, when they joined, when they last read |
   | `DELETE /api/library/readers/<id>` | admin | ends that reader's session |
   | `POST /api/library/join` | anyone with a code | `{ token, environmentId, name }` |

2. Keep invites in `share/library-invites.json` (mode 600).
   - Store each code as a SHA-256 hash, as pairing codes are (`server/sessions.ts:160`).
   - A code works once, for 24 hours.
   - The join route uses the pairing lockout: 5 failures per 5 minutes per source (`server/sessions.ts:45-56`).
3. `join` issues `sessions.issue({ label, scopes: ["client"], userId: "library:<inviteId>" })` (`server/sessions.ts:554`).
4. Add `libraryReaderRefusal` to the `restricted` hook (`server/index.ts:12517`). A `library:` session may reach only
   `GET /api/library` and `GET /api/library/<slug>/files`.
5. Add both GET routes to `CLIENT_ALLOW` (`server/request-auth.ts`), so members read them too.
6. Register `POST /api/library/join` before the auth gate, next to `/api/auth/pair` (`server/index.ts:12446`).
7. Add the CLI verbs `openmausbot library invite [--label]`, `library readers` and `library remove <id>`.
8. Add **Template library** to Settings → People for admins, with invites and readers. Follow DESIGN.md §9 and §11.

**Done when** the tests prove three things:
- A reader's token gets 403 on every other route: bots, threads, files, attachments, the event stream, `/api/share/*`
  and settings.
- `own: true` and **Make my home** survive any number of readers.
- A used, expired or wrong code fails, and the lockout starts.

### Phase 3: Add a template from another library to This computer

1. Add `electron/template-libraries-main.mjs`.
   - It keeps sources in `~/.openmausbot/template-libraries.json` (mode 600). The guard reads this folder
     (`desktopDataDir()`, `electron/main.mjs:332`). The name must not start with `fork`, so the guard allows these
     hosts (`hostsInDataFiles`, `electron/fork-egress-policy.mjs:70-74`).
   - It encrypts each token with Electron `safeStorage`.
   - It checks a source's `environmentId` against `/.well-known/openmausbot/environment` on every call, and refuses a
     mismatch.
   - Saved servers come from `environments.json` (`handSaved`, `electron/own-home-main.mjs`). Requests use
     `serverRequests` with the place's cookie.
2. Add a bridge, `templateLibraries`, on This computer's page only. Keep it out of `REMOTE_SAFE`
   (`electron/preload.cjs:96`). Main checks the sender again.
   - `list()` gives `[{ sourceId, name, kind, templates }]`, without addresses or tokens.
   - `files(sourceId, slug)`
   - `join(link)`
   - `remove(sourceId)`
3. In `src/components/ImportDialog.tsx`, add one section per source: **From {name}'s templates**.
   - Opening a template calls `files`, then the existing `POST /api/share/import?preview=1` with `{ files }`.
   - **Add** posts the same `{ files }` (`src/lib/template-share.ts:53-65`).
   - **Add a library…** takes an invite link.
   - Follow DESIGN.md §11 and §12 for empty, loading and error states.
4. The Import entry is hidden while `remoteClient` is active (`src/components/Sidebar.tsx:1183`). The new section
   follows the same rule.

**Done when**, on two isolated fixtures (the library server and This computer), an invited reader adds a template on
This computer. The bot works there, its routines arrive paused, and its skills arrive switched off.

### Phase 4: Other targets and publishing from the desktop

1. **Add to another place of yours.** In the preview step, a `Select` offers **This computer** and each saved server
   where you are an admin. For a server, main posts `{ files }` to that server's `/api/share/import`, with preview first.
2. **Publish from This computer to your server's library.** Your bots may stay on This computer. **Add to {server}'s
   templates** then sends the template's files through main to a new admin route, `POST /api/library` `{ files }`.
   The server reads the folder through `readShareFolder` before it saves it.

### Phase 5: Versions and updates (optional)

1. Each library entry gets `version` (it goes up on each replace) and the `sha256` of its folder.
2. The target records which bots and groups came from which `environmentId`, `slug` and `version`, in
   `fork-library-installs.json`.
3. The Import section shows **Update available**. An update reuses the org library's rule: a part changes only when the
   publisher changed it and you did not (`docs/org-library.md`, "Updates"). It never raises approval, switches a
   routine on or adds a connection.

## Security invariants

Add these to `docs/fork/INVARIANTS.md` as §9 "The template library stays reader-safe". Put each one in a test.

- A reader's session reaches the library's two read routes and nothing else, whatever scope it carries.
- A reader is never a member. Readers never change `sharedMembership`, `oneOwner` or `own`.
- An invite code is hashed at rest, single use and short-lived. The join route has a lockout.
- A reader token stays in Electron main. No page, log or URL query holds it.
- A target reads every template as untrusted, through `readShareFolder` and the package importer. Imported skills
  arrive switched off and routines arrive paused.
- No server fetches from another server for this feature.
- A template never carries keys, chats, memory, models, approval levels or folders. This is the export's rule today
  ([team-sharing.md](../team-sharing.md)).

## Upstream files this touches

Every edit is a one-line hook or a small addition, so merges stay cheap.

| File | Change |
|---|---|
| `server/index.ts` | library wiring, `restricted` hook, join route before the gate, route registration |
| `server/request-auth.ts` | two `CLIENT_ALLOW` entries |
| `server/config.ts` | `features.templateLibrary` |
| `src/components/TemplateCard.tsx` | `useTeamTemplatesOwner` reads `templateLibrary` |
| `src/components/ImportDialog.tsx` | the new sections |
| `electron/preload.cjs`, `electron/main.mjs` | the bridge and its IPC handlers |
| `deploy/update.sh` | refuse on a fork install |

Fork-owned files: `server/fork-library.ts`, `server/routes/fork-library.ts`, `electron/template-libraries-main.mjs`,
`src/fork/TemplateLibrarySources.tsx`, `deploy/fork/`, `scripts/fork/server-image.sh`.

## Open questions

1. **Where to build the server image.** Recommendation: on the Mac, after the fork's checks, then ship it over SSH.
   The UI build needs about 6 GB of memory (`Dockerfile:70`), which a small VPS may not have.
2. **Can a reader see who added a template?** Recommendation: no. Show the name and date only.
3. **Should a reader's access end on its own?** Recommendation: it renews on use and ends after 90 days without use.
