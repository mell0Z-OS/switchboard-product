import json
import os
import random
import unittest

from sbdisplay.cards import (
    HO, OV, TI, TO, Dematerialise, Materialise, Rotation, agent_key, cards_from, draw_card,
)
from sbdisplay.draw import ART_DIR, fit, icon, load_icon, text, wrap
from sbdisplay.fb import Frame
from sbdisplay.flow import Handoff

NOW = 1_765_100_000_000
MIN = 60_000


def blank():
    return Frame(128, 64)


def lit(frame):
    return {(x, y) for y in range(frame.h) for x in range(frame.w) if frame.get(x, y)}


def rendered(card, tick=0, shift=(0, 0)):
    f = blank()
    draw_card(f, card, tick, shift)
    return f


def art(name):
    return load_icon(os.path.join(ART_DIR, name))


def card(kind="idle", name="SCOUT", task="drafting the weekly network report", status="idle", key=None, face=None):
    return {"kind": kind, "name": name, "task": task, "status": status, "key": key or f"agent:pc/{name}", "face": face}


# A face as the hub sends it: 16 x 12 of "#" and ".". This one is a plain box,
# which no icon in display/art/ is, so a test can tell it apart from them.
FACE = ["#" * 16] + ["#" + "." * 14 + "#"] * 10 + ["#" * 16]


def box(frame, x=2, y=3, w=16, h=12):
    """The icon slot as rows of "#" and ".", to compare against a face."""
    return ["".join("#" if frame.get(x + c, y + r) else "." for c in range(w)) for r in range(h)]


class Fixed:
    """A stand-in for random.Random: `random()` is always `roll`, `uniform` the middle of its range."""

    def __init__(self, roll):
        self.roll = roll

    def random(self):
        return self.roll

    def uniform(self, a, b):
        return (a + b) / 2


# ---------------------------------------------------------------- the endpoint body

def body(**over):
    b = {
        "site": "Mellon Household",
        "version": "0.4.0",
        "install": {"phase": "complete", "events": ["power", "link", "scan", "reach"], "issues": [], "devices": 3, "complete": True},
        "counts": {"busy": 0, "idle": 0, "failures": 0, "unknown": 0, "floors": 1, "floorsQuiet": 0},
        "active": [],
        "agents": [],
        "notices": [],
        "events": [],
        "next": 1,
    }
    b.update(over)
    return b


def agent(name, machine="pc", status="running", presence="online", assignments=()):
    return {"name": name, "machine": machine, "status": status, "presence": presence, "assignments": list(assignments)}


def work(title, status="busy", since=None):
    return {"title": title, "status": status, "since": since}


def stopped(name, machine="pc", since=NOW - 2 * MIN):
    return {"kind": "failure", "sub": "agent_stopped", "agent": name, "machine": machine, "reason": "stopped on its own", "since": since}


class CardsFromTests(unittest.TestCase):
    def test_failures_then_busy_then_idle_then_notices_and_the_offline_left_out(self):
        b = body(
            active=[stopped("Indexer")],
            agents=[
                agent("Indexer", status="stopped"),
                agent("Scout", assignments=[work("drafting the weekly network report", "busy", NOW - 4 * MIN)]),
                agent("Courier", "laptop", assignments=[work("waiting on the printer", "idle")]),
                agent("Ledger", assignments=[work("reconciling invoices", "busy", NOW - 12 * MIN)]),
                agent("Ghost", "laptop", presence="offline", assignments=[work("stale work", "busy", NOW - MIN)]),
            ],
            notices=[{"sub": "floor_quiet", "machine": "laptop", "since": NOW - 5 * MIN}],
        )
        cards = cards_from(b, NOW)
        self.assertEqual([c["kind"] for c in cards], ["fail", "busy", "busy", "idle", "info"])
        self.assertEqual([c["name"] for c in cards], ["Indexer", "Scout", "Ledger", "Courier", "laptop"])
        self.assertNotIn("Ghost", json.dumps(cards))
        for c in cards:
            # An agent card also carries its face; a failure or a notice is not an agent.
            want = ["key", "kind", "name", "status", "task"]
            self.assertEqual(sorted(c), sorted([*want, "face"]) if c["kind"] in ("busy", "idle") else want)

    def test_an_agent_with_an_active_failure_is_not_repeated_as_busy_or_idle(self):
        b = body(
            active=[stopped("Scout")],
            agents=[agent("Scout", assignments=[work("drafting", "busy", NOW - MIN)]), agent("Scout", "laptop", assignments=[work("other", "busy")])],
        )
        cards = cards_from(b, NOW)
        self.assertEqual([(c["kind"], c["name"]) for c in cards], [("fail", "Scout"), ("busy", "Scout")])
        self.assertEqual(cards[1]["task"], "other", "the same name on another machine is another agent")

    def test_a_failure_card_says_what_failed_and_how_long_ago(self):
        (c,) = cards_from(body(active=[stopped("Indexer", since=NOW - 2 * MIN - 30_000)]), NOW)
        self.assertEqual((c["kind"], c["name"], c["task"], c["status"]), ("fail", "Indexer", "stopped on its own", "failed 2m ago"))

    def test_minutes_are_floored_with_a_minimum_of_one(self):
        for ago, want in [(0, "failed 1m ago"), (59_999, "failed 1m ago"), (MIN, "failed 1m ago"), (2 * MIN - 1, "failed 1m ago"), (125 * MIN, "failed 125m ago"), (-5000, "failed 1m ago")]:
            (c,) = cards_from(body(active=[stopped("Indexer", since=NOW - ago)]), NOW)
            self.assertEqual(c["status"], want, ago)
        self.assertEqual(cards_from(body(active=[{**stopped("X"), "since": None}]), NOW)[0]["status"], "failed")

    def test_an_install_issue_is_a_failure_card_named_for_the_hub_with_its_plain_words(self):
        issue = {"kind": "failure", "sub": "install_issue", "code": "no_link", "reason": "The hub has no network address.", "since": NOW - 3 * MIN}
        (c,) = cards_from(body(active=[issue]), NOW)
        self.assertEqual((c["kind"], c["name"], c["task"], c["status"]), ("fail", "Hub", "The hub has no network address.", "failed 3m ago"))

    def test_a_busy_agent_shows_the_busy_assignments_title_and_how_long(self):
        a = agent("Scout", assignments=[work("an idle one", "idle"), work("drafting", "busy", NOW - 4 * MIN - 59_000), work("also busy", "busy", NOW - MIN)])
        (c,) = cards_from(body(agents=[a]), NOW)
        self.assertEqual((c["kind"], c["task"], c["status"]), ("busy", "drafting", "busy 4m"))

    def test_busy_with_no_start_time_has_no_duration_and_a_fresh_one_reads_one_minute(self):
        (c,) = cards_from(body(agents=[agent("Scout", assignments=[work("drafting", "busy", None)])]), NOW)
        self.assertEqual(c["status"], "busy")
        (c,) = cards_from(body(agents=[agent("Scout", assignments=[work("drafting", "busy", NOW - 5_000)])]), NOW)
        self.assertEqual(c["status"], "busy 1m")

    def test_an_idle_agent_shows_its_first_title_or_waiting_for_work(self):
        a = agent("Scout", assignments=[work("first", "idle", NOW - MIN), work("second", "idle")])
        b = agent("Ledger")
        c1, c2 = cards_from(body(agents=[a, b]), NOW)
        self.assertEqual((c1["kind"], c1["task"], c1["status"]), ("idle", "first", "idle"))
        self.assertEqual((c2["kind"], c2["task"], c2["status"]), ("idle", "waiting for work", "idle"))

    def test_an_agent_whose_status_is_unknown_says_so_on_its_own_card_and_gets_no_second_card(self):
        b = body(
            agents=[agent("Scout", status="unknown", assignments=[work("stale", "busy", NOW - MIN)])],
            notices=[{"sub": "agent_unknown", "agent": "Scout", "machine": "pc"}],
        )
        (c,) = cards_from(b, NOW)
        self.assertEqual((c["kind"], c["name"], c["status"]), ("idle", "Scout", "unknown"))

    def test_notices_become_info_cards_with_no_warning(self):
        b = body(notices=[
            {"sub": "floor_quiet", "machine": "laptop", "since": NOW - 5 * MIN},
            {"sub": "mdns_quiet", "text": "Local network discovery was unavailable."},
        ])
        quiet, mdns = cards_from(b, NOW)
        self.assertEqual((quiet["kind"], quiet["name"], quiet["status"]), ("info", "laptop", "quiet 5m"))
        self.assertEqual((mdns["kind"], mdns["task"]), ("info", "Local network discovery was unavailable."))

    def test_keys_are_stable_and_tell_apart_the_same_name_on_two_machines(self):
        agents = [agent("Claude Code", "laptop", assignments=[work("a", "busy")]), agent("Claude Code", "pc", assignments=[work("b", "busy")])]
        first = cards_from(body(agents=agents), NOW)
        self.assertEqual(len({c["key"] for c in first}), 2)
        # The same agent keeps its key when its state changes.
        agents[0] = agent("Claude Code", "laptop", assignments=[work("a", "idle")])
        again = cards_from(body(agents=agents), NOW + MIN)
        self.assertEqual(again[1]["key"], first[0]["key"])
        self.assertEqual(first[0]["key"], agent_key("Claude Code", "laptop"))

    def test_nothing_to_show_is_no_cards(self):
        self.assertEqual(cards_from(body(), NOW), [])

    def test_no_credential_reaches_a_card_in_either_mode(self):
        secrets = {"token": "tok-9f8e7d6c5b4a", "code": "JOIN-WXYZ-2345", "password": "hunter2-hunter2", "setupLink": "http://hub.lan:7420/setup?t=zq81", "floorToken": "flr-aa11bb22"}
        for complete, phase in [(True, "complete"), (False, "ready"), (False, "enrol")]:
            install = {"phase": phase, "events": ["power"], "issues": [], "devices": 4, "complete": complete, **secrets}
            b = body(
                install=install,
                agents=[agent("Scout", assignments=[work("drafting", "busy", NOW - MIN)])],
                active=[{"kind": "failure", "sub": "install_issue", "code": "no_link", "reason": "The hub has no network address.", "since": NOW}],
                notices=[{"sub": "mdns_quiet", "text": "Local network discovery was unavailable."}],
                **secrets,
            )
            text_of_cards = json.dumps(cards_from(b, NOW))
            for name, value in secrets.items():
                self.assertNotIn(value, text_of_cards, f"{name} ({phase})")


class SetupCardsTests(unittest.TestCase):
    def setup_body(self, phase, **over):
        return body(install={"phase": phase, "events": [], "issues": [], "devices": 0, "complete": False}, **over)

    def test_ready_and_enrol_say_the_next_step_in_plain_words(self):
        (ready,) = cards_from(self.setup_body("ready"), NOW)
        (enrol,) = cards_from(self.setup_body("enrol"), NOW)
        self.assertEqual((ready["kind"], ready["task"]), ("info", "Open the link on your card"))
        self.assertEqual(enrol["task"], "Create the owner account")

    def test_every_other_phase_is_plain_words_and_changes_the_key(self):
        tasks = {}
        for phase in ["power", "link", "scan", "reach"]:
            (c,) = cards_from(self.setup_body(phase), NOW)
            self.assertTrue(c["task"] and c["task"][0].isupper() and "_" not in c["task"], phase)
            tasks[phase] = c["task"]
        self.assertEqual(len(set(tasks.values())), 4)
        keys = {cards_from(self.setup_body(p), NOW)[0]["key"] for p in ["power", "link", "ready"]}
        self.assertEqual(len(keys), 3)

    def test_setup_shows_the_phase_card_instead_of_the_agents_and_a_failure_card_per_issue_first(self):
        issue = {"kind": "failure", "sub": "install_issue", "code": "no_gateway", "reason": "The hub has an address but no default gateway.", "since": NOW - MIN}
        b = self.setup_body("scan", active=[issue], agents=[agent("Scout", assignments=[work("x", "busy")])], notices=[{"sub": "mdns_quiet", "text": "t"}])
        cards = cards_from(b, NOW)
        self.assertEqual([c["kind"] for c in cards], ["fail", "info"])
        self.assertEqual(cards[0]["task"], "The hub has an address but no default gateway.")
        self.assertNotIn("Scout", json.dumps(cards))

    def test_from_the_owner_phase_on_a_hub_in_service_shows_its_agents_even_though_setup_is_not_complete(self):
        # A later blocking issue (disk full, provider unreachable) steps the phase back from complete to owner.
        issue = {"kind": "failure", "sub": "install_issue", "code": "provider_unreachable", "reason": "The hub cannot reach the provider.", "since": NOW - MIN}
        for phase in ("owner", "complete"):
            b = self.setup_body(phase, active=[issue], agents=[agent("Scout", assignments=[work("drafting", "busy", NOW - 4 * MIN)])])
            cards = cards_from(b, NOW)
            self.assertEqual([(c["kind"], c["name"]) for c in cards], [("fail", "Hub"), ("busy", "Scout")], phase)
        owner_idle = self.setup_body("owner", agents=[agent("Scout")], notices=[{"sub": "mdns_quiet", "text": "t"}])
        self.assertEqual([c["kind"] for c in cards_from(owner_idle, NOW)], ["idle", "info"])
        self.assertNotIn("Setup", json.dumps(cards_from(owner_idle, NOW)))


# ---------------------------------------------------------------- drawing a card

class DrawCardTests(unittest.TestCase):
    def test_layout_of_an_idle_card(self):
        c = card()
        want = blank()
        icon(want, 2, 3, art("idle.txt"))
        text(want, 22, 2, "SCOUT", 2)
        for x in range(2, 126, 2):
            want.px(x, 21)
        for i, line in enumerate(wrap(c["task"], 21, 2)):
            text(want, 2, 26 + 10 * i, line)
        text(want, 2, 55, "idle")
        self.assertEqual(lit(rendered(c)), lit(want))

    def test_the_icon_is_the_kinds_art_at_the_top_left(self):
        for kind, file in [("busy", "busy.txt"), ("idle", "idle.txt"), ("fail", "warning.txt")]:
            want = blank()
            icon(want, 2, 3, art(file))
            self.assertTrue(lit(want) <= lit(rendered(card(kind=kind), 0)), kind)

    def test_a_name_of_up_to_eight_characters_is_drawn_at_2x_and_a_longer_one_at_1x(self):
        eight = rendered(card(name="ABCDEFGH"))
        want = blank()
        text(want, 22, 2, "ABCDEFGH", 2)
        self.assertTrue(lit(want) <= lit(eight))
        nine = rendered(card(name="ABCDEFGHI"))
        want = blank()
        text(want, 22, 6, "ABCDEFGHI")
        self.assertTrue(lit(want) <= lit(nine))
        self.assertFalse(any(y < 6 for (x, y) in lit(nine) if x >= 22))

    def test_a_long_name_is_drawn_at_1x_as_fit_to_17(self):
        c = card(name="Researcher-Assistant")
        want = blank()
        icon(want, 2, 3, art("idle.txt"))
        text(want, 22, 6, fit("Researcher-Assistant", 17))
        for x in range(2, 126, 2):
            want.px(x, 21)
        for i, line in enumerate(wrap(c["task"], 21, 2)):
            text(want, 2, 26 + 10 * i, line)
        text(want, 2, 55, "idle")
        self.assertEqual(fit("Researcher-Assistant", 17), "Researcher-Assis…")
        self.assertEqual(lit(rendered(c)), lit(want))

    def test_a_title_that_wraps_past_two_lines_ends_with_an_ellipsis(self):
        long_title = "reconciling the November invoices against the bank statements for the whole quarter"
        lines = wrap(long_title, 21, 2)
        self.assertEqual(len(lines), 2)
        self.assertTrue(lines[1].endswith("…"))
        c = card(task=long_title)
        want = blank()
        icon(want, 2, 3, art("idle.txt"))
        text(want, 22, 2, "SCOUT", 2)
        for x in range(2, 126, 2):
            want.px(x, 21)
        text(want, 2, 26, lines[0])
        text(want, 2, 36, lines[1])
        text(want, 2, 55, "idle")
        self.assertEqual(lit(rendered(c)), lit(want))

    def test_a_busy_card_has_marching_dashes_on_row_58_after_the_status_and_an_orbit_dot(self):
        c = card(kind="busy", status="busy 4m")
        t0, t1 = lit(rendered(c, 0)), lit(rendered(c, 1))
        moved = t0 ^ t1
        self.assertTrue(moved)
        # Only the dashes (row 58, right of the status) and the dot round the head move.
        for (x, y) in moved:
            self.assertTrue((y == 58 and x >= 2 + 6 * 7 + 6) or (x < 20 and y < 14), (x, y))
        dashes = {(x, y) for (x, y) in t0 if y == 58 and x >= 2 + 6 * 7 + 6}
        self.assertEqual(dashes, {(x, 58) for x in range(2 + 6 * 7 + 6, 126) if x % 6 < 3})
        self.assertEqual(lit(rendered(c, 0)) & {(x, 58) for x in range(50, 126)}, lit(rendered(c, 6)) & {(x, 58) for x in range(50, 126)})

    def test_an_idle_card_does_not_animate(self):
        c = card()
        self.assertEqual(lit(rendered(c, 0)), lit(rendered(c, 5)))

    def test_the_bang_on_a_failure_card_blinks_every_six_ticks_as_in_the_approved_sketch(self):
        c = card(kind="fail", name="Indexer", task="stopped on its own", status="failed 2m ago")
        rows = art("warning.txt")
        bang = {(2 + col, 3 + r) for r in (3, 4, 5, 6, 7, 9, 10) for col in (7, 8) if rows[r][col] == "#"}
        on, off = lit(rendered(c, 0)), lit(rendered(c, 6))
        self.assertTrue(bang)
        self.assertEqual(on - off, bang)
        self.assertEqual(off - on, set())
        for t in range(0, 6):
            self.assertEqual(lit(rendered(c, t)), on, t)
        for t in range(6, 12):
            self.assertEqual(lit(rendered(c, t)), off, t)
        for t in range(12, 18):
            self.assertEqual(lit(rendered(c, t)), on, t)

    def test_an_info_card_has_no_icon_and_the_name_starts_at_the_left(self):
        c = card(kind="info", name="laptop", task="floor has not reported", status="quiet 5m")
        want = blank()
        text(want, 2, 2, "laptop", 2)
        for x in range(2, 126, 2):
            want.px(x, 21)
        for i, line in enumerate(wrap(c["task"], 21, 2)):
            text(want, 2, 26 + 10 * i, line)
        text(want, 2, 55, "quiet 5m")
        self.assertEqual(lit(rendered(c)), lit(want))
        self.assertEqual(lit(rendered(c, 0)), lit(rendered(c, 4)))

    def test_shift_moves_everything_and_clips_at_the_edge(self):
        for kind in ("busy", "fail", "info"):
            c = card(kind=kind, status="busy 4m")
            plain = lit(rendered(c, 3))
            for dx, dy in [(1, 0), (0, 1), (-1, -1), (2, 2)]:
                want = {(x + dx, y + dy) for (x, y) in plain if 0 <= x + dx < 128 and 0 <= y + dy < 64}
                self.assertEqual(lit(rendered(c, 3, (dx, dy))), want, (kind, dx, dy))

    def test_draw_card_adds_to_the_frame_and_does_not_clear_it(self):
        f = blank()
        f.px(100, 3)
        draw_card(f, card(), 0)
        self.assertTrue(f.get(100, 3))


# ---------------------------------------------------------------- the two transitions

class MaterialiseTests(unittest.TestCase):
    def pixels(self, c=None):
        return sorted(lit(rendered(c or card())))

    def test_nothing_is_on_the_glass_at_the_start_because_every_speck_begins_left_of_the_edge(self):
        m = Materialise(random.Random(1), self.pixels(), 16)
        f = blank()
        m.draw(f, 0)
        self.assertEqual(lit(f), set())

    def test_the_card_has_formed_exactly_by_the_end_of_the_5_seconds(self):
        px = self.pixels()
        for seed in range(5):
            m = Materialise(random.Random(seed), px, 16)
            f = blank()
            m.draw(f, TI - 1)
            self.assertEqual(lit(f), set(px), seed)

    def test_it_forms_from_the_left_as_the_delay_grows_with_x(self):
        px = self.pixels()
        m = Materialise(random.Random(2), px, 16)
        early = blank()
        m.draw(early, int(1.5 * 16))
        xs = [x for (x, y) in lit(early)]
        self.assertTrue(xs)
        self.assertLess(sum(xs) / len(xs), 60)
        self.assertLess(len(xs), len(px))

    def test_specks_wander_in_the_middle_of_the_journey(self):
        px = self.pixels()
        m = Materialise(random.Random(3), px, 16)
        f = blank()
        m.draw(f, 40)
        self.assertNotEqual(lit(f), set(px))
        self.assertTrue(lit(f))


class DematerialiseTests(unittest.TestCase):
    def pixels(self, c=None):
        return sorted(lit(rendered(c or card())))

    def run_out(self, rng, px=None):
        px = px or self.pixels()
        d = Dematerialise(rng, px, 16)
        handoffs = []
        for lo in range(TO):
            handoffs += d.step(lo)
        return d, px, handoffs

    def test_before_any_delay_the_card_is_exactly_as_it_was(self):
        px = self.pixels()
        d = Dematerialise(random.Random(4), px, 16)
        d.step(0)
        f = blank()
        d.draw(f)
        self.assertEqual(lit(f), set(px))

    def test_with_nothing_burning_every_speck_crosses_and_hands_off_once(self):
        d, px, handoffs = self.run_out(Fixed(0.99))
        self.assertEqual(len(handoffs), len(px))
        self.assertTrue(all(isinstance(h, Handoff) for h in handoffs))
        for h in handoffs:
            self.assertTrue(h.from_left)
            self.assertFalse(h.big)
            self.assertGreater(h.vx, 0)
            self.assertGreaterEqual(h.over, 0)
        f = blank()
        d.draw(f)
        self.assertEqual(lit(f), set(), "nothing is left on the glass")

    def test_burned_out_specks_never_cross(self):
        d, px, handoffs = self.run_out(Fixed(0.0))
        self.assertEqual(handoffs, [])
        f = blank()
        d.draw(f)
        self.assertEqual(lit(f), set())

    def test_about_55_percent_burn_out_on_the_way(self):
        for seed in range(4):
            d, px, handoffs = self.run_out(random.Random(seed))
            crossed = len(handoffs) / len(px)
            self.assertTrue(0.30 <= crossed <= 0.60, (seed, crossed))

    def test_a_burned_speck_is_gone_from_its_burn_x_on(self):
        # The speck whose burn x is 30 is never seen at 30 or beyond, in any frame.
        px = [(10, 32)]
        rng = Fixed(0.0)                    # burns, at x = the middle of [30, 125]
        d = Dematerialise(rng, px, 16)
        seen = []
        for lo in range(TO):
            d.step(lo)
            f = blank()
            d.draw(f)
            seen += [x for (x, y) in lit(f)]
        self.assertTrue(seen)
        self.assertLess(max(seen), (30 + 125) / 2)

    def test_a_handoff_carries_the_specks_speed_height_and_overshoot_in_the_tick_it_crosses(self):
        # One speck on the middle row, every random draw at the middle of its range: no vertical drift.
        d = Dematerialise(Fixed(0.99), [(100, 32)], 16)
        acc = (45 + 90) / 2 / 16 / 16
        delay = (100 / 128) * 1.6 * 16 + 0.9 * 16 / 2
        drawn_before = None
        crossings = []
        for lo in range(TO):
            got = d.step(lo)
            f = blank()
            d.draw(f)
            if got:
                crossings.append((lo, got, lit(f)))
                break
            drawn_before = lit(f)
        ((lo, got, after),) = crossings
        (h,) = got
        t = lo - delay
        self.assertAlmostEqual(h.vx, acc * t)
        self.assertAlmostEqual(h.over, 100 + 0.5 * acc * t * t - 128)
        self.assertEqual((h.ya, h.vy), (32.0, 0.0))
        self.assertGreaterEqual(h.over, 0)
        self.assertEqual(after, set(), "it is gone from the glass in the tick it hands off")
        (x, y), = drawn_before
        self.assertLess(x, 128)
        self.assertEqual(y, 32)


# ---------------------------------------------------------------- the rotation

class RotationTests(unittest.TestCase):
    A, B, C = card(name="SCOUT"), card(name="LEDGER", task="reconciling invoices"), card(name="INDEXER", task="waiting for work")

    def rot(self, cards, seed=1, front=None, stream=True):
        r = Rotation(random.Random(seed))
        if not stream:
            r.stream.clear()
        r.set_cards(cards, front)
        return r

    def shown(self, r, ticks):
        out = []
        for _ in range(ticks):
            r.tick()
            out.append(r.showing)
        return out

    def test_the_constants_are_five_eight_five_and_two_seconds_at_16_fps(self):
        self.assertEqual((TI, HO, TO, OV), (80, 128, 80, 32))

    def test_timing_two_cards(self):
        r = self.rot([self.A, self.B])
        seen = self.shown(r, 700)
        self.assertEqual(seen[:80], [None] * 80, "materialising for 5 s")
        self.assertEqual(seen[80:208], [self.A["key"]] * 128, "held for 8 s")
        self.assertEqual(seen[208:320], [None] * 112, "the exit takes 5 s and the next card builds behind it")
        # The second card starts materialising at 80 + 128 + 32 = 240 and is held 5 s later.
        self.assertEqual(seen[320:448], [self.B["key"]] * 128)
        self.assertEqual(seen[448:560], [None] * 112)
        self.assertEqual(seen[560:688], [self.A["key"]] * 128, "and round again")

    def test_timing_scales_with_the_frame_rate(self):
        r = Rotation(random.Random(1), fps=8)
        r.set_cards([self.A, self.B])
        seen = self.shown(r, 200)
        self.assertEqual(seen[:40], [None] * 40)
        self.assertEqual(seen[40:104], [self.A["key"]] * 64)
        self.assertEqual(seen[160:], [self.B["key"]] * 40)

    def test_with_no_cards_it_shows_nothing_but_the_small_stream(self):
        r = Rotation(random.Random(2))
        crossed = 0
        for t in range(300):
            crossed += len(r.tick())
            self.assertIsNone(r.showing)
            f = blank()
            r.draw(f)
            self.assertLessEqual(len(lit(f)), 2 * len(r.stream))
        self.assertGreater(crossed, 0)

    def test_drawing_before_the_first_tick_is_fine(self):
        r = self.rot([self.A])
        f = blank()
        r.draw(f)
        self.assertLessEqual(len(lit(f)), 2 * len(r.stream))

    def test_a_held_card_is_crisp_and_only_the_small_stream_is_added(self):
        r = self.rot([self.A, self.B], stream=False)
        for t in range(208):
            r.tick()
            if t >= 80:
                f = blank()
                r.draw(f)
                self.assertEqual(lit(f), lit(rendered(self.A, t)), t)
        r2 = self.rot([self.busy_card(), self.B])
        for t in range(208):
            r2.tick()
            if t >= 80:
                f = blank()
                r2.draw(f)
                want = lit(rendered(self.busy_card(), t))
                extra = lit(f) - want
                self.assertTrue(want <= lit(f), t)
                self.assertLessEqual(len(extra), 2 * len(r2.stream), t)

    def busy_card(self):
        return card(kind="busy", name="SCOUT", status="busy 4m")

    def test_a_small_stream_speck_is_never_drawn_on_a_lit_card_pixel(self):
        r = self.rot([self.A])
        for _ in range(150):
            r.tick()                          # t = 149, the card is held
        want = lit(rendered(self.A, 149))
        # A card pixel on the title rows, with room beside it for a tail to show if one were drawn.
        px, py = next((x, y) for (x, y) in sorted(want) if 26 <= y < 34 and (149 + x) % 3 == 0 and (x - 2, y) not in want)
        for o in r.stream:
            o.x, o.y, o.stray = -50.0, 0.0, False
        s = r.stream[0]
        s.x, s.y = float(px), float(py)
        f = blank()
        r.draw(f)
        self.assertEqual(lit(f), want, "a speck over a lit pixel adds nothing, not even its tail")
        # The same speck over a dark pixel is drawn, with its tail.
        s.x, s.y = float(px), float(py - 8)
        self.assertNotIn((px, py - 8), want)
        f = blank()
        r.draw(f)
        self.assertEqual(lit(f) - want, {(px, py - 8)} | ({(px - 2, py - 8)} if (px - 2, py - 8) not in want else set()))

    def test_a_stray_speck_has_no_tail_and_a_regular_one_has(self):
        r = Rotation(random.Random(1))
        for o in r.stream:
            o.x, o.y = -50.0, 0.0
        s = r.stream[0]
        x = next(x for x in range(30, 100) if (7 + x) % 3 == 0)
        s.x, s.y = float(x), 20.0
        r._now = 7                            # the tail shows on every third column of the tick
        s.stray = True
        f = blank()
        r.draw(f)
        self.assertEqual(lit(f), {(x, 20)})
        s.stray = False
        f = blank()
        r.draw(f)
        self.assertEqual(lit(f), {(x, 20), (x - 2, 20)})

    def test_the_small_stream_has_sixteen_specks_mostly_on_rows_46_to_53(self):
        r = Rotation(random.Random(3))
        self.assertEqual(len(r.stream), 16)
        rows = []
        for _ in range(600):
            r.tick()
            rows += [s.y for s in r.stream if not s.stray]
        self.assertTrue(rows)
        self.assertTrue(all(46 - 2.1 <= y <= 53 + 2.1 for y in rows))

    def test_small_stream_specks_that_reach_the_right_edge_hand_off_into_the_strip(self):
        r = Rotation(random.Random(4))
        handoffs = []
        for _ in range(300):
            handoffs += r.tick()
        self.assertGreater(len(handoffs), 20)
        for h in handoffs:
            self.assertIsInstance(h, Handoff)
            self.assertTrue(h.from_left)
            self.assertFalse(h.big)
            self.assertTrue(0.9 <= h.vx <= 2.2)
            self.assertTrue(0 <= h.over < h.vx)

    def test_every_speck_that_reaches_the_edge_hands_off_once_and_burned_ones_never_do(self):
        n = len(lit(rendered(self.A)))
        r = Rotation(Fixed(0.99))
        r.stream.clear()
        r.set_cards([self.A])
        handoffs = []
        for t in range(TI + HO + TO):
            handoffs += r.tick()
        self.assertEqual(len(handoffs), n, "every card pixel crossed")
        self.assertTrue(all(h.from_left for h in handoffs))

        r = Rotation(Fixed(0.0))
        r.stream.clear()
        r.set_cards([self.A])
        self.assertEqual(sum(len(r.tick()) for _ in range(TI + HO + TO)), 0, "all burned out")

        crossed = []
        for seed in range(3):
            r = Rotation(random.Random(seed))
            r.stream.clear()
            r.set_cards([self.A])
            crossed.append(sum(len(r.tick()) for _ in range(TI + HO + TO)) / n)
        self.assertTrue(all(0.30 <= c <= 0.60 for c in crossed), crossed)

    def test_card_handoffs_come_only_during_the_exit(self):
        r = Rotation(random.Random(5))
        r.stream.clear()
        r.set_cards([self.A])
        for t in range(TI + HO + TO):
            got = r.tick()
            if t < TI + HO:
                self.assertEqual(got, [], t)

    def test_burst_makes_the_front_card_next_and_the_queue_never_grows(self):
        fifteen = [card(kind="busy", name=f"AGENT{i:02d}", key=f"agent:pc/AGENT{i:02d}") for i in range(15)]
        r = self.rot(fifteen, front=fifteen[14]["key"], stream=False)
        seen = self.shown(r, 208)
        self.assertEqual(seen[80], fifteen[14]["key"], "the 15th is the first to materialise")
        self.assertEqual(len(r.cards), 15)
        for _ in range(40):                    # the service resends the list at every poll
            r.set_cards(fifteen)
        self.assertEqual(len(r.cards), 15)
        for i in range(14):                    # a burst of task_started events: the last one named wins
            r.set_cards(fifteen, front=fifteen[i]["key"])
            self.assertEqual(len(r.cards), 15)
        seen = self.shown(r, 240)              # t = 208 .. 447
        self.assertEqual(seen[320 - 208], fifteen[13]["key"])
        self.assertEqual(len(r.cards), 15)

    def test_front_comes_next_then_the_order_carries_on_after_it(self):
        cards = [self.A, self.B, self.C]
        r = self.rot(cards, front=self.C["key"], stream=False)
        order = []
        for _ in range(4 * 240):
            r.tick()
            if r.showing and (not order or order[-1] != r.showing):
                order.append(r.showing)
        self.assertEqual(order[:4], [self.C["key"], self.A["key"], self.B["key"], self.C["key"]])

    def test_front_given_mid_card_waits_for_the_next_materialise(self):
        cards = [self.A, self.B, self.C]
        r = self.rot(cards, stream=False)
        seen = self.shown(r, 100)
        self.assertEqual(seen[-1], self.A["key"])
        r.set_cards(cards, front=self.C["key"])
        seen = self.shown(r, 300)
        self.assertEqual(seen[107], self.A["key"], "the card on screen finishes its hold")
        self.assertEqual([k for k in seen if k][-1], self.C["key"])
        order = [k for i, k in enumerate(seen) if k and (i == 0 or seen[i - 1] != k)]
        self.assertEqual(order, [self.A["key"], self.C["key"]])

    def test_a_front_key_that_is_not_in_the_list_is_ignored(self):
        r = self.rot([self.A, self.B], front="agent:pc/NOPE", stream=False)
        seen = self.shown(r, 100)
        self.assertEqual(seen[-1], self.A["key"])

    def test_replacing_the_list_lets_the_showing_card_finish_then_goes_to_the_next_after_it_in_the_new_order(self):
        x = card(name="XENON")
        r = self.rot([self.A, self.B], stream=False)
        seen = self.shown(r, 100)
        self.assertEqual(seen[-1], self.A["key"])
        r.set_cards([x, self.A, self.B])
        seen = self.shown(r, 450)
        self.assertEqual(seen[107], self.A["key"], "the card on screen finishes its hold")
        order = [k for i, k in enumerate(seen) if k and (i == 0 or seen[i - 1] != k)]
        self.assertEqual(order[:2], [self.A["key"], self.B["key"]], "B follows A in the new order")

    def test_when_the_showing_card_leaves_the_list_the_one_that_took_its_place_is_next(self):
        r = self.rot([self.A, self.B, self.C], stream=False)
        self.shown(r, 100)                     # A
        r.set_cards([self.B, self.C])         # A is gone
        order = []
        for _ in range(500):
            r.tick()
            if r.showing and (not order or order[-1] != r.showing):
                order.append(r.showing)
        self.assertEqual(order[:3], [self.A["key"], self.B["key"], self.C["key"]])
        # Repeated polls with the card still missing do not move the place.
        r2 = self.rot([self.A, self.B, self.C], stream=False)
        self.shown(r2, 300)                    # B has started at 240
        for _ in range(50):
            r2.set_cards([self.A, self.C])
        order = []
        for _ in range(600):
            r2.tick()
            if r2.showing and (not order or order[-1] != r2.showing):
                order.append(r2.showing)
        self.assertEqual(order[:2], [self.B["key"], self.C["key"]])

    def test_a_card_that_leaves_as_the_list_shifts_hands_over_to_the_one_that_followed_it(self):
        r = self.rot([self.A, self.B, self.C], stream=False)
        self.shown(r, 300)                     # B started at 240
        x = card(name="XENON")
        r.set_cards([x, self.A, self.C])       # B is gone and a new card came in before it, in one poll
        order = []
        for _ in range(500):
            r.tick()
            if r.showing and (not order or order[-1] != r.showing):
                order.append(r.showing)
        self.assertEqual(order[:2], [self.B["key"], self.C["key"]])

    def test_a_card_inserted_after_the_showing_one_is_next_even_if_the_showing_one_then_leaves(self):
        d = card(name="DELTA")
        r = self.rot([self.A, self.B, self.C], stream=False)
        self.shown(r, 300)                     # B started at 240
        r.set_cards([self.A, self.B, d, self.C])
        r.set_cards([self.A, d, self.C])       # B is gone; D was what followed it
        order = []
        for _ in range(500):
            r.tick()
            if r.showing and (not order or order[-1] != r.showing):
                order.append(r.showing)
        self.assertEqual(order[:2], [self.B["key"], d["key"]])

    def test_emptying_the_list_lets_the_card_finish_and_then_shows_only_the_stream(self):
        r = self.rot([self.A, self.B])
        seen = self.shown(r, 100)
        r.set_cards([])
        seen += self.shown(r, 400)
        self.assertEqual(seen[100:208], [self.A["key"]] * 108, "the card on screen finishes its hold")
        self.assertTrue(all(k is None for k in seen[208:]), "nothing follows it")
        for _ in range(20):
            r.tick()
        f = blank()
        r.draw(f)
        self.assertLessEqual(len(lit(f)), 2 * len(r.stream))

    def test_cards_arriving_after_nothing_start_at_once(self):
        r = Rotation(random.Random(6))
        for _ in range(500):
            r.tick()
        r.set_cards([self.A])
        seen = self.shown(r, 100)
        self.assertEqual(seen[:80], [None] * 80)
        self.assertEqual(seen[80], self.A["key"])

    def test_the_rotation_keeps_its_own_copy_of_the_list(self):
        cards = [self.A, self.B]
        r = self.rot(cards, stream=False)
        cards.append(self.C)
        self.assertEqual(len(r.cards), 2)

    def test_the_same_seed_gives_the_same_frames(self):
        def frames(seed):
            r = self.rot([self.A, self.busy_card(), self.B], seed=seed)
            out = []
            for _ in range(700):
                r.tick()
                f = blank()
                r.draw(f)
                out.append(bytes(f.buf))
            return out
        self.assertEqual(frames(9), frames(9))
        self.assertNotEqual(frames(9), frames(10))

    def test_the_card_forms_into_the_first_held_frame_and_leaves_from_the_last_with_its_animation_and_shift(self):
        busy = self.busy_card()
        for shift in [(0, 0), (1, 2)]:
            r = self.rot([busy], stream=False)
            r.shift = shift
            for t in range(80):
                r.tick()
            f = blank()
            r.draw(f)                          # t = 79: every speck is home, in the pose the hold starts with
            self.assertEqual(lit(f), lit(rendered(busy, 80, shift)), shift)
            for t in range(80, 209):
                r.tick()
            f = blank()
            r.draw(f)                          # t = 208: the exit begins from the pose it was held in
            self.assertEqual(lit(f), lit(rendered(busy, 208, shift)), shift)

    def test_the_card_shift_moves_the_held_card(self):
        r = self.rot([self.A], stream=False)
        r.shift = (1, 2)
        for t in range(100):
            r.tick()
        f = blank()
        r.draw(f)
        self.assertEqual(lit(f), lit(rendered(self.A, 99, (1, 2))))

    def test_a_card_that_changes_while_showing_is_shown_as_it_was_and_new_next_time(self):
        r = self.rot([self.A], stream=False)
        self.shown(r, 100)
        newer = {**self.A, "task": "something else entirely"}
        r.set_cards([newer])
        f = blank()
        r.draw(f)
        self.assertEqual(lit(f), lit(rendered(self.A, 99)), "the card on screen is not redrawn mid-hold")
        seen = self.shown(r, 300)
        f = blank()
        r.draw(f)
        self.assertEqual(r.showing, self.A["key"])
        self.assertEqual(lit(f), lit(rendered(newer, 399)))


if __name__ == "__main__":
    unittest.main()


class AgentFaces(unittest.TestCase):
    """The hub sends each agent's icon as pixels; the card stamps them where the kind's art used to go."""

    def test_an_idle_card_draws_the_agents_own_face_in_the_icon_slot(self):
        self.assertEqual(box(rendered(card(kind="idle", face=FACE))), FACE)

    def test_a_busy_card_draws_the_face_and_keeps_the_dot_going_round_it(self):
        want = blank()
        icon(want, 2, 3, FACE)
        for tick in (0, 3, 7):
            drawn = lit(rendered(card(kind="busy", status="busy 4m", face=FACE), tick))
            self.assertTrue(lit(want) <= drawn, tick)
            self.assertTrue(drawn - lit(want), f"no orbiting dot at tick {tick}")

    def test_a_failure_keeps_the_warning_whatever_face_the_agent_has(self):
        drawn = rendered(card(kind="fail", status="failed 2m ago", face=FACE))
        want = blank()
        icon(want, 2, 3, art("warning.txt"))
        self.assertTrue(lit(want) <= lit(drawn))
        self.assertNotEqual(box(drawn), FACE)

    def test_a_card_with_no_face_still_draws_the_kinds_art(self):
        # An older hub, or one that has not answered yet: never a blank slot.
        want = blank()
        icon(want, 2, 3, art("idle.txt"))
        self.assertTrue(lit(want) <= lit(rendered(card(kind="idle", face=None))))

    def test_the_face_comes_through_from_the_endpoint_body(self):
        out = cards_from(body(agents=[{
            "name": "Scout", "machine": "pc", "status": "running", "presence": "online",
            "face": FACE, "assignments": [],
        }]), NOW)
        self.assertEqual([c["kind"] for c in out], ["idle"])
        self.assertEqual(out[0]["face"], FACE)
