# Hub Screens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Drive the supplied hub's three OLEDs with a CRT-terminal-style display of setup progress, agent tasks and failures, fed by the hub itself.

**Architecture:** The hub gains `DisplayFeed` (`hub/src/display.js`). It diffs the hub's own state (agents, work orders, floors, install run) each time it is read, and keeps a 100-event ring in memory. `GET /api/display` serves that feed on loopback only. A Python 3 stdlib service (`display/`) polls the endpoint every 2 s. It renders a character grid (6x8 text cells, 4x6 art cells) into per-panel framebuffers, runs the animations and the rest rotation, and writes changed pages to the panels through the TCA9548A mux at 400 kHz.

**Tech Stack:** Node 22 (`node:test`), Python 3.11+ stdlib only (`unittest`), Debian packaging, systemd, Raspberry Pi 5 i2c-dev.

**Spec:** `docs/superpowers/specs/2026-12-07-hub-screens-design.md`

## Global Constraints

- Python: standard library only. No pip packages. Talk to `/dev/i2c-1` with `os` and `fcntl` (`I2C_SLAVE = 0x0703`), as `tenant-seeder/oled/oled.py` does.
- Mux `0x70`; panel address `0x3C`; strip on ch0 (SSD1306 128x32, portrait 32x128), Square A on ch4 and Square B on ch7 (SSD1306 128x64, charge pump `8D 14`). Copy the init sequences and orientation from `tenant-seeder/oled/oled.py` at `b1442cc`.
- GPIO17 is mux RESET; pulse it low with `pinctrl set 17 op dl`, then `pinctrl set 17 op dh`.
- Bus 400 kHz: `dtparam=i2c_arm=on,i2c_arm_baudrate=400000`, `gpio=17=op,dh`, `i2c-dev` in `/etc/modules`.
- `/api/display` answers only when `info.remoteAddress` is `127.0.0.1`, `::1` or `::ffff:127.0.0.1`. Never trust forwarding headers.
- Never send to the screens: setup token or link, install codes, floor tokens, passwords, cookies. Failed-order output: first line only, at most 60 characters.
- Text cell 6x8: a square is 21x8, the strip 5x16. Art cell 4x6: a square is 32x10.
- Rest: 15-minute cycle; strip off minute 0, Square A minute 5, Square B minute 10 (display-off `AE`).
- Poll every 2 s. About 20 fps while animating. Write nothing when nothing changes.
- Timings: task card holds 20 s, or 8 s each when queued; more than 3 waiting gives a `+N more` card; `command_failed` shows 10 min; a stop counts as ordered if a `stop`/`restart` order for that agent was created in the last 2 min; floor quiet after 2 min.
- Art and font are original work. No copied logos.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **The hub restarts or the display service starts on a busy system.** The first feed read must seed silently. Without that, every busy session and old failed order fires as a new event. (Task 1 test `first refresh emits nothing`.)
2. **A long name or task title, or non-ASCII text (`é`, emoji, CJK).** It must clip or scroll, never crash; unknown characters draw as `?`. (Task 5 test `unknown and long text`.)
3. **The hub is unreachable or returns garbage JSON.** Show `HUB?` and keep polling; never exit. (Task 8 test `client survives bad responses`.)
4. **A panel throws I/O errors mid-animation.** Reset the mux, mark the panel down, keep the others animating, retry after 60 s. (Task 8 test `panel failure isolates`.)
5. **Events arrive faster than cards can show** (an all-staff memo starts 15 sessions). Queue collapses to `+N more`; no unbounded growth. (Task 7 test `burst collapses`.)

---

## File Structure

| File | Responsibility |
| --- | --- |
| `hub/src/display.js` | `DisplayFeed`: diff state into events; build the endpoint body |
| `hub/src/app.js` | Route `GET /api/display`; construct the feed |
| `hub/test/display.test.js` | Feed and endpoint tests |
| `display/switchboard_display.py` | Entry point: args, main loop |
| `display/sbdisplay/bus.py` | `Bus` (i2c-dev + mux + reset), `FakeBus`, panel init and page writes |
| `display/sbdisplay/fb.py` | `Frame` (landscape) and `PortraitFrame`, dirty-page tracking, contrast |
| `display/sbdisplay/glyphs.py` | Font sheets, character grid drawing, art loading |
| `display/sbdisplay/anim.py` | Animation frame generators |
| `display/sbdisplay/show.py` | `Show`: the state machine (boot, setup, cards, idle, rest, pixel shift) |
| `display/sbdisplay/client.py` | Polling the hub endpoint |
| `display/font/text6x8.txt`, `display/font/art4x6.txt` | Glyph sheets |
| `display/art/{logo,agent,warning}.txt` | Images |
| `display/tests/test_*.py` | `unittest` suites |
| `packaging/files/switchboard-display.service` | Unit |
| `packaging/build.sh`, `packaging/debian/{control,postinst,prerm}`, `provider/install.sh`, `packaging/provision-pi.sh` | Shipping and Pi setup |

Run the Python tests with `python3 -m unittest discover -s display/tests -t display` from the repo root. Add `"test:display"` to the root `package.json` scripts and chain it into `"test"` (`npm test --workspaces && python3 -m unittest discover -s display/tests -t display`).

---

### Task 0: 400 kHz bus and the bench script, on tenant-seeder-1

Repo: `~/Personal/code/tenant-seeder` (HQ). Pi: `ssh tenant-seeder-1`, run `hostname` first, expect `tenant-seeder-1`.

**Files:**
- Modify: `oled/oled.py` (full-screen Square B and A, no cracked-panel layout; draws a bench test pattern)
- Modify: `CLAUDE.md`, `README.md` (Square B replaced 2026-12-07; strip lost VCC once and still answered on the bus; 400 kHz; the product display lives in `mellonbot/switchboard` `display/`, and `tenant-seeder-oled.service` must be disabled on a Pi running the hub)

- [ ] **Step 1:** On the Pi: `sudo cp /boot/firmware/config.txt /boot/firmware/config.txt.bak-2026-12-07-pre-400k`, then change the `dtparam=i2c_arm=on` line to `dtparam=i2c_arm=on,i2c_arm_baudrate=400000`. Check: `grep -n i2c_arm /boot/firmware/config.txt` shows exactly one line, with the baud rate.
- [ ] **Step 2:** Reboot, then check `xxd -p /sys/class/i2c-adapter/i2c-1/of_node/clock-frequency`. Expect `00061a80` (400000).
- [ ] **Step 3:** Edit `oled.py`: squares draw a full-frame pattern (a border rectangle plus `SQUARE A` / `SQUARE B` centred, and the channel number), with the same text sizes. Remove the cracked-B comments. Keep failure isolation as it is.
- [ ] **Step 4:** Commit and push from HQ; `git pull` on the Pi; `sudo systemctl restart tenant-seeder-oled`. Expect `journalctl -u tenant-seeder-oled -b` to show all three `drawn`. Ethan confirms all three show the pattern edge to edge.
- [ ] **Step 5:** Commit message: `Draw both squares full screen and run the bus at 400 kHz`.

---

### Task 1: `DisplayFeed` diffing (hub)

**Files:**
- Create: `hub/src/display.js`
- Test: `hub/test/display.test.js`

**Interfaces:**
- Consumes: `registry.agents(now) -> { agents: [{ id, machine, name, status, assignments: [{ id, title, status }], detail }] }`; `registry.history(now) -> { commands: [{ id, agentId, agentName, action, state, createdAt, finishedAt, output }] }`; `auth.floors() -> [{ id, revokedAt, lastReport }]`; `install.view() -> { phase, events, issues: [{ code, text }], devices: [], complete }`; `site.name()`; `ISSUES` from `shared/install-report.js` (`.blocking`).
- Produces:
  ```js
  export class DisplayFeed {
    constructor({ registry, auth, install, site, version, clock = Date.now, size = 100 })
    refresh(now)          // diff and append events; the first call seeds and emits nothing
    view(since = 0, now)  // calls refresh(now), then returns the endpoint body (Task 2 shape)
  }
  // event: { seq, at, kind: "task_started" | "failure" | "cleared",
  //          sub?, agent?, machine?, task?, action?, reason?, code? }
  ```

Rules (from the spec, exact):
- `task_started`: an assignment with `status === "busy"` whose previous status for the same `(agentId, assignment id)` was not `busy`, including a new id. `task = assignment.title`. For agents with an empty `assignments`, `stopped`/`unknown` to `running` fires, with `task = agent.detail || ""`.
- `failure/command_failed`: a command with `state === "failed"` whose id was not seen failed before. `reason` = first line of `output`, at most 60 characters. `action` = `command.action`.
- `failure/agent_stopped`: `running` to `stopped`, unless a command with `action` in `stop`/`restart`, `agentId` equal, and `createdAt >= now - 120000` exists. Active until that agent is `running` again or gone, then `cleared`.
- `failure/install_issue`: an issue code that is newly listed, where `ISSUES[code].blocking` is true or the code is `temperature_high`/`power_low`. `reason` = the issue text. When it is no longer listed, `cleared`.
- Notices (no event; part of `view()`): `floor_quiet` for floors with `revokedAt == null`, `lastReport != null` and `now - lastReport >= 120000`; `agent_unknown` for agents with `status === "unknown"`; the other non-blocking install issues.

- [ ] **Step 1: Write the failing tests** in `hub/test/display.test.js`. Use a stub registry, auth, install and site (plain objects with the methods above returning mutable fixtures), and a time variable.
  - `first refresh emits nothing`: fixtures with one busy assignment, one failed command and one blocking issue. After `refresh(t)`, `view(0, t).events` has length 0.
  - `assignment going busy fires task_started`: seed idle, then set it busy; `events[0]` deep-equals `{ seq: 1, at: t2, kind: "task_started", agent: "Researcher", machine: "service-bot", task: "drafting Q4 summary" }`.
  - `new busy assignment fires; staying busy does not fire again`.
  - `service agent stopped to running fires task_started with detail`.
  - `failed command fires once with a clipped first line`: output `"boom\nmore"` gives `reason: "boom"`; a 100-character line gives a reason of length 60; a second refresh adds nothing.
  - `ordered stop is not a failure`: a stop command created 30 s earlier means no event. With the order 3 minutes old, `failure/agent_stopped` fires; running again fires `cleared`.
  - `blocking issue fires and clears; non-blocking issue is only a notice`: `no_link` gives failure then cleared; `mdns_quiet` gives no event and appears in `view().notices` as `{ sub: "mdns_quiet", text }`.
  - `quiet floor is a notice after 2 minutes`: `lastReport = t - 119999` gives no notice; `t - 120000` gives `{ sub: "floor_quiet", machine: "laptop", since: lastReport }`. A revoked floor, and one with no reports, give nothing.
  - `ring keeps the last 100`: 150 events leaves `events.length === 100` and the first `seq === 51`.
- [ ] **Step 2:** `cd hub && node --test test/display.test.js`. Expect FAIL: cannot find `../src/display.js`.
- [ ] **Step 3:** Implement `DisplayFeed` in `hub/src/display.js`. Keep the previous snapshot as maps keyed `agentId`, `agentId|assignmentId` and command id, plus a set of active failure keys (`agent_stopped:<agentId>`, `install_issue:<code>`).
- [ ] **Step 4:** `node --test test/display.test.js`. Expect PASS. Then `npm test` in `hub/`: all pass.
- [ ] **Step 5:** Commit `hub/src/display.js hub/test/display.test.js`: `Add the display feed: screen events from the hub's own state`.

---

### Task 2: `GET /api/display` (hub)

**Files:**
- Modify: `hub/src/app.js` (construct `new DisplayFeed({ registry, auth, install: installRun, site, version, clock })` beside `installRun`; add the route to `routes`; expose `display` on the returned app object next to `install`)
- Test: `hub/test/display.test.js` (endpoint cases, using the `hub()` harness pattern from `hub/test/api.test.js`)

**Interfaces:**
- Consumes: `DisplayFeed.view(since, now)` (Task 1).
- Produces the body:
  ```
  { site, version,
    install: { phase, events, issues: [{code,text}], devices: <count>, complete },
    counts: { busy, idle, failures, unknown, floors, floorsQuiet },
    active: [ { kind: "failure", sub, agent?, machine?, code?, reason, since } ],
    notices: [ { sub, machine?, agent?, text?, since? } ],
    events: [ ...seq > since ], next: <last seq + 1> }
  ```
  `busy`/`idle` count assignments. `failures` = `active.length` plus `command_failed` events from the last 10 minutes. `install.devices` is a count; never names or addresses.

- [ ] **Step 1: Write the failing tests:**
  - `display answers on loopback`: `call(app, "/api/display", {}, { remoteAddress: "127.0.0.1" })` gives 200, and the body has the keys `site, version, install, counts, active, notices, events, next`. Same for `"::1"` and `"::ffff:127.0.0.1"`.
  - `display refuses the LAN`: `LAN` gives 403 `{ error: "forbidden" }`. Loopback carrying `x-forwarded-for: 192.168.1.50` still gives 200 (the header is ignored); LAN carrying `x-forwarded-for: 127.0.0.1` still gives 403. Assert all three.
  - `display leaks no secrets`: after setup with a setup token, an issued floor join code, and a floor report with token `TOKEN`, `JSON.stringify(body)` contains none of: the setup token, the join code, `TOKEN`, `PASSWORD`, `"ip"`.
  - `since filters events`: with 3 events, `?since=2` returns only seq 2 and 3, and `next === 4`. A bad `since` (`abc`, `-5`) is treated as 0.
- [ ] **Step 2:** `node --test test/display.test.js`. Expect the endpoint cases to FAIL with 404.
- [ ] **Step 3:** Add `"GET /api/display": (request, info, url) => ...` to `routes` in `hub/src/app.js`. The loopback check is on `info.remoteAddress` only.
- [ ] **Step 4:** `npm test` in `hub/`. Expect all PASS.
- [ ] **Step 5:** Commit: `Serve the display feed to the screens on loopback only`.

---

### Task 3: Bus, panels and framebuffers (Python)

**Files:**
- Create: `display/sbdisplay/__init__.py` (empty), `display/sbdisplay/bus.py`, `display/sbdisplay/fb.py`
- Test: `display/tests/test_bus.py`, `display/tests/test_fb.py`

**Interfaces:**
- Produces:
  ```python
  # fb.py
  class Frame:                      # landscape, page-addressed like SSD1306 RAM
      def __init__(self, w: int, h: int)
      w: int; h: int; buf: bytearray
      def clear(self) -> None
      def px(self, x: int, y: int, on: bool = True) -> None   # out-of-range is ignored
      def get(self, x: int, y: int) -> bool
      def dirty_pages(self) -> list[int]                      # pages changed since mark_clean()
      def mark_clean(self) -> None
      def copy_from(self, other: "Frame") -> None
  class PortraitFrame(Frame):       # logical 32x128, stored as 128x32 (mapping X = 127 - y, Y = x, from oled.py)
      def __init__(self)

  # bus.py
  class Bus:                        # real hardware
      def __init__(self, path: str = "/dev/i2c-1")
      def select(self, ch: int | None) -> None
      def command(self, *b: int) -> None
      def data(self, payload: bytes) -> None                  # chunks of up to 1024 bytes, each prefixed 0x40
      def reset_mux(self) -> None                             # pinctrl pulse on GPIO17
      def mux_present(self) -> bool
  class FakeBus:                    # tests; records ("select", ch) / ("cmd", b) / ("data", bytes); raise_on: set of channels
  PANELS = {"strip": 0, "a": 4, "b": 7}
  class Panel:
      def __init__(self, bus, name: str)                      # picks init sequence and Frame/PortraitFrame by name
      frame: Frame; up: bool; contrast: int
      def init(self) -> None
      def flush(self) -> None                                 # writes dirty pages only: 0x21 col range, 0x22 page p..p, data
      def set_contrast(self, v: int) -> None                  # 0x81 v, only if changed
      def power(self, on: bool) -> None                       # 0xAF / 0xAE
  ```
- [ ] **Step 1: Write the failing tests:**
  - `test_fb.py`: `px` sets the right byte (`Frame(128,64).px(3,10)` sets `buf[128+3] == 0x04`); `PortraitFrame.px(0,0)` sets bit 0 of byte 127; `dirty_pages` after one `px` at y=10 is `[1]`; after `mark_clean()` it is `[]`; out-of-range is ignored.
  - `test_bus.py`, with `FakeBus`: `Panel(bus,"a").init()` records `("select",4)` and then the init bytes, including `0x8D, 0x14`; `flush()` with only page 1 dirty sends exactly one data write of 128 bytes; a second `flush()` sends no data; `set_contrast(0x40)` twice sends one `0x81`.
- [ ] **Step 2:** `python3 -m unittest discover -s display/tests -t display`. Expect FAIL with an import error.
- [ ] **Step 3:** Implement. Init sequences and orientation are copied from `oled.py`. Drive level is a `Panel` constructor default (`contrast=0x40`), changeable later.
- [ ] **Step 4:** Run the tests. Expect PASS.
- [ ] **Step 5:** Commit: `Add the screen bus, panels and framebuffers`.

---

### Task 4: Font sheets (Python data + loader)

**Files:**
- Create: `display/font/text6x8.txt`, `display/font/art4x6.txt`, `display/sbdisplay/glyphs.py` (loader part)
- Test: `display/tests/test_glyphs.py`

Sheet format, one glyph per block:
```
== A
.##...
#..#..
#..#..
####..
#..#..
#..#..
......
......
```
`== <char>` header (`== space` for space); then `h` rows of `w` characters (`#` on, `.` off). Coverage, both sheets: printable ASCII 0x20-0x7E including real lowercase; `░ ▒ ▓ █ ▀ ▄ ▌ ▐ ─ │ ┌ ┐ └ ┘ ├ ┤ ┬ ┴ ┼ ▲ ● ♥ · …`. Shades are dither patterns that tile: `░` 25% on, `▒` a 50% checkerboard, `▓` 75%, aligned so adjacent cells continue the pattern.

**Interfaces:**
- Produces:
  ```python
  class Font:
      def __init__(self, path: str)
      w: int; h: int
      def glyph(self, ch: str) -> list[str]   # rows of '#'/'.'; unknown -> the '?' glyph
  TEXT: Font   # loaded from text6x8.txt
  ART: Font    # loaded from art4x6.txt
  ```
- [ ] **Step 1: Write the failing tests:** every listed character is present in both sheets; every glyph has exactly `h` rows of `w` characters; `glyph("é") == glyph("?")`; `▒` tiled 2x2 has no two horizontally adjacent on-pixels across the cell boundary (the checkerboard continues).
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Draw the sheets: chunky and terminal-like, original glyphs. Then write the loader.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add the screen fonts: terminal text and shade art`.

---

### Task 5: Character grid and art (Python)

**Files:**
- Modify: `display/sbdisplay/glyphs.py`
- Create: `display/art/logo.txt`, `display/art/agent.txt`, `display/art/warning.txt`
- Test: `display/tests/test_glyphs.py`

**Interfaces:**
- Produces:
  ```python
  class Grid:                         # a character grid over a Frame
      def __init__(self, frame, font: Font, ox: int = 0, oy: int = 0)
      cols: int; rows: int
      def put(self, col: int, row: int, text: str, scan: bool = False) -> int   # returns chars drawn; clips at cols; scan blanks odd pixel rows
      def clear_cells(self, col: int, row: int, n: int) -> None
  def fit(text: str, width: int) -> str            # clip with '…' when longer
  def load_art(path: str) -> tuple[Font, list[str]]  # first line 'cell 4x6' or 'cell 6x8'; returns the font and the lines
  def draw_art(frame, art, ox: int = 0, oy: int = 0) -> None
  ```
  Art sizes: `logo.txt` up to 32x10 art cells; `agent.txt` and `warning.txt` up to 12x10 art cells, so they fit on Square A's left with room for a caption.
- [ ] **Step 1: Write the failing tests:**
  - `Grid(Frame(128,64), TEXT)` has `cols == 21` and `rows == 8`; on the strip's `PortraitFrame`, `cols == 5` and `rows == 16`.
  - `put(0,0,"Hi")` lights exactly the pixels of glyphs `H` and `i`.
  - `unknown and long text`: `put(0,0,"Zoë 🤖 漢" * 5)` returns 21 and does not raise; `fit("drafting Q4 summary", 10) == "drafting …"`.
  - Each art file loads; every line fits its size limit; every character is in its font.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement, and draw the three art files (original).
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add the character grid and the first art`.

---

### Task 6: Animations (Python)

**Files:**
- Create: `display/sbdisplay/anim.py`
- Test: `display/tests/test_anim.py`

**Interfaces:**
- Produces generators, each yielding `(frame_contents: Frame, contrast: int)` per step at 20 fps (one step = 50 ms). The caller copies the frame into `panel.frame`.
  ```python
  def warm_up(target: Frame, level: int, steps: int = 10)    # centre line opens out to full; contrast 0 -> level
  def switch_off(source: Frame, level: int, steps: int = 10) # collapse to centre line, then centre dot, then contrast to 0
  def type_out(grid_draw, text: str, col: int, row: int, cps: int = 30)  # one char per step-batch; blinking '█' cursor at 2 Hz
  def dissolve(source: Frame, grid: "Grid", steps_per_shade: int = 2)  # each lit cell: █ ▓ ▒ ░ space
  def flicker(level: int, dips: int = 3)                      # contrast dips to level//4 for one step each, spaced by 3 steps
  ```
- [ ] **Step 1: Write the failing tests:** `warm_up` first frame has only the centre row(s) lit and contrast 0; last frame equals the target and contrast equals level; `switch_off` last frame is blank with contrast 0, and the second-to-last has one lit cell area at centre; `type_out("abc")` frames reveal 1, 2, 3 characters in order; `flicker(64)` yields contrasts that include 16 and end at 64; every generator is finite (fewer than 200 steps).
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add the CRT animations`.

---

### Task 7: The show (state machine)

**Files:**
- Create: `display/sbdisplay/show.py`
- Test: `display/tests/test_show.py`

**Interfaces:**
- Consumes: the endpoint body (Task 2), `Panel` (Task 3), `Grid`, `draw_art`, `fit` (Task 5), the animations (Task 6).
- Produces:
  ```python
  class Show:
      def __init__(self, panels: dict[str, "Panel"], art_dir: str, clock=time.monotonic, wall=time.time)
      def update(self, body: dict | None) -> None   # newest feed body; None means the hub is not answering
      def step(self) -> bool                         # advance one 50 ms tick, draw into panel frames; True if anything changed
      mode: str                                      # "boot" | "setup" | "running" | "hub_down"
      def resting(self) -> str | None                # which panel is resting now, by wall-clock minute in the 15-minute cycle
  ```
  Behaviour, all from the spec:
  - **Boot:** warm-up on all panels; A shows the logo; B types `SWITCHBOARD HUB v<version>`, then one line per install phase seen (`> POWER ...... OK` style, `SCAN` shows `<n> DEV`). If `install.complete`, B types the site name and `READY`, then goes to `running`. Otherwise it goes to `setup`. The first boot is the full intro. Later boots, known from a marker file in `$STATE_DIRECTORY` (`welcomed`), skip the per-phase lines.
  - **Setup:** B shows the phase and the next step: `ready` gives `Open the link on your card`; `enrol` gives `Create the owner account`. Each active `install_issue` becomes a failure card.
  - **Strip:** heartbeat `♥` toggling once a second while the hub answers; `OK`, `!` (any active failure) or `HUB?`; then `B n`, `I n`, `F n`. During setup it shows the phase name instead of the counts.
  - **Cards:** `task_started` gives warm-up on A and B, A draws `agent.txt`, B types name / `on <machine>` / title, then a 20 s hold (8 s each when more are queued), then switch-off. With more than 3 queued, the remainder becomes one `+N more` card.
  - **Failure:** flicker on enter; A draws `warning.txt`; B types what failed and the reason. Persistent ones (from `active`) return after any task card; `command_failed` is shown for 10 min after its event, then only counted. `cleared` gives a short `OK` card (3 s).
  - **Idle:** squares at contrast 0x08; a drifting site name (B) and a slow `░` drift (A); notices as one dim line on B.
  - **Rest:** `resting()` is `"strip"` when `(minute % 15) == 0`, `"a"` at 5, `"b"` at 10, otherwise `None`. A resting panel gets `power(False)`. If A rests during a failure, B shows the words; if B rests, A shows the warning with a one-line reason on its bottom text row.
  - **Pixel shift:** static content offset by `(dx, dy)` in `{0,1}`, changed every 4 minutes.
  - **Hub down:** strip `HUB?`; squares show a dim `waiting for hub` card.
- [ ] **Step 1: Write the failing tests**, using fake panels (`FakeBus`) and fake clocks:
  - `boot to running`: a body with `complete: true`; stepping until the mode changes gives `running` in under 400 steps; B's frame contains the site name somewhere along the way. Check with a helper that renders the grid text back by matching glyphs.
  - `setup shows next step`: phase `ready` gives B text containing `Open the link on your card`; it never contains the string `token`.
  - `scanlines on headlines`: `Grid.put(..., scan=True)` leaves every odd pixel row of the cell dark (checked in Task 5's test file).
  - `task card lifecycle`: one `task_started` event goes through enter, hold for 20 s (400 steps), exit; afterwards A's frame is idle-dim (contrast 0x08).
  - `burst collapses`: 15 events in one body give 3 cards plus a `+12 more` card; the queue length never exceeds 4.
  - `failure persists and returns`: an active `agent_stopped` plus a later `task_started` gives the task card, then the failure card again; after `cleared`, the `OK` card and then idle.
  - `rest rotation`: wall clock at minute 5 gives `resting() == "a"` and A got `power(False)`; at minute 6, A got `power(True)`; at minute 5 with an active failure, B shows the reason.
  - `hub down`: `update(None)` gives the strip text `HUB?`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement `Show`.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add the screen show: boot, setup, cards, idle and rest`.

---

### Task 8: Client, main loop, failure isolation, preview

**Files:**
- Create: `display/sbdisplay/client.py`, `display/switchboard_display.py`
- Test: `display/tests/test_client.py`, `display/tests/test_main.py`

**Interfaces:**
- Produces:
  ```python
  # client.py
  class Client:
      def __init__(self, url: str = "http://127.0.0.1:7420/api/display", timeout: float = 1.5)
      def poll(self) -> dict | None   # merges events since the last cursor; None on any error (connection, status, JSON)
  # switchboard_display.py
  def run(bus, show_factory, client, clock, sleep, max_ticks: int | None = None) -> int
  def main(argv: list[str]) -> int    # flags: --preview DIR (write PNG frames, no hardware), --preview-art, --url
  ```
  Main loop: poll every 2 s (40 ticks); `show.step()` every 50 ms; flush only changed panels. If the mux is absent at start, log one line `no screens: mux 0x70 not found` and return 0. On `OSError` from a panel: `bus.reset_mux()`, `panel.up = False`, log it; retry `init()` 60 s later. Other panels keep running.
  `--preview` writes PNGs with `zlib` and `struct` (stdlib), one per changed frame, all three panels side by side.
- [ ] **Step 1: Write the failing tests:**
  - `client survives bad responses`: a local `http.server` on a free port, returning in turn 500, `not json`, a timeout, and a valid body. `poll()` gives `None`, `None`, `None`, then a dict; the cursor advances only on the valid body.
  - `no mux exits 0`: `FakeBus(mux=False)` makes `run()` return 0 and touch no panel.
  - `panel failure isolates`: `FakeBus(raise_on={7})` after tick 10; A and the strip keep getting writes; ch7 is retried after 1200 ticks.
  - `idle writes nothing`: with a steady body and the show idle, 100 ticks give zero `data` writes once the drift step is excluded. Use a show stub that returns `False` from `step()`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the whole Python suite and `npm test` from the root. Expect all PASS. Then `python3 display/switchboard_display.py --preview /tmp/claude-preview --url http://127.0.0.1:1` (hub down) writes PNGs showing `HUB?`.
- [ ] **Step 5:** Commit: `Run the screen show against the hub, with preview and panel isolation`.

---

### Task 9: Packaging and provisioning

**Files:**
- Create: `packaging/files/switchboard-display.service`
- Modify: `packaging/build.sh` (copy `display/` minus `tests/` into `$APP/display`; install the unit with the others), `packaging/debian/control` (`Recommends: python3`), `packaging/debian/postinst` (role `hub`: `systemctl enable switchboard-display.service` and `try-restart` it), `packaging/debian/prerm` (stop and disable it on remove), `provider/install.sh` (enable it with the hub unit on line 65), `packaging/provision-pi.sh` (a new step after install: back up `config.txt` as `config.txt.bak-<date>-switchboard`, then idempotently add `dtparam=i2c_arm=on,i2c_arm_baudrate=400000` replacing any `dtparam=i2c_arm=` line, add `gpio=17=op,dh`, and add `i2c-dev` to `/etc/modules`)

Unit:
```ini
[Unit]
Description=Switchboard hub screens
After=switchboard-hub.service
Wants=switchboard-hub.service

[Service]
Type=simple
User=switchboard
Group=switchboard
SupplementaryGroups=i2c gpio
ExecStart=/usr/bin/python3 -I /opt/switchboard/app/display/switchboard_display.py
Restart=on-failure
RestartSec=10
StateDirectory=switchboard-display
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

- [ ] **Step 1:** Write the files above.
- [ ] **Step 2:** `packaging/build.sh 0.0.1` on HQ. Then `dpkg-deb -c packaging/dist/switchboard_0.0.1_arm64.deb | grep -E "display/|switchboard-display.service"`. Expect `opt/switchboard/app/display/switchboard_display.py`, the `sbdisplay/*.py`, `font/*.txt` and `art/*.txt` files, no `tests/`, and `lib/systemd/system/switchboard-display.service`.
- [ ] **Step 3:** `sh -n packaging/provision-pi.sh` (syntax). Run the config edit block twice against a copy of a sample `config.txt` in the scratchpad; the second run changes nothing (`diff` is empty).
- [ ] **Step 4:** Commit: `Ship the screen service with the hub and set up the bus at provisioning`.

---

### Task 10: Bench install and on-Pi check (tenant-seeder-1)

The Pi has `switchboard 0.1.6` installed, `/etc/switchboard/role`, and the hub unit disabled. It has no clone of `mellonbot/switchboard` (private repo).

- [ ] **Step 1 (ask Ethan first: adds a key to GitHub):** on the Pi, `ssh-keygen -t ed25519 -f ~/.ssh/switchboard_deploy -N ""`; from HQ, `gh repo deploy-key add - --repo mellonbot/switchboard --title tenant-seeder-1-ro` with the public key (read-only). In the Pi's `~/.ssh/config`, add `Host github-switchboard` with `HostName github.com` and `IdentityFile ~/.ssh/switchboard_deploy`. Then `git clone git@github-switchboard:mellonbot/switchboard.git ~/Projects/switchboard` and check out the feature branch.
- [ ] **Step 2:** On the Pi (`hostname` gives `tenant-seeder-1`): `packaging/build.sh 0.9.0` builds arm64 and amd64; `sudo dpkg -i packaging/dist/switchboard_0.9.0_arm64.deb`; check `cat /etc/switchboard/role` gives `hub`; `sudo systemctl disable --now tenant-seeder-oled.service`; `sudo systemctl enable --now switchboard-hub.service switchboard-display.service`.
- [ ] **Step 3:** `curl -s 127.0.0.1:7420/api/display | head -c 300` gives the JSON body; `curl -s -o /dev/null -w '%{http_code}' http://192.168.0.240:7420/api/display` from HQ gives `403`.
- [ ] **Step 4:** Ethan watches and confirms on the glass: the boot sequence; the setup step text; a task card (run a Claude Code session on a floor, or post a fake floor report from the Pi with a floor token); a failure card (`systemctl stop` an agent on a floor); a pulled strip VCC jumper (the other two keep going; the strip comes back within 60 s of reconnecting); `systemctl stop switchboard-hub` (`HUB?`). Leave it 30 minutes to see both rest rotations.
- [ ] **Step 5:** Record what was seen in the spec's Status line and in `tenant-seeder/CLAUDE.md`; commit both.
