"""Square B: the agent cards and the rotation that shows them one at a time.

Ported from the approved reference sketch (docs/superpowers/specs/assets/2026-12-08-hub-screens-demo.py:
`draw_card`, `card_frame`, `BDust`), whose constants and motion are the look. Nothing here touches the bus,
the clock or the network: the caller passes in a random source and the hub's endpoint body.

  cards_from  the endpoint body -> the cards to show, in order.
  draw_card   one card on a 128 x 64 Frame: icon, name, divider, title, status line.
  Rotation    materialise from dust, hold, dematerialise into the stream, with the next card building behind.

A card is a dict: kind "busy" | "idle" | "fail" | "info", name, task (the title or reason), status (the status
line) and key (a stable string that names it, so a card can be moved to the front).

Square B sits LEFT of the strip, so everything on B flows right, and a speck that leaves B's right edge
(x >= 128) enters the strip's left side. tick() returns those as Handoffs, in the tick they cross.

Only names, machine names, task titles and plain-words reasons reach a card. cards_from copies fields one by
one and never passes an object through, so the setup link, tokens and codes that the install view may carry
cannot get onto the glass.
"""
from __future__ import annotations

import functools
import math
import os

from .draw import ART_DIR, fit, icon, load_icon, text, wrap
from .fb import Frame
from .flow import Handoff

W, H = 128, 64
FPS = 16


def _timing(fps: int) -> tuple[int, int, int, int]:
    """Ticks to materialise, hold and dematerialise, and the overlap: the next card starts materialising this
    many ticks after the exit began."""
    return 5 * fps, 8 * fps, 5 * fps, 2 * fps


TI, HO, TO, OV = _timing(FPS)

NAME_2X_MAX = 8                    # names up to this long are set at 2x; longer ones at 1x, cut at NAME_1X_MAX
NAME_1X_MAX = 17
TASK_COLS, TASK_LINES = 21, 2
ICON_X, ICON_Y = 2, 3
NAME_X, NAME_Y = 22, 2             # beside the icon; a card with no icon starts at x = 2
DIVIDER_Y = 21
TASK_Y, TASK_STEP = 26, 10
STATUS_X, STATUS_Y = 2, 55
DASH_Y = 58                        # the marching dashes after a busy status
ORBIT = (10, 5, 7, 5)              # centre x, centre y, radius x, radius y of the dot round a busy head
BLINK_TICKS = 6                    # the `!` is on for 6 ticks, then off for 6, as in the approved sketch
# The `!` in display/art/warning.txt: these rows, in these columns, hold nothing but its pixels.
BANG_ROWS, BANG_COLS = (3, 4, 5, 6, 7, 9, 10), range(6, 10)

IDLE_TASK = "waiting for work"
HUB_NAME = "Hub"

_ICON_FILES = {"busy": "busy.txt", "idle": "idle.txt", "fail": "warning.txt"}

PHASE_WORDS = {
    "power": "Waiting for the network",
    "link": "Looking at the network",
    "scan": "Looking for devices",
    "reach": "Reaching Switchboard",
    "ready": "Open the link on your card",
    "enrol": "Create the owner account",
}
# From these phases on the hub is in service: a later blocking issue can step the phase back from `complete`
# to `owner` (hub/src/install-run.js), and that must not hide the agents behind a setup card.
IN_SERVICE_PHASES = ("owner", "complete")

Card = dict


# ---------------------------------------------------------------- the endpoint body -> cards

def agent_key(name: str, machine: str) -> str:
    """The key of an agent's card. The machine is part of it: every floor reports an agent called "Claude Code"."""
    return f"agent:{machine}/{name}"


def _minutes(since: int, now_ms: int) -> int:
    return max(1, (now_ms - since) // 60_000)


def _fail_card(entry: dict, now_ms: int) -> Card:
    agent = entry.get("agent")
    since = entry.get("since")
    who = f"{entry.get('machine')}/{agent}" if agent else entry.get("code", "")
    return {
        "kind": "fail",
        "name": agent or HUB_NAME,
        "task": entry.get("reason", ""),
        "status": "failed" if since is None else f"failed {_minutes(since, now_ms)}m ago",
        "key": f"fail:{entry.get('sub', '')}:{who}",
    }


def _agent_card(agent: dict, now_ms: int) -> Card:
    work = agent.get("assignments", [])
    busy = next((w for w in work if w["status"] == "busy"), None)
    unknown = agent.get("status") == "unknown"       # its snapshot is stale: say so, don't claim it is working
    if busy is not None and not unknown:
        since = busy.get("since")
        kind, task = "busy", busy["title"]
        status = "busy" if since is None else f"busy {_minutes(since, now_ms)}m"
    else:
        kind, task = "idle", work[0]["title"] if work else IDLE_TASK
        status = "unknown" if unknown else "idle"
    return {
        "kind": kind, "name": agent["name"], "task": task, "status": status,
        "key": agent_key(agent["name"], agent["machine"]),
        # The agent's own icon, as the hub worked it out (hub/public/face.js).
        # Absent from an older hub, and then the kind's art stands in.
        "face": agent.get("face"),
    }


def _notice_card(notice: dict, now_ms: int) -> Card:
    sub = notice["sub"]
    if sub == "floor_quiet":
        since = notice.get("since")
        return {
            "kind": "info",
            "name": notice["machine"],
            "task": "floor has not reported",
            "status": "quiet" if since is None else f"quiet {_minutes(since, now_ms)}m",
            "key": f"info:{sub}:{notice['machine']}",
        }
    return {"kind": "info", "name": "Notice", "task": notice.get("text", ""), "status": "notice", "key": f"info:{sub}"}


def cards_from(body: dict, now_ms: int) -> list[Card]:
    """The cards for one endpoint body, in the order Square B shows them.

    Active failures first, then busy agents, then idle ones (offline agents left out; an agent with an active
    failure is not repeated), then a short card for each notice. While setup is open, in a phase before `owner`,
    the agents give way to one card for the install phase. `agent_unknown` notices have no card of their own:
    the agent's card says `unknown`.
    """
    failures = [_fail_card(e, now_ms) for e in body.get("active", [])]
    install = body.get("install", {})
    phase = install.get("phase", "")
    if not install.get("complete", True) and phase not in IN_SERVICE_PHASES:
        words = PHASE_WORDS.get(phase, phase.replace("_", " ").capitalize())
        return failures + [{"kind": "info", "name": "Setup", "task": words, "status": "setting up", "key": f"setup:{phase}"}]

    failed = {(e.get("machine"), e.get("agent")) for e in body.get("active", []) if e.get("agent")}
    agents = [a for a in body.get("agents", []) if a.get("presence") != "offline" and (a["machine"], a["name"]) not in failed]
    cards = [_agent_card(a, now_ms) for a in agents]
    busy = [c for c in cards if c["kind"] == "busy"]
    idle = [c for c in cards if c["kind"] != "busy"]
    notices = [_notice_card(n, now_ms) for n in body.get("notices", []) if n["sub"] != "agent_unknown"]
    return failures + busy + idle + notices


# ---------------------------------------------------------------- drawing a card

class _Shifted:
    """A frame seen through the burn-in shift: what is drawn at (x, y) lands at (x + dx, y + dy)."""

    def __init__(self, frame, shift: tuple[int, int]):
        self._frame = frame
        self.dx, self.dy = shift
        self.w, self.h = frame.w - self.dx, frame.h - self.dy   # so text() clips where the real frame does

    def px(self, x: int, y: int, on: bool = True) -> None:
        self._frame.px(x + self.dx, y + self.dy, on)


@functools.cache
def _icon_rows(kind: str) -> list[str]:
    return load_icon(os.path.join(ART_DIR, _ICON_FILES[kind]))


def _without_bang(rows: list[str]) -> list[str]:
    return ["".join("." if r in BANG_ROWS and c in BANG_COLS else p for c, p in enumerate(row)) for r, row in enumerate(rows)]


def draw_card(frame, card: Card, tick: int, shift: tuple[int, int] = (0, 0)) -> None:
    """Light the card's pixels on `frame` (128 x 64). It is not cleared first.

    Layout: icon (16 px, top left; none on an info card), name at 2x (up to 8 characters) else at 1x cut to 17,
    a dotted divider on row 21, the title on rows 26 and 36 (21 columns, two lines, `…` if it is longer), the
    status line on row 55. Words are always the 6x8 font. On `tick`: a busy head has a dot orbiting it and the
    status line is followed by marching dashes; a failure's `!` blinks. `shift` offsets the whole card.
    """
    f = _Shifted(frame, shift)
    kind, name = card["kind"], card["name"]
    name_x = 2
    if kind in _ICON_FILES:
        # The agent's own face takes the slot, so the same icon stands for it
        # here and on the pages. A failure keeps the warning: it is the one
        # thing on these screens that must never be missed, and the blinking
        # `!` is how it says so. With no face, the kind's art stands in.
        face = card.get("face")
        rows = face if face and kind != "fail" else _icon_rows(kind)
        if kind == "fail" and tick // BLINK_TICKS % 2:
            rows = _without_bang(rows)
        icon(f, ICON_X, ICON_Y, rows)
        name_x = NAME_X
        if kind == "busy":
            cx, cy, rx, ry = ORBIT
            a = tick * 0.35
            f.px(round(cx + rx * math.cos(a)), round(cy + ry * math.sin(a)))
    if len(name) <= NAME_2X_MAX:
        text(f, name_x, NAME_Y, name, 2)
    else:
        text(f, name_x, NAME_Y + 4, fit(name, NAME_1X_MAX))
    for x in range(2, W - 2, 2):
        f.px(x, DIVIDER_Y)
    for i, line in enumerate(wrap(card["task"], TASK_COLS, TASK_LINES)):
        text(f, 2, TASK_Y + TASK_STEP * i, line)
    status = fit(card["status"], TASK_COLS)
    text(f, STATUS_X, STATUS_Y, status)
    if kind == "busy":
        for x in range(STATUS_X + 6 * len(status) + 6, W - 2):
            if (x + tick) % 6 < 3:
                f.px(x, DASH_Y)


def _pixels(card: Card, tick: int, shift: tuple[int, int]) -> list[tuple[int, int]]:
    """Every lit pixel of the card at `tick`, left to right then top to bottom."""
    scratch = Frame(W, H)
    draw_card(scratch, card, tick, shift)
    return [(x, y) for y in range(H) for x in range(W) if scratch.get(x, y)]


# ---------------------------------------------------------------- the two transitions

class Materialise:
    """The card forming from dust: every lit pixel is a speck that starts up to 110 px left of the edge, at any
    height from -6 to 70, and wanders in. Its delay grows with its target x (up to 2.3 s) plus up to 0.4 s of
    random; it eases out over 1.5-2.2 s onto its pixel. All of it is done within 4.9 s."""

    def __init__(self, rng, pixels: list[tuple[int, int]], fps: int):
        self._specks = []
        for tx, ty in pixels:
            self._specks.append((
                tx, ty,
                -rng.uniform(4, 110), rng.uniform(-6, 70),
                tx / W * 2.3 * fps + rng.uniform(0, 0.4 * fps),
                rng.uniform(1.5, 2.2) * fps,
                rng.uniform(0, 6.28),
            ))

    def draw(self, frame, local: int) -> None:
        """Light the specks as they are `local` ticks after the start."""
        for tx, ty, x0, y0, delay, span, ph in self._specks:
            if local < delay:
                continue
            u = min(1.0, (local - delay) / span)
            e = 1 - (1 - u) ** 3
            x = x0 + (tx - x0) * e
            y = y0 + (ty - y0) * e + 7 * math.sin(ph + local * 0.22) * (1 - e) ** 1.5
            frame.px(round(x), round(y))


class _Leaver:
    """One pixel of a card on its way out."""

    __slots__ = ("tx", "ty", "delay", "acc", "dy", "burn", "x", "y", "gone")

    def __init__(self, tx, ty, delay, acc, dy, burn):
        self.tx, self.ty, self.delay, self.acc, self.dy, self.burn = tx, ty, delay, acc, dy, burn
        self.x, self.y, self.gone = tx, ty, False


class Dematerialise:
    """The card blowing away to the right: pixels leave from the left edge first (delay grows with x up to
    1.6 s, plus up to 0.9 s of random), each accelerating right and drifting toward the middle row. About 55%
    burn out on the way, at an x drawn from 30..125, so the strip isn't flooded. The rest cross the edge, and
    each returns a Handoff in the tick it crosses."""

    BURN_CHANCE = 0.55

    def __init__(self, rng, pixels: list[tuple[int, int]], fps: int):
        self._fps = fps
        self._specks = [
            _Leaver(
                tx, ty,
                tx / W * 1.6 * fps + rng.uniform(0, 0.9 * fps),
                rng.uniform(45, 90) / fps / fps,
                rng.uniform(-0.25, 0.25),
                rng.uniform(30, 125) if rng.random() < self.BURN_CHANCE else math.inf,
            )
            for tx, ty in pixels
        ]

    def step(self, local: int) -> list[Handoff]:
        """Move every speck to `local` ticks after the start of the exit; the Handoffs of those that crossed."""
        drift = 2.5 * self._fps
        crossed = []
        for s in self._specks:
            if s.gone or local < s.delay:
                continue
            t = local - s.delay
            x = s.tx + 0.5 * s.acc * t * t
            y = s.ty + s.dy * t + (32 - s.ty) * min(1.0, t / drift) * 0.25
            if x >= s.burn:
                s.gone = True
            elif x >= W:
                s.gone = True
                vy = s.dy + ((32 - s.ty) * 0.25 / drift if t < drift else 0)
                crossed.append(Handoff(y, s.acc * t, vy, False, True, x - W))
            else:
                s.x, s.y = x, y
        return crossed

    def draw(self, frame) -> None:
        for s in self._specks:
            if not s.gone:
                frame.px(round(s.x), round(s.y))


# ---------------------------------------------------------------- the small stream

class StreamSpeck:
    """A speck on B's small stream: runs left to right along rows 46-53 with a slight wave and a faint tail.
    About 1 in 8 strays at any height (and has no tail)."""

    def __init__(self, rng, x: float | None = None):
        self._rng = rng
        self.reset(rng.uniform(0, W) if x is None else x)

    def reset(self, x: float = -2.0) -> None:
        r = self._rng
        self.x = x
        self.y0 = r.uniform(46, 53)
        self.vx = r.uniform(0.9, 2.2)
        self.ph = r.uniform(0, 6.28)
        self.amp = r.uniform(0.5, 2.0)
        self.stray = r.random() < 0.12
        if self.stray:
            self.y0 = r.uniform(1, 62)
        self.y = self.y0 + self.amp * math.sin(self.x * 0.08 + self.ph)

    def step(self) -> Handoff | None:
        """Move a frame. At the right edge it hands off (and starts over at the left)."""
        self.x += self.vx
        arg = self.x * 0.08 + self.ph
        self.y = self.y0 + self.amp * math.sin(arg)
        if self.x >= W:
            gone = Handoff(self.y, self.vx, self.amp * math.cos(arg) * 0.08 * self.vx, False, True, self.x - W)
            self.reset()
            return gone
        return None

    def draw(self, frame, tick: int) -> None:
        """Light the speck, but never on a pixel that is already lit, so it can't cover words."""
        x, y = round(self.x), round(self.y)
        if 0 <= x < W and 0 <= y < H and not frame.get(x, y):
            frame.px(x, y)
            if not self.stray and x > 0 and (tick + x) % 3 == 0:
                frame.px(x - 2, y)


# ---------------------------------------------------------------- the rotation

class _Slot:
    """One card's life: forming, held, blowing away."""

    def __init__(self, card: Card, start: int):
        self.card, self.start = card, start
        self.entry: Materialise | None = None
        self.exit: Dematerialise | None = None


class Rotation:
    """Square B: the cards one at a time, each materialising, held crisp, then dematerialising into the stream.

    Per card: `TI` ticks to materialise, `HO` held, `TO` to dematerialise, and the next card starts
    materialising `OV` ticks after the exit began, so it builds up behind the wave. A small stream of
    specks always flows past along the lower rows. All of it is computed in tick() and drawn by draw().

    `fps` sets the tick rate (the timing is in seconds). `cards` is the list last given to set_cards();
    `stream` the small stream's specks; `shift` the burn-in pixel shift for the cards, set from outside;
    `showing` the key of the card held right now, else None. After the k-th tick(), the state is that of
    tick k (counting from 0).
    """

    def __init__(self, rng, fps: int = FPS):
        self._rng = rng
        self._ti, self._ho, self._to, self._ov = _timing(fps)
        self._fps = fps
        self.cards: list[Card] = []
        self.stream = [StreamSpeck(rng) for _ in range(16)]
        self.shift = (0, 0)
        self.showing: str | None = None
        self._slots: list[_Slot] = []
        self._front: str | None = None
        self._last: str | None = None                # key of the card picked last
        self._successor: str | None = None           # and of the card that followed it in the list
        self._now = -1

    def set_cards(self, cards: list[Card], front: str | None = None) -> None:
        """Replace the list. The card showing finishes its hold and exit as it was; the next is `front` if it is
        in the list (once), else the one after the last in the new order (or, if that card is gone, the one that
        followed it when it was last seen)."""
        self.cards = list(cards)
        self._remember()
        if front is not None:
            self._front = front

    def _remember(self) -> None:
        at = self._index(self._last)
        if at is not None:
            self._successor = self.cards[(at + 1) % len(self.cards)]["key"]

    def _index(self, key: str | None) -> int | None:
        return next((i for i, c in enumerate(self.cards) if c["key"] == key), None) if key is not None else None

    def _pick(self) -> Card:
        at = self._index(self._front)
        self._front = None
        if at is None:
            last = self._index(self._last)
            at = (last + 1 if last is not None else self._index(self._successor) or 0) % len(self.cards)
        card = self.cards[at]
        self._last = card["key"]
        self._remember()
        return card

    def tick(self) -> list[Handoff]:
        """Advance one tick. Returns the specks that left B's right edge in it, as Handoffs for the strip."""
        t = self._now = self._now + 1
        handoffs: list[Handoff] = []
        if self.cards and (not self._slots or t - self._slots[-1].start >= self._ti + self._ho + self._ov):
            slot = _Slot(self._pick(), t)
            slot.entry = Materialise(self._rng, _pixels(slot.card, t + self._ti, self.shift), self._fps)
            self._slots.append(slot)
        for slot in self._slots:
            local = t - slot.start
            if local >= self._ti:
                slot.entry = None
            if local >= self._ti + self._ho:
                if slot.exit is None:
                    slot.exit = Dematerialise(self._rng, _pixels(slot.card, t, self.shift), self._fps)
                handoffs += slot.exit.step(local - self._ti - self._ho)
        self._slots = [s for s in self._slots if t - s.start < self._ti + self._ho + self._to]
        for speck in self.stream:
            gone = speck.step()
            if gone is not None:
                handoffs.append(gone)
        held = next((s for s in self._slots if self._ti <= t - s.start < self._ti + self._ho), None)
        self.showing = held.card["key"] if held else None
        return handoffs

    def draw(self, frame) -> None:
        """Light the pixels of the current tick on `frame` (a 128 x 64 Frame): the cards, then the stream. It is
        not cleared first."""
        t = self._now
        for slot in self._slots:
            local = t - slot.start
            if local < self._ti:
                slot.entry.draw(frame, local)
            elif local < self._ti + self._ho:
                draw_card(frame, slot.card, t, self.shift)
            else:
                slot.exit.draw(frame)
        for speck in self.stream:
            speck.draw(frame, t)
