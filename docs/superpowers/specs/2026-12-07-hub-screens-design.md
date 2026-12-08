# Hub screens: three OLEDs on the supplied hub

Status: design, for Ethan's approval. Written 7 December 2026.

## Why

A supplied hub is a Raspberry Pi 5 that is wall-mounted beside the tenant's
router or switch, on a 6-inch patch cable, in the network closet. Two kinds
of people will see it:

1. **The Switchboard installer**, while setting it up.
2. **Anyone who opens that closet afterwards**, for years: the site's IT
   person, another contractor, whoever replaces the switch.

The hub carries three small OLED screens. Ethan wants them to give a glimpse
into the tenant's Switchboard, its agents and services, and to look like an
old CRT terminal (cool-retro-term). Every image is made only from terminal
characters and shading. No free-drawn pixels.

## What the screens do (decided with Ethan)

- **At install and first boot**: a welcome and intro.
- **After install**: updates from the hub's dashboard. Each update animates
  on and animates off.
- **Images at three moments only**: power-up and welcome, an agent starting a
  task, and a failure being reported.
- **Names are shown.** Agent names, machine names and task titles may appear:
  tenant sites are secured.
- **Burn-in rest**: in every 15 minutes, each screen is switched fully off
  for one minute, in rotation.

## Goals

- The installer can watch setup progress and read any problem in plain words
  without a laptop.
- Anyone in the closet can tell at a glance that this is Switchboard, whether
  it is healthy, and what its agents are doing.
- It looks deliberate and retro: a terminal made of characters.
- Every supplied hub gets screens automatically, and they update and roll
  back with the hub.

## Non-goals

- No input: no buttons, no touch, no menus.
- No colour, glow or curvature. The panels are 1-bit.
- No change to the provider, the floor, or the Staff page.
- No continuous network scanning, and no new data leaving the site.

## Anti-goals: a failure even if it works

- **The screens make the hub less reliable.** A crash, a hung bus or a
  missing panel in the screen service must never affect `switchboard-hub`.
- **A secret reaches the glass.** Never show the setup token or setup link,
  install codes, floor tokens, passwords or session cookies. Names and task
  titles are fine; credentials never are.
- **Burn-in.** Static content sitting for months.
- **Unreadable.** Art for its own sake that hides what happened.

## Constraints and hardware (verified on tenant-seeder-1)

- TCA9548A I2C mux at `0x70` on `/dev/i2c-1`, wired straight to header pins
  1/6/3/5. RESET is on GPIO17: the Pi 5 pulls it low at boot, so
  `config.txt` needs `gpio=17=op,dh`. Pulsing GPIO17 low frees a jammed bus.
- **ch0: strip.** 0.91" SSD1306, 128x32, mounted vertically and drawn in
  portrait (32 wide x 128 tall).
- **ch4: Square A.** 1.3" SSD1306, 128x64. It was sold as SH1106 but isn't:
  it needs the charge pump, `8D 14`.
- **ch7: Square B.** 1.3" SSD1306, 128x64. Replaced on 7 December 2026: the
  new panel is undamaged and draws with the same SSD1306 init. The
  bottom-rows-only layout was for the cracked panel and goes away.
- Drive settings: soft drive (contrast `0x40`, precharge `0x22`, VCOMH
  `0x20`) was needed for the old cracked B. **Builder's call:** try normal
  drive on the new B and on A and pick by eye. Brightness can come down in
  software; burn-in favours lower anyway.
- Orientation is as set on 6 December 2026 (all three flipped 180 degrees).
  The working init sequences are in `tenant-seeder/oled/oled.py`.
- **Bus speed: 400 kHz** (Ethan's decision), for smooth animation. One full
  128x64 frame is 1 KB, about 25 ms at 400 kHz against about 100 ms at
  100 kHz. Write in large chunks, not 16 bytes at a time. Redraw only the
  pages (8-row bands) that changed.
- The hub is Node. Node cannot do the I2C `ioctl` without a native add-on,
  so the screens are driven by a Python 3 standard-library service. No pip
  packages, as in `oled.py` today.
- A strip that lost VCC still answered on the bus while showing nothing
  (7 December). "Drawn" only means the controller acknowledged.

## Approaches considered

1. **Screen service inside the Switchboard package. Chosen by Ethan.** A
   Python service and its unit live in this repo and ship in the `switchboard`
   .deb. The hub gains one read-only, loopback-only endpoint for the screens.
   Screens update and roll back with the hub through the signed APT channel.
   Cost: a hub change, plus going through Switchboard's PRs and releases.
2. **Screen service in the `tenant-seeder` repo, same endpoint.** Faster to
   tinker, but every shipped hub needs a second install, and the two can
   drift apart.
3. **Read `hub.db` directly.** Dropped. It breaks when the database layout
   changes, and the file belongs to the `switchboard` user, mode 0700.

## Design

### Parts

| Part | Where | What |
| --- | --- | --- |
| Event feed | `hub/src/display.js` (new) | In-memory ring of recent screen events, filled from what the hub already sees |
| Endpoint | `GET /api/display` in `hub/src/app.js` | Snapshot plus events since a cursor; answers only on loopback |
| Screen service | `display/` (new top-level folder, Python 3 stdlib) | Drives the mux and panels, renders the character grid, runs animations |
| Art | `display/art/*.txt` | Images as plain text in the screen font's characters |
| Unit | `packaging/files/switchboard-display.service` | Runs the screen service on hubs only |
| Pi setup | `packaging/provision-pi.sh` | Sets the `config.txt` and module lines below |

### The event feed (hub)

The hub keeps only the latest snapshot of each agent, not a history. An
agent's own `status` is `running`, `stopped` or `unknown` (`REPORTED` in
`hub/src/registry.js`). The work itself lives in each agent's
`assignments[]`: for Claude Code these are sessions, each with a `title` (the
session name) and a status of `busy` or `idle`. `current_task` is generated
text ("Working on 2 assignments.") and is never shown on the screens. The
feed records changes as the hub sees them (my calls, from the code):

- **`task_started`**: on a floor report, an assignment that is `busy` now
  was not `busy` in the previous snapshot, either because it went from idle
  to busy or because it is a new id that is already busy. Carries the agent
  name, the machine and the assignment `title`. For agents without
  assignments (systemd services), going from `stopped` to `running` counts
  as `task_started`, with the agent's `detail` as the text.
- **`failure`** (decided with Ethan). These put up a warning card and a `!`
  on the strip:
  - `command_failed`: a work order ends `failed`, including the existing
    "reporter acked but sent no result" expiry. Carries agent, action and the
    first line of output.
  - `agent_stopped`: an agent that was `running` goes to `stopped` without a
    stop or start-over order for it in the last 2 minutes.
  - `install_issue`: a **blocking** issue from `shared/install-report.js`
    (`no_link`, `no_gateway`, `network_check_failed`, `clock_off`,
    `disk_low`, `provider_unreachable`, `dns_error`, `second_hub`,
    `setup_expired`, `setup_missing`), plus `temperature_high` and
    `power_low`. Carries the code and the issue text.
- **`notice`**: shown as one dim line on Square B while idle, with no
  warning image and no `!`:
  - `floor_quiet`: a floor (not revoked, reported at least once) has not
    reported for 2 minutes. This covers laptops that sleep.
  - `agent_unknown`: an agent whose status is `unknown`.
  - Other non-blocking install issues (`scan_limited`, `mdns_quiet`,
    `hardware_unknown`, `no_computer`).
- **`cleared`**: emitted when a persistent failure (`agent_stopped`,
  `install_issue`) ends: the agent runs again, or the issue is no longer
  listed.

The ring holds the last 100 events, each with a rising `seq`. It is memory
only: after a hub restart the screens start again from the snapshot, which
is fine. Nothing is added to the database, and nothing new goes to the
provider.

### The endpoint

`GET /api/display?since=<seq>` returns:

```json
{
  "site": "Mellon Household",
  "version": "0.4.0",
  "install": { "phase": "reach", "events": ["power","link","scan","reach"],
               "issues": [{"code":"provider_unreachable","text":"..."}],
               "devices": 12, "complete": false },
  "counts": { "busy": 2, "idle": 5, "failures": 0, "unknown": 0, "floors": 3, "floorsQuiet": 1 },
  "active": [ { "kind": "failure", "sub": "agent_stopped", "agent": "Indexer", "machine": "pc", "since": 1765100000000 } ],
  "notices": [ { "sub": "floor_quiet", "machine": "laptop", "since": 1765090000000 } ],
  "events": [ { "seq": 41, "at": 1765100000000, "kind": "task_started",
                "agent": "Researcher", "machine": "service-bot", "task": "drafting Q4 summary" } ],
  "next": 42
}
```

- **Loopback only**: refuse anything whose socket address is not `127.0.0.1`
  or `::1`. The hub listens on the LAN on 7420, so this check is what keeps
  the endpoint private. Do not trust `X-Forwarded-For` or similar headers.
- It needs no sign-in, because it is loopback only.
- It never includes tokens, the setup link, codes, or log contents beyond the
  first line of a failed order's output, truncated to 60 characters.
- The screen service polls it every 2 seconds.

### The screen service

`display/switchboard_display.py`, run by `switchboard-display.service` as the
`switchboard` user with supplementary groups `i2c` and `gpio`.

- **Installed with the package; started only when the role is `hub`**,
  enabled from `postinst` in the same place the hub unit is handled.
- **No screens, no fuss**: if `/dev/i2c-1` or the mux at `0x70` is missing,
  log one line and exit 0. Don't let systemd restart it, so a hub without
  screens stays quiet. Do restart it on crash, with a back-off
  (`Restart=on-failure`, `RestartSec=10`).
- **One bad panel never blanks the others**: on an I/O error, pulse GPIO17
  (as `oled.py` does), mark that panel down, keep drawing the others, and
  retry the panel every 60 s.
- **Hub down**: if the endpoint does not answer, the strip shows `HUB?` and
  the squares show a "waiting for hub" card. The service keeps polling.
- It owns the bus alone. The bench script in `tenant-seeder` must not also
  run at boot on a hub. See Migration.

### Character grid and font

- **Text cell: 6x8 pixels.** A square is 21 columns x 8 rows. The strip is 5
  columns x 16 rows in portrait.
- **Art cell: 4x6 pixels**, for images only. A square is 32 x 10, a
  denser grid for shade art.
- One bitmap font, drawn for both cell sizes, covering: printable ASCII with
  real lowercase; shades `░ ▒ ▓ █`; half blocks `▀ ▄ ▌ ▐`; box drawing
  `─ │ ┌ ┐ └ ┘ ├ ┤ ┬ ┴ ┼`; and `▲ ● ♥ · …`. Shade and block glyphs must tile
  seamlessly so shading reads as continuous. Unknown characters draw as `?`.
- Style: chunky and terminal-like, in the spirit of cool-retro-term's old
  terminal fonts. The font is original work, drawn in a text file in the repo.

### Art

- Each image is a text file in `display/art/`. Its first line says the cell
  size (`cell 4x6` or `cell 6x8`), and the rest is the picture in the font's
  characters. Anyone can draw or edit art in a text editor.
- Needed for the first version:
  - `logo.txt`: Switchboard mark, for power-up.
  - `agent.txt`: a small figure for "task started".
  - `warning.txt`: a warning sign for failures.
- Art is original. No copied logos or characters.

### Animations (all on whole characters)

- **CRT warm-up (enter)**: a bright line across the middle row, opening out
  to the full card while contrast ramps from 0 to the set level.
- **CRT switch-off (exit)**: the picture collapses to a centre line, then a
  dot, then fades to off.
- **Typing**: text appears a character at a time with a blinking `█` cursor.
- **Dissolve**: characters step `█ → ▓ → ▒ → ░ → space`.
- **Flicker**: brief contrast dips, used on failures.
- **Scanlines**: blank alternate pixel rows. For big headline text only.
- Target about 20 frames a second while animating. Redraw only the changed
  pages. When nothing moves, write nothing.

### What each screen does

```
 strip (portrait)   Square A: image            Square B: words
 ┌─────┐            ┌─────────────────────┐    ┌─────────────────────┐
 │  ♥  │ heartbeat  │      ▄▓▓▄           │    │ Researcher          │
 │ OK  │ or !       │      ▓░░▓           │    │ on service-bot      │
 │B  2 │ busy       │      ▀▓▓▀           │    │ > drafting Q4 summa█│
 │I  5 │ idle       └─────────────────────┘    └─────────────────────┘
 │F  0 │ failed
 └─────┘
```

- **Strip: always-on status.** A heartbeat character that pulses while the
  hub answers, then `OK`, or `!` when any failure is active, or `HUB?`. Below
  that, counts: `B` for busy assignments, `I` for idle assignments, and `F`
  for active failures of any kind. During setup,
  it shows the current install phase instead.
- **Square A: the image** for the current card.
- **Square B: the words** for the current card, typed out.
- **Cards** enter and exit on both squares together.

### Sequences

**Power-up and welcome**, on every boot:

1. Warm-up animation on all three screens.
2. A shows `logo.txt`. B types `SWITCHBOARD HUB v<version>`.
3. B runs the self-test from the install run, one line per phase, ticking
   live:
   ```
   > POWER ...... OK
   > LINK ....... OK
   > SCAN ....... 12 DEV
   > REACH ...... OK
   > READY_█
   ```
4. If setup is complete: B types the site name and `READY`, then goes to
   normal running. **Builder's call:** on boots after setup is complete, run
   a shortened version (steps 1, 2 and 4) so restarts don't take long.

**First install, until setup is complete**: the intro continues. B shows the
current phase and the next step in plain words: `Open the link on your card`
while waiting for enrol, `Create the owner account` after that. It never
shows the link or token themselves. Any install issue becomes a failure card
with its plain-words text.

**Task started**: card enters, A shows `agent.txt`, B types agent name, `on
<machine>` and the task title (scrolling if long). Hold 20 s, then exit. If
several queue, show each for 8 s. If more than 3 are waiting, the last card
reads `+N more`.

**Failure**: card enters with flicker, A shows `warning.txt`, B types what
failed and the plain-words reason. **Persistent failures** (`agent_stopped`, `install_issue`) stay until
cleared. They yield to new
"task started" cards for those cards' hold time, then come back.
**`command_failed`** shows for 10 minutes, then lives on only as the strip's
`F` count. **Builder's call** on timings. A `cleared` event plays a short
`OK` card.

**Idle**: between cards the squares go dim. A slowly drifting site name, or
a slowly shifting `░` pattern, at low contrast. Never full brightness.

### Burn-in

- **Rest rotation (Ethan's decision)**: on a 15-minute cycle, each screen is
  switched fully off (display off command `AE`) for one minute, staggered:
  strip at minute 0, Square A at minute 5, Square B at minute 10. At most one
  is dark at a time.
- **During a rest with a failure active (my call)**: the rest still happens.
  The failure shows on the screens that are awake. If A is resting, B shows
  the words; if B is resting, A shows the image with a one-line reason
  underneath. The strip's `!` continues except during the strip's own
  minute.
- Static elements shift by one pixel every few minutes.
- Idle stays dim.

### Pi setup

**Every hub ships with screens (Ethan).** `provision-pi.sh` adds, idempotently,
with a dated backup of `config.txt`:

```
dtparam=i2c_arm=on,i2c_arm_baudrate=400000
gpio=17=op,dh
```

and `i2c-dev` to `/etc/modules`. **My call:** the package's `postinst` does
not edit boot config. Hubs provisioned before this change (the pilot on
reinforce-bot) have no screens fitted, and changing a customer's boot config
from an update would need a reboot that no one is there to do. On
tenant-seeder-1, which has the first and third lines already, add the baud
rate by hand now, with a backup.

**My call:** on a hub where the mux doesn't answer, the screen service logs
one line and exits 0, as above. Every hub should have screens, but missing
screens must not affect the hub.

### Testing

- **Hub**: `node --test` cases for the event feed (busy edge, task change,
  failed order, expiry, unknown, silent floor, issue and clear) and for the
  endpoint (loopback allowed, LAN address refused, no secrets in the body).
  They run inside `npm test`.
- **Screen service**: the renderer draws into an in-memory framebuffer, so
  tests run on any machine. Snapshot tests compare rendered cards against
  stored text dumps. `--preview` writes frames as text or PNG for
  development, without hardware.
- **On the Pi**: watch every sequence on the real panels, including a pulled
  panel, a pulled mux, and the hub stopped. Leave it running through two full
  rest cycles.

### Migration and the `tenant-seeder` repo

- `tenant-seeder/oled/oled.py` stays as a **bench test** for bringing up new
  panels. Update it for the new Square B (full screen; drop the cracked-panel
  layout and notes) and correct `CLAUDE.md` and `README.md`. Its oneshot unit
  is disabled on any Pi that runs the hub, so two programs never share the
  bus. Document that in both repos.
- tenant-seeder-1 has no hub installed yet. **Decided (Ethan): bench install.**
  Install the `switchboard` package by hand with role `hub`, with no
  provisioning. The Pi keeps its name `tenant-seeder-1` and SSH stays on.
  `tenant-seeder-oled.service` is disabled there once the screen service is
  installed.

## Left to the builder

- Exact drive settings, timings, frame rate and font glyph shapes, within the
  above.
- Art drawings (Ethan reviews them on the panels).
- Internal structure of the Python service and the event feed.

## Open

(Resolved items move into the body as they are decided.)
