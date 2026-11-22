# The pilot box

Each of the 7–10 pilot sites gets one Raspberry Pi 5. That Pi is the site hub: the always-on computer that keeps the staff list and the work orders, and that serves the Staff page. The customer’s own computers join it as floors. The Pi does not run the customer’s agents.

The household pilot on reinforce-bot is the dress rehearsal for this box. It is separate from the 7–10 outside sites. An outside box waits until that pilot has run two weeks without a manual fix on the hub (4 December 2026 at the earliest) and the ship gates at the bottom of this page are done.

## What the box does

We prepare the Pi and ship it with SSH already off, using [packaging/provision-pi.sh](../packaging/provision-pi.sh). After that we have no login on it. Help is a remote view the owner starts from the Staff page, or a keyboard and screen on the Pi.

On the customer’s network the hub:

- keeps the staff list and the work orders in SQLite, and serves the Staff page at `http://adsumus.local:7420`;
- takes floor reports on the local network (`POST /api/report`);
- makes one outbound HTTPS connection, for health, updates, and support the owner starts;
- sends an agent a named action and a message. It never opens a shell on a floor.

Nothing on the customer’s router has to be opened.

## What goes in every box

The same parts for all 7–10. [hardware.md](hardware.md) is the customer-facing list; this is the assembly we actually ship.

| Part | Pilot box |
| --- | --- |
| Computer | Raspberry Pi 5, 4 GB |
| Storage | 512 GB M.2 2242 NVMe, installed on the Pi |
| Power | A PoE HAT. The network cable powers the hub. The site provides PoE from a switch or an injector. |
| Case | A wall mount |
| Screens | Two 0.98 in banner OLEDs, and one 67 mm × 28 mm 4-pin OLED, built into the wall mount |
| Network | One Ethernet cable, from the wall mount to the PoE port |

There is no separate USB-C supply in the box, and no microSD as the shipped disk. The provision script still expects a Pi that is already booted; copying the system onto the NVMe is part of assembly, and that script does not do it yet.

## What a pilot site is promised

The first release is behaviour that is already built and has been checked live, plus the gates in the next sections: Mac and Windows check-in, the NVMe as the hub’s disk, and the three screens lit with hub status. Anything unfinished, or checked only against a stand-in, is on the later board in [rollout.md](rollout.md).

### On the box

- It arrives named `adsumus`, with the hub installed and not enrolled. The card in the box has a setup link that works for 30 days.
- The owner enters the install code from the welcome email, then sets the company name, their account, the accent colour, and the logo.
- The hub keeps 14 nightly backups. The owner can restore one. Removing the package leaves the database in place: it is the customer’s record.
- Signed updates apply on the hub, and a pulled release rolls back. Linux floors follow the hub’s version.

### On the Staff page

- Owner and manager accounts, with sign-in. The owner decides who is staff and who is equipment, and edits staff profiles.
- A live picture of staff: Busy, Available, Out, orders from the last day, orders that failed, and sign-offs waiting.
- Orders a floor can carry out: instructions, start over, pull off the job, and an all-staff memo. The work order records who sent it. A manager’s risky order waits for the owner. The floor never learns who sent it.
- Discovery is reported, and left alone: Claude Code sessions, Claude Code subagents, and, on Linux, services a person installed. A discovered Claude Code session is visible. It cannot be given instructions in this release.
- The owner can send a diagnostics bundle: versions, counts, and the hub’s log. Staff names and session titles stay out of it. Every read is recorded. Bundles are deleted after 30 days.
- The owner can start a remote support view. That view cannot approve a sign-off or pull a diagnostics bundle. Both sides record every step. It ends when the owner ends it, or when its time is up. Alerts stay in our console. This release sends no email and no push.

### Linux floors

From **Add a floor**, the owner gets one line. On a Linux machine it installs the hub’s version, runs as that person’s user service, and follows the hub when the hub updates.

## Mac and Windows, before a box ships

Pilot sites include Mac and Windows computers, and those computers have to appear on the Staff page in this release. They cannot join today: a floor installs from a `.deb` and stays up with systemd. See [packaging/build.sh](../packaging/build.sh) and [floor/join.mjs](../floor/join.mjs).

This gate is part of the first release, and it is unpromised until it has been checked on one real Mac and one real Windows PC. “Appear” means all of the following, and nothing past them:

- The person runs one line from **Add a floor**. The install does not use apt.
- The computer checks in under its name and shows on the Staff page.
- Claude Code sessions and subagents show the same way they do on Linux, from the paths [floor/discover.mjs](../floor/discover.mjs) already reads. Discovery stays report-only.
- The floor follows the hub’s version by a signed download.

Launchd jobs, Windows services, and any instruction sent to a Mac or Windows floor wait for a later release. See [rollout.md](rollout.md).

## The screens, before a box ships

Every wall mount is built with two 0.98 in banner OLEDs and one 67 mm × 28 mm 4-pin OLED. The hub does not drive them yet.

They are part of this release, and unpromised until a real Pi in that wall mount shows hub status on them. Status means three things: the hub is up, its name on the network, and that the network link is up. Staff names, session titles, and work-order text stay off the panels. Which panel carries which of those three facts is fixed when the case is built; the promise is status only.

## Ship gates

These are conditions for handing over a box, not extra features.

- The rented backend is up: PostgreSQL, `console.<domain>` behind Cloudflare Access, and `hubs.<domain>` for hubs and apt. `provider/deploy/setup-server.sh` has not run on a real server yet.
- On the same local network, a Mac browser and a Windows browser can open the link on the card and finish setup. The address stays plain HTTP in this release.
- The box includes a short support note: we cannot sign in; the owner starts any remote view; and the note says what that view is allowed to do.
- The hub boots and runs from the 512 GB 2242 NVMe, powered by the PoE HAT, and the three OLEDs show the status above.
