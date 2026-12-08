"""Framebuffers laid out like SSD1306 RAM.

A Frame is a 1-bit bitmap stored page by page: byte `(y // 8) * stride + x`,
bit `y % 8` (LSB on top). That is the order the controller takes, so a page
goes to the panel as one slice of `buf`. Frames remember which pages changed
since the last `mark_clean()`, so a flush only writes those.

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
        self._dirty: set[int] = set()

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
            self._dirty.add(page)

    def get(self, x: int, y: int) -> bool:
        at = self._locate(x, y)
        if at is None:
            return False
        X, Y = at
        return bool(self.buf[(Y >> 3) * self.stride + X] >> (Y & 7) & 1)

    def clear(self) -> None:
        for page in range(self.pages):
            start = page * self.stride
            end = start + self.stride
            if any(self.buf[start:end]):
                self.buf[start:end] = bytes(self.stride)
                self._dirty.add(page)

    def dirty_pages(self) -> list[int]:
        return sorted(self._dirty)

    def mark_clean(self) -> None:
        self._dirty.clear()

    def mark_all_dirty(self) -> None:
        self._dirty.update(range(self.pages))

    def copy_from(self, other: "Frame") -> None:
        """Take other's pixels; only pages whose bytes differ become dirty."""
        if (other.w, other.h, other.stride) != (self.w, self.h, self.stride):
            raise ValueError("copy_from needs a frame of the same size")
        for page in range(self.pages):
            start = page * self.stride
            end = start + self.stride
            if self.buf[start:end] != other.buf[start:end]:
                self.buf[start:end] = other.buf[start:end]
                self._dirty.add(page)


class PortraitFrame(Frame):
    """Logical 32 x 128, stored as 128 x 32 for the strip mounted vertically."""

    def __init__(self):
        super().__init__(128, 32)
        self.w, self.h = 32, 128

    def _locate(self, x: int, y: int):
        if 0 <= x < 32 and 0 <= y < 128:
            return 127 - y, x
        return None
