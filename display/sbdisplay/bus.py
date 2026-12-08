"""The I2C bus, the TCA9548A mux in front of the panels, and the panels.

Hardware (verified on tenant-seeder-1; the Switchboard hub wires it the same):
a TCA9548A mux at 0x70 on /dev/i2c-1, RESET on GPIO17 (held high by
`gpio=17=op,dh` in config.txt), three SSD1306 panels at 0x3C, one per mux
channel: strip ch0 (128x32, mounted vertically), Square A ch4 and Square B ch7
(128x64). The bus runs at 400 kHz. No third-party packages: i2c-dev through
os/fcntl, as in tenant-seeder/oled/oled.py, whose init sequences and
orientation this copies.

Bus talks to the hardware, FakeBus records instead so tests run anywhere.
A Panel selects its own mux channel before every write, because all panels
share the one bus and nothing may rely on whichever panel wrote last.
"""
from __future__ import annotations

import errno
import fcntl
import logging
import os
import subprocess
import time

from .fb import Frame, PortraitFrame

log = logging.getLogger(__name__)

I2C_SLAVE = 0x0703      # ioctl: set the address the next read/write goes to
MUX_ADDR = 0x70
OLED_ADDR = 0x3C
CHUNK = 1024            # payload bytes per data write (each write adds the 0x40 prefix)
RESET_GPIO = "17"
RESET_TIMEOUT = 2       # seconds pinctrl gets to answer

PANELS = {"strip": 0, "a": 4, "b": 7}


def _check_channel(ch):
    if ch is not None and not 0 <= ch <= 7:
        raise ValueError("the mux has channels 0-7, not %r" % (ch,))


class Bus:
    """The real bus: /dev/i2c-1, the mux and the mux reset line."""

    def __init__(self, path: str = "/dev/i2c-1"):
        self.fd = os.open(path, os.O_RDWR)

    def _addr(self, addr: int) -> None:
        fcntl.ioctl(self.fd, I2C_SLAVE, addr)

    def _write(self, buf: bytes) -> None:
        if os.write(self.fd, buf) != len(buf):
            raise OSError(errno.EIO, "short write on the i2c bus")

    def select(self, ch: int | None) -> None:
        """Connect mux channel ch (0-7) to the main bus, or none at all."""
        _check_channel(ch)
        self._addr(MUX_ADDR)
        self._write(bytes([0 if ch is None else 1 << ch]))

    def command(self, *b: int) -> None:
        """Send command bytes to the selected panel as one write: 0x00 (command stream), then every byte."""
        if not b:
            return
        payload = bytes([0x00, *b])   # refuses a byte outside 0-255 before anything is sent
        self._addr(OLED_ADDR)
        self._write(payload)

    def data(self, payload: bytes) -> None:
        """Send display data to the selected panel in writes of up to CHUNK bytes, each prefixed 0x40."""
        view = memoryview(payload)
        if not len(view):
            return
        self._addr(OLED_ADDR)
        for i in range(0, len(view), CHUNK):
            self._write(b"\x40" + bytes(view[i:i + CHUNK]))

    def reset_mux(self) -> int:
        """Pulse the mux RESET (GPIO17) low: disconnects every channel and frees a bus a faulty panel jammed.

        Returns 0 when pinctrl did both steps, else its first non-zero exit status (-1: it could not be run at
        all, or did not finish in RESET_TIMEOUT seconds) for the caller to log. The high step is always tried:
        a line left low holds the mux in reset.
        """
        status = 0
        for level in ("dl", "dh"):
            try:
                code = subprocess.run(["pinctrl", "set", RESET_GPIO, "op", level], check=False,
                                      timeout=RESET_TIMEOUT).returncode
            except (OSError, subprocess.SubprocessError) as e:  # no pinctrl, or it hung: never take the caller down
                log.warning("mux reset failed: %s", e)
                code = -1
            status = status or code
            time.sleep(0.01)
        return status

    def mux_present(self) -> bool:
        """True if the mux at 0x70 answers (it returns its control register)."""
        try:
            self._addr(MUX_ADDR)
            os.read(self.fd, 1)
            return True
        except OSError:
            return False

    def close(self) -> None:
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None


class FakeBus:
    """A bus for tests. `log` records ("select", ch) / ("cmd", bytes) / ("data", bytes), in order.

    One command() call is one "cmd" record holding all of its bytes, as it is one write on the real bus.

    `mux` is what mux_present() returns. `raise_on` is a set of channels (kept by
    reference, so a test can change it while running): a command or data write
    while one of them is selected raises OSError(121, "Remote I/O error") and is
    not recorded. Selecting such a channel works, as on the real mux.
    reset_mux() counts in `resets`, disconnects every channel (`selected` is None) and returns 0, as a good reset does.
    """

    def __init__(self, mux: bool = True, raise_on: set | None = None):
        self.mux = mux
        self.raise_on = raise_on if raise_on is not None else set()
        self.log: list[tuple] = []
        self.selected: int | None = None
        self.resets = 0

    def _fail_if_jammed(self) -> None:
        if self.selected in self.raise_on:
            raise OSError(121, "Remote I/O error")

    def select(self, ch: int | None) -> None:
        _check_channel(ch)
        self.selected = ch
        self.log.append(("select", ch))

    def command(self, *b: int) -> None:
        if not b:
            return
        self._fail_if_jammed()
        self.log.append(("cmd", bytes(b)))

    def data(self, payload: bytes) -> None:
        self._fail_if_jammed()
        self.log.append(("data", bytes(payload)))

    def reset_mux(self) -> int:
        self.resets += 1
        self.selected = None
        return 0

    def mux_present(self) -> bool:
        return self.mux

    def close(self) -> None:
        pass


def _init_strip(contrast: int, precharge: int) -> tuple:
    # ssd1306_32 in oled.py: 128x32, 0xA1/0xC8, charge pump on, VCOMH 0x40
    return (0xAE, 0xD5, 0x80, 0xA8, 0x1F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8,
            0xDA, 0x02, 0x81, contrast, 0xD9, precharge, 0xDB, 0x40, 0xA4, 0xA6, 0xAF)


def _init_square(contrast: int, precharge: int) -> tuple:
    # ssd1306_64(flip=False) in oled.py: 128x64, 0xA1/0xC8, charge pump on (the "SH1106" squares
    # are SSD1306). VCOMH 0x40 as on the strip; contrast and precharge are tuned per panel for equal brightness.
    return (0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0x20, 0x00, 0xA1, 0xC8,
            0xDA, 0x12, 0x81, contrast, 0xD9, precharge, 0xDB, 0x40, 0xA4, 0xA6, 0xAF)


class Panel:
    """One SSD1306 on one mux channel, with the frame to draw into.

    Draw into `frame`, then `flush()` writes only the columns that changed, page by page.
    `up` is True after a successful init(). I/O errors (OSError) are the
    caller's to handle: the panel re-raises them and does not change `up` for them.
    """

    def __init__(self, bus, name: str, contrast: int = 0x8F, precharge: int = 0xF1):
        if name not in PANELS:
            raise ValueError("no panel called %r (have %s)" % (name, ", ".join(PANELS)))
        self.bus = bus
        self.name = name
        self.channel = PANELS[name]
        self.frame = PortraitFrame() if name == "strip" else Frame(128, 64)
        self.up = False
        self.contrast = contrast
        self.precharge = precharge
        self._sent_contrast: int | None = None   # what the controller was last told, None = nothing yet

    def init(self) -> None:
        """Select the panel, send its init sequence (ends with display on) and mark the whole frame dirty."""
        self.up = False
        self._sent_contrast = None
        build = _init_strip if self.name == "strip" else _init_square
        self.bus.select(self.channel)
        self.bus.command(*build(self.contrast, self.precharge))
        self._sent_contrast = self.contrast
        self.frame.mark_all_dirty()
        self.up = True

    def flush(self) -> None:
        """Write the changed span of each changed page: set column c0..c1 and page p..p, then those bytes.

        Spans are in stored coordinates (the strip's are landscape). The frame is marked clean only once
        every span went out. If a write fails part way the panel may already hold some of this flush, which
        the frame's last-clean copy no longer describes, so the whole frame is marked dirty and the retry
        sends every page in full.
        """
        f = self.frame
        spans = f.dirty_spans()
        if not spans:
            return
        self.bus.select(self.channel)
        try:
            for p, c0, c1 in spans:
                self.bus.command(0x21, c0, c1, 0x22, p, p)
                self.bus.data(f.buf[p * f.stride + c0:p * f.stride + c1 + 1])
        except OSError:
            f.mark_all_dirty()
            raise
        f.mark_clean()

    def set_contrast(self, v: int) -> None:
        """Set the drive level (0-255); nothing is sent if the controller already has it."""
        if not 0 <= v <= 255:
            raise ValueError("contrast is 0-255, not %r" % (v,))
        if v == self._sent_contrast:
            self.contrast = v
            return
        self.bus.select(self.channel)
        self.bus.command(0x81, v)
        self._sent_contrast = self.contrast = v

    def power(self, on: bool) -> None:
        """Display on (0xAF) or off (0xAE). The RAM keeps its contents."""
        self.bus.select(self.channel)
        self.bus.command(0xAF if on else 0xAE)

