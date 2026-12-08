import random
import unittest

from sbdisplay.fb import Frame, PortraitFrame
from sbdisplay.flow import (
    AH, AW, CORD_Y, Call, K, MAX_MERGES, SH, SW, Handoff, Level, Mark, Stream, strip_row, target_level,
)


def lit(frame):
    return {(x, y) for y in range(frame.h) for x in range(frame.w) if frame.get(x, y)}


def count(frame):
    return sum(bin(b).count("1") for b in frame.buf)


class Meter:
    """A fake byte counter and clock."""

    def __init__(self):
        self.now = 0.0
        self.total = 0
        self.reads = 0

    def read(self):
        self.reads += 1
        return self.total

    def clock(self):
        return self.now

    def advance(self, seconds, bytes_per_s):
        self.now += seconds
        self.total += int(bytes_per_s * seconds)


class TargetLevelTests(unittest.TestCase):
    def test_log_scale_from_1kb_to_10mb(self):
        self.assertAlmostEqual(target_level(1024), 0.0, places=2)
        self.assertEqual(target_level(10_000_000), 1.0)
        self.assertEqual(target_level(0), 0.0)
        self.assertEqual(target_level(1), 0.0)
        self.assertAlmostEqual(target_level(100_000), 0.5)

    def test_clamped(self):
        self.assertEqual(target_level(10**12), 1.0)
        self.assertEqual(target_level(-5), 0.0)


class LevelTests(unittest.TestCase):
    def make(self):
        m = Meter()
        return m, Level(m.read, m.clock)

    def test_the_first_update_only_records_a_baseline(self):
        m, lv = self.make()
        m.total = 123_456_789                      # a big counter on the first look is not traffic
        self.assertEqual(lv.update(), 0.0)
        self.assertEqual(lv.level, 0.0)
        self.assertEqual(m.reads, 1)

    def test_a_step_up_moves_six_tenths_of_the_way_per_sample(self):
        m, lv = self.make()
        lv.update()
        m.advance(0.5, 10_000_000)
        self.assertAlmostEqual(lv.update(), 0.6)
        m.advance(0.5, 10_000_000)
        self.assertAlmostEqual(lv.update(), 0.6 + 0.4 * 0.6)

    def test_a_step_down_moves_fifteen_hundredths_of_the_way(self):
        m, lv = self.make()
        lv.update()
        m.advance(0.5, 10_000_000)
        lv.update()                                # 0.6
        m.advance(0.5, 0)
        self.assertAlmostEqual(lv.update(), 0.6 * 0.85)

    def test_two_updates_a_tenth_of_a_second_apart_sample_once(self):
        m, lv = self.make()
        lv.update()                                # baseline: read 1
        m.advance(0.1, 10_000_000)
        self.assertEqual(lv.update(), 0.0)
        self.assertEqual(m.reads, 1)               # too soon: the counter was not read
        m.advance(0.4, 10_000_000)
        self.assertAlmostEqual(lv.update(), 0.6)   # 5 MB over the 0.5 s since the baseline
        self.assertEqual(m.reads, 2)

    def test_a_counter_that_goes_backwards_reads_as_no_traffic(self):
        m, lv = self.make()
        lv.update()
        m.advance(0.5, 10_000_000)
        lv.update()
        m.now += 0.5
        m.total = 0                                # the interface was reset
        self.assertAlmostEqual(lv.update(), 0.6 * 0.85)


class StreamTests(unittest.TestCase):
    def test_a_hand_off_lands_in_the_same_tick_at_its_row(self):
        handoff = Handoff(ya=20, vx=4, vy=0, big=True, from_left=False, over=1)
        with_it, control = Stream(random.Random(1)), Stream(random.Random(1))
        for _ in range(3):
            with_it.tick(0.5, [])
            control.tick(0.5, [])
        with_it.tick(0.5, [handoff])
        control.tick(0.5, [])
        a, b = PortraitFrame(), PortraitFrame()
        with_it.draw(a)
        control.draw(b)
        row = round(strip_row(20))
        new = lit(a) - lit(b)
        self.assertTrue(any(x in (30, 31) and abs(y - row) <= 1 for x, y in new), sorted(new))

    def test_a_hand_off_from_the_left_enters_at_the_left_edge(self):
        s = Stream(random.Random(1))
        s.tick(0.0, [Handoff(ya=30, vx=2, vy=0, big=False, from_left=True, over=0.5)])
        f = PortraitFrame()
        s.draw(f)
        row = round(strip_row(30))
        self.assertTrue(any(f.get(x, y) for x in (0, 1) for y in (row - 1, row, row + 1)))

    def test_a_merge_moves_on_the_next_tick_not_the_one_it_arrived_in(self):
        s = Stream(random.Random(1))
        s.tick(0.0, [Handoff(ya=20, vx=4, vy=0, big=False, from_left=False, over=1)])
        m = s.merges[0]
        self.assertAlmostEqual(m.x, SW - 1 - 1 * K)
        self.assertAlmostEqual(m.y, strip_row(20))
        s.tick(0.0, [])
        self.assertAlmostEqual(m.x, SW - 1 - 1 * K - 4 * K)       # vx x K, going left
        self.assertAlmostEqual(m.y, strip_row(20))                # vy 0 on the first move
        s.tick(0.0, [])
        self.assertAlmostEqual(m.x, SW - 1 - 1 * K - 4 * K - 4 * K * 0.88)
        self.assertAlmostEqual(m.y, strip_row(20) - 0.16)         # then it accelerates upward by 0.16

    def test_a_hand_offs_vertical_speed_is_scaled_to_strip_rows_like_its_height(self):
        s = Stream(random.Random(1))
        s.tick(0.0, [Handoff(ya=20, vx=2, vy=0.5, big=False, from_left=True, over=0)])
        y = s.merges[0].y
        s.tick(0.0, [])
        self.assertAlmostEqual(s.merges[0].y - y, 0.5 * K)           # 0.5 square rows a frame, down
        self.assertAlmostEqual(s.merges[0].x, 2 * K)                 # and 2 square px a frame, in from the left

    def test_a_merge_stays_inside_the_strip_and_flies_off_the_top(self):
        s = Stream(random.Random(1))
        s.tick(0.0, [Handoff(ya=20, vx=40, vy=0, big=False, from_left=False, over=0)])
        for _ in range(5):
            s.tick(0.0, [])
            self.assertTrue(0 <= s.merges[0].x <= SW - 1)
        self.assertEqual(s.merges[0].x, 0)
        for _ in range(80):
            s.tick(0.0, [])
        self.assertEqual(s.merges, [])

    def test_nothing_else_enters_from_the_side(self):
        s = Stream(random.Random(1))
        actors = s.dust + s.packets
        spawns = 0
        for n in range(500):
            before = [a.y for a in actors]
            s.tick(1.0 if (n // 50) % 2 else 0.0, [])
            self.assertEqual(s.merges, [])
            for a, y in zip(actors, before):
                if a.y > y:                                        # specks only move up: a jump down is a spawn
                    spawns += 1
                    self.assertGreaterEqual(a.y, SH)               # below the strip, in from the bottom
                    self.assertTrue(0 <= a.x <= SW - 1, a.x)
        self.assertGreater(spawns, 50)

    def test_a_flood_of_hand_offs_is_bounded_and_keeps_the_newest(self):
        s = Stream(random.Random(1))
        flood = [Handoff(ya=i / 40, vx=2, vy=0, big=False, from_left=False, over=0) for i in range(2000)]
        s.tick(0.5, flood)
        self.assertEqual(len(s.merges), MAX_MERGES)
        self.assertAlmostEqual(s.merges[-1].y, strip_row(1999 / 40))
        self.assertAlmostEqual(s.merges[0].y, strip_row((2000 - MAX_MERGES) / 40))
        for _ in range(20):                                        # and more across ticks
            s.tick(0.5, flood[:150])
            self.assertLessEqual(len(s.merges), MAX_MERGES)

    def test_density_scales_with_the_level(self):
        def mean_lit(level):
            s, f, total = Stream(random.Random(1)), PortraitFrame(), 0
            for _ in range(200):
                s.tick(level, [])
                f.clear()
                s.draw(f)
                total += count(f)
            return total / 200

        self.assertGreater(mean_lit(1.0), mean_lit(0.0))

    def test_the_source_shimmers_along_the_bottom_ten_rows_and_thickens_with_the_level(self):
        def rows_lit(level):
            s, n = Stream(random.Random(1)), {}
            s.tick(level, [])
            for _ in range(100):                                    # draw only: the shimmer changes every draw
                f = PortraitFrame()
                s.draw(f)
                for y in (112, 118, 124, 127):
                    n[y] = n.get(y, 0) + sum(f.get(x, y) for x in range(SW))
            return n

        calm, busy = rows_lit(0.0), rows_lit(1.0)
        self.assertGreater(busy[124], 3 * calm[124])
        self.assertGreater(busy[127], busy[124])                    # denser toward the bottom
        self.assertGreater(busy[124], busy[118])
        self.assertLess(busy[112], busy[124] / 5)                   # and not above the band

    def test_the_number_of_specks_follows_the_level(self):
        s = Stream(random.Random(1))
        for _ in range(300):
            s.tick(0.0, [])
        self.assertEqual((sum(d.on for d in s.dust), sum(p.on for p in s.packets)), (10, 1))
        for _ in range(300):
            s.tick(1.0, [])
        self.assertEqual((sum(d.on for d in s.dust), sum(p.on for p in s.packets)), (90, 14))

    def test_specks_thin_out_over_the_top_rows(self):
        def lit_in(level, rows):
            s, f, n = Stream(random.Random(3)), PortraitFrame(), 0
            for _ in range(300):
                s.tick(level, [])
                f.clear()
                s.draw(f)
                n += sum(1 for y in rows for x in range(SW) if f.get(x, y))
            return n

        self.assertLess(lit_in(1.0, range(0, 4)), lit_in(1.0, range(40, 44)) / 2)

    def test_stutter_freezes_four_ticks_in_thirty_two(self):
        def frozen_ticks(stutter):
            s, prev, frozen = Stream(random.Random(1)), None, []
            for n in range(64):
                s.tick(0.5, [], stutter=stutter)
                now = [(d.x, d.y) for d in s.dust] + [(p.y, p.ph) for p in s.packets]
                if now == prev:
                    frozen.append(n)
                prev = now
            return frozen

        self.assertEqual(frozen_ticks(False), [])
        frozen = frozen_ticks(True)
        self.assertEqual(len(frozen), 8)
        self.assertEqual(frozen[:4], [28, 29, 30, 31])

    def test_hand_offs_still_land_and_are_drawn_while_stuttering(self):
        s = Stream(random.Random(1))
        for _ in range(28):
            s.tick(0.5, [], stutter=True)
        s.tick(0.5, [Handoff(ya=20, vx=4, vy=0, big=False, from_left=False, over=0)], stutter=True)
        self.assertEqual(len(s.merges), 1)
        x = s.merges[0].x
        f = PortraitFrame()
        s.draw(f)
        self.assertTrue(f.get(round(x), round(strip_row(20))))
        s.tick(0.5, [], stutter=True)                              # still frozen: it has not moved
        self.assertEqual(s.merges[0].x, x)
        for _ in range(3):
            s.tick(0.5, [], stutter=True)
        self.assertLess(s.merges[0].x, x)                          # the pause is over

    def test_trickle_ignores_the_level_and_slows_everything_to_four_tenths(self):
        calm, slow = Stream(random.Random(1)), Stream(random.Random(1))
        before = [d.y for d in calm.dust]
        calm.tick(0.0, [])
        slow.tick(1.0, [], trickle=True)
        moved = 0
        for d0, a, b in zip(before, calm.dust, slow.dust):
            if a.y < d0:
                moved += 1
                self.assertAlmostEqual(d0 - b.y, 0.4 * (d0 - a.y))
        self.assertGreater(moved, 5)
        for _ in range(200):
            slow.tick(1.0, [], trickle=True)
        self.assertEqual((sum(d.on for d in slow.dust), sum(p.on for p in slow.packets)), (10, 1))

    def test_a_merge_slows_to_four_tenths_in_a_trickle_too(self):
        s = Stream(random.Random(1))
        s.tick(0.0, [Handoff(ya=20, vx=4, vy=0, big=False, from_left=False, over=0)], trickle=True)
        x = s.merges[0].x
        s.tick(0.0, [], trickle=True)
        self.assertAlmostEqual(x - s.merges[0].x, 4 * K * 0.4)


class MarkTests(unittest.TestCase):
    def test_the_centre_bar_is_lit_and_the_frame_has_a_gap_at_the_bottom_centre(self):
        m = Mark(random.Random(1))
        f = Frame(AW, AH)
        m.draw(f)
        for y in range(18, 46):
            self.assertTrue(f.get(63, y) and f.get(64, y), y)      # the bar
        # the open frame: a stroke along the bottom either side of the gap, none between
        self.assertTrue(f.get(48, 53) and f.get(80, 53))
        for x in range(60, 68):
            for y in range(48, 60):
                self.assertFalse(f.get(x, y), (x, y))
        # and it is closed at the top and sides
        self.assertTrue(f.get(63, 10) and f.get(42, 30) and f.get(85, 30))

    def test_the_mark_translates_by_the_shift(self):
        def bare(shift):
            m = Mark(random.Random(1))
            m.dust.clear()                                          # just the mark and its cords
            m.shift = shift
            f = Frame(AW + 8, AH + 8)                               # room to overhang
            m.draw(f)
            return lit(f)

        base = bare((0, 0))
        window = {(x, y) for y in range(10, 56) for x in range(54, 75)}      # the bar, jacks and frame, no cords
        self.assertTrue(base & window)
        for dx, dy in [(1, 0), (0, 1), (1, 1)]:
            moved = bare((dx, dy))
            self.assertEqual(moved & window, {(x + dx, y + dy) for x, y in base} & window, (dx, dy))
            # whatever overhangs the 128 x 64 panel is a cord's far end, nothing else
            over = {(x, y) for x, y in moved if x >= AW or y >= AH}
            self.assertTrue(all(y in {round(c) + dy for c in CORD_Y} for _, y in over), (dx, dy))

    def test_the_mark_runs_at_every_shift(self):
        for shift in [(0, 0), (1, 0), (0, 1), (1, 1)]:
            m = Mark(random.Random(1))
            m.shift = shift
            f = Frame(AW, AH)
            for _ in range(100):
                m.tick(0.5)
                m.draw(f)

    def test_the_cords_follow_the_shift(self):
        def cord_rows(shift):
            m = Mark(random.Random(1))
            m.dust.clear()
            m.shift = shift
            f = Frame(AW, AH)
            m.draw(f)
            return {y for x, y in lit(f) if x < 30 or x > 98}

        self.assertEqual(cord_rows((0, 0)), {round(y) for y in CORD_Y})
        self.assertEqual(cord_rows((0, 1)), {round(y) + 1 for y in CORD_Y})

    def test_the_mirror_is_one_setting(self):
        left, right = Mark(random.Random(5), "left"), Mark(random.Random(5), "right")
        for _ in range(120):
            left.tick(0.6)
            right.tick(0.6)
        a, b = Frame(AW, AH), Frame(AW, AH)
        left.draw(a)
        right.draw(b)
        for y in range(AH):
            for x in range(AW):
                self.assertEqual(a.get(AW - 1 - x, y), b.get(x, y), (x, y))
        self.assertTrue(count(a) > 200)

    def test_a_bad_strip_side_is_refused(self):
        with self.assertRaises(ValueError):
            Mark(random.Random(1), "up")

    def test_the_hand_offs_say_which_side_they_came_from(self):
        for side, from_left in (("left", False), ("right", True)):
            m = Mark(random.Random(1), side)
            out = [h for _ in range(150) for h in m.tick(0.5)]
            self.assertTrue(out)
            self.assertTrue(all(h.from_left is from_left for h in out), side)

    def test_the_mark_hands_off_every_exit_exactly_once(self):
        m = Mark(random.Random(1))
        pulses = specks = 0
        for _ in range(400):
            calls = list(m.calls)
            xs = [d.x for d in m.dust]
            out = m.tick(0.5)
            gone = [c for c in calls if c not in m.calls]          # a pulse's head crossed the edge
            crossed = sum(1 for d, x in zip(m.dust, xs) if d.x < x)  # a loose speck wrapped round
            self.assertEqual(len(out), len(gone) + crossed)
            self.assertEqual(sum(1 for h in out if h.big), len(gone))
            pulses += len(gone)
            specks += crossed
        self.assertGreater(pulses, 10)
        self.assertGreater(specks, 10)

    def test_a_hand_off_carries_the_speck_that_left(self):
        m = Mark(random.Random(1))
        out = [h for _ in range(300) for h in m.tick(0.5)]
        for h in out:
            self.assertGreaterEqual(h.over, 0)
            self.assertFalse(h.from_left)
            if h.big:                                               # a pulse: 4 px a frame along its cord
                self.assertEqual((h.vx, h.vy), (4, 0))
                self.assertIn(h.ya, CORD_Y)
                self.assertLess(h.over, 4 + 1)
            else:                                                   # loose dust: a few px a frame, 1 px
                self.assertGreater(h.vx, 0.6)
                self.assertTrue(1 <= h.ya <= AH - 2)

    def test_hand_off_heights_include_the_shift(self):
        flat, shifted = Mark(random.Random(1)), Mark(random.Random(1))
        shifted.shift = (0, 1)
        for _ in range(200):
            a, b = flat.tick(0.5), shifted.tick(0.5)
            self.assertEqual(len(a), len(b))
            for x, y in zip(a, b):
                self.assertAlmostEqual(y.ya, x.ya + 1)
                self.assertEqual((y.vx, y.vy, y.big, y.over), (x.vx, x.vy, x.big, x.over))

    def test_the_edge_moves_with_the_picture_so_a_speck_leaves_the_tick_it_leaves_the_glass(self):
        def exits(side, shift, x):
            m = Mark(random.Random(1), side)
            m.shift = shift
            d = m.dust[0]
            d.x, d.y, d.vx, d.target = x, 30.0, 1.0, 30.0
            m.dust = [d]                                            # only this speck; the first call is far from an exit
            return len(m.tick(0.0))

        # A is right of the strip, so its strip-side edge is its left one, and the picture moves right by dx.
        self.assertEqual(exits("left", (0, 0), 127.0), 1)           # off the glass at x = 128
        self.assertEqual(exits("left", (1, 0), 127.0), 0)           # pushed a pixel away: still on the glass at column 0
        self.assertEqual(exits("left", (1, 0), 128.0), 1)
        self.assertEqual(exits("right", (0, 0), 126.0), 0)
        self.assertEqual(exits("right", (1, 0), 126.0), 1)          # pushed a pixel toward the strip: gone a pixel sooner

    def test_a_pulse_is_handed_off_when_its_head_leaves_the_glass_shifted_or_not(self):
        def exits(shift):
            m = Mark(random.Random(1))
            m.shift = shift
            m.dust = []
            c = Call(random.Random(1))
            c.stage, c.x = Call.LEAVING, 119.0                      # head at 124 now, 128 after the next step
            m.calls = [c]
            return [h for h in m.tick(0.0) if h.big]

        self.assertEqual(len(exits((0, 0))), 1)
        self.assertAlmostEqual(exits((0, 0))[0].over, 0.0)
        self.assertEqual(exits((1, 0)), [])                         # a pixel further from the strip: not yet

    def test_calls_arrive_every_14_to_34_ticks_at_rest_and_faster_when_busy(self):
        def gaps(level):
            m, seen, at = Mark(random.Random(1)), [], []
            for n in range(900):
                m.tick(level)
                for c in m.calls:
                    if not any(c is k for k in seen):
                        seen.append(c)
                        at.append(n)
            return [b - a for a, b in zip(at, at[1:])], at[0]

        calm, first = gaps(0.0)
        self.assertEqual(first, 0)
        self.assertTrue(all(14 <= g <= 34 for g in calm), calm)
        busy, _ = gaps(1.0)
        self.assertTrue(all(5 <= g <= 13 for g in busy), busy)

    def test_an_extra_call_starts_one_more_pulse(self):
        m = Mark(random.Random(1))
        m.tick(0.0)
        self.assertEqual(len(m.calls), 1)
        m.tick(0.0, extra_call=True)                                # the next scheduled one is 14+ ticks off
        self.assertEqual(len(m.calls), 2)

    def test_loose_dust_counts_follow_the_level(self):
        m = Mark(random.Random(1))
        for level, n in ((0.0, 6), (1.0, 30), (0.5, 18)):
            m.tick(level)
            f = Frame(AW, AH)
            m.draw(f)
            self.assertEqual(m.active_dust, n)

    def test_loose_dust_never_lands_on_the_mark(self):
        bare = Frame(AW, AH)
        Mark(random.Random(4)).draw(bare)
        m = Mark(random.Random(4))
        for _ in range(300):
            m.tick(1.0)
        m.calls.clear()                                             # leave the dust: no pulses, jacks seated
        f = Frame(AW, AH)
        m.draw(f)
        inside = [(x, y) for y in range(8, 57) for x in range(52, 76)]   # between the cords' ends
        self.assertEqual([p for p in inside if f.get(*p)], [p for p in inside if bare.get(*p)])
        rows = {round(y) for y in CORD_Y}
        self.assertTrue(any(y not in rows for x, y in lit(f) if x < 38 or x > 90))   # but it is drawn elsewhere


class HandOffToTheStripTests(unittest.TestCase):
    def test_every_speck_that_leaves_the_mark_is_on_the_strip_in_the_same_tick(self):
        mark, strip = Mark(random.Random(1)), Stream(random.Random(2))
        checked = 0
        for _ in range(600):
            out = mark.tick(0.5)
            strip.tick(0.5, out)
            f = PortraitFrame()
            strip.draw(f)
            for h in out:
                x, y = round(SW - 1 - h.over * K), round(strip_row(h.ya))
                self.assertTrue(f.get(x, y), (h, x, y))
                checked += 1
        self.assertGreater(checked, 100)


if __name__ == "__main__":
    unittest.main()
