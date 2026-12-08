import os
import tempfile
import unittest

from sbdisplay.draw import ART_DIR, fit, icon, load_icon, text, wrap
from sbdisplay.fb import Frame, PortraitFrame
from sbdisplay.glyphs import TEXT

ICON_SIZES = {"busy": (16, 11), "idle": (16, 11), "warning": (16, 13)}


def lit(frame):
    return {(x, y) for y in range(frame.h) for x in range(frame.w) if frame.get(x, y)}


def glyph_pixels(ch, scale=1, ox=0, oy=0):
    return {
        (ox + c * scale + a, oy + r * scale + b)
        for r, row in enumerate(TEXT.glyph(ch))
        for c, p in enumerate(row)
        if p == "#"
        for a in range(scale)
        for b in range(scale)
    }


class TextTests(unittest.TestCase):
    def test_h_at_2x_lights_the_scaled_glyph_and_returns_12(self):
        f = Frame(128, 64)
        self.assertEqual(text(f, 0, 0, "H", 2), 12)
        self.assertEqual(lit(f), glyph_pixels("H", 2))

    def test_default_scale_is_1x(self):
        f = Frame(128, 64)
        self.assertEqual(text(f, 3, 5, "H"), 6)
        self.assertEqual(lit(f), glyph_pixels("H", 1, 3, 5))

    def test_each_character_advances_one_cell(self):
        f = Frame(128, 64)
        self.assertEqual(text(f, 2, 1, "HI", 1), 12)
        self.assertEqual(lit(f), glyph_pixels("H", 1, 2, 1) | glyph_pixels("I", 1, 8, 1))
        g = Frame(128, 64)
        self.assertEqual(text(g, 0, 0, "HI", 2), 24)
        self.assertEqual(lit(g), glyph_pixels("H", 2, 0, 0) | glyph_pixels("I", 2, 12, 0))

    def test_empty_string_draws_nothing_and_is_zero_wide(self):
        f = Frame(128, 64)
        self.assertEqual(text(f, 0, 0, ""), 0)
        self.assertFalse(any(f.buf))

    def test_text_only_lights_pixels(self):
        f = Frame(128, 64)
        for x in range(128):
            for y in range(64):
                f.px(x, y)
        text(f, 0, 0, "H")
        self.assertEqual(len(lit(f)), 128 * 64)

    def test_unknown_and_long_text(self):
        f = Frame(128, 64)
        s = "Zoë 🤖 漢" * 5
        self.assertEqual(text(f, 0, 0, s), 6 * len(s))   # the width of what it meant to draw, even clipped

    def test_characters_missing_from_the_font_draw_as_question_marks(self):
        for ch in ("é", "🤖", "漢"):
            self.assertNotIn(ch, TEXT)
            f, q = Frame(128, 64), Frame(128, 64)
            text(f, 0, 0, ch)
            text(q, 0, 0, "?")
            self.assertEqual(lit(f), lit(q), ch)

    def test_clips_at_every_frame_edge_without_raising(self):
        f = Frame(128, 64)
        self.assertEqual(text(f, 122, 60, "HH", 2), 24)
        self.assertEqual(lit(f), {p for p in glyph_pixels("H", 2, 122, 60) | glyph_pixels("H", 2, 134, 60)
                                  if p[0] < 128 and p[1] < 64})
        g = Frame(128, 64)
        self.assertEqual(text(g, -9, -3, "HH"), 12)
        self.assertEqual(lit(g), {p for p in glyph_pixels("H", 1, -9, -3) | glyph_pixels("H", 1, -3, -3)
                                  if p[0] >= 0 and p[1] >= 0})
        h = Frame(128, 64)
        self.assertEqual(text(h, 500, 500, "H"), 6)
        self.assertEqual(text(h, -500, 0, "H"), 6)
        self.assertFalse(any(h.buf))

    def test_draws_into_a_portrait_frame(self):
        f = PortraitFrame()
        self.assertEqual(text(f, 0, 0, "H"), 6)
        self.assertEqual(lit(f), glyph_pixels("H"))
        g = PortraitFrame()
        self.assertEqual(text(g, 28, 0, "HH"), 12)   # runs off the 32-wide logical frame
        self.assertEqual(lit(g), {p for p in glyph_pixels("H", 1, 28, 0) | glyph_pixels("H", 1, 34, 0) if p[0] < 32})

    def test_rejects_a_scale_below_1(self):
        for scale in (0, -1):
            with self.assertRaises(ValueError):
                text(Frame(128, 64), 0, 0, "H", scale)

    def test_the_ellipsis_is_in_the_font_so_it_does_not_draw_as_a_question_mark(self):
        self.assertIn("…", TEXT)
        f, q = Frame(128, 64), Frame(128, 64)
        text(f, 0, 0, "…")
        text(q, 0, 0, "?")
        self.assertNotEqual(lit(f), lit(q))


class FitTests(unittest.TestCase):
    def test_a_long_string_is_cut_to_n_with_an_ellipsis(self):
        self.assertEqual(fit("drafting Q4 summary", 10), "drafting …")

    def test_a_string_that_fits_is_unchanged(self):
        self.assertEqual(fit("scout", 5), "scout")
        self.assertEqual(fit("scout", 8), "scout")
        self.assertEqual(fit("", 3), "")

    def test_the_result_is_never_longer_than_n(self):
        for n in range(0, 25):
            self.assertLessEqual(len(fit("drafting Q4 summary", n)), n)
        self.assertEqual(len(fit("drafting Q4 summary", 7)), 7)

    def test_one_column_is_just_the_ellipsis(self):
        self.assertEqual(fit("scout", 1), "…")

    def test_no_columns_is_empty(self):
        self.assertEqual(fit("scout", 0), "")
        self.assertEqual(fit("scout", -4), "")


class WrapTests(unittest.TestCase):
    def test_wraps_at_word_boundaries(self):
        self.assertEqual(wrap("drafting the weekly network report", 21, 2), ["drafting the weekly", "network report"])

    def test_a_line_may_fill_all_n_columns(self):
        self.assertEqual(wrap("aaaa bbbb", 9, 2), ["aaaa bbbb"])
        self.assertEqual(wrap("aaaa bbbb", 8, 2), ["aaaa", "bbbb"])

    def test_long_text_ends_the_last_line_with_an_ellipsis(self):
        out = wrap("a " * 40, 21, 2)
        self.assertEqual(len(out), 2)
        self.assertTrue(out[-1].endswith("…"))
        self.assertTrue(all(len(line) <= 21 for line in out))

    def test_the_cut_last_line_plus_the_ellipsis_fits(self):
        out = wrap("one two three four five six seven eight nine ten", 12, 2)
        self.assertEqual(len(out), 2)
        self.assertTrue(all(len(line) <= 12 for line in out))
        self.assertTrue(out[-1].endswith("…"))
        # a full last line gives up a character to make room for the ellipsis
        full = wrap("aaaaaaaaa bbbbbbbbb ccccccccc dddddddddd", 9, 2)
        self.assertEqual(full, ["aaaaaaaaa", "bbbbbbbb…"])

    def test_no_ellipsis_when_the_text_just_fits(self):
        self.assertEqual(wrap("aaaa bbbb cccc", 4, 3), ["aaaa", "bbbb", "cccc"])
        self.assertEqual(wrap("aaaa bbbb cccc", 4, 2)[-1], "bbb…")

    def test_the_ellipsis_does_not_float_after_a_space(self):
        out = wrap("a " * 40, 21, 2)
        self.assertFalse(out[-1].endswith(" …"))

    def test_a_word_longer_than_n_is_hard_split(self):
        self.assertEqual(wrap("abcdefghij", 4, 3), ["abcd", "efgh", "ij"])
        self.assertEqual(wrap("hi abcdefghij yo", 4, 5), ["hi", "abcd", "efgh", "ij", "yo"])
        self.assertEqual(wrap("hi abcdefghij y", 4, 5), ["hi", "abcd", "efgh", "ij y"])   # the tail takes more words

    def test_a_long_word_with_not_enough_lines_ends_with_an_ellipsis(self):
        self.assertEqual(wrap("abcdefghij", 4, 2), ["abcd", "efg…"])

    def test_empty_and_blank_text_gives_no_lines(self):
        self.assertEqual(wrap("", 21, 2), [])
        self.assertEqual(wrap("   \n ", 21, 2), [])

    def test_runs_of_whitespace_collapse(self):
        self.assertEqual(wrap("a   b\n\nc", 21, 2), ["a b c"])

    def test_nothing_fits_into_no_columns_or_no_lines(self):
        self.assertEqual(wrap("a b", 0, 2), [])
        self.assertEqual(wrap("a b", 5, 0), [])

    def test_one_column_wide(self):
        self.assertEqual(wrap("a b c", 1, 2), ["a", "…"])

    def test_never_more_than_lines_lines_each_within_n(self):
        s = "the quick brown fox jumps over the lazy dog " * 3 + "supercalifragilisticexpialidocious"
        for n in (1, 2, 5, 12, 21):
            for lines in (1, 2, 3):
                out = wrap(s, n, lines)
                self.assertLessEqual(len(out), lines, (n, lines))
                self.assertTrue(all(0 < len(line) <= n for line in out), (n, lines, out))


class IconFileTests(unittest.TestCase):
    def test_each_icon_loads_with_its_stated_size(self):
        for name, (w, h) in ICON_SIZES.items():
            with self.subTest(icon=name):
                rows = load_icon(os.path.join(ART_DIR, name + ".txt"))
                self.assertEqual(len(rows), h)
                self.assertEqual({len(r) for r in rows}, {w})
                self.assertTrue(all(set(r) <= {"#", "."} for r in rows))
                self.assertTrue(any("#" in r for r in rows))

    def test_the_files_state_their_size_on_the_first_line(self):
        for name, (w, h) in ICON_SIZES.items():
            with open(os.path.join(ART_DIR, name + ".txt"), encoding="utf-8") as f:
                self.assertEqual(f.readline().strip(), f"size {w}x{h}")

    def test_busy_is_filled_and_idle_is_its_outline(self):
        busy = load_icon(os.path.join(ART_DIR, "busy.txt"))
        idle = load_icon(os.path.join(ART_DIR, "idle.txt"))
        lit_count = lambda rows: sum(r.count("#") for r in rows)
        self.assertGreater(lit_count(busy), lit_count(idle))

    def test_warning_has_an_exclamation_mark_in_a_triangle(self):
        rows = load_icon(os.path.join(ART_DIR, "warning.txt"))
        self.assertEqual(rows[0].count("#"), 2)         # the apex
        self.assertEqual(rows[-1].count("#"), 14)       # the base
        self.assertEqual(rows[5], "....#..##..#....")   # the bar of the ! between the sides


class LoadIconTests(unittest.TestCase):
    def load(self, content):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "x.txt")
            with open(path, "w", encoding="utf-8") as f:
                f.write(content)
            return load_icon(path)

    def test_reads_rows_after_the_size_line(self):
        self.assertEqual(self.load("size 3x2\n#.#\n.#.\n"), ["#.#", ".#."])

    def test_a_missing_final_newline_and_trailing_blank_lines_are_fine(self):
        self.assertEqual(self.load("size 3x2\n#.#\n.#."), ["#.#", ".#."])
        self.assertEqual(self.load("size 3x2\n#.#\n.#.\n\n\n"), ["#.#", ".#."])

    def test_a_bad_size_line_is_a_value_error(self):
        for bad in ("", "\n", "3x2\n#.#\n.#.\n", "size 3\n#.#\n", "size axb\n", "size 3x2x1\n", "size 0x2\n", "size 3x0\n",
                    "size -3x2\n", "size 3 x 2\n#.#\n.#.\n"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    self.load(bad)

    def test_rows_that_do_not_match_the_size_are_a_value_error(self):
        for bad in ("size 3x2\n#.#\n", "size 3x2\n#.#\n.#\n", "size 3x2\n#.#\n.#..\n", "size 3x2\n#.#\n.#.\n#.#\n",
                    "size 3x2\n#.#\n.x.\n"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    self.load(bad)

    def test_the_error_names_the_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "broken.txt")
            with open(path, "w", encoding="utf-8") as f:
                f.write("size nope\n")
            with self.assertRaisesRegex(ValueError, "broken.txt"):
                load_icon(path)


class IconDrawTests(unittest.TestCase):
    ROWS = ["#.#", ".#.", "##."]

    def test_lights_the_hash_pixels_at_the_offset(self):
        f = Frame(128, 64)
        icon(f, 10, 20, self.ROWS)
        self.assertEqual(lit(f), {(10, 20), (12, 20), (11, 21), (10, 22), (11, 22)})

    def test_dark_pixels_leave_what_is_underneath(self):
        f = Frame(128, 64)
        f.px(11, 20)
        icon(f, 10, 20, self.ROWS)
        self.assertTrue(f.get(11, 20))

    def test_clips_at_the_frame_edge(self):
        f = Frame(128, 64)
        icon(f, 126, 62, self.ROWS)
        self.assertEqual(lit(f), {(126, 62), (127, 63)})
        g = Frame(128, 64)
        icon(g, -1, -1, self.ROWS)
        self.assertEqual(lit(g), {(0, 0), (0, 1)})
        icon(g, 1000, 1000, self.ROWS)

    def test_a_real_icon_draws_every_lit_pixel(self):
        rows = load_icon(os.path.join(ART_DIR, "busy.txt"))
        f = Frame(128, 64)
        icon(f, 2, 3, rows)
        self.assertEqual(len(lit(f)), sum(r.count("#") for r in rows))
        self.assertEqual(lit(f), {(2 + c, 3 + r) for r, row in enumerate(rows) for c, p in enumerate(row) if p == "#"})


if __name__ == "__main__":
    unittest.main()
