# Hub Screens Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Drive the supplied hub's three OLEDs as one moving picture: a data stream on the strip, the animated Switchboard mark on Square A, and agent cards on Square B. The cards form from dust and blow into the stream. It is fed by the hub itself.

**Architecture:** The hub gains `DisplayFeed` (`hub/src/display.js`). It diffs the hub's own state (agents, work orders, floors, install run) each time it is read, and keeps a 100-event ring in memory. `GET /api/display` serves that feed on loopback only. A Python 3 stdlib service (`display/`) polls the endpoint every 2 s. At 16 fps it computes both squares, then the strip, so that specks leaving a square enter the strip in the same frame. It runs the rest rotation and writes only the changed column spans to the panels, through the TCA9548A mux at 400 kHz. **Revised 8 December 2026:** Tasks 5–10 follow the spec's "The look" section, which Ethan approved on the glass. The reference sketch is `docs/superpowers/specs/assets/2026-12-08-hub-screens-demo.py`.

**Tech Stack:** Node 22 (`node:test`), Python 3.11+ stdlib only (`unittest`), Debian packaging, systemd, Raspberry Pi 5 i2c-dev.

**Spec:** `docs/superpowers/specs/2026-12-07-hub-screens-design.md`

## Global Constraints

- Python: standard library only. No pip packages. Talk to `/dev/i2c-1` with `os` and `fcntl` (`I2C_SLAVE = 0x0703`), as `tenant-seeder/oled/oled.py` does.
- Mux `0x70`; panel address `0x3C`; strip on ch0 (SSD1306 128x32, portrait 32x128), Square A on ch4 and Square B on ch7 (SSD1306 128x64, charge pump `8D 14`). Copy the init sequences and orientation from `tenant-seeder/oled/oled.py` at `b1442cc`.
- GPIO17 is mux RESET; pulse it low with `pinctrl set 17 op dl`, then `pinctrl set 17 op dh`.
- Bus 400 kHz: `dtparam=i2c_arm=on,i2c_arm_baudrate=400000`, `gpio=17=op,dh`, `i2c-dev` in `/etc/modules`.
- `/api/display` answers only when `info.remoteAddress` is `127.0.0.1`, `::1` or `::ffff:127.0.0.1`. Never trust forwarding headers.
- Never send to the screens: setup token or link, install codes, floor tokens, passwords, cookies. Failed-order output: first line only, at most 60 characters.
- Words use only the 6x8 text font, at 1x or 2x; never the 4x6 font. Layout, left to right: Square B (ch7), strip (ch0), Square A (ch4). Exact look values are in the spec's "The look" section; the reference sketch shows them in motion.
- Rest: 15-minute cycle; strip off minute 0, Square A minute 5, Square B minute 10 (display-off `AE`).
- Poll every 2 s. 16 frames a second (one tick = 62.5 ms). Compute A and B before the strip in each tick. Write only changed column spans.
- Timings: B rotation is materialise 5 s, hold 8 s, dematerialise 5 s, with the next card starting 2 s into the exit; `command_failed` leads the rotation for 10 min; a stop counts as ordered if a `stop`/`restart` order for that agent was created in the last 2 min; floor quiet after 2 min.
- Hand-off: every speck that leaves a square toward the strip enters the strip in the same tick at row `Y0 + y*K` (`K = 1.31`, `Y0 = 64 - 32*K`), speed times K; nothing else enters the strip from the side.
- All randomness goes through an injected `random.Random`, so tests can seed it.
- The font and icons are original work. The mark is Switchboard's own, drawn from the geometry in `hub/public/brand/favicon-animated.svg`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **The hub restarts or the display service starts on a busy system.** The first feed read must seed silently. Without that, every busy session and old failed order fires as a new event. (Task 1 test `first refresh emits nothing`.)
2. **A long name or task title, or non-ASCII text (`é`, emoji, CJK).** It must clip with `…`, never crash; unknown characters draw as `?`. (Task 6 test `unknown and long text`.)
3. **The hub is unreachable or returns garbage JSON.** The strip slows to a trickle, B shows `waiting for hub`, and it keeps polling; it never exits. (Task 10 test `client survives bad responses`; Task 9 test `hub down`.)
4. **A panel throws I/O errors mid-animation.** Reset the mux, mark the panel down, keep the others animating, retry after 60 s. Hand-offs into a down strip are simply dropped. (Task 10 test `panel failure isolates`.)
5. **Events arrive faster than cards can show** (an all-staff memo starts 15 sessions). The rotation holds each agent once and only reorders; the strip's speck count stays bounded during a flood of hand-offs. (Task 8 test `burst reorders, no growth`; Task 7 test `hand-off flood is bounded`.)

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
| `display/sbdisplay/glyphs.py` | Font sheets (built) |
| `display/sbdisplay/draw.py` | Text at 1x/2x, `fit`/`wrap`, pixel icons |
| `display/sbdisplay/flow.py` | Network level, the strip stream, hand-offs, Square A's mark and calls |
| `display/sbdisplay/cards.py` | Agent cards, materialise/dematerialise, B's small stream, rotation order |
| `display/sbdisplay/show.py` | `Show`: composes a tick; boot, setup, rest, pixel shift, CRT warm-up/off, hub down |
| `display/sbdisplay/client.py` | Polling the hub endpoint |
| `display/font/text6x8.txt`, `display/font/art4x6.txt` | Glyph sheets |
| `display/art/{busy,idle,warning}.txt` | Pixel icons |
| `display/tests/test_*.py` | `unittest` suites |
| `packaging/files/switchboard-display.service` | Unit |
| `packaging/build.sh`, `packaging/debian/{control,postinst,prerm}`, `provider/install.sh`, `packaging/provision-pi.sh` | Shipping and Pi setup |

Run the Python tests with `python3 -m unittest discover -s display/tests -t display` from the repo root. Add `"test:display"` to the root `package.json` scripts and chain it into `"test"` (`npm test --workspaces && python3 -m unittest discover -s display/tests -t display`).

---

### Task 0: 400 kHz bus and the bench script, on tenant-seeder-1

Repo: `~/Personal/code/tenant-seeder` (HQ). Pi: `ssh tenant-seeder-1`, run `hostname` first, expect `tenant-seeder-1`.

**Files:**
- Modify: `oled/oled.py` (full-screen Square B and A, no cracked-panel layout; draws a bench test pattern)
- Modify: `CLAUDE.md`, `README.md` (Square B replaced 2026-12-07; strip lost VCC once and still answered on the bus; 400 kHz; the product display lives in `mell0Z-OS/switchboard-product` `display/`, and `tenant-seeder-oled.service` must be disabled on a Pi running the hub)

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

### Task 5: Write only changed spans (bus)

The measured limit is the bus, not the CPU: the sketch spent 50.8 ms a frame writing and 2.8 ms computing.

**Files:**
- Modify: `display/sbdisplay/bus.py`, `display/sbdisplay/fb.py`
- Test: `display/tests/test_bus.py`, `display/tests/test_fb.py`

**Interfaces:**
- Consumes/changes Task 3's `Frame`, `Bus` and `Panel`.
- Produces:
  ```python
  # fb.py
  def dirty_spans(self) -> list[tuple[int, int, int]]   # (page, first_col, last_col) per changed page, against the last mark_clean()
  # bus.py
  def command(self, *b: int) -> None                    # now ONE write: 0x00 followed by all bytes
  # Panel.flush(): for each dirty span: command(0x21, c0, c1, 0x22, p, p) in one transaction, then data(buf[p*W+c0 : p*W+c1+1])
  ```
  For the strip, spans are in stored (landscape 128x32) coordinates.
- [ ] **Step 1: Write the failing tests:**
  - `Frame(128,64)` with `px(10,3)` and `px(40,5)` gives `dirty_spans() == [(0, 10, 40)]`. After `mark_clean()` it gives `[]`. Setting a pixel already on is not dirty.
  - With `FakeBus`, `flush()` after `px(10,3)` sends one `cmd` record holding the six address bytes `0x21,10,10,0x22,0,0`, then one data write of exactly 1 byte.
  - `command(0xAE, 0xAF)` gives one write of `b"\x00\xAE\xAF"`. Check it with a fake fd or monkeypatched `os.write`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement. `dirty_spans` compares against a snapshot taken at `mark_clean()`.
- [ ] **Step 4:** Run. Expect PASS, including all earlier tests. Update any of Task 3's tests that pinned one write per command byte.
- [ ] **Step 5:** Commit: `Write only changed spans, one transaction per command`.

---

### Task 6: Text and icons (pixels)

**Files:**
- Create: `display/sbdisplay/draw.py`, `display/art/busy.txt`, `display/art/idle.txt`, `display/art/warning.txt`
- Test: `display/tests/test_draw.py`

**Interfaces:**
- Consumes: `Frame` (Task 3), `TEXT` (Task 4).
- Produces:
  ```python
  def text(frame, x: int, y: int, s: str, scale: int = 1, font=TEXT) -> int   # draws 6x8 glyphs at 1x or 2x; returns width in px; clips at the frame edge
  def fit(s: str, n: int) -> str                    # at most n chars; longer ends with '…'
  def wrap(s: str, n: int, lines: int) -> list[str] # word-wrap to n columns; the last line ends with '…' if text remains; hard-splits a word longer than n
  def load_icon(path: str) -> list[str]            # 'size WxH' first line, then H rows of '#'/'.'; ValueError on a bad size
  def icon(frame, x: int, y: int, rows: list[str]) -> None
  ```
  The icons follow the spec: `busy.txt` and `idle.txt` are 16x11 figures (filled and outlined); `warning.txt` is a 16x13 triangle with a `!`. The shapes are in the reference sketch's `ICONS`.
- [ ] **Step 1: Write the failing tests:**
  - `text(f, 0, 0, "H", 2)` lights exactly the 2x2-scaled pixels of `TEXT.glyph("H")` and returns 12.
  - `unknown and long text`: `text(Frame(128,64), 0, 0, "Zoë 🤖 漢" * 5)` does not raise. Characters missing from the font draw as `?`. `fit("drafting Q4 summary", 10) == "drafting …"`.
  - `wrap("drafting the weekly network report", 21, 2) == ["drafting the weekly", "network report"]`. `wrap("a " * 40, 21, 2)[-1].endswith("…")`.
  - Each icon file loads with its stated size, and every row is only `#` and `.`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement, and draw the three icons.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add pixel text at 1x and 2x, wrapping and the card icons`.

---

### Task 7: The stream, the mark and the hand-off

Read the spec's "The look": "Strip: the main stream", "Square A: the Switchboard mark" and "Hand-off". The reference sketch's `Dust`, `Packet`, `Lane`, `Merge`, `Call` and `ADust` classes show the approved motion. Port them, don't copy them blindly: the sketch is throwaway code with globals.

**Files:**
- Create: `display/sbdisplay/flow.py`
- Test: `display/tests/test_flow.py`

**Interfaces:**
- Consumes: `Frame`, `PortraitFrame` (Task 3).
- Produces:
  ```python
  class Level:                                   # network density
      def __init__(self, read_bytes, clock)      # read_bytes() -> int (rx+tx); clock() -> seconds
      def update(self) -> float                  # samples at most every 0.5 s; returns the smoothed level 0..1
      level: float
  def target_level(bytes_per_s: float) -> float # clamp((log10(max(b,1)) - 3) / 4, 0, 1)
  class Handoff:                                 # one speck crossing from a square
      ya: float; vx: float; vy: float; big: bool; from_left: bool; over: float
  class Stream:                                  # the strip
      def __init__(self, rng)
      def tick(self, level: float, arrivals: list[Handoff], stutter: bool = False, trickle: bool = False) -> None
      def draw(self, frame) -> None              # frame is the strip's PortraitFrame (32x128)
      merges: list                               # specks that came in from the side (bounded: oldest dropped beyond 200)
  class Mark:                                    # Square A
      def __init__(self, rng, strip_side: str = "left")   # A sits right of the strip, so its flow goes left
      def tick(self, level: float, extra_call: bool = False) -> list[Handoff]   # specks that left A's strip-side edge this tick
      def draw(self, frame, shift: tuple[int, int] = (0, 0)) -> None
  K = 1.31; def strip_row(ya: float) -> float    # Y0 + ya*K, with Y0 = 64 - 32*K
  ```
- [ ] **Step 1: Write the failing tests** (seeded `random.Random(1)`):
  - `target_level(1024) == ~0.0`, `target_level(10_000_000) == 1.0`, `target_level(0) == 0.0`. With `Level`, a step up moves 0.6 of the way per sample and a step down 0.15. Two `update()` calls 0.1 s apart sample once.
  - `hand-off lands in the same tick`: feed `Stream.tick` one `Handoff(ya=20, vx=4, vy=0, big=True, from_left=False, over=1)`. After that same tick, the drawn strip frame has a lit pixel in column 30 or 31, at row `round(strip_row(20))`, plus or minus 1.
  - `nothing else enters from the side`: with no arrivals, over 500 ticks no speck spawned by `Stream` starts outside the bottom source band. Check through the merges list and spawn positions.
  - `mark hands off every exit`: run `Mark` for 400 ticks at level 0.5. Every pulse whose head crosses the strip-side edge, and every loose speck that crosses it, appears exactly once in that tick's returned list. Count by instrumenting the actors, or assert `len(returned) == crossings`.
  - `hand-off flood is bounded`: 2,000 arrivals in one tick leave `len(stream.merges) <= 200`.
  - The mark: drawn at shift `(0,0)`, the centre bar's pixels are lit and the frame has a gap at the bottom centre. Everything stays inside 128x64 at any shift in `{0,1}`.
  - `density scales`: the lit-pixel count on the strip, averaged over 200 ticks, is larger at level 1 than at level 0.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add the data stream, the animated mark and the hand-off`.

---

### Task 8: Agent cards and the rotation

Read the spec's "Square B: the agents, one at a time" and the failure and notice rules under "Sequences". The reference sketch's `draw_card`, `card_frame` and `BDust` show the approved motion.

**Files:**
- Create: `display/sbdisplay/cards.py`
- Test: `display/tests/test_cards.py`

**Interfaces:**
- Consumes: `draw.text`, `fit`, `wrap`, `icon` (Task 6); `Handoff` (Task 7); the endpoint body (Task 2).
- Produces:
  ```python
  Card = dict  # {"kind": "busy"|"idle"|"fail"|"info", "name": str, "task": str, "status": str, "key": str}
  def cards_from(body: dict, now_ms: int) -> list[Card]   # failures first, then busy, then idle (offline left out), then notice cards; during setup, the phase cards
  def draw_card(frame, card: Card, tick: int, shift=(0, 0)) -> None   # the layout in the spec; the orbit dot, dashes and blink animate on tick
  class Rotation:
      def __init__(self, rng, fps: int = 16)
      def set_cards(self, cards: list[Card], front: str | None = None) -> None   # front: key to show next (task_started)
      def tick(self) -> list[Handoff]           # advances one tick; specks that left B's right edge this tick
      def draw(self, frame) -> None
      showing: str | None                        # key of the card fully held now, else None
  ```
  Constants: `TI = 5*fps`, `HO = 8*fps`, `TO = 5*fps`, `OV = 2*fps`. Name at 2x up to 8 characters, else 1x via `fit(name, 17)`. Task title via `wrap(task, 21, 2)`.
- [ ] **Step 1: Write the failing tests** (seeded rng, fps 16):
  - `timing`: with two cards, `showing` is `None` during ticks 0–79, is card 1 for ticks 80–207, and the second card's materialise starts at tick `80+128+32 = 240`.
  - `held card is crisp`: during the hold, the frame equals `draw_card` of that card on a blank frame, plus only B's small-stream specks. Specks never sit on a lit card pixel.
  - `every speck reaching the edge hands off`: over a full exit, the number of returned `Handoff`s equals the number of card pixels that reached x ≥ 128. Burned-out specks never cross. About 55% burn out (between 40% and 70%).
  - `burst reorders, no growth`: `set_cards` with 15 busy agents and `front` set to the 15th makes the 15th the next to materialise. The internal queue never holds more than the cards given.
  - `cards_from`: a body with one active `agent_stopped`, two busy and one idle assignment, and an offline agent gives the order fail, busy, busy, idle. The offline agent is absent. No card text contains `token`, `code` or `password` values from the body's install fields.
  - The long name `"Researcher-Assistant"` draws at 1x as `fit(...,17)`. A title that wraps beyond 2 lines ends with `…`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add agent cards that form from dust and blow into the stream`.

---

### Task 9: The show

**Files:**
- Create: `display/sbdisplay/show.py`
- Test: `display/tests/test_show.py`

**Interfaces:**
- Consumes: `Panel` (Tasks 3 and 5), `Level`, `Stream`, `Mark` (Task 7), `Rotation`, `cards_from` (Task 8).
- Produces:
  ```python
  class Show:
      def __init__(self, panels: dict[str, "Panel"], level: "Level", rng, state_dir: str, wall=time.time, fps: int = 16)
      def update(self, body: dict | None) -> None   # newest feed body; None means the hub is not answering
      def tick(self) -> None                         # one frame: A and B first, then the strip with this tick's hand-offs; draws into panel frames
      mode: str                                      # "boot" | "setup" | "running" | "hub_down"
      def resting(self) -> str | None                # "strip" at minute%15 == 0, "a" at 5, "b" at 10
  ```
  Behaviour, from the spec:
  - **Boot:** CRT warm-up on all three (a centre line opening out while contrast ramps). A shows the mark. B shows a `SWITCHBOARD` / `hub v<version>` card, then the self-test lines in 6x8 (`> SCAN ....... 12 DEV` style), then the site name and `READY`, then the rotation. On later boots (marker file `welcomed` in `state_dir`), skip the self-test lines.
  - **Setup:** the rotation's cards are the phase cards (`Open the link on your card` at `ready`, `Create the owner account` at `enrol`). An `install_issue` gives a fail card.
  - **Running:** `Rotation.set_cards(cards_from(body))`. A `task_started` event sets `front` to that agent, and A gets an `extra_call`. A `cleared` event gives one short `OK` card.
  - **Failure active:** the strip gets `stutter=True`.
  - **Hub down:** the strip gets `trickle=True`. B shows a single `waiting for hub` card. A keeps the mark.
  - **Rest:** the resting panel gets a CRT switch-off, then `power(False)`, and the rest of the show keeps running. Hand-offs into a resting strip are dropped. If B rests while a failure is active, A shows the warning icon and a one-line reason in place of the mark.
  - **Pixel shift:** the mark and the card text shift by `(dx, dy)` in `{0,1}`, changed every 4 minutes.
- [ ] **Step 1: Write the failing tests** with `FakeBus` panels, a fake `Level` and fake clocks:
  - `boot to running`: a body with `complete: true` reaches `running` within 40 s of ticks. Somewhere along the way, B's frame has held the site name (check by comparing against `draw.text` of it on a blank frame region).
  - `setup shows next step`: phase `ready` leads to a held card whose task text is `Open the link on your card`. No frame ever draws the body's setup link or token string.
  - `same-tick hand-off through the show`: when `Mark.tick` returns a hand-off on tick n, the strip frame on tick n has the speck. Use a stubbed `Mark` that returns one known `Handoff`.
  - `rest rotation`: the wall clock at minute 5 gives `resting() == "a"` and A got `power(False)`. At minute 6, A got `power(True)`. At minute 10 with an active failure, A's frame shows the warning icon.
  - `hub down`: `update(None)` gives mode `hub_down`, and the strip was ticked with `trickle=True`.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement `Show`.
- [ ] **Step 4:** Run. Expect PASS.
- [ ] **Step 5:** Commit: `Add the screen show: boot, setup, rotation, rest and hub down`.

---

### Task 10: Client, main loop, failure isolation, preview

**Files:**
- Create: `display/sbdisplay/client.py`, `display/switchboard_display.py`
- Test: `display/tests/test_client.py`, `display/tests/test_main.py`

**Interfaces:**
- Produces:
  ```python
  # client.py
  class Client:
      def __init__(self, url: str = "http://127.0.0.1:7420/api/display", timeout: float = 1.5)
      def poll(self) -> dict | None   # merges events since the last cursor; resets the cursor when next < since (hub restarted); None on any error
  # switchboard_display.py
  def run(bus, show_factory, client, clock, sleep, max_ticks: int | None = None) -> int
  def main(argv: list[str]) -> int    # flags: --preview DIR (write PNG frames, no hardware), --seconds N, --url
  ```
  The main loop:
  - Poll every 2 s (32 ticks). Tick at 16 fps against a deadline; when late, skip the sleep but don't skip ticks.
  - Flush every panel that's up.
  - At start, wait up to 30 s for `/dev/i2c-1`. If the mux is absent, log `no screens: mux 0x70 not found` and return 0.
  - Strip contrast is `0x8F`; the squares use `0x40`.
  - On an `OSError` from a panel: call `bus.reset_mux()` (logging a non-zero exit), set `panel.up = False`, and log it. Retry `init()` 60 s later. The other panels keep running.
  - Log a late-frame count once a minute.
  - `--preview` writes PNGs, all three panels side by side in physical order (B, strip, A), using `zlib` and `struct`.
- [ ] **Step 1: Write the failing tests:**
  - `client survives bad responses`: a local `http.server` returns, in turn, 500, `not json`, a timeout and a valid body. `poll()` gives `None`, `None`, `None`, then a dict. The cursor advances only on the valid body. A later body with `next` below the cursor resets it.
  - `no mux exits 0`: `FakeBus(mux=False)` makes `run()` return 0 and touch no panel.
  - `panel failure isolates`: `FakeBus(raise_on={7})` after tick 10. A and the strip keep getting writes, and ch7 is retried after 960 ticks.
- [ ] **Step 2:** Run. Expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the whole Python suite and `npm test` from the root. Expect all PASS. Then run `python3 display/switchboard_display.py --preview <scratch>/preview --seconds 20 --url http://127.0.0.1:1` (hub down). It should write PNGs showing the trickle, the mark and `waiting for hub`.
- [ ] **Step 5:** Commit: `Run the screen show against the hub, with preview and panel isolation`.

---

### Task 11: Packaging and provisioning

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

### Task 12: Bench install and on-Pi check (tenant-seeder-1)

The Pi has `switchboard 0.1.6` installed, `/etc/switchboard/role`, and the hub unit disabled. It has no clone of `mell0Z-OS/switchboard-product` (private repo).

- [ ] **Step 1 (ask Ethan first: adds a key to GitHub):** on the Pi, `ssh-keygen -t ed25519 -f ~/.ssh/switchboard_deploy -N ""`; from HQ, `gh repo deploy-key add - --repo mell0Z-OS/switchboard-product --title tenant-seeder-1-ro` with the public key (read-only). In the Pi's `~/.ssh/config`, add `Host github-switchboard` with `HostName github.com` and `IdentityFile ~/.ssh/switchboard_deploy`. Then `git clone git@github-switchboard:mell0Z-OS/switchboard-product.git ~/Projects/switchboard` and check out the feature branch.
- [ ] **Step 2:** On the Pi (`hostname` gives `tenant-seeder-1`): `packaging/build.sh 0.9.0` builds arm64 and amd64; `sudo dpkg -i packaging/dist/switchboard_0.9.0_arm64.deb`; check `cat /etc/switchboard/role` gives `hub`; `sudo systemctl disable --now tenant-seeder-oled.service`; `sudo systemctl enable --now switchboard-hub.service switchboard-display.service`.
- [ ] **Step 3:** `curl -s 127.0.0.1:7420/api/display | head -c 300` gives the JSON body; `curl -s -o /dev/null -w '%{http_code}' http://192.168.0.240:7420/api/display` from HQ gives `403`.
- [ ] **Step 4:** Ethan watches and confirms on the glass: the boot sequence; the setup step text; the agent rotation and the hand-offs into the strip; a task started (run a Claude Code session on a floor) jumping to the front; a failure card (`systemctl stop` an agent on a floor) and the strip's stutter; the density rising under load (push data at the Pi from HQ); a pulled strip VCC jumper (the other two keep going; the strip comes back within 60 s of reconnecting); `systemctl stop switchboard-hub` (trickle and `waiting for hub`). Check `journalctl -u switchboard-display` for the late-frame count during a full rotation. Leave it 30 minutes to see both rest rotations.
- [ ] **Step 5:** Record what was seen in the spec's Status line and in `tenant-seeder/CLAUDE.md`; commit both.
