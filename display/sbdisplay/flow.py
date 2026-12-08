"""The strip's data stream, Square A's animated mark, and the hand-off between them.

Ported from the approved reference sketch (docs/superpowers/specs/assets/2026-12-08-hub-screens-demo.py),
whose constants and motion are the look. Nothing here touches the bus, the clock or the network: the caller
passes in a random source, the level and the arrivals, and draws the result onto frames.

  Level    network density 0..1, from a byte counter sampled every 0.5 s.
  Stream   the strip: dust, two lanes, packets, a shimmering source band, and the specks handed over from
           a square. tick() moves it, draw() lights its pixels on a PortraitFrame (32 x 128, logical).
  Mark     Square A: the Switchboard mark with cords, patched calls and loose dust. tick() moves it and
           returns the specks that left its strip-side edge; draw() lights a 128 x 64 Frame.
  Handoff  one speck crossing from a square into the strip.

Per frame the caller does: handoffs = mark.tick(level); stream.tick(level, handoffs); then draws both. A
hand-off therefore lands on the strip in the tick it left the square.

Physical layout, left to right: Square B, the strip, Square A. The mark computes in its own coordinates, where
everything flows toward increasing x and x = 128 is the edge facing the strip, and is mirrored at draw time.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

SW, SH = 32, 128                  # the strip, portrait (logical)
AW, AH = 128, 64                  # Square A

K = 1.31                          # one square row is 1.31 strip rows (0.23 mm against 0.175 mm pitch)
Y0 = SH / 2 - 32 * K              # the squares are centred vertically on the strip

MAX_MERGES = 200                  # specks handed over from the sides; beyond this the oldest are dropped
FADE_ROWS = 22                    # specks thin out over the top 22 rows
SOURCE_ROWS = 10                  # the shimmering band along the bottom
MIN_DUST, MAX_DUST = 10, 90
MIN_PACKETS, MAX_PACKETS = 1, 14
STUTTER_PERIOD, STUTTER_FROZEN = 32, 4   # a failure freezes the stream for 4 ticks in every 32
TRICKLE = 0.4                     # the hub is not answering: everything moves at 0.4 of its speed


def strip_row(ya: float) -> float:
    """The strip row a square's row `ya` lands on."""
    return Y0 + ya * K


def _clamp01(v: float) -> float:
    return min(1.0, max(0.0, v))


# ---------------------------------------------------------------- network level

def target_level(bytes_per_s: float) -> float:
    """0 at about 1 KB/s, 1 at 10 MB/s, on a log scale."""
    return _clamp01((math.log10(max(bytes_per_s, 1)) - 3) / 4)


class Level:
    """The network density: a smoothed 0..1 from a byte counter.

    `read_bytes()` returns rx + tx bytes so far (monotonic); `clock()` returns seconds. update() reads at most
    every 0.5 s. The first call only records a baseline. Rising, the level moves 0.6 of the way to the target
    per sample; falling, 0.15.
    """

    INTERVAL = 0.5
    RISE, FALL = 0.6, 0.15

    def __init__(self, read_bytes, clock):
        self._read_bytes = read_bytes
        self._clock = clock
        self.level = 0.0
        self._bytes = None
        self._time = 0.0

    def update(self) -> float:
        now = self._clock()
        if self._bytes is None:
            self._bytes, self._time = self._read_bytes(), now
            return self.level
        elapsed = now - self._time
        if elapsed < self.INTERVAL:
            return self.level
        total = self._read_bytes()
        rate = max(0.0, (total - self._bytes) / elapsed)   # a counter that went backwards is a reset, not traffic
        self._bytes, self._time = total, now
        target = target_level(rate)
        self.level += (target - self.level) * (self.RISE if target > self.level else self.FALL)
        return self.level


# ---------------------------------------------------------------- hand-off

@dataclass(frozen=True)
class Handoff:
    """One speck crossing from a square into the strip.

    `ya` is its row on the square (including any pixel shift, so it is the row it was drawn on), `vx` and `vy`
    its speed there in pixels a frame (`vx` toward the strip, `vy` positive down), `big` whether it is a pulse
    (drawn bigger) and not a dust speck, `from_left` whether it enters the strip's left side, and `over` how
    far past the square's edge it got, in square pixels.
    """

    ya: float
    vx: float
    vy: float
    big: bool
    from_left: bool
    over: float


# ---------------------------------------------------------------- the strip

def _spx(frame, x: float, y: float) -> None:
    frame.px(round(x), round(y))


def _fade_ok(y: float, rng) -> bool:
    if y > FADE_ROWS:
        return True
    return rng.random() < max(0.0, y / FADE_ROWS) ** 1.4


class Dust:
    """A single dot drifting up slowly with a slight sway. Slot `i` is in use while the level wants more than `i`."""

    def __init__(self, rng, i: int):
        self.rng, self.i = rng, i
        self.reset(rng.uniform(0, SH))
        self.on = i < MIN_DUST                # the rest wait below the strip until the level calls for them

    def reset(self, y: float) -> None:
        r = self.rng
        self.x, self.y = r.uniform(0, SW - 1), y
        self.vy, self.ph = r.uniform(0.12, 0.45), r.uniform(0, 6.28)
        self.on = True

    def step(self, t: float, n: int, flow: float, dt: float) -> None:
        if not self.on:
            if self.i < n:
                self.reset(SH + self.rng.uniform(1, 30))
            return
        self.y -= self.vy * flow * 1.5 * dt
        self.x += 0.15 * math.sin(t * 0.07 + self.ph) * dt
        if self.y < 0:
            if self.i < n:
                self.reset(SH + 1)
            else:
                self.on = False

    def draw(self, frame) -> None:
        if self.on and _fade_ok(self.y, self.rng):
            _spx(frame, self.x, self.y)


class Packet:
    """A faster bright dot, some 2x2, with a broken trail."""

    TRAIL = 10

    def __init__(self, rng, i: int):
        self.rng, self.i = rng, i
        self.on = False
        self.trail: list[tuple[float, float]] = []
        self.x0 = self.y = self.vy = self.amp = self.ph = 0.0
        self.big = False

    @property
    def x(self) -> float:
        return self.x0 + self.amp * math.sin(self.y * 0.09 + self.ph)

    def reset(self) -> None:
        r = self.rng
        self.x0, self.y = r.uniform(4, SW - 5), SH + r.uniform(2, 40)
        self.vy, self.amp = r.uniform(1.4, 3.2), r.uniform(0, 3.0)
        self.ph, self.big = r.uniform(0, 6.28), r.random() < 0.45
        self.trail, self.on = [], True

    def step(self, n: int, flow: float, dt: float) -> None:
        if not self.on:
            if self.i < n:
                self.reset()
            return
        self.trail.insert(0, (self.x, self.y))
        del self.trail[self.TRAIL:]
        self.y -= self.vy * flow * dt
        if self.y < -14:
            if self.i < n:
                self.reset()
            else:
                self.on = False

    def draw(self, frame) -> None:
        if not self.on:
            return
        x, y = self.x, self.y
        if _fade_ok(y, self.rng):
            _spx(frame, x, y)
            _spx(frame, x + 1, y)
            if self.big:
                _spx(frame, x, y + 1)
                _spx(frame, x + 1, y + 1)
        for i, (tx, ty) in enumerate(self.trail):
            if i % 2 == 1 and self.rng.random() < 1 - i / (self.TRAIL + 1) and _fade_ok(ty, self.rng):
                _spx(frame, tx, ty + 1)


class Lane:
    """A dashed line near an edge that bends gently while dots run up it."""

    def __init__(self, rng, x: float, speed: float, phase: float):
        self.rng, self.cx, self.speed, self.ph = rng, x, speed, phase
        self.off = 0.0

    def step(self, flow: float, dt: float) -> None:
        self.off = (self.off + self.speed * flow * 1.5 * dt) % 7

    def draw(self, frame, t: float) -> None:
        for k in range(-1, SH // 7 + 2):
            y = k * 7 - self.off + 7
            x = self.cx + 2.5 * math.sin(y * 0.045 + t * 0.045 + self.ph)
            if _fade_ok(y, self.rng):
                _spx(frame, x, y)
                _spx(frame, x, y + 1)


class Merge:
    """A speck that left a square's edge, carried on into the strip at the same height and speed."""

    def __init__(self, h: Handoff):
        self.dir = 1 if h.from_left else -1
        self.x = h.over * K if h.from_left else SW - 1 - h.over * K
        self.y = strip_row(h.ya)
        self.vx = abs(h.vx) * K
        self.vy = h.vy * K
        self.big = h.big
        self.trail: list[tuple[float, float]] = []

    def step(self, dt: float) -> None:
        self.trail.insert(0, (self.x, self.y))
        del self.trail[6:]
        self.x += self.vx * self.dir * dt
        self.y += self.vy * dt
        self.vx *= 0.88 ** dt
        self.vy = max(self.vy - 0.16 * dt, -3.0)
        if self.x < 0:
            self.x, self.vx = 0, 0
        if self.x > SW - 1:
            self.x, self.vx = SW - 1, 0

    @property
    def alive(self) -> bool:
        return self.y > -10

    def draw(self, frame, rng) -> None:
        if _fade_ok(self.y, rng):
            _spx(frame, self.x, self.y)
            if self.big:
                _spx(frame, self.x + self.dir, self.y)
                _spx(frame, self.x, self.y + 1)
        for i, (tx, ty) in enumerate(self.trail):
            if i % 2 == 1 and _fade_ok(ty, rng):
                _spx(frame, tx, ty)


class Stream:
    """The strip: always flowing upward, pictures only.

    Nothing enters from the sides except specks handed over from a square (`arrivals`); the rest are born
    below the bottom edge and come in through the source band.
    """

    def __init__(self, rng):
        self._rng = rng
        self.dust = [Dust(rng, i) for i in range(MAX_DUST)]
        self.packets = [Packet(rng, i) for i in range(MAX_PACKETS)]
        self.lanes = [Lane(rng, 7, 0.55, 0.0), Lane(rng, 24, 0.8, 2.1)]
        self.merges: list[Merge] = []        # handed over from the sides; at most MAX_MERGES, oldest dropped
        self.level = 0.0                     # the level the last tick ran at (0 in a trickle)
        self.t = 0.0                         # motion clock for the sway and the lane bend; stops while frozen
        self._ticks = 0

    def tick(self, level: float, arrivals: list[Handoff], stutter: bool = False, trickle: bool = False) -> None:
        """Move everything one frame, then place `arrivals` where they entered (drawn by the next draw()).

        `stutter` freezes all motion for the last 4 ticks of every 32 (arrivals still land). `trickle` ignores
        the level and runs everything at 0.4 of its speed.
        """
        level = 0.0 if trickle else _clamp01(level)
        dt = TRICKLE if trickle else 1.0
        self.level = level
        frozen = stutter and self._ticks % STUTTER_PERIOD >= STUTTER_PERIOD - STUTTER_FROZEN
        self._ticks += 1
        if not frozen:
            flow = 1 + 1.5 * level
            n_dust = int(MIN_DUST + (MAX_DUST - MIN_DUST) * level)
            n_packets = int(MIN_PACKETS + (MAX_PACKETS - MIN_PACKETS) * level)
            self.t += dt
            for d in self.dust:
                d.step(self.t, n_dust, flow, dt)
            for lane in self.lanes:
                lane.step(flow, dt)
            for p in self.packets:
                p.step(n_packets, flow, dt)
            for m in self.merges:
                m.step(dt)
            self.merges = [m for m in self.merges if m.alive]
        # Only the newest MAX_MERGES arrivals can survive, so the rest are not built at all.
        self.merges.extend(Merge(h) for h in arrivals[-MAX_MERGES:])
        del self.merges[:-MAX_MERGES]

    def draw(self, frame) -> None:
        """Light the strip's pixels on `frame` (a PortraitFrame, 32 x 128). It is not cleared first."""
        rng = self._rng
        top = SH - SOURCE_ROWS
        base = 0.04 + 0.2 * self.level
        for y in range(top, SH):                         # the source: a shimmer that thickens toward the bottom
            p = base * ((y - top) / SOURCE_ROWS) ** 2
            for x in range(SW):
                if rng.random() < p:
                    frame.px(x, y)
        for d in self.dust:
            d.draw(frame)
        for lane in self.lanes:
            lane.draw(frame, self.t)
        for p in self.packets:
            p.draw(frame)
        for m in self.merges:
            m.draw(frame, rng)


# ---------------------------------------------------------------- Square A: the mark

S = 1.25                                        # pixels per SVG unit


def _u(u: float) -> float:
    return AW / 2 + (u - 24) * S


def _v(u: float) -> float:
    return AH / 2 + (u - 24) * S


CORD_Y = [_v(16), _v(24), _v(32)]               # one cord per jack, at SVG y = 16, 24, 32
JACKS_IN = [(_u(13.5), _v(13.5 + 8 * i), _u(18.5), _v(18.5 + 8 * i)) for i in range(3)]    # away from the strip
JACKS_OUT = [(_u(29.5), _v(13.5 + 8 * i), _u(34.5), _v(18.5 + 8 * i)) for i in range(3)]   # toward it
BAR = (_u(21), _v(12), _u(27), _v(36))
FRAME_STROKE = 3
# The open frame M18 41 H7 V7 H41 V41 H30, as (x0, y0, x1, y1) segments in SVG units.
FRAME_SEGMENTS = [(7, 41, 18, 41), (7, 7, 7, 41), (7, 7, 41, 7), (41, 7, 41, 41), (30, 41, 41, 41)]
CORD_END_IN, CORD_START_OUT = JACKS_IN[0][0], JACKS_OUT[0][2]
PULSE_SPEED, PULSE_LEN = 4, 6                  # px a frame; the head is the pulse's last pixel
CALL_STEP = 6                                   # frames each seat / notch stage lasts
DUST_MIN, DUST_MAX = 6, 30
DUST_HIDDEN = (39, 89, 7, 57)                   # loose dust is never drawn inside this box (x0, x1, y0, y1; exclusive)
CONVERGE_FROM = 92                              # past here dust pulls onto the outgoing cords' heights


class _Canvas:
    """Draws in the mark's own coordinates (flow toward +x), mirrored if asked, then shifted, onto a frame."""

    def __init__(self, frame, mirror: bool, shift: tuple[int, int]):
        self.frame, self.mirror, self.dx, self.dy = frame, mirror, shift[0], shift[1]

    def px(self, x: float, y: float, on: bool = True) -> None:
        x, y = round(x), round(y)
        if self.mirror:
            x = AW - 1 - x
        self.frame.px(x + self.dx, y + self.dy, on)

    def rect(self, x0: float, y0: float, x1: float, y1: float, on: bool = True) -> None:
        for y in range(round(y0), round(y1)):
            for x in range(round(x0), round(x1)):
                self.px(x, y, on)


def _draw_frame(c: _Canvas) -> None:
    h = FRAME_STROKE / 2
    for x0, y0, x1, y1 in FRAME_SEGMENTS:
        c.rect(min(_u(x0), _u(x1)) - h, min(_v(y0), _v(y1)) - h, max(_u(x0), _u(x1)) + h, max(_v(y0), _v(y1)) + h)
    c.rect(*BAR)


def _draw_jack(c: _Canvas, box, hollow: bool) -> None:
    x0, y0, x1, y1 = box
    c.rect(x0, y0, x1, y1)
    for cx, cy in ((x0, y0), (x1 - 1, y0), (x0, y1 - 1), (x1 - 1, y1 - 1)):    # clipped corners
        c.px(cx, cy, False)
    if hollow:                                                                   # seated: hollow, 2x2 centre dot
        c.rect(x0 + 1, y0 + 1, x1 - 1, y1 - 1, False)
        mx, my = (x0 + x1) / 2 - 1, (y0 + y1) / 2 - 1
        c.rect(mx, my, mx + 2, my + 2)


class Call:
    """One patched call: a pulse in on a cord, its jack seats, a dark notch crosses the bar, the out jack
    seats, and the pulse leaves on that jack's cord toward the strip."""

    ARRIVING, SEAT_IN, NOTCH, SEAT_OUT, LEAVING, DONE = range(6)

    def __init__(self, rng):
        self.jin, self.jout = rng.randrange(3), rng.randrange(3)
        self.x = -8.0
        self.stage, self.t = self.ARRIVING, 0

    def step(self, edge: float):
        """Advance a frame. When the pulse's head crosses `edge` returns its exit (y, vx, vy, big, over), else None."""
        if self.stage == self.ARRIVING:
            self.x += PULSE_SPEED
            if self.x >= CORD_END_IN - PULSE_LEN:
                self.stage, self.t = self.SEAT_IN, 0
        elif self.stage in (self.SEAT_IN, self.NOTCH, self.SEAT_OUT):
            self.t += 1
            if self.t >= CALL_STEP:
                self.stage, self.t = self.stage + 1, 0
                if self.stage == self.LEAVING:
                    self.x = CORD_START_OUT
        elif self.stage == self.LEAVING:
            self.x += PULSE_SPEED
            head = self.x + PULSE_LEN - 1
            if head >= edge:
                self.stage = self.DONE
                return CORD_Y[self.jout], float(PULSE_SPEED), 0.0, True, head - edge
        return None

    def draw(self, c: _Canvas) -> None:
        if self.stage in (self.ARRIVING, self.LEAVING):
            y = CORD_Y[self.jin if self.stage == self.ARRIVING else self.jout]
            for k in range(PULSE_LEN):
                c.px(self.x + k, y)
            for dx in (4, 5):                                    # the 3 px-tall head
                c.px(self.x + dx, y - 1)
                c.px(self.x + dx, y + 1)
        elif self.stage == self.NOTCH:                           # a dark notch slides through the bar
            y0 = (JACKS_IN[self.jin][1] + JACKS_IN[self.jin][3]) / 2
            y1 = (JACKS_OUT[self.jout][1] + JACKS_OUT[self.jout][3]) / 2
            y = y0 + (y1 - y0) * self.t / (CALL_STEP - 1)
            c.rect(BAR[0] + 2, y - 1, BAR[2] - 2, y + 1, False)


class LooseDust:
    """A speck drifting toward the strip, never drawn over the mark's box; it pulls onto an outgoing cord's height."""

    def __init__(self, rng):
        self.rng = rng
        self.reset(rng.uniform(0, AW))

    def reset(self, x: float = -2) -> None:
        r = self.rng
        self.x, self.y = x, r.uniform(1, AH - 2)
        self.vx = r.uniform(0.6, 1.6)
        self.target = r.choice(CORD_Y + [self.y])

    def step(self, edge: float):
        """Advance a frame. When it crosses `edge` returns its exit (y, vx, vy, big, over) and starts over."""
        self.x += self.vx
        dy = 0.0
        if self.x > CONVERGE_FROM:
            dy = (self.target - self.y) * 0.06
            self.y += dy
            self.vx *= 1.03
        if self.x >= edge:
            gone = self.y, self.vx, dy, False, self.x - edge
            self.reset()
            return gone
        return None

    def draw(self, c: _Canvas) -> None:
        x0, x1, y0, y1 = DUST_HIDDEN
        if x0 < self.x < x1 and y0 < self.y < y1:
            return
        c.px(self.x, self.y)


class Mark:
    """Square A: the Switchboard mark, animated, and nothing else.

    Everything is computed with the flow going toward increasing x, so x = 128 is the edge facing the strip, and
    mirrored when drawn (`strip_side` is the side of A that faces the strip; A sits right of the strip, so "left").
    `shift` is the burn-in pixel shift (dx, dy), set from outside; it offsets the whole picture, and the edge
    with it, so a speck is handed off in the tick it leaves the glass and `Handoff.ya` is the row it was drawn on.
    """

    def __init__(self, rng, strip_side: str = "left"):
        if strip_side not in ("left", "right"):
            raise ValueError(f"strip_side must be 'left' or 'right', got {strip_side!r}")
        self._rng = rng
        self.strip_side = strip_side
        self.shift = (0, 0)
        self.calls: list[Call] = []
        self.dust = [LooseDust(rng) for _ in range(DUST_MAX)]
        self.active_dust = DUST_MIN
        self._next_call = 0
        self._ticks = 0

    def _edge(self) -> float:
        """Where the strip-side edge of the glass is in the mark's coordinates, given the shift."""
        dx = self.shift[0]
        return AW + (dx if self.strip_side == "left" else -dx)

    def tick(self, level: float, extra_call: bool = False) -> list[Handoff]:
        """Move one frame and return the specks that left the strip-side edge in it.

        A new call starts every 14-34 frames divided by the flow speed (1 + 1.5 * level); `extra_call` adds one
        more now.
        """
        level = _clamp01(level)
        flow = 1 + 1.5 * level
        edge, dy = self._edge(), self.shift[1]
        from_left = self.strip_side == "right"
        exits = []
        self.active_dust = int(DUST_MIN + (DUST_MAX - DUST_MIN) * level)
        for d in self.dust[: self.active_dust]:
            exits.append(d.step(edge))
        if self._ticks >= self._next_call:
            self.calls.append(Call(self._rng))
            self._next_call = self._ticks + self._rng.randint(int(14 / flow), int(34 / flow))
        if extra_call:
            self.calls.append(Call(self._rng))
        for c in self.calls:
            exits.append(c.step(edge))
        self.calls = [c for c in self.calls if c.stage != Call.DONE]
        self._ticks += 1
        return [Handoff(y + dy, vx, vy, big, from_left, over) for y, vx, vy, big, over in filter(None, exits)]

    def draw(self, frame) -> None:
        """Light the mark's pixels on `frame` (a 128 x 64 Frame). It is not cleared first."""
        c = _Canvas(frame, self.strip_side == "left", self.shift)
        phase = int(max(self._ticks - 1, 0) * 0.5) % 3           # the dots creep toward the strip at 0.5 px a frame
        for y in CORD_Y:
            for x in range(int(CORD_END_IN)):
                if (x - phase) % 3 == 0:
                    c.px(x, y)
            for x in range(int(CORD_START_OUT), AW):
                if (x - phase) % 3 == 0:
                    c.px(x, y)
        for d in self.dust[: self.active_dust]:
            d.draw(c)
        _draw_frame(c)
        seated_in = {k.jin for k in self.calls if k.stage == Call.SEAT_IN}
        seated_out = {k.jout for k in self.calls if k.stage == Call.SEAT_OUT}
        for i in range(3):
            _draw_jack(c, JACKS_IN[i], i in seated_in)
            _draw_jack(c, JACKS_OUT[i], i in seated_out)
        for k in self.calls:
            k.draw(c)
