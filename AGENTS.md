# AGENTS.md

Instructions for coding agents (Grok, Claude Code, Codex and others) working in
this repo. The README is the full description of the product; read it before
changing behaviour. This file is the short list of what to do and what never to
do.

## What this is

Switchboard lets a company see and direct every agent on its own network.

| Folder | What it is |
| --- | --- |
| `hub/` | The service on one always-on machine at the customer's site (a Raspberry Pi 5). Staff list and work orders in SQLite (`node:sqlite`), the Staff page in `hub/public/`. |
| `floor/` | The check-in service on every other machine. Reports to the hub, runs only commands from its own config. |
| `provider/` | mell0Z.switchboard: the provider's backend and console. PostgreSQL in production, PGlite in development. |
| `shared/` | HTTP plumbing used by the hub and the provider. |
| `display/` | Python driver for the hub's OLED screens. Standard library only. |
| `packaging/` | The `.deb` build, systemd units, `provision-pi.sh`. |
| `docs/` | Hardware, first boot, and `docs/superpowers/` specs, plans and handoffs. |

## Set up and test

```sh
npm ci            # Node >= 22.13; npm workspaces hub, floor, provider
npm test          # every Node suite, then the Python display tests
```

- One workspace: `npm test --workspace hub` (or `floor`, `provider`).
- One file: `cd hub && node --disable-warning=ExperimentalWarning --test test/staff.test.js`.
- Display only: `npm run test:display`.
- Tests use `node:test` and `node:assert`. No test framework, no mocks library.
- Run the whole suite before you say you're done, and report the pass and fail
  counts as printed. Don't call a change finished when a suite fails, even
  one that looks unrelated; say which one failed and why.

Run things locally:

- Hub: see "Run it" in the README. `SWITCHBOARD_DATA=./data`, then `npm start`
  in `hub/`; Staff page on port 7420. `SWITCHBOARD_DEV_NO_AUTH=1` is for
  development on the hub machine only.
- Floor: `node floor/floor.mjs --config floor.json --print` shows what it would
  report without sending anything.
- Provider: `cd provider && npm run dev` (PGlite in `./data/pg`, port 7430).

## Rules that are not up for debate

These are product guarantees. Don't weaken them to make a feature or a test
easier; stop and ask instead.

- **No remote shell.** The hub sends an action and a message. A floor runs only
  commands defined in its own config. Never add a route or field that carries a
  command line from the hub to a floor.
- **One path for machines.** Floors call `POST /api/report` with their own
  bearer token and nothing else. Hubs call only `/api/hub/*` on the provider.
- **Strict CSP.** `script-src 'self'; style-src 'self'`. No inline `<script>`,
  no `style="…"` declarations, no third-party origin, no CDN.
- **No secrets in git.** Tokens and codes are shown once and stored as hashes.
  Never commit `.env`, key files, `data/`, `hub.db`, or `packaging/cards/`.
- **Little leaves the site.** A hub sends the provider only its version, floor
  count and staff count. Diagnostics bundles never hold staff names or session
  titles. A floor never learns who sent an order. Keep it that way.
- **Sign-off stays conservative.** `hub/src/signoff.js` errs towards asking the
  owner. Don't loosen what a manager's or the lead's order needs signed off
  without being asked to.
- **Every action is recorded.** The provider's `records` table is append-only.
  Remote support and diagnostics log every step on both sides.
- **Updates go both ways.** A pulled release rolls hubs back. Versions look like
  `1.2.3` and only go up.

## Code conventions

- Plain ES modules (`"type": "module"`). No TypeScript, no bundler, no build
  step for the hub or the floor.
- **No runtime dependencies** in `hub/`, `floor/` or `shared/`. The provider
  has two (`pg`, `nodemailer`). Adding a dependency anywhere needs the owner's
  approval first.
- Browser view logic goes in DOM-free modules under `hub/public/` (for example
  `staff.js`, `home.js`) and is tested with `node --test`. `app.js` holds the
  DOM and is not unit-tested; keep it thin.
- Colours come from `hub/public/ds/tokens.css`. `hub/public/ds/` is the design
  system as published: update it from the design system, never by hand.
- Provider schema changes are new numbered files in `provider/migrations/`.
  Never edit a migration that has shipped. Backend tests must pass on PGlite
  and PostgreSQL 16 alike.
- Don't add comments, error handling or configurability the task did not need.
  Validate at boundaries (HTTP input, floor reports, files from disk), and trust
  internal code.

## Words

The product speaks plainly, in an office's terms. In anything a user sees:

- Say **member of staff**, **floor**, **hub**, **work order**, **lead**,
  **owner**, **manager**, **subcontractor**, **equipment**. Never "agent" in
  hub copy.
- Write short plain sentences. No jargon, no marketing tone.

The README and the docs use the same voice: dated, specific, and honest about
what has and has not been verified live.

## Git and pull requests

- Never commit to `main`. Branch as `feat/…`, `fix/…`, `docs/…` or
  `release/x.y.z`, and open a pull request. Never merge your own PR and never
  force-push.
- Commit subjects are plain-English imperative sentences that say what changes
  for someone using it, for example "Count the hour's failed orders apart from
  the 100-event ring". No `feat:` prefixes.
- One logical change per commit. Tests and code in the same commit.
- If a change alters behaviour described in the README (routes, config keys,
  install steps, what is verified), update the README in the same PR.

## Larger work

New features start as a design spec in `docs/superpowers/specs/`
(`YYYY-MM-DD-<topic>-design.md`), then an implementation plan in
`docs/superpowers/plans/` with checkbox steps. If a plan exists for your task,
follow it step by step and tick the boxes. Read its "Global Constraints" first.
Mockups live in `docs/mockups/`.

## What an agent here cannot do

A cloud agent sees only this repo. It has no access to the lab network (the
hub on reinforce-bot, the floors, HQ, the Pis) and no Tailscale. So:

- Don't claim something is "verified live"; only tests ran. Say so in the PR.
- Don't change deployed machines, the provider server, Cloudflare, or the
  signing key. Packaging, releases and deploys are the owner's job.
- `packaging/build.sh` and `provision-pi.sh` fetch Node and talk to real
  hardware; don't run them unless the task asks.

## Open questions (don't decide these in passing)

How Claude Code sessions take instructions from the hub; which server provider
and domain the backend uses; how browsers on the local network trust the hub's
address; support terms before an outside customer. If your task runs into one,
stop and ask.
