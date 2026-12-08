"""The show: what the three panels do together, one frame at a time.

Show owns the strip's Stream, Square A's Mark and Square B's Rotation, and the parts that tie them to the
hub and the clock:

  boot       warm-up on all three; B plays the welcome cards (the version, on a first boot the self-test phases,
             then the site name and READY); then setup or running.
  setup      B's cards are the install steps in plain words (and any install issue as a failure card).
  running    B rotates the agents; a task starting fronts that agent and gives A an extra call; a failure
             that has just appeared fronts its card (ahead of that); a `cleared` event gives one short OK card.
  hub_down   the hub is not answering: the strip trickles and B says `waiting for hub`. A keeps the mark.

Rest and burn-in: every 15 minutes the strip (minute 0), A (5) and B (10) are each switched off for a minute,
with a CRT switch-off first and a warm-up after. The show keeps running behind a dark panel but draws and sends
nothing to it. Every 4 minutes the mark and the card text shift one pixel round a 2x2 square.

tick() does one frame, in the spec's order: compute A and B, then the strip with this tick's hand-offs, then draw
all three into the panels' frames. Nothing here flushes a panel or reads the network; the only I/O is panel
commands (contrast, display on/off) and the `welcomed` marker file.

Only names, titles, plain-words reasons, the site name and the version reach the glass: cards are built field by
field (cards.cards_from), and the boot cards take only the version, the site name and known phase names.
"""
from __future__ import annotations

import functools
import logging
import os
import time

from .cards import IN_SERVICE_PHASES, Rotation, agent_key, cards_from
from .draw import ART_DIR, fit, icon, load_icon, text
from .flow import Mark, Stream

log = logging.getLogger(__name__)

CRT_TICKS = 8                                  # a warm-up or a switch-off takes this many ticks
SHIFT_SECONDS = 240                            # the burn-in shift moves every 4 minutes
SHIFTS = ((0, 0), (1, 0), (1, 1), (0, 1))
REST_AT = {0: "strip", 5: "a", 10: "b"}        # minute of the 15-minute cycle -> the panel that rests
FAILED_MS = 10 * 60_000                        # a failed order leads the rotation this long
SELF_TEST = ("power", "link", "scan", "reach")  # the install phases the first boot lists
WARN_X, WARN_Y, WARN_TEXT_Y, REASON_COLS = 56, 17, 39, 21   # A's warning view while B rests in a failure
MARKER = "welcomed"


def _card(key: str, name: str, task: str, status: str) -> dict:
    return {"kind": "info", "name": name, "task": task, "status": status, "key": key}


BAD_BODY = "could not read the hub's body, keeping what was known"
BAD_CARDS = "cannot build the cards, keeping the last good ones"
WAITING = _card("info:hub-down", "Hub", "waiting for hub", "retrying")


@functools.cache
def _warning_rows() -> list[str]:
    return load_icon(os.path.join(ART_DIR, "warning.txt"))


def _band(frame, n: int) -> None:
    """Keep lit only the middle band of `frame`, as a CRT does: n = 0 is dark, 1 a bright two-row line, 8 all of it.

    The band opens from the middle rows to the full height in 8 steps (2, 10, 19 ... rows on a 64-row frame).
    """
    if n >= CRT_TICKS:
        return
    h, w = frame.h, frame.w
    rows = 0 if n <= 0 else 2 + (h - 2) * (n - 1) // (CRT_TICKS - 1)
    lo = (h - rows) // 2
    if rows <= h // 2:                      # a narrow band: keep what is in it, wipe the frame, put it back
        inside = [(x, y) for y in range(lo, lo + rows) for x in range(w)]
        keep = inside if n == 1 else [(x, y) for x, y in inside if frame.get(x, y)]
        frame.clear()
        for x, y in keep:
            frame.px(x, y)
    else:                                   # a wide one: wipe the rows outside it
        for y in list(range(lo)) + list(range(lo + rows, h)):
            for x in range(w):
                frame.px(x, y, False)


class Show:
    """The three panels' show. `panels` is {"strip", "a", "b"} -> Panel; `level` a flow.Level; `rng` a
    random.Random; `state_dir` where the `welcomed` marker lives; `wall` the clock in epoch seconds.

    update(body) takes the newest endpoint body (None: the hub is not answering); tick() draws one frame into
    the panels' frames (the caller flushes them). `mode` is "boot", "setup", "running" or "hub_down".
    A panel whose command raises OSError in tick() is marked down (`up = False`) and left alone, and
    `on_fault(name)` is called at once, before any other panel is sent a command: a faulty panel can hold the
    bus, so the caller resets the mux there and schedules the retry of init(). Without one, the names collect in
    `faulted` for the caller to reset, retry and clear.
    """

    def __init__(self, panels: dict, level, rng, state_dir: str, wall=time.time, fps: int = 16, on_fault=None):
        self.panels, self.level, self._wall = panels, level, wall
        self.stream, self.mark, self.rotation = Stream(rng), Mark(rng), Rotation(rng, fps)
        self.faulted: list[str] = []
        self.on_fault = on_fault or self.faulted.append
        self._marker = os.path.join(state_dir, MARKER)
        self._first = not os.path.exists(self._marker)       # a first boot lists the self-test, then writes the marker
        self._nominal = {n: p.contrast for n, p in panels.items()}
        self._crt = {n: ["warm", 0] for n in panels}          # per panel: warm | on | cool | off, and ticks into it
        self._was_up = dict.fromkeys(panels, False)
        self._shift = (0, 0)
        self._heard = False                                   # update() has been called
        self._body: dict | None = None
        self._seq: int | None = None                          # newest event seen; None until the first body
        self._failed: dict = {}                               # recent command_failed, newest per agent
        self._oks: list = []                                  # OK cards waiting to be shown once
        self._seen_ok: set = set()
        self._real: list = []                                 # the last good cards for the running rotation
        self._plan: list | None = None                        # the boot cards, built when the first body arrives
        self._boot_i = 0
        self._booted = False
        self._setup = False
        self._failure = False
        self._extra_call = False
        self._site: str | None = None
        self._version: str | None = None
        self._complained: set = set()

    # ------------------------------------------------------------ state

    @property
    def mode(self) -> str:
        if self._heard and self._body is None:
            return "hub_down"
        if not self._booted:
            return "boot"
        return "setup" if self._setup else "running"

    def resting(self) -> str | None:
        """The panel that is resting this minute: "strip" at minute%15 == 0, "a" at 5, "b" at 10, else None."""
        return REST_AT.get(int(self._wall() // 60) % 15)

    def _complain(self, what: str, error: Exception) -> None:
        """Log `what` once; the caller discards it from `_complained` when the thing works again."""
        if what not in self._complained:
            self._complained.add(what)
            log.warning("%s: %r", what, error)

    # ------------------------------------------------------------ the hub's word

    def update(self, body: dict | None) -> None:
        """The newest endpoint body, or None when the hub is not answering."""
        self._heard = True
        if not isinstance(body, dict):
            self._body, self._failure = None, False
            self._apply()
            return
        self._body = body
        front = None
        try:
            front = self._ingest(body)
            self._complained.discard(BAD_BODY)
        except Exception as e:
            self._complain(BAD_BODY, e)
        self._failure = bool(body.get("active")) or bool(self._failed)
        self._refresh(front)

    def _ingest(self, body: dict) -> str | None:
        """Take the site, the version and the events from `body`. Returns the card key to bring to the front."""
        site, version = body.get("site"), body.get("version")
        self._site = site if isinstance(site, str) and site.strip() else None
        self._version = None if version is None else str(version)
        install = body.get("install")
        install = install if isinstance(install, dict) else {}
        self._setup = not install.get("complete", True) and install.get("phase", "") not in IN_SERVICE_PHASES
        if not self._booted and self._plan is None:
            self._start_boot(install)
        now = self._wall() * 1000
        events = sorted((e for e in body.get("events") or [] if isinstance(e, dict) and isinstance(e.get("seq"), int)),
                        key=lambda e: e["seq"])
        first = self._seq is None                             # the first body's events are history, not news
        nxt = body.get("next")
        if not first and isinstance(nxt, int) and nxt <= self._seq:
            self._seq = 0                                     # the hub restarted: its numbers start over
        front = None
        for e in events:
            if not first and e["seq"] <= self._seq:
                continue
            if e.get("sub") == "command_failed" or e.get("kind") == "command_failed":
                at = e.get("at")
                if isinstance(at, (int, float)) and now - at < FAILED_MS:
                    reason = str(e.get("reason") or "") or f"{e.get('action') or 'order'} failed"
                    self._failed[(e.get("machine"), e.get("agent"))] = {
                        "kind": "failure", "sub": "command_failed", "agent": e.get("agent"),
                        "machine": e.get("machine"), "reason": reason, "since": at}
            elif first:
                continue
            elif e.get("kind") == "task_started":
                front = agent_key(e.get("agent"), e.get("machine"))
                self._extra_call = True
            elif e.get("kind") == "cleared":
                who = e.get("agent")
                card = _card(f"ok:{e['seq']}", "OK", f"{who} is back to normal" if who else "problem cleared", "cleared")
                self._oks.append(card)
                front = card["key"]
        self._seq = max([self._seq or 0] + [e["seq"] for e in events])
        return front

    def _start_boot(self, install: dict) -> None:
        """Plan the welcome: the version, then (first boot only) the self-test phases seen, then the site name."""
        v = self._version
        plan = [_card("boot:welcome", "SWITCHBOARD", f"hub v{v}" if v else "hub", "starting up")]
        events = install.get("events")
        seen = [p.upper() for p in SELF_TEST if isinstance(events, list) and p in events]
        if self._first and seen:
            plan.append(_card("boot:phases", "Install", " ".join(seen), f"{len(seen)} of {len(SELF_TEST)} ok"))
        plan.append(self._site_card())
        self._plan, self._boot_i = plan, 0

    def _finish_boot(self) -> None:
        self._booted = True
        if self._first:
            self._first = False
            try:
                os.makedirs(os.path.dirname(self._marker), exist_ok=True)
                with open(self._marker, "w") as f:
                    f.write("1\n")
            except OSError as e:
                log.warning("could not write %s: %s", self._marker, e)

    # ------------------------------------------------------------ B's cards

    def _site_card(self) -> dict:
        v = self._version
        return _card("info:site", self._site or "Switchboard", "READY", f"hub v{v}" if v else "online")

    def _rebuild(self) -> str | None:
        """Rebuild the running cards from the last body, with the recent failed orders (newest first) as active
        failures. Returns the key of the first failure card that was not in the cards before, else None."""
        if self._body is None:
            return None
        try:
            active = list(self._body.get("active") or [])
            have = {(e.get("sub"), e.get("machine"), e.get("agent")) for e in active}
            recent = sorted(self._failed.items(), key=lambda kv: kv[1]["since"], reverse=True)
            active += [e for k, e in recent if ("command_failed", *k) not in have]
            cards = cards_from({**self._body, "active": active}, int(self._wall() * 1000)) or [self._site_card()]
        except Exception as e:
            self._complain(BAD_CARDS, e)
            return None
        self._complained.discard(BAD_CARDS)
        known = {c["key"] for c in self._real if c["kind"] == "fail"}
        self._real = cards
        return next((c["key"] for c in cards if c["kind"] == "fail" and c["key"] not in known), None)

    def _wanted(self) -> list:
        if self.mode == "hub_down":
            return [WAITING]
        if self.mode == "boot":
            return [self._plan[self._boot_i]] if self._plan and self._boot_i < len(self._plan) else []
        return self._oks + self._real

    def _apply(self, front: str | None = None) -> None:
        self.rotation.set_cards(self._wanted(), front=front)

    def _refresh(self, front: str | None = None) -> None:
        """Rebuild and apply. A failure that has just appeared goes to the front, ahead of `front` (the card
        showing finishes first; the rotation picks the front card next, not whichever follows the last one)."""
        self._apply(self._rebuild() or front)

    def _expire(self) -> None:
        """Drop failed orders older than 10 minutes (the hub is polled every 2 s, but a body can be late)."""
        cut = self._wall() * 1000 - FAILED_MS
        stale = [k for k, e in self._failed.items() if e["since"] <= cut]
        for k in stale:
            del self._failed[k]
        if stale and self._body is not None:
            self._failure = bool(self._body.get("active")) or bool(self._failed)
            self._refresh()

    def _watch(self) -> None:
        """React to what B is holding: step the welcome on, and drop an OK card once it has been shown."""
        shown = self.rotation.showing
        if self.mode == "boot" and self._plan and shown == self._plan[self._boot_i]["key"]:
            self._boot_i += 1
            if self._boot_i >= len(self._plan):
                self._finish_boot()
                self._refresh()
            else:
                self._apply(front=self._plan[self._boot_i]["key"])
        for card in list(self._oks):
            key = card["key"]
            if shown == key:
                self._seen_ok.add(key)
            elif key in self._seen_ok:
                self._seen_ok.discard(key)
                self._oks.remove(card)
                self._apply()

    # ------------------------------------------------------------ CRT warm-up and switch-off

    def _io(self, name: str, op: str, *args) -> None:
        """Call a panel method. A panel that is down is left alone; one that raises OSError is marked down."""
        panel = self.panels[name]
        if not panel.up:
            return
        try:
            getattr(panel, op)(*args)
        except OSError as e:
            log.warning("panel %s: %s failed: %s", name, op, e)
            panel.up = False
            self.on_fault(name)

    def _crt_step(self, name: str, rest: str | None) -> int:
        """Advance panel `name`'s CRT state one tick; returns how open its band is, 0 (dark) to 8 (all of it).

        A warm-up opens the band from the middle and ramps the contrast from 0 to the panel's level; a switch-off
        is the reverse and ends in display off. Coming back from a rest, display on comes first.
        """
        panel, st = self.panels[name], self._crt[name]
        if panel.up != self._was_up[name]:                    # first seen up, or back after a fault: it was just init()ed
            self._was_up[name] = panel.up
            if panel.up:
                st[:] = ["cool" if rest == name else "warm", 0]
        ph, k = st
        if rest == name and ph in ("warm", "on"):
            ph, k = "cool", 0
        elif rest != name and ph in ("cool", "off"):
            if ph == "off":
                self._io(name, "power", True)
            ph, k = "warm", 0
        ramp = ph in ("warm", "cool")
        n = CRT_TICKS if ph == "on" else 0
        if ph == "warm":
            k += 1
            n = k
            ph = "on" if k == CRT_TICKS else ph
        elif ph == "cool":
            k += 1
            n = CRT_TICKS - k
            ph = "off" if k == CRT_TICKS else ph
        if ramp:
            self._io(name, "set_contrast", self._nominal[name] * n // CRT_TICKS)
            if ph == "off":
                self._io(name, "power", False)
        st[:] = [ph, k]
        return n

    def _lit(self, name: str) -> bool:
        """True if the panel is up and on its way up or fully on, so that what leaves or enters it can be seen."""
        panel = self.panels.get(name)
        return panel is not None and panel.up and self._crt[name][0] in ("warm", "on")

    # ------------------------------------------------------------ one frame

    def tick(self) -> None:
        """One frame: A and B first, then the strip with their hand-offs, then draw all three."""
        now = self._wall()
        rest = REST_AT.get(int(now // 60) % 15)
        self._shift = SHIFTS[int(now // SHIFT_SECONDS) % len(SHIFTS)]
        self.mark.shift = self.rotation.shift = self._shift
        self._expire()
        bands = {name: self._crt_step(name, rest) for name in self.panels}
        level = self.level.update()
        extra, self._extra_call = self._extra_call, False
        warn = rest == "b" and self._failure                   # A carries the failure while B is dark
        from_a = self.mark.tick(level, extra_call=extra)
        from_b = self.rotation.tick()
        self._watch()
        arrivals = []
        if self._lit("strip"):
            arrivals += from_a if self._lit("a") and not warn else []
            arrivals += from_b if self._lit("b") else []
        self.stream.tick(level, arrivals, stutter=self._failure, trickle=self.mode == "hub_down")
        for name, panel in self.panels.items():
            f = panel.frame
            f.clear()
            if self._crt[name][0] == "off" or not panel.up:
                continue
            if name == "strip":
                self.stream.draw(f)
            elif name == "a":
                if warn:
                    self._draw_warning(f)
                else:
                    self.mark.draw(f)
            else:
                self.rotation.draw(f)
            _band(f, bands[name])

    def _draw_warning(self, frame) -> None:
        """A in place of the mark: the warning icon and the first failure's reason on one line, shifted like the mark."""
        dx, dy = self._shift
        fail = next((c for c in self._real if c["kind"] == "fail"), None)
        line = fit((fail["task"] or fail["name"]) if fail else "check the hub", REASON_COLS)
        icon(frame, WARN_X + dx, WARN_Y + dy, _warning_rows())
        text(frame, (frame.w - 6 * len(line)) // 2 + dx, WARN_TEXT_Y + dy, line)
