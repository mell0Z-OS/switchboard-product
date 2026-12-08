"""Framebuffers laid out like SSD1306 RAM.

A Frame is a 1-bit bitmap stored page by page: byte `(y // 8) * stride + x`,
bit `y % 8` (LSB on top). That is the order the controller takes, so a page
goes to the panel as one slice of `buf`. A frame keeps a copy of `buf` as of
the last `mark_clean()` (what the panel holds), and `dirty_spans()` compares
against it, so a flush writes only the columns that differ.

PortraitFrame is for the strip, which is mounted vertically: the logical frame
is 32 wide x 128 tall, stored as the panel's 128 x 32. The mapping is
tenant-seeder/oled/oled.py's: X = 127 - y, Y = x.
"""
from __future__ import annotations


class Frame:
    def __init__(self, w: int, h: int):
        if w <= 0 or h <= 0 or h % 8:
            raise ValueError("frame needs a positive width and a height of whole 8-row pages")
        self.w, self.h = w, h                # logical size (PortraitFrame turns these round)
        self.stride = w                      # bytes per page in buf
        self.pages = h // 8
        self.buf = bytearray(self.stride * self.pages)
        self._clean = bytearray(len(self.buf))  # buf as of the last mark_clean()
        self._forced: set[int] = set()          # pages to send in full whatever they hold

    def _locate(self, x: int, y: int):
        """Stored (X, Y) for a logical pixel, or None when it is out of range."""
        if 0 <= x < self.w and 0 <= y < self.h:
            return x, y
        return None

    def px(self, x: int, y: int, on: bool = True) -> None:
        at = self._locate(x, y)
        if at is None:
            return
        X, Y = at
        page = Y >> 3
        i = page * self.stride + X
        old = self.buf[i]
        new = old | (1 << (Y & 7)) if on else old & ~(1 << (Y & 7))
        if new != old:
            self.buf[i] = new

    def get(self, x: int, y: int) -> bool:
        at = self._locate(x, y)
        if at is None:
            return False
        X, Y = at
        return bool(self.buf[(Y >> 3) * self.stride + X] >> (Y & 7) & 1)

    def clear(self) -> None:
        self.buf[:] = bytes(len(self.buf))

    def dirty_spans(self) -> list[tuple[int, int, int]]:
        """(page, first_col, last_col) for each page that differs from the last mark_clean(), in page order.

        Columns are stored columns, so a PortraitFrame reports the strip's landscape ones. A page changed
        end to end is (page, 0, stride - 1). A page forced by mark_all_dirty() is always that full span.
        """
        spans = []
        for page in range(self.pages):
            if page in self._forced:
                spans.append((page, 0, self.stride - 1))
                continue
            start = page * self.stride
            now, then = self.buf[start:start + self.stride], self._clean[start:start + self.stride]
            if now == then:
                continue
            first, last = 0, self.stride - 1
            while now[first] == then[first]:
                first += 1
            while now[last] == then[last]:
                last -= 1
            spans.append((page, first, last))
        return spans

    def dirty_pages(self) -> list[int]:
        """The pages that differ from the last mark_clean() (the pages of dirty_spans())."""
        return [page for page, _, _ in self.dirty_spans()]

    def mark_clean(self) -> None:
        """The panel now holds what buf holds: nothing is dirty."""
        self._clean[:] = self.buf
        self._forced.clear()

    def mark_all_dirty(self) -> None:
        """The panel's contents are unknown (after init): every page is sent in full next time."""
        self._forced.update(range(self.pages))

    def copy_from(self, other: "Frame") -> None:
        """Take other's pixels. Dirty stays judged against the last mark_clean(), so only real changes count."""
        if (other.w, other.h, other.stride) != (self.w, self.h, self.stride):
            raise ValueError("copy_from needs a frame of the same size")
        self.buf[:] = other.buf


class PortraitFrame(Frame):
    """Logical 32 x 128, stored as 128 x 32 for the strip mounted vertically."""

    def __init__(self):
        super().__init__(128, 32)
        self.w, self.h = 32, 128

    def _locate(self, x: int, y: int):
        if 0 <= x < 32 and 0 <= y < 128:
            return 127 - y, x
        return None
