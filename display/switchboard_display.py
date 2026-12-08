#!/usr/bin/env python3
"""The Switchboard hub screens: polls the hub, runs the show and keeps the three OLEDs drawn.

    switchboard_display.py                      the service: /dev/i2c-1, the hub on 127.0.0.1:7420
    switchboard_display.py --preview DIR        no hardware: write PNGs of all three panels into DIR
        --seconds N                             stop after N seconds (a preview defaults to 20)
        --url URL                               the hub's display endpoint
        --state-dir DIR                         where the `welcomed` marker lives

The loop does 16 ticks a second against a deadline, polls the hub every 2 s, and flushes every panel that is
up. It never skips a tick; a tick that finishes late just skips its sleep. A panel whose bus write fails is
isolated: the mux is reset (GPIO17), the panel is marked down and left alone, init() is tried again 60 s
later, and the other two carry on. No mux, no device: log one line and exit 0 so a hub without screens is quiet.

The hub is only called down after 3 failed polls in a row (about 6 s): until then the last good body is handed
to the show again, so one slow answer does not flash `waiting for hub`. SIGTERM and SIGINT end the loop cleanly,
and on the way out every panel that is up is cleared and switched off, so `systemctl stop` never leaves a frozen
frame on the glass.
"""
from __future__ import annotations

import argparse
import logging
import os
import random
import signal
import struct
import sys
import tempfile
import threading
import time
import zlib

# Run as `python3 -I script`, Python puts neither the script's folder nor the current one on sys.path.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from sbdisplay.bus import PANELS, Bus, FakeBus, Panel      # noqa: E402
from sbdisplay.client import URL, Client                    # noqa: E402
from sbdisplay.flow import Level                            # noqa: E402
from sbdisplay.show import REST_AT, Show                    # noqa: E402

log = logging.getLogger("sbdisplay.main")

FPS = 16
FRAME = 1 / FPS
POLL_TICKS = 2 * FPS                     # the hub is asked every 2 s
HUB_DOWN_POLLS = 3                       # failed polls in a row before the show is told the hub is down
RETRY_TICKS = 60 * FPS                   # a panel that failed gets init() again after 60 s
MAX_LAG = 1.0                            # more than this behind, the schedule starts again from now
REPORT_SECONDS = 60                      # the late-frame count goes to the journal once a minute
I2C_DEV = "/dev/i2c-1"
WAIT_SECONDS = 30                        # how long to wait for the device at start
# Drive for equal brightness to the eye (8 December): Square A is from another batch and runs brighter.
CONTRAST = {"strip": 0x30, "a": 0x50, "b": 0x8F}
PRECHARGE = {"strip": 0xF1, "a": 0xA2, "b": 0xF1}
STATE_DIR = "/var/lib/switchboard-display"

# --preview pictures
PREVIEW_EVERY = 8                        # ticks between PNGs: two a second
PREVIEW_SECONDS = 20
SCALE = 4                                # PNG pixels per panel pixel
GAP = 8                                  # panel pixels of backdrop between and around the panels
BACKDROP = 0x30                          # glass that is off is 0; lit pixels are 0xFF
PHYSICAL = ("b", "strip", "a")           # left to right, as mounted
PREVIEW_BYTES_PER_S = 100_000            # the preview's network level: about 0.5


# ---------------------------------------------------------------- the network level

def default_iface(route: str = "/proc/net/route") -> str:
    """The default-route interface (the first line whose Destination is 00000000), else eth0."""
    try:
        with open(route) as f:
            next(f, None)                                   # the header line
            for line in f:
                cols = line.split()
                if len(cols) > 1 and cols[1] == "00000000":
                    return cols[0]
    except OSError:
        pass
    return "eth0"


class NetBytes:
    """read_bytes for flow.Level: rx + tx bytes of the default-route interface, as a counter that never jumps.

    A different interface (the route moved, or the first one came up late) carries on from the value so far,
    so it does not look like a burst of traffic. Any error reads as the last good value, so the rate is 0,
    and is logged once until a read works again.
    """

    def __init__(self, net: str = "/sys/class/net", route: str = "/proc/net/route"):
        self.net, self.route = net, route
        self._iface, self._offset, self._value = None, 0, 0
        self._complained = False

    def __call__(self) -> int:
        try:
            iface = default_iface(self.route)
            total = 0
            for name in ("rx_bytes", "tx_bytes"):
                with open(os.path.join(self.net, iface, "statistics", name)) as f:
                    total += int(f.read())
        except (OSError, ValueError) as e:
            if not self._complained:
                self._complained = True
                log.warning("cannot read the network counters, the strip will read idle: %r", e)
            return self._value
        self._complained = False
        if iface != self._iface:
            self._iface, self._offset = iface, self._value - total
        self._value = total + self._offset
        return self._value


# ---------------------------------------------------------------- the loop

def clear_and_power_off(panels: dict) -> None:
    """Blank every panel that is up and switch its display off (0xAE), so nothing is left burning into the glass.

    A panel that is down is left alone: its bus may be jammed, and touching it would stop the others. One that
    fails now is logged and skipped. This never raises and never resets the mux.
    """
    for name, panel in panels.items():
        if not panel.up:
            continue
        try:
            panel.frame.clear()
            panel.frame.mark_all_dirty()                    # send every page, even one that is already blank
            panel.flush()
        except OSError as e:
            log.warning("panel %s: clearing failed on the way out: %s", name, e)
        try:                                                # power off alone stops burn-in: tried regardless
            panel.power(False)
        except OSError as e:
            log.warning("panel %s: power off failed on the way out: %s", name, e)


def run(bus, show_factory, client, clock, sleep, max_ticks: int | None = None, on_tick=None, stop=None) -> int:
    """Run the screens until `max_ticks` ticks have been done or `stop` is set (None: for ever). Returns the exit
    status. Whichever way it ends, every panel that is up is cleared and powered off first.

    `show_factory(panels)` makes the Show from the three panels ({"strip", "a", "b"} -> Panel). `clock()` is
    seconds, `sleep(seconds)` waits. `on_tick(n, panels)`, if given, is called after each tick's flush. `stop`,
    if given, is an Event-like (`is_set()`); the tick in hand is finished and then the loop ends.
    """
    if not bus.mux_present():
        log.info("no screens: mux 0x70 not found")
        return 0
    panels = {name: Panel(bus, name, contrast=CONTRAST[name], precharge=PRECHARGE[name]) for name in PANELS}
    show = show_factory(panels)
    retry_at: dict[str, int] = {}                           # panel -> the tick it is tried again

    def fail(name: str, why: str, tick: int) -> None:
        """A panel went wrong: free the bus, leave the panel down, and try it again in 60 s."""
        panels[name].up = False
        retry_at[name] = tick + RETRY_TICKS
        code = bus.reset_mux()
        log.warning("panel %s is down (%s); mux reset%s; trying it again in %d s", name, why,
                    " failed, pinctrl exit %d" % code if code else "", RETRY_TICKS // FPS)

    for name, panel in panels.items():
        try:
            panel.init()
        except OSError as e:
            fail(name, "init failed: %s" % e, 0)

    tick, late, frames = 0, 0, 0
    show.on_fault = lambda name: fail(name, "a command was refused", tick)   # at once: the next panel's command needs the bus free
    misses, last_good = 0, None                             # failed polls in a row, and the newest good body
    deadline = reported = clock()
    try:
        while not (stop and stop.is_set()) and (max_ticks is None or tick < max_ticks):
            if tick % POLL_TICKS == 0:
                body = client.poll()
                if body is not None:
                    misses, last_good = 0, body
                    show.update(body)
                else:
                    misses += 1
                    if misses >= HUB_DOWN_POLLS:
                        show.update(None)
                    elif last_good is not None:             # not down yet: the same body again changes nothing
                        show.update(last_good)
            for name in [n for n, due in retry_at.items() if tick >= due]:
                del retry_at[name]
                try:
                    panels[name].init()                     # leaves the panel up, with its whole frame to send
                    log.info("panel %s is back", name)
                except OSError as e:
                    fail(name, "init failed: %s" % e, tick)
            show.tick()
            for name in show.faulted:                       # a command the show sent was refused; it logged why
                fail(name, "a command was refused", tick)
            show.faulted.clear()
            for name, panel in panels.items():
                if panel.up:
                    try:
                        panel.flush()
                    except OSError as e:
                        fail(name, "write failed: %s" % e, tick)
            if on_tick:
                on_tick(tick, panels)

            tick += 1
            frames += 1
            deadline += FRAME
            now = clock()
            if now > deadline:                              # late: no sleep, but the next tick is still run
                late += 1
                if now - deadline > MAX_LAG:                # stalled (a hung hub, a suspend): do not sprint to catch up
                    deadline = now
            else:
                sleep(deadline - now)
            if now - reported >= REPORT_SECONDS:
                log.info("%d of %d frames late in the last minute", late, frames)
                reported, late, frames = now, 0, 0
        if stop and stop.is_set():
            log.info("stopping: clearing the screens")
    finally:
        clear_and_power_off(panels)
    return 0


def wait_for(path: str, seconds: float, sleep=time.sleep, clock=time.monotonic, exists=os.path.exists) -> bool:
    """True once `path` exists, waiting up to `seconds` for it (the i2c device can come up after the service)."""
    end = clock() + seconds
    while not exists(path):
        if clock() >= end:
            return False
        sleep(1)
    return True


# ---------------------------------------------------------------- --preview

def _chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))


def compose(panels: dict) -> tuple[int, int, list[bytearray]]:
    """The three panels side by side in physical order (B, the strip drawn portrait, A) as greyscale rows.

    The squares are centred vertically on the strip, as they are mounted. Lit pixels are 0xFF, glass that is
    off is 0, and the backdrop round the panels is BACKDROP.
    """
    frames = [panels[n].frame for n in PHYSICAL]
    w = GAP + sum(f.w + GAP for f in frames)
    h = 2 * GAP + max(f.h for f in frames)
    rows = [bytearray([BACKDROP]) * w for _ in range(h)]
    x0 = GAP
    for f in frames:
        y0 = (h - f.h) // 2
        for y in range(f.h):
            row = rows[y0 + y]
            for x in range(f.w):
                row[x0 + x] = 0xFF if f.get(x, y) else 0
        x0 += f.w + GAP
    return w, h, rows


def frame_png(panels: dict, scale: int = SCALE) -> bytes:
    """A greyscale PNG of compose(panels), each pixel `scale` times as big each way."""
    w, h, rows = compose(panels)
    raw = bytearray()
    for row in rows:
        wide = bytearray(w * scale)
        for i in range(scale):
            wide[i::scale] = row
        raw += (b"\x00" + wide) * scale                     # filter 0, then the row `scale` times
    head = struct.pack(">IIBBBBB", w * scale, h * scale, 8, 0, 0, 0, 0)
    idat = zlib.compress(bytes(raw), 6)
    return b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", head) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def calm_start(wall: float, seconds: float) -> float:
    """`wall`, or the start of a later minute, so that no panel's rest (strip, A and B in minutes 0, 5 and 10
    of every 15) falls inside the `seconds` that follow: a preview should show the screens, not a dark one."""
    t = wall
    for _ in range(15):
        first, last = int(t // 60), int((t + seconds) // 60)
        if not any(m % 15 in REST_AT for m in range(first, last + 1)):
            return t
        t = (first + 1) * 60
    return wall


def preview(url: str, out: str, seconds: float) -> int:
    """Run the show on a FakeBus in simulated time, as fast as it computes, writing a PNG every 8 ticks."""
    os.makedirs(out, exist_ok=True)
    bus = FakeBus()
    now, wall0 = [0.0], calm_start(time.time(), seconds)

    def sleep(s):
        now[0] += s

    def counter():
        return int(PREVIEW_BYTES_PER_S * now[0])

    with tempfile.TemporaryDirectory() as state:              # a fresh one, so every preview is a first boot
        def factory(panels):
            return Show(panels, Level(counter, lambda: now[0]), random.Random(1), state, wall=lambda: wall0 + now[0])

        def on_tick(n, panels):
            bus.log.clear()
            if n % PREVIEW_EVERY == 0:
                with open(os.path.join(out, "frame-%05d.png" % n), "wb") as f:
                    f.write(frame_png(panels))

        code = run(bus, factory, Client(url), lambda: now[0], sleep, max_ticks=round(seconds * FPS), on_tick=on_tick)
    log.info("preview: wrote %d PNGs to %s", len([n for n in os.listdir(out) if n.startswith("frame-")]), out)
    return code


# ---------------------------------------------------------------- the service

def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="switchboard_display", description="The Switchboard hub screens.")
    ap.add_argument("--preview", metavar="DIR", help="no hardware: write PNGs of the three panels into DIR")
    ap.add_argument("--seconds", type=float,
                    help="stop after this many seconds (a preview defaults to %d)" % PREVIEW_SECONDS)
    ap.add_argument("--url", default=URL, help="the hub's display endpoint (default %(default)s)")
    ap.add_argument("--state-dir", default=os.environ.get("STATE_DIRECTORY") or STATE_DIR,
                    help="where the `welcomed` marker lives (default $STATE_DIRECTORY, else %(default)s)")
    args = ap.parse_args(argv)
    if args.preview:
        return preview(args.url, args.preview, PREVIEW_SECONDS if args.seconds is None else args.seconds)

    if not wait_for(I2C_DEV, WAIT_SECONDS):
        log.info("no screens: %s not found", I2C_DEV)
        return 0
    try:
        bus = Bus(I2C_DEV)
    except OSError as e:                                      # it is there but this user may not open it: a setup fault
        log.error("cannot open %s: %s", I2C_DEV, e)
        return 1

    def factory(panels):
        return Show(panels, Level(NetBytes(), time.monotonic), random.Random(), args.state_dir)

    stop = threading.Event()
    previous = {sig: signal.signal(sig, lambda *_: stop.set()) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        ticks = None if args.seconds is None else round(args.seconds * FPS)
        return run(bus, factory, Client(args.url), time.monotonic, time.sleep, max_ticks=ticks, stop=stop)
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        bus.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    sys.exit(main(sys.argv[1:]))
