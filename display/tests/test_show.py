import json
import os
import random
import tempfile
import unittest

from sbdisplay.bus import FakeBus, Panel
from sbdisplay.cards import agent_key, draw_card
from sbdisplay.draw import ART_DIR, load_icon, text
from sbdisplay.fb import Frame
from sbdisplay.flow import K, Handoff, strip_row
from sbdisplay.show import Show

FPS = 16
# A wall-clock time at which the minute is 0 of a 15-minute cycle (the strip's rest) and the pixel shift is (0, 0).
# Tests start two minutes in, where nothing rests and the shift stays (0, 0) for another two.
BASE = (1_765_100_000 // 14_400 + 1) * 14_400
MIN = 60
WARN = load_icon(os.path.join(ART_DIR, "warning.txt"))


def lit(frame):
    return {(x, y) for y in range(frame.h) for x in range(frame.w) if frame.get(x, y)}


def ink(draw, w=128, h=64):
    """The pixels that `draw(frame)` lights on a blank frame."""
    f = Frame(w, h)
    draw(f)
    return lit(f)


class Clock:
    def __init__(self, now=BASE + 2 * MIN):
        self.now = now

    def __call__(self):
        return self.now


class FakeLevel:
    def __init__(self, value=0.3):
        self.value = value

    def update(self):
        return self.value


def solid(frame):
    for y in range(frame.h):
        for x in range(frame.w):
            frame.px(x, y)


class StubMark:
    """A Mark that returns what the test says on the n-th tick (0-based) and records how it was called."""

    def __init__(self, out=None):
        self.out = out or {}
        self.calls = []
        self.shift = (0, 0)
        self.drawn = 0
        self.fill = False

    def tick(self, level, extra_call=False):
        self.calls.append(extra_call)
        return list(self.out.get(len(self.calls) - 1, []))

    def draw(self, frame):
        self.drawn += 1
        if self.fill:
            solid(frame)


class StubStream:
    def __init__(self):
        self.calls = []
        self.fill = False

    def tick(self, level, arrivals, stutter=False, trickle=False):
        self.calls.append({"arrivals": list(arrivals), "stutter": stutter, "trickle": trickle})

    def draw(self, frame):
        if self.fill:
            solid(frame)


class StubRotation:
    def __init__(self):
        self.sets = []
        self.showing = None
        self.shift = (0, 0)
        self.fill = False

    def set_cards(self, cards, front=None):
        self.sets.append((list(cards), front))

    @property
    def cards(self):
        return self.sets[-1][0] if self.sets else []

    def tick(self):
        return []

    def draw(self, frame):
        if self.fill:
            solid(frame)


class JamBus(FakeBus):
    """A bus where the panel on channel 0 goes bad once `faulty` is set: it holds SDA low, so its own write fails
    and so does every write to any panel, until the mux is reset (recorded in the log as ("reset", None))."""

    def __init__(self):
        super().__init__()
        self.faulty = self.jammed = False

    def _fail_if_jammed(self):
        if self.faulty and self.selected == 0:
            self.jammed = True
        if self.jammed:
            raise OSError(121, "Remote I/O error")

    def reset_mux(self):
        self.jammed = False
        self.log.append(("reset", None))
        return super().reset_mux()


def make(state_dir, rng=None, clock=None, bus=None, up=True):
    bus = bus or FakeBus()
    panels = {"strip": Panel(bus, "strip", contrast=0x30), "a": Panel(bus, "a", contrast=0x50), "b": Panel(bus, "b")}
    if up:
        for p in panels.values():
            p.init()
    clock = clock or Clock()
    show = Show(panels, FakeLevel(), rng or random.Random(5), state_dir, wall=clock, fps=FPS)
    return show, panels, bus, clock


def stub(show, fill=False):
    show.mark, show.stream, show.rotation = StubMark(), StubStream(), StubRotation()
    for part in (show.mark, show.stream, show.rotation):
        part.fill = fill
    return show.mark, show.stream, show.rotation


def run(show, clock, ticks, each=None):
    for _ in range(ticks):
        show.tick()
        if each:
            each()
        clock.now += 1 / FPS


def power_cmds(bus, ch):
    """The display on (True) / off (False) commands sent to mux channel `ch`, in order."""
    sel, out = None, []
    for kind, v in bus.log:
        if kind == "select":
            sel = v
        elif kind == "cmd" and sel == ch and v in (b"\xae", b"\xaf"):
            out.append(v == b"\xaf")
    return out


def contrasts(bus, ch):
    sel, out = None, []
    for kind, v in bus.log:
        if kind == "select":
            sel = v
        elif kind == "cmd" and sel == ch and len(v) == 2 and v[0] == 0x81:
            out.append(v[1])
    return out


# ---------------------------------------------------------------- the endpoint body

def agent(name, machine="pc", status="running", presence="online", assignments=()):
    return {"name": name, "machine": machine, "status": status, "presence": presence, "assignments": list(assignments)}


def work(title, status="busy", since=None):
    return {"title": title, "status": status, "since": since}


def body(**over):
    b = {
        "site": "Mellon",
        "version": "0.4.0",
        "install": {"phase": "complete", "events": ["power", "link", "scan", "reach", "ready", "enrol", "owner", "complete"], "issues": [], "devices": 3, "complete": True},
        "counts": {},
        "active": [],
        "agents": [],
        "notices": [],
        "events": [],
        "next": 1,
    }
    b.update(over)
    return b


def now_ms(clock):
    return int(clock.now * 1000)


def stopped(name, machine="pc", since=0):
    return {"kind": "failure", "sub": "agent_stopped", "agent": name, "machine": machine, "reason": "stopped on its own", "since": since}


def failed_order(seq, at, agent="Scout", machine="pc", reason="boom"):
    return {"seq": seq, "at": at, "kind": "failure", "sub": "command_failed", "agent": agent, "machine": machine, "action": "restart", "reason": reason}


def started(seq, at, agent="Scout", machine="pc", task="drafting"):
    return {"seq": seq, "at": at, "kind": "task_started", "agent": agent, "machine": machine, "task": task}


def cleared(seq, at, agent="Indexer", machine="pc"):
    return {"seq": seq, "at": at, "kind": "cleared", "sub": "agent_stopped", "agent": agent, "machine": machine}


# ---------------------------------------------------------------- boot, setup

class BootTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.marker = os.path.join(self.dir.name, "welcomed")

    def test_boot_to_running_within_40_seconds_through_the_site_name(self):
        show, panels, bus, clock = make(self.dir.name)
        self.assertEqual(show.mode, "boot")
        show.update(body())
        site_ink = ink(lambda f: text(f, 2, 2, "Mellon", 2))          # the site name, at 2x, as draw_card sets it
        ready_ink = ink(lambda f: text(f, 2, 26, "READY"))
        seen, steps = [], []
        held = {"site": False, "ready": False, "phases": False}

        def look():
            now = lit(panels["b"].frame)
            if show.rotation.showing == "info:site":
                held["site"] |= site_ink <= now
                held["ready"] |= ready_ink <= now
            if show.rotation.showing == "boot:phases":
                held["phases"] |= ink(lambda f: text(f, 2, 26, "POWER LINK SCAN REACH")) <= now
            steps.append(show.mode)
            seen.append(show.rotation.showing)
            if show.mode == "boot":
                self.assertFalse(os.path.exists(self.marker), "not written until the welcome is done")

        self.assertFalse(os.path.exists(self.marker))
        ticks = 0
        while show.mode == "boot" and ticks < 40 * FPS:
            run(show, clock, 1, look)
            ticks += 1
        self.assertEqual(show.mode, "running")
        self.assertLess(ticks, 40 * FPS)
        self.assertEqual(held, {"site": True, "ready": True, "phases": True},
                         "B held the phases, then the site name and READY (seen: %s)" % [s for s in dict.fromkeys(seen)])
        order = [s for s in dict.fromkeys(seen) if s]
        self.assertEqual(order, ["boot:welcome", "boot:phases", "info:site"])
        self.assertTrue(os.path.exists(self.marker), "the welcomed marker is written once the first boot is done")

    def test_the_welcome_card_says_switchboard_and_the_hub_version(self):
        show, panels, bus, clock = make(self.dir.name)
        show.update(body(version="0.4.0"))
        card = {"kind": "info", "name": "SWITCHBOARD", "task": "hub v0.4.0", "status": "starting up", "key": "boot:welcome"}
        run(show, clock, 6 * FPS)
        self.assertEqual(show.rotation.showing, "boot:welcome")
        self.assertLessEqual(ink(lambda f: draw_card(f, card, 0)), lit(panels["b"].frame))
        self.assertLessEqual(ink(lambda f: text(f, 2, 26, "hub v0.4.0")), lit(panels["b"].frame))

    def test_later_boots_skip_the_phases_card_and_write_nothing(self):
        open(self.marker, "w").close()
        before = os.stat(self.marker).st_mtime_ns
        show, panels, bus, clock = make(self.dir.name)
        show.update(body())
        seen = []
        ticks = 0
        while show.mode == "boot" and ticks < 40 * FPS:
            run(show, clock, 1, lambda: seen.append(show.rotation.showing))
            ticks += 1
        self.assertEqual(show.mode, "running")
        self.assertEqual([s for s in dict.fromkeys(seen) if s], ["boot:welcome", "info:site"])
        self.assertLess(ticks, 25 * FPS, "a later boot is shorter")
        self.assertEqual(os.stat(self.marker).st_mtime_ns, before)

    def test_every_panel_warms_up_as_a_centre_line_opening_out(self):
        show, panels, bus, clock = make(self.dir.name)
        stub(show, fill=True)
        bands = {n: [] for n in panels}
        for _ in range(10):
            show.tick()
            for n, p in panels.items():
                rows = [y for y in range(p.frame.h) if any(p.frame.get(x, y) for x in range(p.frame.w))]
                bands[n].append((rows[0], rows[-1]) if rows else None)
            clock.now += 1 / FPS
        for n, p in panels.items():
            h = p.frame.h
            b = bands[n]
            self.assertEqual(b[0][1] - b[0][0] + 1, 2, "%s starts as a two-row line" % n)
            self.assertLessEqual(abs((b[0][0] + b[0][1]) / 2 - (h - 1) / 2), 0.5, "%s opens from the middle" % n)
            heights = [x[1] - x[0] + 1 for x in b[:8]]
            self.assertEqual(heights, sorted(heights), "%s only opens out" % n)
            self.assertEqual(heights[7], h, "%s is fully open on the 8th tick" % n)
        for ch in (0, 4, 7):
            ramp = contrasts(bus, ch)
            self.assertEqual(ramp, sorted(ramp))
            self.assertEqual(ramp[-1], {0: 0x30, 4: 0x50, 7: 0x8F}[ch], "ends at the panel's own level")
            self.assertEqual(power_cmds(bus, ch), [], "boot sends no power command, init turned the panel on")

    def test_setup_shows_the_next_step_and_never_the_link_or_token(self):
        secret = "http://hub.local/setup?t=SECRETTOKEN123"
        b = body(
            install={"phase": "ready", "events": ["power", "link", "scan", "reach", "ready"], "issues": [], "devices": 3,
                     "complete": False, "link": secret, "token": "SECRETTOKEN123", "setupLink": secret},
            token="SECRETTOKEN123",
        )
        show, panels, bus, clock = make(self.dir.name)
        sent = []
        real = show.rotation.set_cards
        show.rotation.set_cards = lambda cards, front=None: (sent.append(json.dumps(cards)), real(cards, front=front))
        show.update(b)
        step = ink(lambda f: text(f, 2, 26, "Open the link on your"))
        held = False
        modes = set()

        def look():
            nonlocal held
            modes.add(show.mode)
            if show.rotation.showing == "setup:ready":
                held |= step <= lit(panels["b"].frame)

        run(show, clock, 70 * FPS, look)
        self.assertTrue(held, "a held card says: Open the link on your card")
        self.assertIn("setup", modes)
        self.assertEqual(show.mode, "setup")
        self.assertNotIn("SECRETTOKEN123", " ".join(sent))
        self.assertNotIn("hub.local", " ".join(sent))


# ---------------------------------------------------------------- running

class RunningTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        open(os.path.join(self.dir.name, "welcomed"), "w").close()
        self.show, self.panels, self.bus, self.clock = make(self.dir.name)
        self.mark, self.stream, self.rot = stub(self.show)
        self.show._booted = True

    def update(self, **over):
        self.show.update(body(**over))

    def test_an_install_issue_in_setup_is_a_fail_card_then_the_step(self):
        issue = {"kind": "failure", "sub": "install_issue", "code": "no_link", "reason": "No network cable found", "since": now_ms(self.clock) - 60_000}
        self.update(active=[issue], install={"phase": "link", "events": ["power"], "issues": [], "devices": 0, "complete": False})
        self.assertEqual(self.show.mode, "setup")
        self.assertEqual([(c["kind"], c["task"]) for c in self.rot.cards], [("fail", "No network cable found"), ("info", "Looking at the network")])

    def test_the_rotation_gets_the_cards_for_the_body(self):
        self.update(agents=[agent("Scout", assignments=[work("drafting", "busy", now_ms(self.clock) - 4 * 60_000)])])
        self.assertEqual(self.show.mode, "running")
        self.assertEqual([(c["kind"], c["name"], c["status"]) for c in self.rot.cards], [("busy", "Scout", "busy 4m")])

    def test_nothing_to_show_is_a_site_name_card(self):
        self.update()
        self.assertEqual(self.rot.cards, [{"kind": "info", "name": "Mellon", "task": "READY", "status": "hub v0.4.0", "key": "info:site"}])
        self.update(site=None, version=None)
        self.assertEqual(self.rot.cards[0]["name"], "Switchboard")

    def test_a_task_started_event_fronts_that_agent_and_gives_an_extra_call_once(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        self.update(agents=[a], events=[], next=1)
        self.show.tick()
        self.assertEqual(self.mark.calls, [False])
        self.update(agents=[a], events=[started(1, now_ms(self.clock))], next=2)
        self.assertEqual(self.rot.sets[-1][1], agent_key("Scout", "pc"))
        self.show.tick()
        self.show.tick()
        self.assertEqual(self.mark.calls, [False, True, False])
        self.update(agents=[a], events=[started(1, now_ms(self.clock))], next=2)    # the same event again: no news
        self.assertIsNone(self.rot.sets[-1][1])
        self.show.tick()
        self.assertEqual(self.mark.calls[-1], False)

    def test_events_already_in_the_first_body_are_history(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        self.update(agents=[a], events=[started(7, now_ms(self.clock) - 5000), cleared(8, now_ms(self.clock) - 4000)], next=9)
        self.assertIsNone(self.rot.sets[-1][1])
        self.assertNotIn("OK", [c["name"] for c in self.rot.cards])
        self.show.tick()
        self.assertEqual(self.mark.calls, [False])

    def test_a_hub_restart_starts_the_event_numbers_over(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        self.update(agents=[a], events=[started(7, 1)], next=8)
        self.update(agents=[a], events=[started(1, now_ms(self.clock))], next=2)
        self.assertEqual(self.rot.sets[-1][1], agent_key("Scout", "pc"))

    def test_a_cleared_event_gives_one_ok_card_that_is_dropped_once_shown(self):
        a = agent("Indexer", assignments=[work("indexing", "busy", 1)])
        self.update(agents=[a], events=[], next=1)
        self.update(agents=[a], events=[cleared(1, now_ms(self.clock))], next=2)
        cards, front = self.rot.sets[-1]
        self.assertEqual([c["name"] for c in cards], ["OK", "Indexer"])
        ok = cards[0]
        self.assertEqual((ok["kind"], front), ("info", ok["key"]))
        self.rot.showing = ok["key"]
        self.show.tick()
        self.assertIn(ok["key"], [c["key"] for c in self.rot.cards], "kept while it is held")
        self.rot.showing = None                       # its hold is over
        self.show.tick()
        self.assertEqual([c["name"] for c in self.rot.cards], ["Indexer"], "shown once, then dropped")
        self.update(agents=[a], events=[cleared(1, now_ms(self.clock))], next=2)
        self.assertEqual([c["name"] for c in self.rot.cards], ["Indexer"], "the same event is not shown again")

    def test_a_failed_order_leads_the_rotation_for_ten_minutes_and_the_strip_stutters(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        at = now_ms(self.clock)
        self.update(agents=[a], events=[failed_order(1, at - 1000, reason="unit not found")], next=2)
        self.show.tick()
        cards = self.rot.cards
        self.assertEqual([c["kind"] for c in cards], ["fail"], "the agent's own card gives way to its failure")
        self.assertEqual((cards[0]["name"], cards[0]["task"]), ("Scout", "unit not found"))
        self.assertTrue(self.stream.calls[-1]["stutter"])
        self.clock.now += 9 * MIN
        self.show.tick()
        self.assertTrue(self.stream.calls[-1]["stutter"], "still there at 9 minutes")
        self.clock.now += 2 * MIN                                    # past 10 minutes, with no new poll
        self.show.tick()
        self.assertFalse(self.stream.calls[-1]["stutter"])
        self.assertEqual([c["kind"] for c in self.rot.cards], ["busy"])

    def test_a_failed_order_already_in_active_is_not_doubled(self):
        at = now_ms(self.clock)
        entry = {"kind": "failure", "sub": "command_failed", "agent": "Scout", "machine": "pc", "reason": "boom", "since": at - 1000}
        self.update(active=[entry], events=[failed_order(1, at - 1000)], next=2)
        self.assertEqual([c["kind"] for c in self.rot.cards], ["fail"])

    def test_the_newest_failed_order_per_agent_wins(self):
        at = now_ms(self.clock)
        self.update(events=[failed_order(1, at - 5000, reason="first"), failed_order(2, at - 1000, reason="second")], next=3)
        self.assertEqual([c["task"] for c in self.rot.cards if c["kind"] == "fail"], ["second"])

    def test_a_failure_that_arrives_is_fronted_so_it_is_the_next_card(self):
        a, b = agent("Scout", assignments=[work("drafting", "busy", 1)]), agent("Indexer")
        self.update(agents=[a, b], events=[], next=1)
        self.assertIsNone(self.rot.sets[-1][1])
        at = now_ms(self.clock)
        self.update(agents=[a, b], events=[failed_order(1, at - 1000, agent="Indexer")], next=2)
        self.assertEqual(self.rot.sets[-1][1], "fail:command_failed:pc/Indexer")
        self.assertEqual(self.rot.cards[0]["key"], "fail:command_failed:pc/Indexer")
        self.update(agents=[a, b], events=[failed_order(1, at - 1000, agent="Indexer")], next=2)
        self.assertIsNone(self.rot.sets[-1][1], "the same failure again is not news")

    def test_a_failure_in_the_active_list_that_was_not_there_before_is_fronted_once(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        self.update(agents=[a])
        self.update(agents=[a], active=[stopped("Scout", since=now_ms(self.clock))])
        self.assertEqual(self.rot.sets[-1][1], "fail:agent_stopped:pc/Scout")
        self.update(agents=[a], active=[stopped("Scout", since=now_ms(self.clock))], counts={"x": 1})
        self.assertIsNone(self.rot.sets[-1][1])

    def test_a_failure_already_shown_is_not_fronted_again_when_another_arrives(self):
        a = agent("Scout")
        at = now_ms(self.clock)
        self.update(agents=[a], events=[], next=1)
        self.update(agents=[a], events=[failed_order(1, at - 3000, agent="Scout")], next=2)
        self.update(agents=[a], events=[failed_order(2, at - 1000, agent="Indexer")], next=3)
        self.assertEqual(self.rot.sets[-1][1], "fail:command_failed:pc/Indexer", "only the new one")

    def test_several_new_failures_front_the_newest_and_the_rest_follow_it(self):
        self.update(events=[], next=1)
        at = now_ms(self.clock)
        self.update(events=[failed_order(1, at - 3000, agent="First"), failed_order(2, at - 2000, agent="Second"),
                            failed_order(3, at - 1000, agent="Third")], next=4)
        keys = [c["key"] for c in self.rot.cards]
        self.assertEqual(keys[:3], ["fail:command_failed:pc/Third", "fail:command_failed:pc/Second", "fail:command_failed:pc/First"])
        self.assertEqual(self.rot.sets[-1][1], keys[0])

    def test_a_new_failure_beats_a_task_that_started_in_the_same_update(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        self.update(agents=[a], events=[], next=1)
        at = now_ms(self.clock)
        self.update(agents=[a], events=[started(1, at), failed_order(2, at, agent="Indexer")], next=3)
        self.assertEqual(self.rot.sets[-1][1], "fail:command_failed:pc/Indexer")

    def test_a_task_started_still_fronts_when_no_failure_is_new(self):
        a = agent("Scout", assignments=[work("drafting", "busy", 1)])
        at = now_ms(self.clock)
        self.update(agents=[a], events=[failed_order(1, at - 1000, agent="Indexer")], next=2)
        self.update(agents=[a], events=[failed_order(1, at - 1000, agent="Indexer"), started(2, at)], next=3)
        self.assertEqual(self.rot.sets[-1][1], agent_key("Scout", "pc"))

    def test_an_active_failure_stutters_the_strip_until_it_clears(self):
        self.update(active=[stopped("Scout", since=now_ms(self.clock))], agents=[agent("Scout", status="stopped")])
        self.show.tick()
        self.assertTrue(self.stream.calls[-1]["stutter"])
        self.assertFalse(self.stream.calls[-1]["trickle"])
        self.update(active=[])
        self.show.tick()
        self.assertFalse(self.stream.calls[-1]["stutter"])

    def test_cards_from_failing_keeps_the_last_good_cards_and_logs_once(self):
        self.update(agents=[agent("Scout", assignments=[work("drafting", "busy", 1)])])
        good = self.rot.cards
        broken = body(agents=[{"name": "Scout"}])                  # no machine: cards_from raises KeyError
        with self.assertLogs("sbdisplay.show", level="WARNING") as logged:
            self.show.update(broken)
            self.show.update(broken)
        self.assertEqual(len(logged.records), 1, "logged once")
        self.assertEqual(self.rot.cards, good)
        self.show.update(body(agents=[]))
        self.assertEqual(self.rot.cards[0]["key"], "info:site", "it recovers on the next good body")

    def test_garbage_is_the_hub_not_answering(self):
        self.show.update(["not", "a", "body"])
        self.assertEqual(self.show.mode, "hub_down")


class FailureArrivalTests(unittest.TestCase):
    """With the real Rotation: a failure that arrives mid-rotation is the next card, not one behind the other agents."""

    def test_a_failure_arriving_mid_rotation_is_the_next_card_shown(self):
        with tempfile.TemporaryDirectory() as d:
            open(os.path.join(d, "welcomed"), "w").close()
            show, panels, bus, clock = make(d)
            show._booted = True
            agents = [agent(f"Agent{i}", assignments=[work("drafting", "busy", 1)]) for i in range(8)]
            show.update(body(agents=agents, events=[], next=1))
            seen = []

            def watch():
                if show.rotation.showing and (not seen or seen[-1] != show.rotation.showing):
                    seen.append(show.rotation.showing)

            run(show, clock, 230, watch)                       # the first card is still held; the second is not picked yet
            self.assertEqual(seen, ["agent:pc/Agent0"])
            before = len(seen)
            at = now_ms(clock)
            show.update(body(agents=agents, events=[failed_order(1, at - 500, agent="Agent7")], next=2))
            run(show, clock, 500, watch)
            self.assertEqual(seen[before], "fail:command_failed:pc/Agent7")


# ---------------------------------------------------------------- the strip, hand-offs

class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        open(os.path.join(self.dir.name, "welcomed"), "w").close()

    def shows(self, out):
        """Two shows with the same seed, one with a hand-off from the mark on tick 20 and one without."""
        made = []
        for hand in (out, {}):
            show, panels, bus, clock = make(self.dir.name, rng=random.Random(11))
            show.mark = StubMark(hand)
            show.update(body())
            made.append((show, panels, clock))
        return made

    def test_a_handoff_from_the_mark_is_on_the_strip_in_the_same_tick(self):
        h = Handoff(ya=32.0, vx=3.0, vy=0.0, big=False, from_left=False, over=2.0)
        (with_, pw, cw), (without, po, co) = self.shows({20: [h]})
        x, y = round(31 - h.over * K), round(strip_row(h.ya))
        for n in range(22):
            with_.tick()
            without.tick()
            a, b = pw["strip"].frame, po["strip"].frame
            if n < 20:
                self.assertEqual(lit(a), lit(b), "identical until the hand-off")
            elif n == 20:
                self.assertTrue(a.get(x, y) and not b.get(x, y), "the speck is there on tick 20 (%s,%s)" % (x, y))
                self.assertEqual(lit(a) - lit(b), {(x, y)})

    def test_handoffs_from_both_squares_reach_the_strip_with_this_ticks_stream(self):
        show, panels, bus, clock = make(self.dir.name)
        h = Handoff(30.0, 3.0, 0.0, False, False, 1.0)
        mark, stream, rot = StubMark({0: [h]}), StubStream(), StubRotation()
        g = Handoff(40.0, 2.0, 0.0, False, True, 0.5)
        rot.tick = lambda: [g]
        show.mark, show.stream, show.rotation = mark, stream, rot
        show.tick()
        self.assertEqual(stream.calls[0]["arrivals"], [h, g], "A's first, then B's")

    def test_the_squares_are_computed_before_the_strip_and_all_drawn_after(self):
        show, panels, bus, clock = make(self.dir.name)
        order = []
        mark, stream, rot = StubMark(), StubStream(), StubRotation()
        mark.tick = lambda level, extra_call=False: order.append("mark") or []
        rot.tick = lambda: order.append("rotation") or []
        stream.tick = lambda level, arrivals, stutter=False, trickle=False: order.append("stream")
        mark.draw = lambda f: order.append("draw a")
        rot.draw = lambda f: order.append("draw b")
        stream.draw = lambda f: order.append("draw strip")
        show.mark, show.stream, show.rotation = mark, stream, rot
        show.tick()
        self.assertEqual(sorted(order[:2]), ["mark", "rotation"])
        self.assertEqual(order[2], "stream")
        self.assertEqual(sorted(order[3:]), ["draw a", "draw b", "draw strip"])


# ---------------------------------------------------------------- hub down

class HubDownTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        open(os.path.join(self.dir.name, "welcomed"), "w").close()
        self.show, self.panels, self.bus, self.clock = make(self.dir.name)
        self.mark, self.stream, self.rot = stub(self.show)

    def test_hub_down_trickles_the_strip_and_waits_on_b_while_a_keeps_the_mark(self):
        self.show.update(body())
        self.show._booted = True
        self.show.update(body(active=[stopped("Scout")]))
        self.show.update(None)
        self.assertEqual(self.show.mode, "hub_down")
        self.show.tick()
        self.assertTrue(self.stream.calls[-1]["trickle"])
        self.assertFalse(self.stream.calls[-1]["stutter"], "a failure nobody can read is not shown")
        self.assertEqual(self.mark.drawn, 1, "A keeps the mark")
        cards = self.rot.cards
        self.assertEqual(len(cards), 1)
        self.assertEqual((cards[0]["kind"], cards[0]["task"]), ("info", "waiting for hub"))

    def test_hub_down_before_any_body_then_the_welcome_plays_once_the_hub_answers(self):
        self.show.update(None)
        self.assertEqual(self.show.mode, "hub_down")
        self.show._booted = False
        self.show.update(body())
        self.assertEqual(self.show.mode, "boot")
        self.assertEqual(self.rot.cards[0]["key"], "boot:welcome")
        self.show.update(None)
        self.assertEqual(self.rot.cards[0]["task"], "waiting for hub")
        self.show.update(body())
        self.assertEqual(self.rot.cards[0]["key"], "boot:welcome", "back to the step where it left off")
        self.show.tick()
        self.assertFalse(self.stream.calls[-1]["trickle"])


# ---------------------------------------------------------------- rest, warm-up, switch-off

class RestTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        open(os.path.join(self.dir.name, "welcomed"), "w").close()
        self.clock = Clock(BASE + 2 * MIN)
        self.show, self.panels, self.bus, _ = make(self.dir.name, clock=self.clock)
        self.mark, self.stream, self.rot = stub(self.show)
        self.show.update(body())
        self.show._booted = True
        run(self.show, self.clock, 20)        # warmed up

    def at(self, minute, ticks=20):
        self.clock.now = BASE + minute * MIN
        run(self.show, self.clock, ticks)

    def test_resting_follows_the_15_minute_cycle(self):
        got = {}
        for m in range(15):
            self.clock.now = BASE + m * MIN + 10
            got[m] = self.show.resting()
        self.assertEqual({m: r for m, r in got.items() if r}, {0: "strip", 5: "a", 10: "b"})
        self.clock.now = BASE + 15 * MIN
        self.assertEqual(self.show.resting(), "strip")

    def test_a_square_goes_dark_in_its_minute_and_lights_again_after_it(self):
        self.at(4)
        self.assertEqual([power_cmds(self.bus, ch) for ch in (0, 4, 7)], [[], [], []])
        self.at(5)
        self.assertEqual(self.show.resting(), "a")
        self.assertEqual(power_cmds(self.bus, 4), [False], "A: display off")
        self.assertEqual((power_cmds(self.bus, 0), power_cmds(self.bus, 7)), ([], []), "at most one is dark")
        self.at(6)
        self.assertIsNone(self.show.resting())
        self.assertEqual(power_cmds(self.bus, 4), [False, True], "A: display on again")
        self.at(10)
        self.assertEqual(power_cmds(self.bus, 7), [False])
        self.at(11)
        self.assertEqual(power_cmds(self.bus, 7), [False, True])
        self.at(15)
        self.assertEqual(power_cmds(self.bus, 0), [False])
        self.at(16)
        self.assertEqual(power_cmds(self.bus, 0), [False, True])
        self.assertEqual(power_cmds(self.bus, 4), [False, True], "A had one rest in this cycle")

    def test_the_rest_ends_in_a_crt_switch_off_and_starts_with_a_warm_up(self):
        for part in (self.mark, self.stream, self.rot):
            part.fill = True
        a = self.panels["a"].frame
        self.clock.now = BASE + 5 * MIN
        heights = []
        marks = lambda: heights.append(sorted({y for x, y in lit(a)}))
        a.clear()
        for _ in range(8):
            self.show.tick()
            marks()
            self.clock.now += 1 / FPS
            self.assertEqual(power_cmds(self.bus, 4), [] if len(heights) < 8 else [False])
        spans = [(r[0], r[-1]) if r else None for r in heights]
        self.assertEqual(spans[-1], None, "the last frame is dark")
        self.assertEqual(spans[-2][1] - spans[-2][0] + 1, 2, "a bright line just before it")
        sizes = [(s[1] - s[0] + 1) if s else 0 for s in spans]
        self.assertEqual(sizes, sorted(sizes, reverse=True), "it only closes")
        ramp = contrasts(self.bus, 4)[-8:]
        self.assertEqual(ramp, sorted(ramp, reverse=True))
        self.assertEqual(ramp[-1], 0)
        drawn = self.mark.drawn
        run(self.show, self.clock, 5)
        self.assertEqual(lit(a), set(), "dark panels get no drawing")
        self.assertEqual(self.mark.drawn, drawn, "nothing is even computed for them")
        sent = len(self.bus.log)
        run(self.show, self.clock, 5)
        self.assertEqual(self.bus.log[sent:], [], "and nothing at all is sent to them")
        self.clock.now = BASE + 6 * MIN
        up = []
        for _ in range(8):
            self.show.tick()
            up.append(power_cmds(self.bus, 4))
            self.clock.now += 1 / FPS
        self.assertEqual(up[0], [False, True], "power comes on first, then it warms up")
        self.assertEqual(contrasts(self.bus, 4)[-1], 0x50)

    def test_handoffs_into_a_resting_strip_are_dropped(self):
        h = Handoff(30.0, 3.0, 0.0, False, False, 1.0)
        self.at(15, ticks=20)                      # the strip's rest has begun and its switch-off is done
        n = len(self.mark.calls)
        self.mark.out = {n: [h], n + 1: [h]}
        run(self.show, self.clock, 3)
        self.assertEqual([c["arrivals"] for c in self.stream.calls[-3:]], [[], [], []])
        self.at(16)
        n = len(self.mark.calls)
        self.mark.out = {n: [h]}
        run(self.show, self.clock, 1)
        self.assertEqual(self.stream.calls[-1]["arrivals"], [h], "and taken again once it is back")

    def test_a_dark_square_hands_nothing_to_the_strip(self):
        h = Handoff(30.0, 3.0, 0.0, False, False, 1.0)
        self.at(5, ticks=20)
        n = len(self.mark.calls)
        self.mark.out = {n: [h]}
        run(self.show, self.clock, 1)
        self.assertEqual(self.stream.calls[-1]["arrivals"], [])

    def test_a_dark_b_hands_nothing_to_the_strip_either(self):
        g = Handoff(40.0, 2.0, 0.0, False, True, 0.5)
        self.rot.tick = lambda: [g]
        self.at(9)
        self.assertEqual(self.stream.calls[-1]["arrivals"], [g])
        self.at(10)
        self.assertEqual(self.stream.calls[-1]["arrivals"], [])
        self.at(11)
        self.assertEqual(self.stream.calls[-1]["arrivals"], [g])

    def test_when_b_rests_in_a_failure_a_shows_the_warning_and_the_reason(self):
        self.show.update(body(active=[stopped("Scout", since=now_ms(self.clock))], agents=[agent("Scout", status="stopped")]))
        self.at(9)
        drawn_before = self.mark.drawn
        self.assertGreater(drawn_before, 0, "the mark until then")
        self.at(10)
        self.assertEqual(self.show.resting(), "b")
        self.assertEqual(self.mark.drawn, drawn_before, "no mark in the minute")
        dx, dy = self.show.mark.shift
        a = lit(self.panels["a"].frame)
        icon_ink = {(56 + c + dx, 17 + r + dy) for r, row in enumerate(WARN) for c, p in enumerate(row) if p == "#"}
        self.assertLessEqual(icon_ink, a, "the warning icon")
        reason = "stopped on its own"
        self.assertLessEqual(ink(lambda f: text(f, (128 - 6 * len(reason)) // 2 + dx, 39 + dy, reason)), a, "and the reason, one line")
        self.assertEqual({y for x, y in a if y > 38 + dy + 8}, set(), "nothing else below it")
        self.assertEqual(sum(1 for c in a if c[1] < 17 + dy), 0)
        self.at(11)
        self.assertGreater(self.mark.drawn, drawn_before, "the mark is back when B is")

    def test_a_shows_no_mark_so_the_strip_gets_nothing_from_it_while_it_carries_the_warning(self):
        h = Handoff(30.0, 3.0, 0.0, False, False, 1.0)
        self.show.update(body(active=[stopped("Scout", since=now_ms(self.clock))], agents=[agent("Scout", status="stopped")]))
        self.at(10)
        n = len(self.mark.calls)
        self.mark.out = {n: [h]}
        run(self.show, self.clock, 1)
        self.assertEqual(self.stream.calls[-1]["arrivals"], [])

    def test_without_a_failure_a_keeps_the_mark_while_b_rests(self):
        self.at(10)
        self.assertGreater(self.mark.drawn, 0)
        n = self.mark.drawn
        run(self.show, self.clock, 3)
        self.assertEqual(self.mark.drawn, n + 3)

    def test_the_strip_keeps_stuttering_in_a_failure_except_in_its_own_rest(self):
        self.show.update(body(active=[stopped("Scout", since=now_ms(self.clock))], agents=[agent("Scout", status="stopped")]))
        self.at(10)
        self.assertTrue(self.stream.calls[-1]["stutter"])

    def test_a_panel_that_fails_mid_rest_is_marked_down_and_the_others_keep_drawing(self):
        self.bus.raise_on.add(4)
        with self.assertLogs("sbdisplay.show", level="WARNING") as logged:
            self.at(5, ticks=3)
        self.assertEqual(len(logged.records), 1)
        self.assertEqual(self.show.faulted, ["a"])
        self.assertFalse(self.panels["a"].up)
        self.assertTrue(self.panels["strip"].up and self.panels["b"].up)
        run(self.show, self.clock, 20)
        self.assertEqual(self.show.faulted, ["a"], "a down panel is left alone, not failed again")
        self.assertTrue(self.stream.calls)

    def test_a_panel_that_comes_back_is_warmed_up_again(self):
        before = contrasts(self.bus, 4)
        self.panels["a"].up = False
        run(self.show, self.clock, 3)
        self.assertEqual(contrasts(self.bus, 4), before, "nothing sent while it is down")
        self.panels["a"].init()
        run(self.show, self.clock, 9)
        self.assertEqual(contrasts(self.bus, 4)[len(before):], [0x50 * n // 8 for n in range(1, 9)], "a fresh warm-up to its own level")


class FaultTests(unittest.TestCase):
    def test_a_panel_that_fails_in_warm_up_is_reported_before_the_next_panel_is_touched(self):
        with tempfile.TemporaryDirectory() as d:
            bus = JamBus()
            reported = []

            def on_fault(name):
                reported.append((name, len(bus.log)))
                bus.reset_mux()                          # what the main loop does: free the bus, at once

            show, panels, _, _ = make(d, bus=bus)
            show.on_fault = on_fault
            bus.faulty = True
            with self.assertLogs("sbdisplay.show", level="WARNING"):
                show.tick()                              # the first tick of every panel's warm-up
            self.assertEqual([name for name, _ in reported], ["strip"], "one faulty panel, reported once")
            self.assertEqual({n: p.up for n, p in panels.items()}, {"strip": False, "a": True, "b": True})
            self.assertEqual(show.faulted, [], "the handler took it")
            reset_at = bus.log.index(("reset", None))
            nudges = [(i, v) for i, (kind, v) in enumerate(bus.log) if kind == "cmd" and len(v) == 2 and v[0] == 0x81]
            self.assertEqual([v[1] for i, v in nudges], [0x50 // 8, 0x8F // 8], "A's and B's warm-up went out")
            self.assertTrue(all(i > reset_at for i, v in nudges), "after the reset")

    def test_the_handler_can_be_given_to_the_constructor(self):
        with tempfile.TemporaryDirectory() as d:
            bus, seen = FakeBus(), []
            panels = {"strip": Panel(bus, "strip", contrast=0x30), "a": Panel(bus, "a", contrast=0x50), "b": Panel(bus, "b")}
            for p in panels.values():
                p.init()
            show = Show(panels, FakeLevel(), random.Random(5), d, wall=Clock(), fps=FPS, on_fault=seen.append)
            bus.raise_on.add(4)
            with self.assertLogs("sbdisplay.show", level="WARNING"):
                show.tick()
            self.assertEqual(seen, ["a"])
            self.assertEqual(show.faulted, [])

    def test_without_a_handler_the_name_waits_in_faulted(self):
        with tempfile.TemporaryDirectory() as d:
            show, panels, bus, _ = make(d)
            bus.raise_on.add(7)
            with self.assertLogs("sbdisplay.show", level="WARNING"):
                show.tick()
            self.assertEqual(show.faulted, ["b"])
            self.assertFalse(panels["b"].up)


# ---------------------------------------------------------------- pixel shift

class ShiftTests(unittest.TestCase):
    def test_the_shift_cycles_every_four_minutes_over_a_small_square(self):
        with tempfile.TemporaryDirectory() as d:
            clock = Clock(BASE)
            show, panels, bus, _ = make(d, clock=clock)
            mark, stream, rot = stub(show)
            seen = []
            for k in range(5):
                clock.now = BASE + k * 240 + 1
                show.tick()
                self.assertEqual(mark.shift, rot.shift, "the mark and the cards move together")
                seen.append(mark.shift)
            self.assertEqual(seen, [(0, 0), (1, 0), (1, 1), (0, 1), (0, 0)])
            clock.now = BASE + 239
            show.tick()
            self.assertEqual(mark.shift, (0, 0), "it holds for the four minutes")


if __name__ == "__main__":
    unittest.main()
