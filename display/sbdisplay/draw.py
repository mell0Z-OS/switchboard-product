"""Pixel drawing for the screens: words, fitting and wrapping, small icons.

Every word on the panels is set in the 6x8 text font (`glyphs.TEXT`), at 1x or
2x. The 4x6 art font is not used for words. Icons are plain-text bitmaps in
`display/art/`, loaded once and stamped onto a frame.

Drawing never raises for what is off the frame: `Frame.px` ignores pixels
outside it, so text and icons clip at the edges.
"""
from __future__ import annotations

import os
import re

from .glyphs import TEXT

# Resolved from this file, not the working directory: the service runs `python3 -I`.
ART_DIR = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir, "art"))

_SIZE = re.compile(r"size (\d+)x(\d+)")
_ROW_OK = re.compile(r"[#.]*")
ELLIPSIS = "…"


def text(frame, x: int, y: int, s: str, scale: int = 1, font=TEXT) -> int:
    """Draw `s` with its top-left at (x, y), each font pixel `scale` x `scale` lit pixels.

    Only lights pixels (dark glyph pixels leave what is underneath). Characters the font lacks
    draw as `?`. Clips at the frame edge. Returns the width in pixels of what `s` takes,
    `font.w * scale * len(s)`, whether or not it all fits on the frame.
    """
    if scale < 1:
        raise ValueError(f"text scale must be at least 1, got {scale}")
    cell = font.w * scale
    for i, ch in enumerate(s):
        cx = x + i * cell
        if cx >= frame.w or cx + cell <= 0 or y >= frame.h or y + font.h * scale <= 0:
            continue                          # the whole cell is off the frame
        for r, row in enumerate(font.glyph(ch)):
            for c, p in enumerate(row):
                if p != "#":
                    continue
                px, py = cx + c * scale, y + r * scale
                for dy in range(scale):
                    for dx in range(scale):
                        frame.px(px + dx, py + dy)
    return cell * len(s)


def fit(s: str, n: int) -> str:
    """`s` if it is at most `n` characters, else its first `n - 1` and an ellipsis (so exactly `n`)."""
    if n <= 0:
        return ""
    if len(s) <= n:
        return s
    return s[: n - 1] + ELLIPSIS


def wrap(s: str, n: int, lines: int) -> list[str]:
    """Word-wrap `s` to `n` columns and at most `lines` lines.

    Runs of whitespace (newlines too) count as one space. A word longer than `n` is split
    into `n`-character pieces. When the text needs more than `lines` lines, the last line is
    cut so that it and an ellipsis fit in `n` columns. Empty text, or no room, gives `[]`.
    """
    if n <= 0 or lines <= 0:
        return []
    out: list[str] = []
    line = ""
    for word in s.split():
        if len(word) > n:
            if line:
                out.append(line)
            pieces = [word[i : i + n] for i in range(0, len(word), n)]
            out.extend(pieces[:-1])
            line = pieces[-1]                 # short words after it may join this last piece
        elif not line:
            line = word
        elif len(line) + 1 + len(word) <= n:
            line += " " + word
        else:
            out.append(line)
            line = word
    if line:
        out.append(line)
    if len(out) <= lines:
        return out
    last = out[lines - 1]
    if len(last) + len(ELLIPSIS) > n:
        last = last[: n - len(ELLIPSIS)]
    out = out[:lines]
    out[-1] = last.rstrip() + ELLIPSIS
    return out


def load_icon(path: str) -> list[str]:
    """Rows of '#' (lit) and '.' (dark) from an icon file: `size <w>x<h>`, then `h` rows of `w`.

    Blank lines after the last row are ignored. Anything else that is not the stated size, or
    a row with other characters, is a ValueError naming the file.
    """
    with open(path, encoding="utf-8") as f:
        lines = f.read().splitlines()
    m = _SIZE.fullmatch(lines[0].strip()) if lines else None
    if m is None:
        raise ValueError(f"{path}: the first line must be 'size <w>x<h>'")
    w, h = int(m.group(1)), int(m.group(2))
    if w < 1 or h < 1:
        raise ValueError(f"{path}:1: the size must be at least 1x1, got {w}x{h}")
    rows = lines[1:]
    while rows and not rows[-1].strip():
        rows.pop()
    if len(rows) != h:
        raise ValueError(f"{path}: the size says {h} rows, the file has {len(rows)}")
    for k, row in enumerate(rows):
        if len(row) != w or not _ROW_OK.fullmatch(row):
            raise ValueError(f"{path}:{k + 2}: row must be {w} of '#' and '.', got {row!r}")
    return rows


def icon(frame, x: int, y: int, rows: list[str]) -> None:
    """Light the `#` pixels of `rows` with the top-left at (x, y). Dark pixels leave what is underneath."""
    for r, row in enumerate(rows):
        for c, p in enumerate(row):
            if p == "#":
                frame.px(x + c, y + r)
