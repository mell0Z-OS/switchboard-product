# Plan 3: the tenant site

The tenant site is the hub's own web app: what a customer's owner and managers use at `http://<hub>:7420`. Plans 1 and 2 built what it shows and how it is supplied. This plan covers what an owner still has to do from the hub's command line, and the decisions that hold the rest back.

## What the site does today

| Area | State |
| --- | --- |
| Sign-in, owner and manager roles | Built |
| Setup wizard (enrol, owner account, name, accent, logo) | Built |
| Staff tab: staff by floor, equipment, review, direction, all-staff memo, sign-offs, profiles | Built |
| Proposals tab | Built (PR #23) |
| Org Chart + Directory tab | Built |
| Add a floor, Send diagnostics, Remote support | Built |

## What is missing

Everything below can be done today only with `switchboard-hub` over SSH, which a supplied hub does not have (SSH is turned off before it ships).

| # | Feature | Today | Who |
| --- | --- | --- | --- |
| 1 | Change the company name, accent colour and logo after setup | `site name` only; accent and logo cannot be changed at all | Owner |
| 2 | Add an owner or manager account | `user add` | Owner |
| 3 | Disable and re-enable an account | `user disable/enable` | Owner |
| 4 | Reset someone's password | `user passwd` | Owner |
| 5 | Change your own password | `user passwd` | Everyone |
| 6 | See every floor and revoke one | `floor list`, `floor revoke` | Owner |
| 7 | See the hub's version and provider link | `/_health`, nothing in the page | Owner |

## Build

### Phase 1: Settings tab (this change)

A fourth tab, **Settings**, owner only, with four sections. Managers see only **Your password**.

- **Company**: name, accent, logo (replace or remove). Same rules as the wizard: PNG, JPEG or WebP under 28 KB.
- **People**: every account with role and state. Add an account (owner or manager). Disable, enable, reset password. An owner cannot disable themselves, so the owner making a change always remains and the hub is never left with nobody in charge.
- **Floors**: every floor ever enrolled, with last check-in and state. Revoke an active floor. A revoked floor stops being accepted at once; bringing one back stays a command-line job (`floor add`), because it rotates a token that must be copied to the machine.
- **This hub**: version, provider link state, hub id.
- **Your password** (everyone): current password and a new one. Changing it signs that person out everywhere, as the command line does.

API, all JSON, all refused to remote support:

| Route | Who |
| --- | --- |
| `GET /api/settings` | Owner |
| `POST /api/settings/site` `{ name?, accent?, logo? }` (`logo: null` removes it) | Owner |
| `POST /api/users` `{ username, displayName, role, password }` | Owner |
| `POST /api/users/disable` `{ username, disabled }` | Owner |
| `POST /api/users/password` `{ username, password }` | Owner |
| `POST /api/me/password` `{ current, password }` | Anyone signed in |
| `POST /api/floors/revoke` `{ id }` | Owner |

Done when: the hub suite covers every route and its refusals, and the live hub shows the tab after an update through the release pipeline.

### Phase 2: release and roll out

1. `packaging/build.sh <next version>`.
2. `mell0z-switchboard release add` both debs on the provider server.
3. Promote to pilot in the console. The HQ tenant follows pilot; its `switchboard-update.timer` installs it, and its floors follow the hub.
4. Check on HQ: the Settings tab, a name change, a test manager account added and disabled.
5. Promote to stable once the pilot has run clean.

### Later, each waiting on a decision

| Feature | Decision needed |
| --- | --- |
| Instructions to discovered Claude Code sessions | How a floor starts or messages a session, and with what permissions |
| HTTPS on the local network | How browsers come to trust the hub's address |
| Console branding pushed to an enrolled hub | Whether the console or the owner is the source of truth once set up (with phase 1, the owner can already change it) |
| Add a subcontractor from the page | Whether a routine token may be pasted into a browser form, or must stay on the command line |
| Full work-order history and search | How long history is kept; today the hub trims finished orders |
