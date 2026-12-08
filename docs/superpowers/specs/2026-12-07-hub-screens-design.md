# Hub screens: three OLEDs on the supplied hub

Status: approved 7 December 2026. Look revised with Ethan on the panels, 8 December 2026
(see "The look").

## Why

A supplied hub is a Raspberry Pi 5 that is wall-mounted beside the tenant's
router or switch, on a 6-inch patch cable, in the network closet. Two kinds
of people will see it:

1. **The Switchboard installer**, while setting it up.
2. **Anyone who opens that closet afterwards**, for years: the site's IT
   person, another contractor, whoever replaces the switch.

The hub carries three small OLED screens. Ethan wants them to give a glimpse
into the tenant's Switchboard, its agents and services. Words look like an
old CRT terminal (cool-retro-term). **Visual appeal matters to the product's
design (Ethan, 8 December): things may move on the screens for no other
reason than to look good.** The three screens read as one picture: data
flows from both squares into the strip in the middle and up it as a stream.

## What the screens do (decided with Ethan)

- **At install and first boot**: a welcome and intro.
- **After install**: updates from the hub's dashboard. Each update animates
  on and animates off.
- **Always moving**: the strip is always flowing, Square A always shows the
  animated Switchboard mark, and Square B rotates through the agents.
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
- No continuous network scanning, and no new data leaving the site. (The
  strip reads the hub's own interface byte counters. That is not scanning.)

## Anti-goals: a failure even if it works

- **The screens make the hub less reliable.** A crash, a hung bus or a
  missing panel in the screen service must never affect `switchboard-hub`.
- **A secret reaches the glass.** Never show the setup token or setup link,
  install codes, floor tokens, passwords or session cookies. Names and task
  titles are fine; credentials never are.
- **Burn-in.** Static content sitting for months.
- **Unreadable.** Decoration is welcome, but it never sits on top of words.
  Every agent card is held still and crisp for 8 seconds.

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
- Drive settings: equal brightness (Ethan, on the glass, 8 December). VCOMH
  is `0x40` on all three. Strip: contrast `0x30`, precharge `0xF1`. Square B:
  contrast `0x8F`, precharge `0xF1`. Square A: contrast `0x50`, precharge
  `0xA2`; its panel is from a different batch and runs brighter, and its
  white is a slightly different tint, which is hardware.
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
| Art | `display/art/*.txt` | Small pixel icons as plain-text bitmaps |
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
    first line of output. Found by asking the registry for every order that
    failed in the last hour (`failedSince`), not from `history()`, which holds
    only the latest 50 orders and would miss one that fails after scrolling
    out. Orders found together are emitted oldest first, by when they
    finished and then by when they were made.
  - `agent_stopped`: an agent that was `running` goes to `stopped` without a
    stop or start-over order for it in the last 2 minutes.
  - `install_issue`: a **blocking** issue from `shared/install-report.js`
    (`no_link`, `no_gateway`, `network_check_failed`, `clock_off`,
    `disk_low`, `provider_unreachable`, `dns_error`, `second_hub`,
    `setup_expired`, `setup_missing`), plus `temperature_high` and
    `power_low`. Carries the code and the issue text.
- **`notice`**: not a failure. **My call (8 December):** shown as the status
  line of the matching agent's card (`unknown`) or as one short card in B's
  rotation after the agents (floor quiet, non-blocking issues), with no
  warning icon:
  - `floor_quiet`: a floor (not revoked, reported at least once) has not
    reported for 2 minutes. This covers laptops that sleep.
  - `agent_unknown`: an agent whose status is `unknown`.
  - Other non-blocking install issues (`scan_limited`, `mdns_quiet`,
    `hardware_unknown`, `no_computer`).
- **`cleared`**: emitted when a persistent failure (`agent_stopped`,
  `install_issue`) ends: the agent runs again, or the issue is no longer
  listed.

The ring holds the last 100 events, each with a rising `seq`. The strip's
60-minute failure count does not come from the ring: the feed keeps the times
of the `command_failed` events apart and drops them by age. It is memory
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
  "agents": [ { "name": "Researcher", "machine": "service-bot", "status": "running", "presence": "online",
                "assignments": [ { "title": "drafting Q4 summary", "status": "busy", "since": 1765099760000 } ] } ],
  "events": [ { "seq": 41, "at": 1765100000000, "kind": "task_started",
                "agent": "Researcher", "machine": "service-bot", "task": "drafting Q4 summary" } ],
  "next": 42
}
```

- **Loopback only**: refuse anything whose socket address is not `127.0.0.1`
  or `::1`. The hub listens on the LAN on 7420, so this check is what keeps
  the endpoint private. Do not trust `X-Forwarded-For` or similar headers.
- It needs no sign-in, because it is loopback only.
- `agents` is Square B's card list: each agent's name, machine, status, presence and
  assignments (title, status, and `since`, when its status last changed). Offline
  agents are listed; the screens leave them out. Nothing else about an agent goes out.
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
  retry the panel every 60 s. The reset happens the moment the command fails,
  before the next panel is sent anything: a panel holding SDA low would
  otherwise fail the healthy panels' commands in the same frame too.
- **Hub down**: if the endpoint does not answer, the strip slows to a
  trickle, A keeps the mark, and B shows a "waiting for hub" card. The service keeps polling.
- It owns the bus alone. The bench script in `tenant-seeder` must not also
  run at boot on a hub. See Migration.

### The look (decided with Ethan on the panels, 8 December 2026)

A working reference sketch is
`docs/superpowers/specs/assets/2026-12-08-hub-screens-demo.py`: a throwaway,
single-file version that Ethan watched and approved on tenant-seeder-1. It
writes the bus directly and is not product code, but its constants and motion
are the approved look. Where this section and the sketch disagree, this
section wins.

**Physical layout, left to right: Square B (ch7), the strip (ch0), Square A
(ch4).** Both squares are taken as centred vertically on the strip (Ethan
confirmed the hand-off heights look right).

```
   Square B (ch7)            strip (ch0)        Square A (ch4)
 ┌──────────────────────┐   ┌──────┐   ┌──────────────────────┐
 │ ☻ SCOUT              │   │ ·  : │   │ ··   ┌───────┐   ··· │
 │ ···················· │   │  :·  │   │ ···■ │   █   │ ■···· │
 │ drafting the weekly  │ → │ · ·: │ ← │ ···■ │   █   │ ■···· │
 │ network report       │   │  ·:  │   │ ···■ │   █   │ ■···· │
 │  ·  ·   ·  ·  ·  ·   │   │ :· · │   │ ··   └──   ──┘   ··· │
 │ busy 4m ------------ │   │ ░▒░▒ │   │                      │
 └──────────────────────┘   └──────┘   └──────────────────────┘
   dust flows right →        ↑ up       ← dust flows left
```

#### Strip: the main stream

Always flowing upward, pictures only, no text. Layers:

- **Dust**: single dots drifting up slowly with a slight sway.
- **Two lanes**: dashed lines near each edge that bend gently while dots run up them.
- **Packets**: faster bright dots, some 2x2, with broken trails.
- **Source**: a shimmering band in the bottom 10 rows.
- **Top fade**: specks thin out over the top 22 rows instead of hitting an edge.

**Density follows the network.** Once every 0.5 s, read `rx_bytes + tx_bytes`
of the hub's wired interface. The level is
`clamp((log10(bytes per s) - 3) / 4, 0, 1)`, so about 1 KB/s maps to 0 and
10 MB/s to 1. Smooth it: rising, move 0.6 of the way to the target each
reading; falling, move 0.15. The level scales:

- the number of dust specks: 10 to 90;
- the number of packets: 1 to 14;
- the flow speed: x1 to x2.5;
- the source band;
- how often calls arrive on Square A.

Measured on tenant-seeder-1, an idle hub sits around 0.1. **Builder's
call:** which interface. Use the default-route interface, falling back to `eth0`.

**My calls (not yet seen by Ethan):**

- **Hub not answering:** the stream slows to a trickle, and Square B shows a
  "waiting for hub" card.
- **Failure active:** the stream stutters, pausing for a few frames every couple
  of seconds. The failure itself is shown in words on Square B.

#### Square A: the Switchboard mark

The animated mark from `hub/public/brand/favicon-animated.svg`, ported to
1-bit. **Nothing else on A.** No text, so that less is on screen at once
(Ethan).

**The mark.** Drawn at 1.25 px per SVG unit, centred:

- the open frame `M18 41 H7 V7 H41 V41 H30`, with a 3 px stroke;
- the centre bar;
- three jacks a side, about 6 px, with clipped corners.

**Cords.** One cord per jack, at SVG y = 16, 24 and 32, running to the panel
edges. They are dotted, with one pixel in three lit, and the dots creep
toward the strip at 0.5 px per frame.

**Patched calls.** A new call starts every 14–34 frames, divided by the flow
speed. Each call runs:

- a pulse (6 px, with a 3 px-tall head) comes in on a random cord on the
  side away from the strip, at 4 px per frame;
- that jack shows hollow, with a 2x2 centre dot, for 6 frames;
- a dark notch slides through the bar to a random jack on the strip side, over 6 frames;
- that jack goes hollow for 6 frames;
- the pulse leaves on that jack's cord toward the strip.

**Loose dust.** 6 to 30 specks drift toward the strip at 0.6–1.6 px per frame.
They are never drawn over the mark's box. Past about 70% of the way across,
they pull onto the outgoing cords' heights and speed up.

**Mirroring.** A sits right of the strip, so everything on A flows left. The
mark is mirrored as a whole. Keep the side as one setting.

#### Square B: the agents, one at a time

B rotates through the agents, one card each.

**The card layout:**

- **Icon:** 16 px wide, top left. Busy is a filled figure with a dot orbiting
  its head. Idle is an outlined figure. Failure is a warning triangle whose
  `!` blinks about once a second (on 6 ticks, off 6).
- **Name:** 2x the 6x8 font (12x16 per letter), to the right of the icon.
  Names of up to 8 characters use it. **My call:** a longer name drops to the
  1x font, up to 17 characters, then cuts off with `…`.
- **Divider:** a dotted line on row 21.
- **Task title:** the 6x8 font, wrapped to at most 2 lines of 21 characters
  on rows 26 and 36. **My call:** if it is longer, the second line ends with `…`.
- **Status line:** row 55, in the 6x8 font: `busy 4m`, `idle` or
  `failed 2m ago`. When busy, marching dashes fill the rest of the row.
- **Words:** always in the 6x8 font, at 1x or 2x. Never the 4x6 font.

**Rotation timing (Ethan):**

1. **Materialise, about 5 s.** Every lit pixel of the card is a speck. It
   starts up to 110 px left of the edge, at any height from -6 to 70, and
   wanders as it comes in. Its delay grows with its target x, up to 2.3 s,
   plus up to 0.4 s of random. It eases out over 1.5–2.2 s onto its pixel.
2. **Hold, 8 s.** Crisp and readable, with only the icon and dashes moving.
3. **Dematerialise, about 5 s.** Pixels leave from the left edge first: the
   delay grows with x, up to 1.6 s, plus up to 0.9 s of random. Each one
   accelerates right and drifts toward the middle row. About 55% burn out on
   the way, so the strip isn't flooded. The rest cross into the strip.
4. **Overlap.** The next card starts materialising 2 s into the exit, so it
   builds up behind the wave.

**A small stream always flows past.** 16 specks run left to right along rows
46–53, with a slight wave and faint tails. About 1 in 8 strays at any
height. A speck is never drawn on a lit pixel, so it can't cover words.
Every speck that reaches the right edge crosses into the strip.

**What rotates.** **My call:**

- Active failures first, then busy agents, then idle agents. Agents whose
  presence is `offline` are left out.
- A `task started` event moves that agent to the front of the queue. So does
  a failure card that was not there before (the newest first when several
  arrive together, ahead of a `task started` in the same update); the card
  on show finishes first.
- During setup, the rotation is the install phase cards instead, in the same
  card format.

#### Hand-off: exact in time and place (Ethan)

Every speck that leaves a square's edge toward the strip enters the strip:

- **When:** in the same frame.
- **Where:** at strip row `Y0 + y * K`, where `K = 1.31` (square pixel pitch
  about 0.23 mm, strip about 0.175 mm) and `Y0 = 64 - 32 * K`. It enters
  past the edge by its overshoot times K.
- **Speed:** its horizontal speed times K, and its vertical speed carried over.
- **After entering:** horizontal speed decays by 0.88 a frame, and it
  accelerates upward by 0.16 px per frame per frame, up to 3 px per frame.

Pulses from calls enter as 2 px specks, and dust as 1 px specks. Nothing
enters the strip from the side that didn't leave a square. A speck crossing
the bezel gap appears at once (Ethan was happy with that).

**Order within a frame:** compute both squares, then the strip, then write all
three. That way a hand-off lands in the same frame, even when a frame runs
late.

#### Frame rate and the bus

The target is 16 frames a second on all three screens, with no late frames.

**Measured on tenant-seeder-1 with the sketch:** computing a frame took
2.8 ms. Writing it took 50.8 ms, while sending whole 128-byte pages for every
changed page. 339 of 1,200 frames were late, all during transitions. **The
bus is the limit.** 400 kHz is the most the mux and panels allow.

**The service must send only the changed column span within each changed
page.** The dust is sparse, so that cuts bytes several times over. Each write
also sends its address commands in one transaction, not one byte at a time.
Measure late frames during a full rotation on the Pi, and report the count.

### Fonts and icons

- **Text: 6x8**, as built (`display/font/text6x8.txt`). It is used at 1x and
  at 2x. All words use it.
- The **4x6 art font is no longer used** for pictures. The look is drawn in
  pixels. It may be deleted or left unused: **builder's call.**
- **Icons** (`display/art/*.txt`) are plain-text pixel bitmaps: `#` for lit
  and `.` for dark, with a `size WxH` first line. Needed:
  - `busy.txt` and `idle.txt`: 16x11 figures;
  - `warning.txt`: a 16x13 triangle.
- **The Switchboard mark** is drawn from geometry in code, from the SVG's
  coordinates, so it scales cleanly.

### Animations

- **CRT warm-up** at power-up, and **CRT switch-off** going into a burn-in rest
  (as before): a bright middle line opening out with a contrast ramp, and the
  reverse.
- **Particles**, as in "The look", everywhere else.
- **Typing, dissolve and scanlines are dropped.**
- The earlier strip design (heartbeat, `OK`, `B/I/F` counts in text) is
  superseded by the stream.

### Sequences

**Power-up and welcome**, on every boot:

1. Warm-up animation on all three screens. The strip starts flowing.
2. A shows the mark. B materialises a card: `SWITCHBOARD` at 2x, `hub
   v<version>` below.
3. B runs the self-test from the install run, one line per phase in the 6x8
   font, ticking live:
   ```
   > POWER ...... OK
   > LINK ....... OK
   > SCAN ....... 12 DEV
   > REACH ...... OK
   > READY_█
   ```
4. If setup is complete: B materialises the site name and `READY`, then goes
   to the agent rotation. **Builder's call:** on boots after setup is complete, run
   a shortened version (steps 1, 2 and 4) so restarts don't take long.

**First install, until setup is complete**: the intro continues. B shows the
current phase and the next step in plain words: `Open the link on your card`
while waiting for enrol, `Create the owner account` after that. It never
shows the link or token themselves. Any install issue becomes a failure card
with its plain-words text.

**Task started**: that agent moves to the front of B's rotation and is next
to materialise. A shows an extra patched call.

**Failure**: a failure card (warning icon, what failed, the plain-words
reason) leads B's rotation for as long as it is active. **Persistent
failures** (`agent_stopped`, `install_issue`) stay until cleared.
**`command_failed`** leads the rotation for 10 minutes. The strip stutters
while any failure is active. A `cleared` event materialises a short `OK` card
once.

**Nothing to show** (no agents yet): B shows a site-name card. The strip and
A keep moving as always.

### Burn-in

- **Rest rotation (Ethan's decision)**: on a 15-minute cycle, each screen is
  switched fully off (display off command `AE`) for one minute, staggered:
  strip at minute 0, Square A at minute 5, Square B at minute 10. At most one
  is dark at a time.
- **During a rest with a failure active (my call)**: the rest still happens.
  B carries the failure in words, so when B rests, A shows the warning icon
  and a one-line reason, in the 6x8 font, in place of the mark for that
  minute. The strip keeps stuttering except during its own rest.
- **Motion does most of the work.** The strip, the dust and the calls never
  stand still.
- **Static parts move.** The mark, the cords' rows and the card's text
  position shift by one pixel every few minutes, cycling over a small square.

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
  tests run on any machine. Seed the randomness so frames are repeatable.
  Pin the **hand-off rule**: every speck that leaves a square's edge appears
  in the strip in the same frame, at `Y0 + y * K` and on the right side, and
  nothing enters the strip from the side otherwise. Pin the **rotation
  timing** (5 s, 8 s, 5 s, with a 2 s overlap) and **density from bytes per
  second**. Pin that the **bus writes only changed spans**. Snapshot tests compare rendered cards against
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
