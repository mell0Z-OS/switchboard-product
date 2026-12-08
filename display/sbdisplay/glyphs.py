"""Bitmap fonts for the screens: the loader.

Everything on the three panels is built from characters, so these two fonts
are the whole art toolkit. They live as plain text in `display/font/`, drawn
with `#` (lit) and `.` (dark), so anyone can edit them in a text editor:

    text6x8.txt   6x8 cells, for words and numbers (and shades for backdrops)
    art4x6.txt    4x6 cells, a denser grid for pictures

A sheet starts with `size <w>x<h>`, then one block per character:

    == A              (`== space` for the space; `== =` is the equals sign)
    .###..
    ...                h rows of w pixels

Blank lines between blocks are ignored, and so are lines starting `#!`.
`?` must be in every sheet; any character a sheet lacks draws as `?`.
"""
from __future__ import annotations

import os
import re

_SIZE = re.compile(r"size (\d+)x(\d+)")
_ROW_OK = re.compile(r"[#.]*")


def _skippable(line: str) -> bool:
    return not line.strip() or line.startswith("#!")


class Font:
    """A fixed-size bitmap font read from a sheet file.

    `w` and `h` are the cell size. `glyph(ch)` gives `h` strings of `w`
    characters (`#` lit, `.` dark). It never raises: a character the sheet
    does not have comes back as the `?` glyph.
    """

    def __init__(self, path: str):
        self.path = path
        self.w = 0
        self.h = 0
        self._glyphs: dict[str, tuple[str, ...]] = {}
        with open(path, encoding="utf-8") as f:
            self._parse(f.read().splitlines())
        if "?" not in self._glyphs:
            raise ValueError(f"{path}: the sheet has no '?' glyph to stand in for unknown characters")
        self._unknown = self._glyphs["?"]

    def _parse(self, lines: list[str]) -> None:
        path, n = self.path, len(lines)
        i = 0
        while i < n and _skippable(lines[i]):
            i += 1
        m = _SIZE.fullmatch(lines[i].strip()) if i < n else None
        if m is None:
            raise ValueError(f"{path}: the first line must be 'size <w>x<h>'")
        self.w, self.h = int(m.group(1)), int(m.group(2))
        if self.w < 1 or self.h < 1:
            raise ValueError(f"{path}:{i + 1}: the cell size must be at least 1x1")
        i += 1
        while i < n:
            line = lines[i]
            if _skippable(line):
                i += 1
                continue
            if not line.startswith("== "):
                raise ValueError(f"{path}:{i + 1}: expected '== <char>', got {line!r}")
            name = line[3:].strip()
            ch = " " if name == "space" else name
            if len(ch) != 1:
                raise ValueError(f"{path}:{i + 1}: a header names one character (or 'space'), got {name!r}")
            if ch in self._glyphs:
                raise ValueError(f"{path}:{i + 1}: {ch!r} is drawn twice")
            rows = lines[i + 1 : i + 1 + self.h]
            if len(rows) < self.h:
                raise ValueError(f"{path}:{i + 1}: {ch!r} needs {self.h} rows, the file ends after {len(rows)}")
            for k, row in enumerate(rows):
                if len(row) != self.w or not _ROW_OK.fullmatch(row):
                    raise ValueError(
                        f"{path}:{i + 2 + k}: {ch!r} row {k} must be {self.w} of '#' and '.', got {row!r}"
                    )
            self._glyphs[ch] = tuple(rows)
            i += 1 + self.h

    def glyph(self, ch: str) -> list[str]:
        """Rows of '#'/'.' for `ch`; the '?' glyph if the font does not have it."""
        return list(self._glyphs.get(ch, self._unknown))

    def __contains__(self, ch: object) -> bool:
        return ch in self._glyphs

    @property
    def chars(self) -> str:
        """Every character the sheet draws, in sheet order."""
        return "".join(self._glyphs)


# Resolved from this file, not the working directory: the service runs `python3 -I`.
_FONT_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "font"))

TEXT = Font(os.path.join(_FONT_DIR, "text6x8.txt"))
ART = Font(os.path.join(_FONT_DIR, "art4x6.txt"))
