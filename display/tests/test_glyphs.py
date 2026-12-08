import os
import subprocess
import sys
import tempfile
import unittest

from sbdisplay.glyphs import ART, TEXT, Font

DISPLAY_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ASCII = "".join(chr(c) for c in range(0x20, 0x7F))
SHADES = "░▒▓"
BLOCKS = "█▀▄▌▐"
BOX = "─│┌┐└┘├┤┬┴┼"
EXTRAS = "▲●♥·…"
LISTED = ASCII + SHADES + BLOCKS + BOX + EXTRAS

# These fill their cell edge to edge so they tile. `_` does too: it is the
# underline, so a run of them is one line.
FULL_CELL = set(SHADES + BLOCKS + BOX + "_")
# These use the bottom row (the other glyphs leave it blank for spacing).
USE_BOTTOM_ROW = FULL_CELL | set("gjpqy|")

FONTS = (("TEXT", TEXT, 6, 8), ("ART", ART, 4, 6))


def on(glyph):
    return {(x, y) for y, row in enumerate(glyph) for x, c in enumerate(row) if c == "#"}


def tile(font, ch, nx, ny):
    return [row * nx for _ in range(ny) for row in font.glyph(ch)]


class SheetCoverageTests(unittest.TestCase):
    def test_cell_sizes(self):
        self.assertEqual((TEXT.w, TEXT.h), (6, 8))
        self.assertEqual((ART.w, ART.h), (4, 6))

    def test_every_listed_character_is_in_both_sheets(self):
        for name, font, w, h in FONTS:
            for ch in LISTED:
                with self.subTest(font=name, ch=ch):
                    self.assertIn(ch, font)

    def test_every_glyph_is_h_rows_of_w_pixels(self):
        for name, font, w, h in FONTS:
            for ch in font.chars:
                with self.subTest(font=name, ch=ch):
                    g = font.glyph(ch)
                    self.assertEqual(len(g), h)
                    for row in g:
                        self.assertEqual(len(row), w)
                        self.assertLessEqual(set(row), {"#", "."})

    def test_unknown_characters_draw_as_the_question_mark(self):
        for name, font, w, h in FONTS:
            for ch in ("é", "🤖", "漢", "\t", "\n", "", "ab", "é"):
                with self.subTest(font=name, ch=ch):
                    self.assertEqual(font.glyph(ch), font.glyph("?"))
            self.assertNotEqual(font.glyph("?"), font.glyph(" "))

    def test_glyph_returns_a_copy(self):
        g = TEXT.glyph("A")
        g[0] = "######"
        g.append("x")
        self.assertNotEqual(TEXT.glyph("A")[0], "######")
        self.assertEqual(len(TEXT.glyph("A")), 8)

    def test_space_is_blank_and_every_other_ascii_glyph_has_ink(self):
        for name, font, w, h in FONTS:
            self.assertEqual(on(font.glyph(" ")), set())
            for ch in ASCII[1:]:
                with self.subTest(font=name, ch=ch):
                    self.assertTrue(on(font.glyph(ch)))

    def test_no_two_ascii_glyphs_are_the_same(self):
        for name, font, w, h in FONTS:
            seen = {}
            for ch in ASCII:
                key = tuple(font.glyph(ch))
                self.assertNotIn(key, seen, f"{name}: {ch!r} is drawn the same as {seen.get(key)!r}")
                seen[key] = ch

    def test_lowercase_is_real_lowercase(self):
        for name, font, w, h in FONTS:
            for ch in "abcdefghijklmnopqrstuvwxyz":
                with self.subTest(font=name, ch=ch):
                    self.assertNotEqual(font.glyph(ch), font.glyph(ch.upper()))


class SpacingTests(unittest.TestCase):
    def test_letters_keep_the_last_column_blank(self):
        for name, font, w, h in FONTS:
            for ch in font.chars:
                if ch in FULL_CELL:
                    continue
                with self.subTest(font=name, ch=ch):
                    self.assertNotIn(w - 1, {x for x, y in on(font.glyph(ch))})

    def test_only_descenders_and_full_cells_use_the_last_row(self):
        for name, font, w, h in FONTS:
            for ch in font.chars:
                if ch in USE_BOTTOM_ROW:
                    continue
                with self.subTest(font=name, ch=ch):
                    self.assertNotIn(h - 1, {y for x, y in on(font.glyph(ch))})

    def test_descenders_really_descend(self):
        for name, font, w, h in FONTS:
            for ch in "gjpqy":
                with self.subTest(font=name, ch=ch):
                    self.assertIn(h - 1, {y for x, y in on(font.glyph(ch))})

    def test_underscore_is_one_unbroken_line_on_the_bottom_row(self):
        for name, font, w, h in FONTS:
            self.assertEqual(font.glyph("_"), ["." * w] * (h - 1) + ["#" * w])


class ShadeTests(unittest.TestCase):
    def test_densities(self):
        for name, font, w, h in FONTS:
            for ch, num in (("░", 1), ("▒", 2), ("▓", 3), ("█", 4)):
                with self.subTest(font=name, ch=ch):
                    self.assertEqual(len(on(font.glyph(ch))) * 4, w * h * num)

    def test_checkerboard_continues_across_the_cell_boundary(self):
        for name, font, w, h in FONTS:
            t = tile(font, "▒", 2, 2)
            for y, row in enumerate(t):
                self.assertNotIn("##", row, f"{name}: row {y} has adjacent on-pixels")
            for y in range(len(t) - 1):
                for x in range(len(t[0])):
                    self.assertFalse(t[y][x] == "#" and t[y + 1][x] == "#", f"{name}: vertical pair at {x},{y}")

    def test_shades_repeat_every_two_pixels_when_tiled(self):
        for name, font, w, h in FONTS:
            for ch in SHADES:
                with self.subTest(font=name, ch=ch):
                    t = tile(font, ch, 3, 3)
                    for y in range(len(t) - 2):
                        for x in range(len(t[0]) - 2):
                            self.assertEqual(t[y][x], t[y][x + 2])
                            self.assertEqual(t[y][x], t[y + 2][x])

    def test_the_ramp_only_adds_pixels(self):
        for name, font, w, h in FONTS:
            ramp = [on(font.glyph(ch)) for ch in "░▒▓█"]
            for lighter, darker in zip(ramp, ramp[1:]):
                self.assertLess(lighter, darker)

    def test_dark_shade_has_no_adjacent_off_pixels(self):
        for name, font, w, h in FONTS:
            t = tile(font, "▓", 2, 2)
            for row in t:
                self.assertNotIn("..", row)
            for y in range(len(t) - 1):
                for x in range(len(t[0])):
                    self.assertFalse(t[y][x] == "." and t[y + 1][x] == ".")


class BlockTests(unittest.TestCase):
    def test_blocks(self):
        for name, font, w, h in FONTS:
            cells = {(x, y) for x in range(w) for y in range(h)}
            top = {(x, y) for x, y in cells if y < h // 2}
            left = {(x, y) for x, y in cells if x < w // 2}
            with self.subTest(font=name):
                self.assertEqual(on(font.glyph("█")), cells)
                self.assertEqual(on(font.glyph("▀")), top)
                self.assertEqual(on(font.glyph("▄")), cells - top)
                self.assertEqual(on(font.glyph("▌")), left)
                self.assertEqual(on(font.glyph("▐")), cells - left)

    def test_text_blocks_split_the_cell_in_half(self):
        self.assertEqual(TEXT.glyph("▀"), ["######"] * 4 + ["......"] * 4)
        self.assertEqual(TEXT.glyph("▌"), ["###..."] * 8)
        self.assertEqual(TEXT.glyph("▐"), ["...###"] * 8)


class BoxTests(unittest.TestCase):
    RIGHT, LEFT = "─┌└├┬┴┼", "─┐┘┤┬┴┼"
    DOWN, UP = "│┌┐├┤┬┼", "│└┘├┤┴┼"

    def test_boxes_are_one_pixel_lines_through_the_cell(self):
        for name, font, w, h in FONTS:
            with self.subTest(font=name):
                hl = font.glyph("─")
                rows = [y for y, row in enumerate(hl) if "#" in row]
                self.assertEqual(len(rows), 1)
                hr = rows[0]
                self.assertEqual(hl[hr], "#" * w)
                vl = font.glyph("│")
                cols = {x for x, y in on(vl)}
                self.assertEqual(len(cols), 1)
                vc = cols.pop()
                self.assertEqual(len(on(vl)), h)
                # the junction sits inside the letter area, not on the spacing row or column
                self.assertLess(hr, h - 1)
                self.assertLess(vc, w - 1)
                for ch in BOX:
                    expect = set()
                    if ch in self.RIGHT:
                        expect |= {(x, hr) for x in range(vc, w)}
                    if ch in self.LEFT:
                        expect |= {(x, hr) for x in range(0, vc + 1)}
                    if ch in self.DOWN:
                        expect |= {(vc, y) for y in range(hr, h)}
                    if ch in self.UP:
                        expect |= {(vc, y) for y in range(0, hr + 1)}
                    self.assertEqual(on(font.glyph(ch)), expect, f"{name}: {ch}")

    def test_neighbours_join_edge_to_edge(self):
        for name, font, w, h in FONTS:
            line_h, line_v = font.glyph("─"), font.glyph("│")
            right_edge = lambda g: [row[-1] for row in g]
            left_edge = lambda g: [row[0] for row in g]
            for ch in BOX:
                g = font.glyph(ch)
                with self.subTest(font=name, ch=ch):
                    self.assertEqual(right_edge(g), right_edge(line_h) if ch in self.RIGHT else ["."] * h)
                    self.assertEqual(left_edge(g), left_edge(line_h) if ch in self.LEFT else ["."] * h)
                    self.assertEqual(g[-1], line_v[-1] if ch in self.DOWN else "." * w)
                    self.assertEqual(g[0], line_v[0] if ch in self.UP else "." * w)

    def test_a_box_drawn_from_the_glyphs_is_closed(self):
        for name, font, w, h in FONTS:
            rows = ["┌─┐", "│ │", "├─┤", "└─┘"]
            pixels = [[""] * h for _ in rows]
            for r, line in enumerate(rows):
                for ch in line:
                    for y, gr in enumerate(font.glyph(ch)):
                        pixels[r][y] += gr
            # flood fill the outside; the inside of the first cell row-pair must not be reached
            canvas = [row for block in pixels for row in block]
            H, W = len(canvas), len(canvas[0])
            seen, stack = set(), [(0, 0)]
            while stack:
                x, y = stack.pop()
                if (x, y) in seen or not (0 <= x < W and 0 <= y < H) or canvas[y][x] == "#":
                    continue
                seen.add((x, y))
                stack += [(x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)]
            inner = (w + w // 2, h + h // 2)  # middle of the " " in the second row
            self.assertNotIn(inner, seen, f"{name}: the box leaks")


class SymbolTests(unittest.TestCase):
    def test_symbols_are_inside_the_letter_area(self):
        for name, font, w, h in FONTS:
            for ch in EXTRAS:
                with self.subTest(font=name, ch=ch):
                    self.assertTrue(on(font.glyph(ch)))


class LoaderTests(unittest.TestCase):
    def sheet(self, body, size="size 3x2", newline=None):
        """Write a sheet to a temp file and return its path. size=None writes no size line."""
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        path = os.path.join(d.name, "t.txt")
        with open(path, "w", encoding="utf-8", newline=newline) as f:
            f.write((size + "\n" if size else "") + body)
        return path

    QMARK = "== ?\n##.\n.#.\n"

    def test_headers_blanks_and_comments(self):
        path = self.sheet(
            "#! a comment\n"
            "\n"
            "== space\n...\n...\n"
            "\n\n"
            "#! another\n"
            "== =\n###\n###\n"
            "== #\n#.#\n.#.\n"
            "== .\n...\n.#.\n"
            + self.QMARK
        )
        f = Font(path)
        self.assertEqual((f.w, f.h), (3, 2))
        self.assertEqual(f.glyph(" "), ["...", "..."])
        self.assertEqual(f.glyph("="), ["###", "###"])
        self.assertEqual(f.glyph("#"), ["#.#", ".#."])
        self.assertEqual(f.glyph("."), ["...", ".#."])
        self.assertEqual(f.glyph("x"), ["##.", ".#."])
        self.assertIn("=", f)
        self.assertNotIn("x", f)

    def test_comments_may_come_before_the_size_line(self):
        path = self.sheet(self.QMARK, size="#! first\n\nsize 3x2")
        self.assertEqual(Font(path).w, 3)

    def test_crlf_files_load(self):
        path = self.sheet("== ?\r\n##.\r\n.#.\r\n", size="size 3x2\r", newline="")
        self.assertEqual(Font(path).glyph("?"), ["##.", ".#."])

    def test_bad_sheets_are_refused(self):
        bad = {
            "no size line": (self.QMARK, None),
            "bad size": (self.QMARK, "size big"),
            "zero size": (self.QMARK, "size 0x2"),
            "row too short": ("== ?\n##\n.#.\n", "size 3x2"),
            "row too long": ("== ?\n##..\n.#.\n", "size 3x2"),
            "too few rows": ("== ?\n##.\n", "size 3x2"),
            "too few rows then a header": ("== ?\n##.\n== a\n###\n###\n", "size 3x2"),
            "bad pixel": ("== ?\n#x.\n.#.\n", "size 3x2"),
            "no question mark": ("== a\n###\n###\n", "size 3x2"),
            "duplicate": (self.QMARK + "== a\n###\n###\n== a\n###\n###\n", "size 3x2"),
            "long name": (self.QMARK + "== ab\n###\n###\n", "size 3x2"),
            "stray line": (self.QMARK + "hello\n", "size 3x2"),
            "empty name": (self.QMARK + "== \n###\n###\n", "size 3x2"),
        }
        for label, (body, size) in bad.items():
            with self.subTest(label):
                with self.assertRaises(ValueError):
                    Font(self.sheet(body, size))

    def test_a_missing_file_is_an_oserror(self):
        with self.assertRaises(OSError):
            Font("/nonexistent/sheet.txt")

    def test_the_shipped_sheets_load_from_a_different_working_directory(self):
        # The service runs `python3 -I`: no cwd, no PYTHONPATH.
        code = (
            "import sys; sys.path.insert(0, sys.argv[1]);"
            "from sbdisplay.glyphs import TEXT, ART;"
            "print(TEXT.w, TEXT.h, ART.w, ART.h)"
        )
        with tempfile.TemporaryDirectory() as elsewhere:
            out = subprocess.run(
                [sys.executable, "-I", "-c", code, DISPLAY_DIR],
                cwd=elsewhere, capture_output=True, text=True, timeout=30,
            )
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(out.stdout.split(), ["6", "8", "4", "6"])

    def test_the_shipped_sheets_start_with_their_size(self):
        for fname, size in (("text6x8.txt", "size 6x8"), ("art4x6.txt", "size 4x6")):
            with open(os.path.join(DISPLAY_DIR, "font", fname), encoding="utf-8") as f:
                first = next(line for line in f if line.strip() and not line.startswith("#!"))
            self.assertEqual(first.strip(), size)


if __name__ == "__main__":
    unittest.main()
