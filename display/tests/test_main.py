import logging
import os
import random
import re
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zlib
from unittest import mock

import switchboard_display as sd
from sbdisplay.bus import FakeBus, Panel
from sbdisplay.show import Show
from tests.test_show import JamBus

# Keep the warnings these tests provoke off stderr (the ones that matter are checked with assertLogs).
logging.getLogger("sbdisplay").addHandler(logging.NullHandler())

FPS = 16
FRAME = 1 / FPS
# A wall-clock time in minute 2 of a 15-minute cycle: nothing rests, and the pixel shift stays (0, 0) for a while.
BASE = (1_765_100_000 // 14_400 + 1) * 14_400 + 2 * 60
MIN = 60


class Time:
    """A clock that only moves when the loop sleeps (or a test says so)."""

    def __init__(self):
        self.now = 0.0
        self.slept = []

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.slept.append(seconds)
        self.now += seconds


class Hub:
    """A client: hands out `bodies` in turn (None: the hub is down) and notes when each poll came."""

    def __init__(self, time, bodies=(None,), cost=None):
        self.time, self.bodies, self.cost, self.polls = time, list(bodies), cost or {}, []

    def poll(self):
        n = len(self.polls)
        self.polls.append(self.time.now)
        self.time.now += self.cost.get(n, 0)
        return self.bodies[min(n, len(self.bodies) - 1)]


class FakeLevel:
    def update(self):
        return 0.3


class Part:
    """Stands in for the stream, the mark and the rotation: draws one pixel that moves every tick, so
    every panel has something new to flush every tick."""

    shift = (0, 0)
    showing = None

    def __init__(self):
        self.n = 0

    def tick(self, *args, **kwargs):
        self.n += 1
        return []

    def draw(self, frame):
        frame.px(self.n % frame.w, 0)

    def set_cards(self, cards, front=None):
        pass


class Rig:
    """run() against a FakeBus, a fake clock and a fake hub, with a quick Show. Records what each tick wrote."""

    def __init__(self, test, bus=None, bodies=(None,), cost=None, wall=BASE, quick=True):
        self.bus = bus or FakeBus()
        self.time = Time()
        self.hub = Hub(self.time, bodies, cost)
        self.panels, self.show, self.wall, self.quick = {}, None, wall, quick
        self.state = tempfile.TemporaryDirectory()
        test.addCleanup(self.state.cleanup)
        self.marks = []                  # len(bus.log) after each tick
        self.up = []                     # {name: panel.up} after each tick
        self.modes = []                  # show.mode after each tick
        self.updates = []                # what show.update() was given, in turn
        self.each = None

    def factory(self, panels):
        self.panels = panels
        self.show = Show(panels, FakeLevel(), random.Random(1), self.state.name, wall=lambda: self.wall, fps=FPS)
        update = self.show.update
        self.show.update = lambda body: (self.updates.append(body), update(body))
        if self.quick:
            self.show.stream, self.show.mark, self.show.rotation = Part(), Part(), Part()
        return self.show

    def on_tick(self, n, panels):
        self.marks.append(len(self.bus.log))
        self.up.append({k: p.up for k, p in panels.items()})
        self.modes.append(self.show.mode)
        if self.each:
            self.each(n)

    def run(self, ticks, stop=None):
        return sd.run(self.bus, self.factory, self.hub, self.time.clock, self.time.sleep, max_ticks=ticks,
                      on_tick=self.on_tick, stop=stop)

    def writes(self, first, last):
        """{mux channel: how many of the ticks first..last (inclusive) sent it display data}."""
        out = {}
        for t in range(first, last + 1):
            sel, got = None, set()
            for kind, v in self.bus.log[(self.marks[t - 1] if t else 0):self.marks[t]]:
                if kind == "select":
                    sel = v
                elif kind == "data":
                    got.add(sel)
            for ch in got:
                out[ch] = out.get(ch, 0) + 1
        return out

    def selects(self, ch, first, last):
        lo = self.marks[first - 1] if first else 0
        return sum(1 for e in self.bus.log[lo:self.marks[last]] if e == ("select", ch))


def init_sequences(bus, ch):
    """The init sequences (they start with display off, 0xAE, then 0xD5) that went to mux channel `ch`."""
    sel, found = None, []
    for kind, v in bus.log:
        if kind == "select":
            sel = v
        elif kind == "cmd" and sel == ch and v[:2] == b"\xae\xd5":
            found.append(v)
    return found


def init_commands(bus, ch):
    """How many init sequences went to mux channel `ch`."""
    return len(init_sequences(bus, ch))


def leaving(rig):
    """{mux channel: [(kind, bytes), ...]}: what each panel was sent after the last tick, in order."""
    out, sel = {}, None
    for kind, v in rig.bus.log[rig.marks[-1]:]:
        if kind == "select":
            sel = v
        else:
            out.setdefault(sel, []).append((kind, v))
    return out


def late_reports(cm):
    return [tuple(map(int, m.groups())) for r in cm.records
            if (m := re.search(r"(\d+) of (\d+) frames late", r.getMessage()))]


class RunTests(unittest.TestCase):
    def test_no_mux_exits_zero_and_touches_no_panel(self):
        bus = FakeBus(mux=False)
        made = []
        with self.assertLogs("sbdisplay.main", level="INFO") as cm:
            code = sd.run(bus, made.append, Hub(Time()), lambda: 0.0, lambda s: None, max_ticks=5)
        self.assertEqual(code, 0)
        self.assertEqual(bus.log, [])
        self.assertEqual(made, [])
        self.assertIn("no screens: mux 0x70 not found", [r.getMessage() for r in cm.records])

    def test_starts_every_panel_and_gives_the_strip_its_own_contrast(self):
        rig = Rig(self)
        self.assertEqual(rig.run(20), 0)
        self.assertEqual({n: p.up for n, p in rig.panels.items()}, {"strip": True, "a": True, "b": True})
        self.assertEqual({n: p.contrast for n, p in rig.panels.items()}, {"strip": 0x30, "a": 0x50, "b": 0x8F})
        self.assertEqual({n: p.precharge for n, p in rig.panels.items()}, {"strip": 0xF1, "a": 0xA2, "b": 0xF1})
        for ch, name in ((0, "strip"), (4, "a"), (7, "b")):                  # and that is what went to the glass
            (init,) = init_sequences(rig.bus, ch)
            self.assertIn(bytes([0x81, sd.CONTRAST[name], 0xD9, sd.PRECHARGE[name], 0xDB, 0x40]), init, name)
        self.assertEqual({ch: init_commands(rig.bus, ch) for ch in (0, 4, 7)}, {0: 1, 4: 1, 7: 1})
        self.assertEqual(rig.writes(10, 19), {0: 10, 4: 10, 7: 10})       # all three flush every tick

    def test_polls_every_two_seconds_and_hands_the_body_to_the_show(self):
        body = {"site": "Home", "next": 1}
        rig = Rig(self, bodies=[None, body, body])
        rig.run(97)
        self.assertEqual(rig.hub.polls, [0.0, 2.0, 4.0, 6.0])
        self.assertEqual(rig.updates, [body, body, body])         # the first poll failed: not enough to call it down

    def test_ticks_at_16_fps_against_a_deadline(self):
        rig = Rig(self)
        rig.run(50)
        self.assertEqual(len(rig.marks), 50)
        self.assertEqual(rig.time.slept, [FRAME] * 50)
        self.assertAlmostEqual(rig.time.now, 50 * FRAME)

    def test_a_late_tick_skips_its_sleep_but_no_tick_is_dropped(self):
        rig = Rig(self, cost={0: 0.3})              # the first poll takes 0.3 s: ticks 0-3 finish past their deadlines
        ticks = []
        rig.each = ticks.append
        with self.assertLogs("sbdisplay.main", level="INFO") as cm:
            rig.run(1000)
        self.assertEqual(ticks, list(range(1000)))
        self.assertEqual(len(rig.time.slept), 1000 - 4)
        self.assertAlmostEqual(rig.time.now, 1000 * FRAME)   # and it caught up: it never ran behind from there on
        self.assertEqual([late for late, _ in late_reports(cm)], [4])

    def test_a_long_stall_is_not_fast_forwarded(self):
        rig = Rig(self, cost={0: 5.0})              # the hub hangs for 5 s: one late frame, then back on the beat
        with self.assertLogs("sbdisplay.main", level="INFO") as cm:
            rig.run(1100)
        self.assertEqual(len(rig.marks), 1100)
        self.assertEqual(len(rig.time.slept), 1099)
        self.assertEqual([late for late, _ in late_reports(cm)], [1])

    def test_logs_the_late_frame_count_once_a_minute(self):
        rig = Rig(self)
        with self.assertLogs("sbdisplay.main", level="INFO") as cm:
            rig.run(2 * 60 * FPS + 10)
        reports = late_reports(cm)
        self.assertEqual(len(reports), 2)
        for late, frames in reports:
            self.assertEqual(late, 0)
            self.assertAlmostEqual(frames, 60 * FPS, delta=1)

    def test_a_panel_that_fails_is_isolated_and_retried_after_960_ticks(self):
        rig = Rig(self)
        jam = rig.bus.raise_on

        def each(n):
            if n == 10:
                jam.add(7)                      # B starts failing on the next tick
            if n == 500:
                jam.discard(7)
        rig.each = each
        with self.assertLogs("sbdisplay.main", level="WARNING") as cm:
            rig.run(1000)
        down = next(n for n, up in enumerate(rig.up) if not up["b"])
        back = next(n for n, up in enumerate(rig.up) if n > down and up["b"])
        self.assertEqual(down, 11)
        self.assertEqual(back - down, 960)
        self.assertEqual(rig.bus.resets, 1)
        self.assertTrue(all(up["a"] and up["strip"] for up in rig.up))
        gap = rig.writes(down + 1, back - 1)
        self.assertEqual(gap, {0: 959, 4: 959})                      # B was left alone; the others wrote every tick
        self.assertEqual(rig.selects(7, down + 1, back - 1), 0)
        self.assertEqual(init_commands(rig.bus, 7), 2)               # at the start, and the retry
        self.assertGreater(rig.writes(back + 1, 999).get(7, 0), 0)   # and B is drawn on again
        self.assertTrue(any("panel b" in r.getMessage() for r in cm.records))

    def test_a_retry_that_fails_again_is_tried_again_960_ticks_later(self):
        rig = Rig(self)
        rig.each = lambda n: rig.bus.raise_on.add(7) if n == 10 else None
        with self.assertLogs("sbdisplay.main", level="WARNING"):
            rig.run(1940)
        self.assertEqual([n for n in range(12, 1940) if rig.selects(7, n, n)], [971, 1931])
        self.assertEqual(rig.bus.resets, 3)                    # the first failure, then each failed retry
        self.assertFalse(rig.panels["b"].up)
        self.assertGreater(rig.writes(1890, 1939)[0], 0)
        self.assertGreater(rig.writes(1890, 1939)[4], 0)

    def test_a_panel_that_will_not_start_does_not_stop_the_others(self):
        rig = Rig(self, bus=FakeBus(raise_on={0}))
        with self.assertLogs("sbdisplay.main", level="WARNING"):
            rig.run(30)
        self.assertEqual(rig.up[-1], {"strip": False, "a": True, "b": True})
        self.assertEqual(rig.writes(10, 29), {4: 20, 7: 20})

    def test_a_command_the_show_could_not_send_is_isolated_like_a_failed_flush(self):
        # B rests in minute 10: its first tick is a switch-off, a contrast command, which the jam refuses.
        rig = Rig(self, wall=BASE + 8 * MIN)
        jam = rig.bus.raise_on
        orig = rig.factory

        def factory(panels):
            show = orig(panels)
            tick, once = show.tick, []

            def jammed_tick():
                if not once:
                    once.append(1)
                    jam.add(7)
                tick()
            show.tick = jammed_tick
            return show

        rig.each = lambda n: jam.discard(7) if n == 100 else None
        with self.assertLogs("sbdisplay.main", level="WARNING"):
            sd.run(rig.bus, factory, rig.hub, rig.time.clock, rig.time.sleep, max_ticks=1000, on_tick=rig.on_tick)
        self.assertEqual([up["b"] for up in rig.up[:2]], [False, False])
        self.assertEqual(rig.show.faulted, [])                      # drained
        self.assertEqual(rig.bus.resets, 1)
        self.assertFalse(rig.up[959]["b"])
        self.assertTrue(rig.up[960]["b"])
        self.assertTrue(all(up["a"] and up["strip"] for up in rig.up))

    def test_a_panel_that_jams_the_bus_in_warm_up_is_reset_before_the_next_panel_is_touched(self):
        bus = JamBus()
        rig = Rig(self, bus=bus)
        orig = rig.factory

        def factory(panels):
            show = orig(panels)
            tick, once = show.tick, []

            def faulty_tick():
                if not once:
                    once.append(1)
                    bus.faulty = True                                # the strip goes bad as warm-up starts
                tick()
            show.tick = faulty_tick
            return show

        with self.assertLogs("sbdisplay.main", level="WARNING") as cm:
            sd.run(bus, factory, rig.hub, rig.time.clock, rig.time.sleep, max_ticks=40, on_tick=rig.on_tick)
        self.assertEqual(rig.up[0], {"strip": False, "a": True, "b": True})
        self.assertTrue(all(up["a"] and up["b"] for up in rig.up), "the healthy panels were never marked down")
        self.assertEqual(bus.resets, 1)
        self.assertEqual(len([r for r in cm.records if "is down" in r.getMessage()]), 1)
        reset_at = bus.log.index(("reset", None))
        warm = [i for i, (kind, v) in enumerate(bus.log) if kind == "cmd" and len(v) == 2 and v[0] == 0x81]
        self.assertTrue(warm and min(warm) > reset_at, "no panel's warm-up command went out before the reset")

    def test_a_non_zero_pinctrl_exit_is_logged(self):
        class Stuck(FakeBus):
            def reset_mux(self):
                super().reset_mux()
                return 1

        rig = Rig(self, bus=Stuck())
        rig.each = lambda n: rig.bus.raise_on.add(7) if n == 5 else None
        with self.assertLogs("sbdisplay.main", level="WARNING") as cm:
            rig.run(20)
        self.assertTrue(any("pinctrl exit 1" in r.getMessage() for r in cm.records))

    def test_one_or_two_failed_polls_keep_showing_the_last_good_body(self):
        body, newer = {"site": "Home", "next": 1}, {"site": "Home", "next": 2}
        rig = Rig(self, bodies=[body, None, None, None, None, newer])     # polls at ticks 0, 32, 64, 96, 128, 160
        rig.run(192)
        self.assertEqual(rig.updates, [body, body, body, None, None, newer])
        self.assertNotIn("hub_down", rig.modes[:96])                      # two misses (ticks 32, 64): still the last body
        self.assertEqual(rig.modes[96], "hub_down")                       # the third miss, tick 96
        self.assertEqual(set(rig.modes[96:160]), {"hub_down"})
        self.assertNotEqual(rig.modes[160], "hub_down")                   # and it is back as soon as the hub answers

    def test_a_good_body_starts_the_count_again(self):
        body = {"site": "Home", "next": 1}
        rig = Rig(self, bodies=[body, None, None, body, None, None, body])
        rig.run(7 * 32)
        self.assertEqual(rig.updates, [body] * 7)
        self.assertNotIn("hub_down", rig.modes)

    def test_before_any_good_body_the_hub_is_called_down_only_after_three_failed_polls(self):
        rig = Rig(self, bodies=[None])                                    # the hub never answers
        rig.run(4 * 32)
        self.assertEqual(rig.updates, [None, None])                       # the third poll (tick 64), and the fourth
        self.assertEqual(set(rig.modes[:64]), {"boot"})                   # the show has heard nothing yet
        self.assertEqual(set(rig.modes[64:]), {"hub_down"})

    def test_a_stop_flag_ends_the_loop_and_every_panel_that_is_up_is_cleared_and_powered_off(self):
        rig = Rig(self)
        stop = threading.Event()
        rig.each = lambda n: stop.set() if n == 20 else None
        with self.assertLogs("sbdisplay.main", level="INFO") as cm:
            self.assertEqual(rig.run(None, stop), 0)
        self.assertEqual(len(rig.marks), 21)                              # the tick in hand was finished, then it stopped
        out = leaving(rig)
        self.assertEqual(out.keys(), {0, 4, 7})
        for ch, name in ((0, "strip"), (4, "a"), (7, "b")):
            sent = out[ch]
            data = [v for kind, v in sent if kind == "data"]
            self.assertEqual(sum(map(len, data)), len(rig.panels[name].frame.buf))   # every page went out ...
            self.assertFalse(any(any(v) for v in data))                              # ... blank
            self.assertEqual(sent[-1], ("cmd", b"\xae"))                              # and the display is off
            self.assertFalse(any(rig.panels[name].frame.buf))
        self.assertEqual(rig.bus.resets, 0)                               # the mux is left alone
        self.assertIn("stopping: clearing the screens", [r.getMessage() for r in cm.records])

    def test_the_screens_are_blanked_when_a_run_ends_by_its_tick_count_too(self):
        rig = Rig(self)
        rig.run(10)
        self.assertEqual({ch: sent[-1] for ch, sent in leaving(rig).items()}, dict.fromkeys((0, 4, 7), ("cmd", b"\xae")))

    def test_a_crash_still_blanks_the_screens(self):
        rig = Rig(self)

        def each(n):
            if n == 5:
                raise RuntimeError("boom")
        rig.each = each
        with self.assertRaises(RuntimeError):
            rig.run(50)
        self.assertEqual({ch: sent[-1] for ch, sent in leaving(rig).items()}, dict.fromkeys((0, 4, 7), ("cmd", b"\xae")))

    def test_a_panel_that_fails_on_the_way_out_is_skipped_and_the_others_are_still_blanked(self):
        rig = Rig(self)
        stop = threading.Event()

        def each(n):
            if n == 20:
                rig.bus.raise_on.add(4)                                   # A starts failing just as it is told to stop
                stop.set()
        rig.each = each
        with self.assertLogs("sbdisplay.main", level="WARNING") as cm:
            self.assertEqual(rig.run(None, stop), 0)                      # no exception
        out = leaving(rig)
        self.assertEqual(out.keys(), {0, 7})                              # A took nothing, the strip before it and B after did
        self.assertEqual([sent[-1] for sent in out.values()], [("cmd", b"\xae")] * 2)
        self.assertEqual(sum("panel a" in r.getMessage() for r in cm.records), 2)    # the clear and the power off
        self.assertEqual(rig.bus.resets, 0)

    def test_a_panel_that_is_down_is_not_touched_on_the_way_out(self):
        rig = Rig(self)
        stop = threading.Event()

        def each(n):
            if n == 10:
                rig.bus.raise_on.add(7)                                   # B fails on tick 11 and is down from then
            if n == 100:
                stop.set()
        rig.each = each
        with self.assertLogs("sbdisplay.main", level="WARNING"):
            self.assertEqual(rig.run(None, stop), 0)
        tail = rig.bus.log[rig.marks[-1]:]
        self.assertNotIn(("select", 7), tail)
        self.assertEqual({ch: sent[-1] for ch, sent in leaving(rig).items()}, dict.fromkeys((0, 4), ("cmd", b"\xae")))
        self.assertEqual(rig.bus.resets, 1)                               # the failure's own reset, none on the way out

    def test_the_real_show_runs_all_three_panels_through_boot_with_the_hub_down(self):
        rig = Rig(self, quick=False)
        rig.run(200)
        self.assertEqual(rig.show.mode, "hub_down")
        self.assertTrue(all(rig.up[-1].values()))
        self.assertEqual(rig.writes(150, 199).keys(), {0, 4, 7})


class NetBytesTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.route = os.path.join(self.dir.name, "route")
        self.net = os.path.join(self.dir.name, "net")

    def nic(self, name, rx, tx):
        d = os.path.join(self.net, name, "statistics")
        os.makedirs(d, exist_ok=True)
        for k, v in (("rx_bytes", rx), ("tx_bytes", tx)):
            with open(os.path.join(d, k), "w") as f:
                f.write("%d\n" % v)

    def routes(self, *rows):
        head = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
        with open(self.route, "w") as f:
            f.write(head + "".join("%s\t%s\t0100A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" % r for r in rows))

    def counter(self):
        return sd.NetBytes(net=self.net, route=self.route)

    def test_sums_rx_and_tx_of_the_default_route_interface(self):
        self.routes(("wlan0", "0000A8C0"), ("enp3s0", "00000000"), ("eth0", "00000000"))
        self.nic("enp3s0", 1000, 234)
        self.nic("eth0", 7, 7)
        self.nic("wlan0", 9, 9)
        self.assertEqual(sd.default_iface(self.route), "enp3s0")
        counter = self.counter()
        counter()                                   # the first reading only fixes where counting starts
        self.nic("enp3s0", 1500, 334)
        self.assertEqual(counter(), 600)

    def test_falls_back_to_eth0_without_a_default_route(self):
        self.routes(("eth0", "0000A8C0"))
        self.assertEqual(sd.default_iface(self.route), "eth0")
        self.assertEqual(sd.default_iface(os.path.join(self.dir.name, "missing")), "eth0")

    def test_a_failed_read_gives_the_last_good_value_and_logs_once(self):
        self.routes(("eth0", "00000000"))
        self.nic("eth0", 100, 50)
        counter = self.counter()
        counter()
        self.nic("eth0", 200, 100)
        good = counter()
        self.assertEqual(good, 150)
        with self.assertLogs("sbdisplay.main", level="WARNING") as cm:
            os.remove(os.path.join(self.net, "eth0", "statistics", "rx_bytes"))
            self.assertEqual([counter() for _ in range(3)], [good] * 3)       # rate reads 0
            with open(os.path.join(self.net, "eth0", "statistics", "tx_bytes"), "w") as f:
                f.write("garbage")
            self.assertEqual(counter(), good)
        self.assertEqual(len(cm.records), 1)
        self.nic("eth0", 300, 150)                      # it works again, and reads on from where it was
        self.assertEqual(counter(), good + 150)
        os.remove(os.path.join(self.net, "eth0", "statistics", "rx_bytes"))
        with self.assertLogs("sbdisplay.main", level="WARNING"):                 # a new failure is news again
            counter()

    def test_changing_interface_does_not_make_a_spike(self):
        self.routes(("eth0", "00000000"))
        self.nic("eth0", 1000, 0)
        self.nic("wlan0", 9_000_000_000, 0)
        counter = self.counter()
        first = counter()
        self.nic("eth0", 1600, 0)
        self.assertEqual(counter() - first, 600)
        self.routes(("wlan0", "00000000"))
        self.assertEqual(counter() - first, 600)                              # a new interface counts on from here
        self.nic("wlan0", 9_000_000_250, 0)
        self.assertEqual(counter() - first, 850)


class WaitForTests(unittest.TestCase):
    def test_waits_for_the_device_to_appear(self):
        t = Time()
        seen = iter([False, False, True])
        self.assertTrue(sd.wait_for("/dev/i2c-1", 30, t.sleep, t.clock, lambda p: next(seen)))
        self.assertEqual(t.slept, [1, 1])

    def test_gives_up_after_the_wait(self):
        t = Time()
        self.assertFalse(sd.wait_for("/dev/i2c-1", 30, t.sleep, t.clock, lambda p: False))
        self.assertGreaterEqual(t.now, 30)
        self.assertLess(t.now, 32)

    def test_does_not_wait_when_it_is_already_there(self):
        t = Time()
        self.assertTrue(sd.wait_for("/dev/i2c-1", 30, t.sleep, t.clock, lambda p: True))
        self.assertEqual(t.slept, [])


def decode_png(data):
    """(w, h, rows) of an 8-bit greyscale PNG with filter 0 on every row; checks the signature and the CRCs."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos, chunks = 8, {}
    while pos < len(data):
        n, tag = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        assert struct.unpack(">I", data[pos + 8 + n:pos + 12 + n])[0] == zlib.crc32(tag + body)
        chunks.setdefault(tag, b"")
        chunks[tag] += body
        pos += 12 + n
    w, h, depth, ctype, _, _, _ = struct.unpack(">IIBBBBB", chunks[b"IHDR"])
    assert (depth, ctype) == (8, 0)
    raw = zlib.decompress(chunks[b"IDAT"])
    rows = []
    for y in range(h):
        row = raw[y * (w + 1):(y + 1) * (w + 1)]
        assert row[0] == 0
        rows.append(row[1:])
    return w, h, rows


class PreviewTests(unittest.TestCase):
    def panels(self):
        bus = FakeBus()
        return {n: Panel(bus, n) for n in ("strip", "a", "b")}

    def test_the_picture_shows_b_then_the_strip_drawn_portrait_then_a(self):
        panels = self.panels()
        panels["b"].frame.px(3, 5)
        panels["strip"].frame.px(2, 7)            # logical: the strip is 32 wide and 128 tall
        panels["a"].frame.px(9, 11)
        w, h, rows = decode_png(sd.frame_png(panels, scale=1))
        gap = sd.GAP
        self.assertEqual((w, h), (gap + 128 + gap + 32 + gap + 128 + gap, gap + 128 + gap))
        lit = {(x, y) for y in range(h) for x in range(w) if rows[y][x] == 0xFF}
        top_b = gap + (128 - 64) // 2             # the squares are centred on the strip
        x_b, x_strip, x_a = gap, gap + 128 + gap, gap + 128 + gap + 32 + gap
        self.assertEqual(lit, {(x_b + 3, top_b + 5), (x_strip + 2, gap + 7), (x_a + 9, top_b + 11)})
        self.assertEqual(rows[0][0], sd.BACKDROP)
        self.assertEqual(rows[gap + 1][x_strip + 5], 0)       # glass that is off is black, not the backdrop

    def test_the_picture_is_scaled_up_by_whole_pixels(self):
        panels = self.panels()
        panels["a"].frame.px(0, 0)
        w1, h1, _ = decode_png(sd.frame_png(panels, scale=1))
        w, h, rows = decode_png(sd.frame_png(panels, scale=3))
        self.assertEqual((w, h), (3 * w1, 3 * h1))
        x0 = 3 * (sd.GAP * 3 + 128 + 32)
        y0 = 3 * (sd.GAP + 32)
        self.assertEqual({(x, y) for y in range(h) for x in range(w) if rows[y][x] == 0xFF},
                         {(x0 + dx, y0 + dy) for dx in range(3) for dy in range(3)})

    def test_calm_start_steps_over_a_resting_minute(self):
        cycle = 15 * MIN
        start = BASE - 2 * MIN                                  # minute 0 of a cycle: the strip rests
        self.assertEqual(sd.calm_start(BASE + 10, 20), BASE + 10)
        moved = sd.calm_start(start + 5, 20)
        self.assertEqual(int(moved // 60) % 15, 1)
        self.assertLess(moved - (start + 5), cycle)
        late = sd.calm_start(start - 5, 20)                       # minute 14, and 20 s would run into the rest
        self.assertEqual(int(late // 60) % 15, 1)
        self.assertEqual(sd.calm_start(start - 50, 20), start - 50)   # but 10 s into a 20 s run is fine from here

    def test_main_writes_a_png_every_8_ticks_with_the_hub_down(self):
        with tempfile.TemporaryDirectory() as out:
            with self.assertLogs("sbdisplay", level="INFO"):
                code = sd.main(["--preview", out, "--seconds", "2", "--url", "http://127.0.0.1:1"])
            self.assertEqual(code, 0)
            names = sorted(os.listdir(out))
            self.assertEqual(names, ["frame-%05d.png" % n for n in (0, 8, 16, 24)])
            with open(os.path.join(out, names[-1]), "rb") as f:
                w, h, rows = decode_png(f.read())
            self.assertEqual((w, h), (sd.SCALE * (4 * sd.GAP + 128 + 32 + 128), sd.SCALE * (2 * sd.GAP + 128)))
            self.assertTrue(any(0xFF in r for r in rows))

    def test_the_script_runs_alone_under_isolated_python(self):
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "switchboard_display.py")
        with tempfile.TemporaryDirectory() as out:
            done = subprocess.run([sys.executable, "-I", script, "--preview", out, "--seconds", "1",
                                   "--url", "http://127.0.0.1:1"], capture_output=True, text=True, cwd=out, timeout=60)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(sorted(os.listdir(out)), ["frame-00000.png", "frame-00008.png"])


class MainTests(unittest.TestCase):
    def test_a_hub_without_the_i2c_device_exits_zero(self):
        with mock.patch.object(sd, "wait_for", return_value=False), \
                mock.patch.object(sd, "Bus") as bus, self.assertLogs("sbdisplay.main", level="INFO") as cm:
            self.assertEqual(sd.main([]), 0)
        bus.assert_not_called()
        self.assertTrue(any("no screens" in r.getMessage() and "/dev/i2c-1" in r.getMessage() for r in cm.records))

    def test_waits_up_to_30_seconds_for_the_device(self):
        with mock.patch.object(sd, "wait_for", return_value=False) as wait:
            sd.main([])
        self.assertEqual(wait.call_args.args[:2], ("/dev/i2c-1", 30))

    def test_a_device_it_may_not_open_is_an_error_not_a_quiet_exit(self):
        with mock.patch.object(sd, "wait_for", return_value=True), \
                mock.patch.object(sd, "Bus", side_effect=PermissionError(13, "Permission denied")), \
                self.assertLogs("sbdisplay.main", level="ERROR"):
            self.assertEqual(sd.main([]), 1)

    def test_runs_the_loop_on_the_real_bus_and_closes_it(self):
        bus = mock.Mock()
        with mock.patch.object(sd, "wait_for", return_value=True), mock.patch.object(sd, "Bus", return_value=bus), \
                mock.patch.object(sd, "run", return_value=0) as run:
            self.assertEqual(sd.main(["--url", "http://127.0.0.1:9/x", "--seconds", "3", "--state-dir", "/tmp/x"]), 0)
        self.assertIs(run.call_args.args[0], bus)
        self.assertEqual(run.call_args.args[2].url, "http://127.0.0.1:9/x")
        self.assertEqual(run.call_args.kwargs["max_ticks"], 48)
        bus.close.assert_called_once_with()

    def test_sigterm_and_sigint_stop_the_service_cleanly_with_the_screens_blanked(self):
        for sig in (signal.SIGTERM, signal.SIGINT):
            with self.subTest(signal=sig.name):
                bus, strays = FakeBus(), []

                class Hub:
                    def __init__(self, url):
                        pass

                    def poll(self):
                        os.kill(os.getpid(), sig)                       # as `systemctl stop` does, during the first tick
                        return None

                # Stands in for the default action, so that a handler main() forgot kills one test, not the runner.
                guard = signal.signal(sig, lambda *args: strays.append(sig))
                try:
                    with tempfile.TemporaryDirectory() as state, mock.patch.object(sd, "wait_for", return_value=True), \
                            mock.patch.object(sd, "Bus", return_value=bus), mock.patch.object(sd, "Client", Hub), \
                            self.assertLogs("sbdisplay.main", level="INFO"):
                        began = time.monotonic()
                        code = sd.main(["--seconds", "5", "--state-dir", state])        # 5 s only if the signal did nothing
                        took = time.monotonic() - began
                    restored = signal.getsignal(sig)
                finally:
                    mine = signal.signal(sig, guard)
                self.assertEqual(strays, [])                              # main()'s handler took it, not the one before
                self.assertEqual(code, 0)
                self.assertLess(took, 2)
                self.assertIs(restored, mine)                             # and the handler it found is put back
                last = {}
                for kind, v in bus.log:
                    if kind == "select":
                        sel = v
                    else:
                        last[sel] = (kind, v)
                self.assertEqual(last, dict.fromkeys((0, 4, 7), ("cmd", b"\xae")))
                self.assertEqual(bus.resets, 0)

    def test_the_handlers_are_given_to_run_as_a_stop_flag_and_put_back(self):
        before = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
        seen = {}

        def fake_run(*args, **kwargs):
            seen["stop"] = kwargs["stop"]
            seen["handlers"] = {sig: signal.getsignal(sig) for sig in before}
            seen["handlers"][signal.SIGTERM](signal.SIGTERM, None)
            return 0
        with mock.patch.object(sd, "wait_for", return_value=True), mock.patch.object(sd, "Bus"), \
                mock.patch.object(sd, "run", fake_run):
            self.assertEqual(sd.main([]), 0)
        self.assertTrue(seen["stop"].is_set())
        self.assertNotEqual(seen["handlers"], before)
        self.assertEqual({sig: signal.getsignal(sig) for sig in before}, before)

    def test_a_preview_leaves_the_signals_alone(self):
        before = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
        with mock.patch.object(sd, "preview", return_value=0), mock.patch.object(signal, "signal") as install:
            self.assertEqual(sd.main(["--preview", "/tmp/nowhere"]), 0)
        install.assert_not_called()
        self.assertEqual({sig: signal.getsignal(sig) for sig in before}, before)

    def test_the_strip_and_squares_get_their_contrast(self):
        self.assertEqual(sd.CONTRAST, {"strip": 0x30, "a": 0x50, "b": 0x8F})
        self.assertEqual(sd.PRECHARGE, {"strip": 0xF1, "a": 0xA2, "b": 0xF1})


if __name__ == "__main__":
    unittest.main()
