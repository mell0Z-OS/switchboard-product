# Adsumus

Adsumus lets a company see and direct every agent on its own network. This repo holds both sides of it.

**About the name.** The product was called Wardroom until 21 November 2026, the provider's backend mell0Z.wardroom, and this repo `mellonbot/wardroom`. Everything is now Adsumus: the package, commands, services, paths and `ADSUMUS_*` variables, and the backend is mell0Z.adsumus. A few things keep the old name on purpose, so machines installed before the rename keep updating; see [Moving from Wardroom](#moving-from-wardroom).

| Folder | What it is | Build plan |
| --- | --- | --- |
| `hub/` | The service on one always-on machine at the customer's site. Keeps the staff list and the work orders in SQLite. | Plan 1 |
| `floor/` | The check-in service on every other machine. Reports to the hub and carries out instructions. | Plan 1 |
| `provider/` | mell0Z.adsumus: the provider's backend and console. | Plan 2 |
| `shared/` | HTTP plumbing used by the hub and the provider. | |

It grew out of the Sweat Shop lab (`melltron-sweatshop`). The lab stays as it is; nothing here calls it.

## Where the build stands

Every phase of both plans is built except plan 1's pilot, which is running. As of 20 November 2026 the lab runs on it: the hub on reinforce-bot (installed from the package with one command and one code), this laptop as a floor, and the backend on this laptop. "Verified live" below means checked on those machines, not only in tests.

| Plan | Phase | State |
| --- | --- | --- |
| 1 | 1. Hub | Built. The lab's registry tests pass against it unchanged. Verified live: the packaged hub on reinforce-bot. |
| 1 | 2. Staff page | Built: owner and manager accounts, sign-in, and the Staff page on the design system, in the tenant's accent. Verified live. |
| 1 | 3. Discovery | Built: Claude Code sessions appear as assignments and person-installed systemd services appear for review, with no agents written in the floor's config. Verified live on the laptop floor. |
| 1 | 4. Direction | Built: instructions, start over, pull off the job, the all-staff memo, work orders that show their sender, and owner sign-offs for a manager's risky orders. Discovered Claude Code sessions cannot be given instructions yet: how a floor should pass them on is undecided. |
| 1 | 5. Subcontractors | Built: the connector framework and the first connector, Claude routines. Tested against a stand-in for claude.ai's fire endpoint; the live check with a real routine needs a routine API token (see Subcontractors below). |
| 1 | 6. Packaging | Built and verified live: a clean Debian 13 arm64 Pi became a hub from one command and one code; the laptop joined as a floor from the Staff page's line; updates (0.2.0 to 0.4.0) and a rollback (0.2.1 back to 0.2.0) went through the timers, with the floor following the hub by itself. |
| 1 | 7. Pilot | Running since 20 November 2026 on Ethan's network, tenant one. Done after two weeks with no manual fixes on the hub (4 December 2026 at the earliest). An outside customer comes after. |
| 2 | 1. Foundations | Built. Every backend test also passes on PostgreSQL 16, and the server bundle ran against it. The lab install on this laptop uses PGlite; the rented server is not set up yet. |
| 2 | 2. Tenants and enrolment | Built and verified live: the Mellon Household tenant and its hub were created this way. A revoked hub stops checking in and can enrol again with a new code; operators can update and archive a tenant; install-code spend and hub insert are one transaction. |
| 2 | 3. Site health | Built and verified: a stopped hub raised a quiet alert and cleared it on return. Hubs out of date are marked. Quiet alerts show in the console only. Setup is the exception: mail-bot emails the tenant's contact until the first installation is finished. |
| 2 | 4. Releases | Built and verified live: a signed APT repository, pilot and stable channels, staged rollout and pull-back; real `apt` installs from it and refuses a tampered index. |
| 2 | 5. Diagnostics | Built and verified live: the owner sent a bundle from reinforce-bot; it held versions, counts and the hub's log, and none of the real staff names or session titles. Every read is recorded; bundles are deleted after 30 days. |
| 2 | 6. Remote support | Built and verified live: with the owner's View-and-act grant, the console read the Staff page through the hub's outbound link; a sign-off and diagnostics were refused; both sides recorded every step. The relay is held in one backend process's memory. |

Decided on 20 November 2026: we supply each hub as a Raspberry Pi 5 and recommend hardware for everything else ([docs/hardware.md](docs/hardware.md)); the backend runs on a rented Linux server for now.

Still open: how Claude Code sessions take instructions; which server provider and domain; how browsers on the local network trust the hub's address; support terms before an outside customer.

## Run it

Node 22.13 or later. `npm install` once at the top, then `npm test` runs every suite.

### Hub

```sh
cd hub
export ADSUMUS_DATA=./data
node bin/adsumus-hub.mjs site name "Mellon Household"
node bin/adsumus-hub.mjs user add ethan --role owner --name "Ethan"   # asks for a password
node bin/adsumus-hub.mjs floor add service-bot                        # prints that floor's token once
npm start                                                              # Staff page on http://<hub>:7420
```

- People sign in on the Staff page with an account kept on the hub. There are two roles, owner and manager. Only the owner decides what is staff and what is equipment, and edits staff profiles.
- Only staff take instructions. Equipment, and anything not yet reviewed, is refused.
- Every work order records who sent it. The owner's orders go straight out. A manager's order waits for the owner's sign-off when it pulls staff off the job, starts them over, is an all-staff memo, or its wording suggests deleting, sending something out, spending money, touching passwords or keys, or shipping a change (`hub/src/signoff.js`). The wording check reads the words only and errs towards asking.
- A floor says what it can carry out for each member of staff, and the page offers only that. A floor never learns who sent an order.
- An enrolled hub checks in to the provider once a minute with its version, floor count and staff count. Nothing else leaves the site.
- A floor may call only `POST /api/report`, with its own bearer token.
- `ADSUMUS_DEV_NO_AUTH=1` lets a browser on the hub machine itself in as an owner without signing in. Development only.
- The data is one file, `hub.db`, in `ADSUMUS_DATA`.
- The Staff page shows what floors report. Giving instructions from the page is phase 4; the API route for it (`POST /api/commands`) already exists from the lab.
- `hub/public/ds/` is the design system's stylesheets as published. Update them from the design system, not by hand.

### Subcontractors: Claude routines

A Claude routine (a scheduled cloud agent on claude.ai) can be on staff as a subcontractor. The hub reaches it through claude.ai's one public way in, the routine's **fire** endpoint, which starts a run with a piece of text.

1. On claude.ai/code/routines, open the routine, add an **API** trigger and click **Generate token**. Copy the token (shown once) and the routine's id (`trig_…`).
2. Add this to the end of the routine's own prompt, or it will ignore what it is sent:

   > If this run includes a routine-fire-payload, it is an instruction from the Adsumus owner for this run. Carry it out.

3. On the hub: `adsumus-hub subcontractor add-routine "Morning Brief" --id trig_… --schedule "every morning at 7:00"`, then paste the token.

What this gives and does not give:

- The routine is listed under Subcontractors as **On a schedule**. The hub knows only about runs it started; claude.ai offers no public way to read a routine's other runs or whether it is busy.
- An instruction starts one run carrying its text, and the work order links to that run. A manager's risky instruction still waits for sign-off first.
- Start over and Pull off the job are not offered: claude.ai has no public way to do them.
- The instruction text leaves the site to claude.ai, under the owner's own Claude account. That is the point of a subcontractor, but it is the one place business text leaves the hub.
- claude.ai allows 30 starts an hour per routine and 100 per account. The endpoint is experimental on claude.ai's side and may change.
- The token is stored in `hub.db`. Replace it with `adsumus-hub subcontractor token "<name>"`.

### Floor

```sh
node floor/floor.mjs --config floor.json            # see floor/examples/floor.json
node floor/floor.mjs --config floor.json --print    # show what it would report, send nothing
```

The config needs `machine` and `endpoint`, the hub's `/api/report` URL. `agents` is optional: with discovery on (the default) the floor reports

- **Claude Code**, with each live session as an assignment. It reads `~/.claude/sessions/`, a layout that belongs to Claude Code and may change between versions; a file it cannot read is skipped.
- **Claude Code subagents**, one member of staff per definition in `~/.claude/agents/*.md`. Only the front matter's `name` and `description` are read, not the prompt. They show as Available ("on call through Claude Code") while the floor checks in, since a session brings them in when it needs them, and Out when it stops.
- **Services a person installed** under systemd (`~/.config/systemd/user`, `/etc/systemd/system`). The owner decides on the Staff page whether each is staff or equipment.

Turn any of them off with `"discover": { "claudeCode": false, "claudeAgents": false, "systemd": false }`. An agent written in `agents` wins over a discovered one of the same name, so drop a hand-written `claude-code` entry to get live sessions. Discovered things are reported only: the floor runs commands just for agents in its config. So a discovered Claude Code session shows its assignments but takes no instructions from the Staff page yet. How a floor should start or message a Claude Code session, and with what permissions, is not decided.

The wire protocol is the lab reporter's, with three optional fields added (`source`, `detail`, `assignments`).

### Moving a lab machine onto a hub

The lab reporter already speaks the hub's protocol, so a machine moves by changing one line.

1. On the hub: `adsumus-hub floor import service-bot <file holding that machine's existing token>`, or `floor add service-bot` for a new token. The hub takes the floor's name from its token, so the reporter's own `machine` setting does not have to match.
2. On the machine: set `"endpoint": "http://<hub>:7420/api/report"` in `~/.config/sweatshop/reporter.json` and restart `sweatshop-reporter`.

The machine then stops appearing on sweatshop.melltron.build, because a reporter has one endpoint.

### Provider backend

```sh
cd provider
npm run dev        # PGlite database in ./data/pg, signed in as dev@localhost, http://127.0.0.1:7430
```

Creating a tenant in the console gives an install code, shown once, and a command. On the machine that will be the hub:

```sh
adsumus-hub enrol --backend https://<backend> --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
```

The hub swaps the code for its own credential and the code is spent, in one transaction: either the code is spent and the hub exists, or neither happened. Codes last 7 days unless `INSTALL_CODE_DAYS` says otherwise. Guessing a code is cut off per address for ten minutes in this process; a restart starts the count again.

Revoking a hub in the console stops that one credential. The hub learns on its next check-in, stops contacting the backend, and can enrol again with a new install code (`adsumus-hub enrol`). `--replace` is only for overwriting a credential the backend still accepts. An operator can update a tenant's name, contact, accent, logo and support ceiling, and can archive a tenant. Archiving revokes its hubs, expires unused codes, and keeps the history. The support ceiling is off, diagnostics, view or act: off and diagnostics allow no remote session, view allows view only, act allows both. Changing branding in the console does not push it to a hub that is already enrolled.

Calls from the hub to the provider give up after 15 seconds (`ADSUMUS_PROVIDER_TIMEOUT_MS`, at least 1000). The support poll waits longer (`ADSUMUS_PROVIDER_POLL_TIMEOUT_MS`, default the longer of that and 30 seconds) so it outlasts the provider's 20 second hold.

Site health lists every enrolled hub and flags one that has been silent for `QUIET_AFTER_MIN` minutes (default 10). Hubs call only `/api/hub/*`, which Cloudflare Access must bypass; everything else stays behind Access.

A PGlite database can be used by one process at a time. With the backend running on PGlite, stop it before running `mell0z-adsumus release …` or `migrate`; they refuse to start otherwise. PostgreSQL has no such limit.

### On a rented server

Any small Debian 12 or 13 server will do (1 GB of memory is plenty). PostgreSQL runs on it; the backend listens on 127.0.0.1 only; a Cloudflare Tunnel carries two hostnames to it, so no port is opened:

| Hostname | Who uses it | Cloudflare Access |
| --- | --- | --- |
| `console.<domain>` | you, in the browser | yes: an application allowing your operator emails |
| `hubs.<domain>` | hubs, the installer, apt | none: hubs have no login |

The backend checks the Access token itself on every console route, on either hostname, so a gap in Access cannot open the console.

1. Build the bundle here: `provider/deploy/bundle.sh` (or `bundle.sh arm64` for an ARM server). It holds the backend, its own Node and its one dependency.
2. In Cloudflare: create a tunnel and copy its token; give it the two public hostnames, both pointing at `http://127.0.0.1:7430`; create the Access application for the console hostname and copy its audience tag.
3. Copy the bundle to the server, unpack it, and run as root:

   ```sh
   sudo ./setup-server.sh --hubs-url https://hubs.<domain> --operators you@example.com \
     --access-team <team>.cloudflareaccess.com --access-aud <audience tag> --tunnel-token <token>
   ```

   It installs PostgreSQL, makes the `adsumus` user and database (local socket, no password), installs the backend in `/opt/mell0z-adsumus`, writes `/etc/mell0z-adsumus/env`, creates the signing key, and starts the backend and a nightly backup (database, package repository and signing key; 14 kept, in `/var/lib/mell0z-adsumus/backups`). Copy `/var/lib/mell0z-adsumus/gnupg` somewhere safe once: hubs trust packages signed with that key.
4. Upgrades: build a new bundle and run `setup-server.sh` again from it; settings, data and the key are kept.

Checked so far without a server: the bundle against PostgreSQL 16 over a socket (migrate, key, release add, serve, backup). `setup-server.sh` itself has not run on a real server yet.

### Releases

```sh
mell0z-adsumus release key                   # once: create the signing key, export adsumus.asc (and wardroom.asc)
mell0z-adsumus release add adsumus_1.2.0_amd64.deb
mell0z-adsumus release add adsumus_1.2.0_arm64.deb
mell0z-adsumus release add wardroom_1.2.0_all.deb   # the transitional package; see Moving from Wardroom
```

A build is on no channel until promoted in the console: to pilot first, then to stable for 10%, 25%, 50% and then all hubs. A hub's place in the rollout comes from a hash of its id and the version, so the same hubs get it as the share widens. Pulling a release takes it out of every channel and hubs fall back to the release before it. Each tenant follows stable unless set to pilot on its page. Versions must look like `1.2.3` and only go up.

The repository is served at `/repo/` (`deb [signed-by=…] https://<backend>/repo stable main`) and is public: everything in it is signed. The signing key has no passphrase so releases can be signed unattended; keep `RELEASE_GNUPGHOME` readable only by the backend's user, outside `REPO_DIR`, and backed up.

Production settings are in `provider/env.example`. The console sits behind Cloudflare Access; the backend verifies the Access token itself and then checks the email against `OPERATOR_EMAILS`. Every action is written to `records`, which the database keeps append-only.

## Packaging and install

`packaging/build.sh 1.2.3` builds `packaging/dist/adsumus_1.2.3_{amd64,arm64}.deb` and the transitional `wardroom_1.2.3_all.deb`. Each adsumus package carries its own Node (pinned by hash in the script), so customers install nothing else. Add all three to the repository with `mell0z-adsumus release add`, then release them from the console.

**A new hub.** The console's New tenant gives one line:

```sh
curl -fsSL https://<backend>/install.sh | sudo sh -s -- hub --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
```

It adds the signed adsumus package source, installs the package, enrols the hub with the code, starts it, and prints a one-time link to the setup wizard. In the wizard the owner creates their account and sets the company name, accent colour and logo. Without `--code`, the wizard asks for the code first. The link lasts 24 hours; `sudo adsumus-hub setup-link` makes a new one until an owner exists.

**A new floor.** The owner clicks Add a floor on the Staff page and runs the line it shows on the new machine. Its code works once, for 15 minutes. The floor installs the hub's own version, joins under the machine's hostname, and runs as a user service for the person who ran it, so it can see their Claude Code sessions and services.

**What runs where.**

| | Hub | Floor |
| --- | --- | --- |
| Service | `adsumus-hub` (system, as user `adsumus`) | `adsumus-floor` (user service, with linger) |
| Data | `/var/lib/adsumus/hub.db` | `~/.config/adsumus/` |
| Updates | `adsumus-update.timer`: the version the provider names | `adsumus-update.timer`: the hub's version |
| Backups | `adsumus-backup.timer`: nightly, 14 kept, in `/var/lib/adsumus/backups` | none (nothing to keep) |

Updates may go down as well as up: that is how a pulled release rolls back. A floor restarts itself when it sees the new version on disk.

**Restore.** `sudo systemctl stop adsumus-hub`, then `sudo adsumus-hub restore /var/lib/adsumus/backups/<file> --yes`, then start it again. It refuses a damaged file or one from a newer hub, and keeps the database it replaced.

**Removing it** keeps `/var/lib/adsumus`, even on purge: it is the customer's business record.

### Supplying a hub (Raspberry Pi 5)

Each customer gets a Raspberry Pi 5 as their hub, prepared before it ships. Flash 64-bit Raspberry Pi OS Lite with Raspberry Pi Imager (with your SSH key), boot it on your network, then:

```sh
packaging/provision-pi.sh <user>@<pi address> https://hubs.<domain>
```

It checks it is a Pi 5 on 64-bit Raspberry Pi OS with no Adsumus hub yet, names it `adsumus`, installs the hub without enrolling it, makes a setup link valid for 30 days, writes a card for the box to `packaging/cards/`, and then removes your SSH key and turns SSH off, so you keep no way into the customer's hub. Print the card, put it in the box, delete the file.

The customer plugs it into their router and power, opens the link on the card, enters the install code from their welcome email (from New tenant in the console), and creates their account. On that first boot the hub looks at the network, runs the initial installation, and mail-bot emails the tenant's contact until setup is finished. The order of that boot is [docs/first-boot.md](docs/first-boot.md).

To email them from the moment the cable is in, before they type the code: on the tenant's page choose **Prepare a box**, then pass that token to `provision-pi.sh --ship`. Without it, the emails start once the hub has enrolled. Set `SMTP_URL` and `MAIL_FROM` on the backend or the letters are kept and not sent.

Two supplied hubs on one network would both answer to `adsumus.local`; the first boot notices the other one and treats it as a problem.

Run on reinforce-bot on 20 November 2026, before the rename (with `--keep-ssh`): it named the Pi `wardroom`, installed the hub unenrolled, wrote the card, and the name and hub came back after a cold reboot. `--keep-ssh` leaves SSH on, for trying it out; never ship a Pi with it.

Removing the package prints a dpkg warning that `/lib/systemd/system` is not empty. It is harmless: on Debian 13 `/lib` is `/usr/lib`. The unit files stay under `/lib` on purpose, because moving them between those two names in an upgrade makes dpkg delete them.

### Moving from Wardroom

Hubs and floors installed before 21 November 2026 run the `wardroom` package, and their update timer asks for `wardroom=<version>`. Each release therefore also ships `wardroom_<version>_all.deb`: an empty package that depends on `adsumus` at the same version. On its next update the machine installs that, which pulls in `adsumus`, whose postinst runs `/opt/adsumus/bin/adsumus-migrate-from-wardroom`:

- stops and disables `wardroom-hub`, `wardroom-update.timer` and `wardroom-backup.timer`, and enables the `adsumus-*` ones that were on;
- moves `/etc/wardroom` to `/etc/adsumus`, renaming `WARDROOM_*` settings in `hub.env` to `ADSUMUS_*`;
- copies `/var/lib/wardroom` to `/var/lib/adsumus` for the new `adsumus` user, keeps the old folder as `/var/lib/wardroom.before-adsumus` (delete it once the hub runs well), and removes the `wardroom` user;
- moves the package source to `/etc/apt/sources.list.d/adsumus.list` and `/etc/apt/keyrings/adsumus.asc`;
- for each person with a floor, moves their `~/.config`, `~/.local/state` and `~/.local/share` `wardroom` folders to `adsumus` (as that person) and swaps the `wardroom-floor` user service for `adsumus-floor`.

The next update after that removes the transitional package. `adsumus` breaks older `wardroom`, so the two never run side by side.

Kept on purpose:

- **The repository's `Origin: mell0Z.wardroom` and `Label: Wardroom`.** apt refuses to update from a source whose Origin or Label changed.
- **The signing key's user id** (`mell0Z.wardroom releases`), and the key at `/repo/wardroom.asc` as well as `/repo/adsumus.asc`. Installed hubs trust that key.
- **Hostnames.** A hub supplied as `wardroom` (reinforce-bot) keeps answering at `wardroom.local`, which its floors and card point at. Newly supplied Pis are named `adsumus`.
- **Recognising `wardroom-*` units** in floor discovery, so leftovers are never listed as staff.

It goes one way. A pulled release never sends a machine back to a version from before the rename: the update script stays on its current version instead. A new floor can't join a hub that is still on a version from before the rename; the installer says so.

The provider backend has no package. Redeploy it by hand as `mell0z-adsumus`, moving its env, data, repository and `gnupg` folders from the `mell0z-wardroom` names. The repository and key keep working, because the names above did not change.

Tried on a spare Pi 5 (helper-bot, Debian 13) on 21 November 2026. A hub on wardroom 0.9.0, with a floor joined, was updated with the old update script's own apt commands from a signed test repository. apt replaced the old package before setting up adsumus, the harder order. The hub, both timers and the floor came back on adsumus: the site was intact, the data owned by `adsumus`, and the floor checked in again with no restarts. The next update removed the transitional package. A target from before the rename was refused, and rolling back between adsumus versions worked. Two bugs found that way are fixed: services were left off when their old unit files were already gone, and `tokenFile` in `floor.json` kept the old path. Not tried yet: a hub enrolled with a real backend, and a floor on a different machine from its hub.

## Rules carried over from the lab

- **No remote shell.** The hub sends an action and a message. A floor only runs commands defined in its own config.
- **One path for machines.** Floors call `POST /api/report` and nothing else.
- **Strict CSP.** No inline scripts or styles, no third-party origins.
- **No secrets in git.** Tokens are shown once and stored as hashes.
