# Wardroom

Wardroom lets a company see and direct every agent on its own network. This repo holds both sides of it.

| Folder | What it is | Build plan |
| --- | --- | --- |
| `hub/` | The service on one always-on machine at the customer's site. Keeps the staff list and the work orders in SQLite. | Plan 1 |
| `floor/` | The check-in service on every other machine. Reports to the hub and carries out instructions. | Plan 1 |
| `provider/` | mell0Z.wardroom: the provider's backend and console. | Plan 2 |
| `shared/` | HTTP plumbing used by the hub and the provider. | |

It grew out of the Sweat Shop lab (`melltron-sweatshop`). The lab stays as it is; nothing here calls it.

## Where the build stands

| Plan | Phase | State |
| --- | --- | --- |
| 1 | 1. Hub | Built. The lab's tests pass against the hub. Pointing the mellonbot floor at a hub on the network is the one step left (below). |
| 1 | 2. Staff page | Built: owner and manager accounts, sign-in, and the Staff page on the Wardroom design system. Seeing the three real floors on it waits on the step above. |
| 1 | 3. Discovery | Built: Claude Code sessions appear as assignments and person-installed systemd services appear for review, with no agents written in the floor's config. The owner gives staff a name, title and department and files everything else as equipment. Seeing HQ's and the laptop's sessions on a real hub waits on running the floor service there. |
| 1 | 4. Direction | Built: instructions, start over, pull off the job and the all-staff memo from the Staff page; every work order shows who sent it; a manager's risky order waits for the owner's sign-off. Discovered Claude Code sessions still cannot be given instructions (see below). |
| 1 | 5. Subcontractors | Built: the connector framework and the first connector, Claude routines. A routine appears under Subcontractors and takes instructions, each of which starts one run. Tested against a stand-in for claude.ai's fire endpoint; not yet against a real routine. |
| 1 | 6. Packaging | Built: the `wardroom` package for amd64 and arm64 with its own Node, the one-line installer the backend serves, the browser setup wizard, adding a floor from the Staff page, updates and nightly backups on timers, and restore. Run from the unpacked package on this laptop; **not yet installed on a clean machine**, which is the phase's real test. |
| 1 | 7. Pilot | Not started. |
| 2 | 1. Foundations | Built and tested on PGlite. Not yet run on PostgreSQL or on a rented server. |
| 2 | 2. Tenants and enrolment | Built: new-tenant form, one-time install codes, the code-for-credential exchange, revoke, and `wardroom-hub enrol` on the hub. The one-command install waits on packaging (plan 1 phase 6) and the repository (plan 2 phase 4); until then the install command is the enrol step alone. |
| 2 | 3. Site health | Built: hubs check in once a minute with their version and two counts, the console flags a hub that goes quiet (10 minutes by default) and clears the flag when it returns. Alerts show in the console only; nothing is emailed or pushed. Flagging out-of-date hubs waits on releases. |
| 2 | 4. Releases | Built: a signed APT repository with pilot and stable channels, staged rollout of stable by percentage, and pulling a release back. Real `apt` installs from it and refuses a tampered index. Hubs are told which version to run on each check-in; installing it is plan 1 phase 6. Runs against a local folder until the backend has a home. |
| 2 | 6. Remote support | Built: the owner grants View or View and act for 30 minutes, 1 hour or 4 hours; the hub then fetches support requests over its own outbound link and carries them out as "Provider support", with a manager's standing. Both sides check every request against the grant; sign-offs, accounts, floors, diagnostics and setup are never reachable. Both sides keep a record. One backend process holds the relay in memory. |
| 2 | 5. Diagnostics | Built: the hub keeps its own log; the owner can send a diagnostics bundle (versions, counts, floor check-in times, the hub's log; never staff names, assignments, instructions or work logs) after seeing exactly what it holds. Operators read bundles on the tenant's page; every read is recorded and bundles are deleted after 30 days. Nothing lets the provider ask a hub for one. |

## Run it

Node 22.13 or later. `npm install` once at the top, then `npm test` runs every suite.

### Hub

```sh
cd hub
export WARDROOM_DATA=./data
node bin/wardroom-hub.mjs site name "Mellon Household"
node bin/wardroom-hub.mjs user add ethan --role owner --name "Ethan"   # asks for a password
node bin/wardroom-hub.mjs floor add mellonbot                          # prints that floor's token once
npm start                                                              # Staff page on http://<hub>:7420
```

- People sign in on the Staff page with an account kept on the hub. There are two roles, owner and manager. Only the owner decides what is staff and what is equipment, and edits staff profiles.
- Only staff take instructions. Equipment, and anything not yet reviewed, is refused.
- Every work order records who sent it. The owner's orders go straight out. A manager's order waits for the owner's sign-off when it pulls staff off the job, starts them over, is an all-staff memo, or its wording suggests deleting, sending something out, spending money, touching passwords or keys, or shipping a change (`hub/src/signoff.js`). The wording check reads the words only and errs towards asking.
- A floor says what it can carry out for each member of staff, and the page offers only that. A floor never learns who sent an order.
- An enrolled hub checks in to the provider once a minute with its version, floor count and staff count. Nothing else leaves the site.
- A floor may call only `POST /api/report`, with its own bearer token.
- `WARDROOM_DEV_NO_AUTH=1` lets a browser on the hub machine itself in as an owner without signing in. Development only.
- The data is one file, `hub.db`, in `WARDROOM_DATA`.
- The Staff page shows what floors report. Giving instructions from the page is phase 4; the API route for it (`POST /api/commands`) already exists from the lab.
- `hub/public/ds/` is the Wardroom design system's stylesheets as published. Update them from the design system, not by hand.

### Subcontractors: Claude routines

A Claude routine (a scheduled cloud agent on claude.ai) can be on staff as a subcontractor. The hub reaches it through claude.ai's one public way in, the routine's **fire** endpoint, which starts a run with a piece of text.

1. On claude.ai/code/routines, open the routine, add an **API** trigger and click **Generate token**. Copy the token (shown once) and the routine's id (`trig_…`).
2. Add this to the end of the routine's own prompt, or it will ignore what it is sent:

   > If this run includes a routine-fire-payload, it is an instruction from the Wardroom owner for this run. Carry it out.

3. On the hub: `wardroom-hub subcontractor add-routine "Morning Brief" --id trig_… --schedule "every morning at 7:00"`, then paste the token.

What this gives and does not give:

- The routine is listed under Subcontractors as **On a schedule**. The hub knows only about runs it started; claude.ai offers no public way to read a routine's other runs or whether it is busy.
- An instruction starts one run carrying its text, and the work order links to that run. A manager's risky instruction still waits for sign-off first.
- Start over and Pull off the job are not offered: claude.ai has no public way to do them.
- The instruction text leaves the site to claude.ai, under the owner's own Claude account. That is the point of a subcontractor, but it is the one place business text leaves the hub.
- claude.ai allows 30 starts an hour per routine and 100 per account. The endpoint is experimental on claude.ai's side and may change.
- The token is stored in `hub.db`. Replace it with `wardroom-hub subcontractor token "<name>"`.

### Floor

```sh
node floor/floor.mjs --config floor.json            # see floor/examples/floor.json
node floor/floor.mjs --config floor.json --print    # show what it would report, send nothing
```

The config needs `machine` and `endpoint`, the hub's `/api/report` URL. `agents` is optional: with discovery on (the default) the floor reports

- **Claude Code**, with each live session as an assignment. It reads `~/.claude/sessions/`, a layout that belongs to Claude Code and may change between versions; a file it cannot read is skipped.
- **Services a person installed** under systemd (`~/.config/systemd/user`, `/etc/systemd/system`). The owner decides on the Staff page whether each is staff or equipment.

Turn either off with `"discover": { "claudeCode": false, "systemd": false }`. An agent written in `agents` wins over a discovered one of the same name, so drop a hand-written `claude-code` entry to get live sessions. Discovered things are reported only: the floor runs commands just for agents in its config. So a discovered Claude Code session shows its assignments but takes no instructions from the Staff page yet. How a floor should start or message a Claude Code session, and with what permissions, is not decided.

The wire protocol is the lab reporter's, with three optional fields added (`source`, `detail`, `assignments`).

### Moving a lab machine onto a hub

The lab reporter already speaks the hub's protocol, so a machine moves by changing one line.

1. On the hub: `wardroom-hub floor import mellonbot <file holding that machine's existing token>`, or `floor add mellonbot` for a new token.
2. On the machine: set `"endpoint": "http://<hub>:7420/api/report"` in `~/.config/sweatshop/reporter.json` and restart `sweatshop-reporter`.

The machine then stops appearing on sweatshop.melltron.build, because a reporter has one endpoint.

### Provider backend

```sh
cd provider
npm run dev        # PGlite database in ./data/pg, signed in as dev@localhost, http://127.0.0.1:7430
```

Creating a tenant in the console gives an install code, shown once, and a command. On the machine that will be the hub:

```sh
wardroom-hub enrol --backend https://<backend> --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
```

The hub swaps the code for its own credential and the code is spent. Codes last 7 days unless `INSTALL_CODE_DAYS` says otherwise. Revoking a hub in the console stops that one credential. Site health lists every enrolled hub and flags one that has been silent for `QUIET_AFTER_MIN` minutes (default 10). Hubs call only `/api/hub/*`, which Cloudflare Access must bypass; everything else stays behind Access.

A PGlite database can be used by one process at a time. With the backend running on PGlite, stop it before running `mell0z-wardroom release …` or `migrate`; they refuse to start otherwise. PostgreSQL has no such limit.

### Releases

```sh
mell0z-wardroom release key                   # once: create the signing key, export wardroom.asc
mell0z-wardroom release add wardroom_1.2.0_all.deb
```

A build is on no channel until promoted in the console: to pilot first, then to stable for 10%, 25%, 50% and then all hubs. A hub's place in the rollout comes from a hash of its id and the version, so the same hubs get it as the share widens. Pulling a release takes it out of every channel and hubs fall back to the release before it. Each tenant follows stable unless set to pilot on its page. Versions must look like `1.2.3` and only go up.

The repository is served at `/repo/` (`deb [signed-by=…] https://<backend>/repo stable main`) and is public: everything in it is signed. The signing key has no passphrase so releases can be signed unattended; keep `RELEASE_GNUPGHOME` readable only by the backend's user, outside `REPO_DIR`, and backed up.

Production settings are in `provider/env.example`. The console sits behind Cloudflare Access; the backend verifies the Access token itself and then checks the email against `OPERATOR_EMAILS`. Every action is written to `records`, which the database keeps append-only.

## Packaging and install

`packaging/build.sh 1.2.3` builds `packaging/dist/wardroom_1.2.3_{amd64,arm64}.deb`. Each carries its own Node (pinned by hash in the script), so customers install nothing else. Add them to the repository with `mell0z-wardroom release add`, then release them from the console.

**A new hub.** The console's New tenant gives one line:

```sh
curl -fsSL https://<backend>/install.sh | sudo sh -s -- hub --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
```

It adds the signed wardroom package source, installs the package, enrols the hub with the code, starts it, and prints a one-time link to the setup wizard. In the wizard the owner creates their account and sets the company name, accent colour and logo. Without `--code`, the wizard asks for the code first. The link lasts 24 hours; `sudo wardroom-hub setup-link` makes a new one until an owner exists.

**A new floor.** The owner clicks Add a floor on the Staff page and runs the line it shows on the new machine. Its code works once, for 15 minutes. The floor installs the hub's own version, joins under the machine's hostname, and runs as a user service for the person who ran it, so it can see their Claude Code sessions and services.

**What runs where.**

| | Hub | Floor |
| --- | --- | --- |
| Service | `wardroom-hub` (system, as user `wardroom`) | `wardroom-floor` (user service, with linger) |
| Data | `/var/lib/wardroom/hub.db` | `~/.config/wardroom/` |
| Updates | `wardroom-update.timer`: the version the provider names | `wardroom-update.timer`: the hub's version |
| Backups | `wardroom-backup.timer`: nightly, 14 kept, in `/var/lib/wardroom/backups` | none (nothing to keep) |

Updates may go down as well as up: that is how a pulled release rolls back. A floor restarts itself when it sees the new version on disk.

**Restore.** `sudo systemctl stop wardroom-hub`, then `sudo wardroom-hub restore /var/lib/wardroom/backups/<file> --yes`, then start it again. It refuses a damaged file or one from a newer hub, and keeps the database it replaced.

**Removing it** keeps `/var/lib/wardroom`, even on purge: it is the customer's business record.

## Rules carried over from the lab

- **No remote shell.** The hub sends an action and a message. A floor only runs commands defined in its own config.
- **One path for machines.** Floors call `POST /api/report` and nothing else.
- **Strict CSP.** No inline scripts or styles, no third-party origins.
- **No secrets in git.** Tokens are shown once and stored as hashes.
