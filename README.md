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
| 1 | 3. Discovery | Not started. Until then staff have no title, department or assignments, and there is no equipment list. |
| 2 | 1. Foundations | Built and tested on PGlite. Not yet run on PostgreSQL or on a rented server. |
| 2 | 2. Tenants and enrolment | Built: new-tenant form, one-time install codes, the code-for-credential exchange, revoke, and `wardroom-hub enrol` on the hub. The one-command install waits on packaging (plan 1 phase 6) and the repository (plan 2 phase 4); until then the install command is the enrol step alone. |
| 2 | 3. Site health | Not started. A tenant shows as Enrolled, not Live, until hubs check in. |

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

- People sign in on the Staff page with an account kept on the hub. There are two roles, owner and manager; today both see the same page.
- A floor may call only `POST /api/report`, with its own bearer token.
- `WARDROOM_DEV_NO_AUTH=1` lets a browser on the hub machine itself in as an owner without signing in. Development only.
- The data is one file, `hub.db`, in `WARDROOM_DATA`.
- The Staff page shows what floors report. Giving instructions from the page is phase 4; the API route for it (`POST /api/commands`) already exists from the lab.
- `hub/public/ds/` is the Wardroom design system's stylesheets as published. Update them from the design system, not by hand.

### Floor

```sh
node floor/floor.mjs --config floor.json            # see floor/examples/floor.json
node floor/floor.mjs --config floor.json --print    # show what it would report, send nothing
```

The config needs `endpoint`, the hub's `/api/report` URL. The wire protocol is the lab reporter's, unchanged.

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

The hub swaps the code for its own credential and the code is spent. Codes last 7 days unless `INSTALL_CODE_DAYS` says otherwise. Revoking a hub in the console stops that one credential. Hubs call only `/api/hub/*`, which Cloudflare Access must bypass; everything else stays behind Access.

Production settings are in `provider/env.example`. The console sits behind Cloudflare Access; the backend verifies the Access token itself and then checks the email against `OPERATOR_EMAILS`. Every action is written to `records`, which the database keeps append-only.

## Rules carried over from the lab

- **No remote shell.** The hub sends an action and a message. A floor only runs commands defined in its own config.
- **One path for machines.** Floors call `POST /api/report` and nothing else.
- **Strict CSP.** No inline scripts or styles, no third-party origins.
- **No secrets in git.** Tokens are shown once and stored as hashes.
