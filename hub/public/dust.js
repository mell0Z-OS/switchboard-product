// The page's dust: we are inside one of the hub's OLEDs, in with the specks.
//
// Two layers on one canvas that fills the page:
//  - the field: single-pixel specks across the whole glass, drifting in from
//    the right and from below, pulled toward the flow (on Home, the column
//    where the strip's readings sit). Elsewhere they only drift across.
//  - the flow: display/sbdisplay/flow.py's Stream, the strip on the screens,
//    with its constants and motion: dust rising with a sway, packets with
//    broken trails, a shimmer at the bottom. It is drawn at twice the field's
//    pixel, because it is nearer to us; a speck that reaches it is handed
//    over and carried up at that size, the way Square A hands its specks to
//    the strip. It has no lanes and no edges: it thins out sideways.
//
// Two numbers set how much there is. The level follows the share of staff
// who are busy, where the screens use the network's bytes a second: it makes
// the flow denser and faster, as there. The amount is how much Switchboard
// has to move at all: a hub with no floors yet has next to no dust, and it
// fills toward the full density by the sixth floor. A failure stutters it as it does there, and a
// hub that is not answering slows it to a trickle. 16 fps, the show's rate.

const PX = 2;                       // CSS pixels per canvas pixel: a field speck
const Z = 2;                        // canvas pixels per flow pixel: the flow is nearer
const FLOW_COLS = 24;               // the flow's width in its own pixels (96 CSS px)
const FPS = 16;
const PANEL_ROWS = 128;             // the screens' counts are per 32 x 128 of strip
const FADE_ROWS = 22, SOURCE_ROWS = 10;
const MIN_DUST = 10, MAX_DUST = 90, MIN_PACKETS = 1, MAX_PACKETS = 14;
const FIELD_MIN = 6, FIELD_MAX = 30; // Square A's loose dust, per 128 x 64
const FIELD_DENSITY = 0.5;
const STUTTER_PERIOD = 32, STUTTER_FROZEN = 4, TRICKLE = 0.4;
const RISE = 0.6, FALL = 0.15;
const FULL_AT_FLOORS = 6;
const BARE = 0.04;                  // the amount with no floors: barely there

// How much dust a hub with this many floors carries, 0..1.
export const amountFor = (floors) => (floors > 0 ? Math.min(1, 0.15 + 0.85 * floors / FULL_AT_FLOORS) : BARE);
const TRAIL = 10;
const HIT_R = 4;                    // the cursor's reach in the flow, in flow pixels (16 CSS px)
const MAX_OFF = 10;                 // how far a knock can carry a speck out of its line (40 CSS px)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const rnd = (a, b) => a + Math.random() * (b - a);
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;   // about -1..1, most near 0
const fadeOk = (y) => y > FADE_ROWS || Math.random() < Math.max(0, y / FADE_ROWS) ** 1.4;

// The strip, without its glass: specks gather toward the middle and thin out.
class Flow {
  constructor() {
    this.cols = FLOW_COLS; this.rows = PANEL_ROWS;
    this.t = 0; this.level = 0; this.amount = BARE;
    this.dust = []; this.packets = []; this.merges = [];
  }

  midX() { return Math.min(this.cols - 1, Math.max(0, this.cols / 2 + gauss() * this.cols * 0.45)); }

  resize(rows) {
    this.rows = rows;
    const scale = (rows / PANEL_ROWS) * (this.cols / 32);
    const maxDust = Math.round(MAX_DUST * scale), maxPackets = Math.max(1, Math.round(MAX_PACKETS * scale));
    while (this.dust.length < maxDust) this.dust.push(this.newDust(rnd(0, rows), this.dust.length));
    while (this.packets.length < maxPackets) this.packets.push({ i: this.packets.length, on: false, trail: [] });
    this.dust.length = maxDust; this.packets.length = maxPackets;
    this.scale = scale;
  }

  newDust(y, i) { return { i, x: this.midX(), y, vy: rnd(0.12, 0.45), ph: rnd(0, 6.28), on: i < MIN_DUST, off: 0, kx: 0, ky: 0 }; }

  resetPacket(p) {
    Object.assign(p, { x0: this.midX(), y: this.rows + rnd(2, 40), vy: rnd(1.4, 3.2), amp: rnd(0, 3),
      ph: rnd(0, 6.28), big: Math.random() < 0.45, trail: [], on: true, off: 0, kx: 0, ky: 0 });
  }

  px(p) { return p.x0 + p.amp * Math.sin(p.y * 0.09 + p.ph) + p.off; }

  // The cursor as a thing passing through the flow. `c` is its path this tick
  // (a to b, in flow pixels) and its speed. A speck it meets is pushed away
  // from it and carried along with it, harder the faster it moved; the knock
  // dies away and the speck drifts back to its line, never further out than
  // MAX_OFF. Up and down, the knock only speeds or slows the rise (see rise).
  hit(p, x, y, c) {
    if (c) {
      const sx = c.bx - c.ax, sy = c.by - c.ay, len = sx * sx + sy * sy;
      const u = len ? clamp(((x - c.ax) * sx + (y - c.ay) * sy) / len, 0, 1) : 0;
      const dx = x - (c.ax + u * sx), dy = y - (c.ay + u * sy), d = Math.hypot(dx, dy);
      if (d < HIT_R) {
        const f = 1 - d / HIT_R;
        const away = d > 0.01 ? dx / d : Math.random() < 0.5 ? -1 : 1;
        p.kx += (away * 1.8 + c.vx * 0.8) * f;
        p.ky += c.vy * 0.6 * f;
      }
    }
    p.kx = clamp(p.kx, -6, 6);
    p.off = clamp((p.off + p.kx) * 0.96, -MAX_OFF, MAX_OFF);
    p.kx *= 0.8;
    p.ky *= 0.85;
  }

  // A rise of `r` this tick, bent by the knock: pushed down it slows to a
  // quarter, pushed up it can triple, and it always goes up.
  rise(p, r) { return clamp(r - p.ky, r * 0.25, r * 3); }

  // A speck from the field arrives at the flow's edge, still moving sideways.
  join(y, vx, fromRight, big) {
    // Capped so the push dies out inside the flow (0.88 a tick: about 12 columns).
    this.merges.push({ x: fromRight ? this.cols - rnd(1, 4) : rnd(0, 3), y, vx: Math.min(Math.abs(vx) / Z, 1.4), dir: fromRight ? -1 : 1,
      vy: -0.2, big, trail: [], off: 0, kx: 0, ky: 0 });
    if (this.merges.length > 800) this.merges.shift();
  }

  tick(level, dt, amount, c = null) {
    const flow = 1 + 1.5 * level;
    const nDust = Math.round((MIN_DUST + (MAX_DUST - MIN_DUST) * level) * this.scale * amount);
    const nPackets = Math.round((MIN_PACKETS + (MAX_PACKETS - MIN_PACKETS) * level) * this.scale * amount);
    this.t += dt;
    this.level = level;
    this.amount = amount;
    for (const d of this.dust) {
      if (!d.on) {
        if (d.i < nDust) Object.assign(d, this.newDust(this.rows + rnd(1, 30), d.i), { on: true });
        continue;
      }
      this.hit(d, d.x + d.off, d.y, c);
      d.y -= this.rise(d, d.vy * flow * 1.5 * dt);
      d.x += 0.15 * Math.sin(this.t * 0.07 + d.ph) * dt;
      if (d.y < 0) {
        if (d.i < nDust) Object.assign(d, this.newDust(this.rows + 1, d.i), { on: true });
        else d.on = false;
      }
    }
    for (const p of this.packets) {
      if (!p.on) { if (p.i < nPackets) this.resetPacket(p); continue; }
      p.trail.unshift([this.px(p), p.y]);
      p.trail.length = Math.min(p.trail.length, TRAIL);
      this.hit(p, this.px(p), p.y, c);
      p.y -= this.rise(p, p.vy * flow * dt);
      if (p.y < -14) { if (p.i < nPackets) this.resetPacket(p); else p.on = false; }
    }
    for (const m of this.merges) {           // flow.py's Merge: the push fades, the rise takes over
      m.trail.unshift([m.x + m.off, m.y]);
      m.trail.length = Math.min(m.trail.length, 6);
      this.hit(m, m.x + m.off, m.y, c);
      m.x += m.vx * m.dir * dt;
      m.y += m.vy < 0 ? -this.rise(m, -m.vy * dt) : m.vy * dt;
      m.vx *= 0.88 ** dt;
      m.vy = Math.max(m.vy - 0.16 * dt, -3);
      if (m.x < 0) { m.x = 0; m.vx = 0; }
      if (m.x > this.cols - 1) { m.x = this.cols - 1; m.vx = 0; }
    }
    this.merges = this.merges.filter((m) => m.y > -10);
  }

  draw(dot) {
    const { cols, rows } = this;
    const top = rows - SOURCE_ROWS;
    const base = (0.04 + 0.2 * this.level) * this.amount;
    for (let y = top; y < rows; y++) {         // the source shimmer, fading out to the sides
      const p = base * ((y - top) / SOURCE_ROWS) ** 2;
      for (let x = 0; x < cols; x++) if (Math.random() < p * Math.exp(-(((x - cols / 2) / (cols * 0.3)) ** 2))) dot(x, y);
    }
    for (const d of this.dust) if (d.on && fadeOk(d.y)) dot(d.x + d.off, d.y);
    for (const p of this.packets) {
      if (!p.on) continue;
      const x = this.px(p);
      if (fadeOk(p.y)) {
        dot(x, p.y); dot(x + 1, p.y);
        if (p.big) { dot(x, p.y + 1); dot(x + 1, p.y + 1); }
      }
      p.trail.forEach(([tx, ty], i) => {
        if (i % 2 === 1 && Math.random() < 1 - i / (TRAIL + 1) && fadeOk(ty)) dot(tx, ty + 1);
      });
    }
    for (const m of this.merges) {
      if (fadeOk(m.y)) {
        const x = m.x + m.off;
        dot(x, m.y);
        if (m.big) { dot(x + m.dir, m.y); dot(x, m.y + 1); }
      }
      m.trail.forEach(([tx, ty], i) => { if (i % 2 === 1 && fadeOk(ty)) dot(tx, ty); });
    }
  }
}

// The field: Square A's loose dust, spread over the whole glass.
class Field {
  constructor() { this.specks = []; this.cols = 1; this.rows = 1; }

  resize(cols, rows) {
    this.cols = cols; this.rows = rows;
    for (const s of this.specks) { s.x = rnd(0, cols); s.y = rnd(0, rows); }
  }

  spawn(s, anywhere) {
    const fromBelow = !anywhere && Math.random() < 0.3;
    Object.assign(s, {
      x: anywhere ? rnd(0, this.cols) : fromBelow ? rnd(0, this.cols) : this.cols + rnd(0, 20),
      y: anywhere ? rnd(0, this.rows) : fromBelow ? this.rows + rnd(0, 10) : rnd(0, this.rows),
      vx: rnd(0.6, 1.6), vy: fromBelow ? -rnd(0.3, 0.8) : -rnd(0, 0.15), big: Math.random() < 0.12, on: true,
    });
  }

  // `target` is the flow's middle and half-width in canvas pixels, or null.
  tick(level, dt, target, flow, amount) {
    const want = Math.round((FIELD_MIN + (FIELD_MAX - FIELD_MIN) * level) * (this.cols * this.rows) / (128 * 64) * FIELD_DENSITY * amount);
    while (this.specks.length < want) { const s = {}; this.spawn(s, true); this.specks.push(s); }
    this.specks.length = Math.min(this.specks.length, Math.max(want, this.specks.length - 2));   // thin out gently
    for (const s of this.specks) {
      if (target) {
        const d = target.x - s.x, side = Math.sign(d) || -1, near = Math.abs(d);
        s.x += side * s.vx * dt;
        // Within reach of the flow the pull wins: it leans up and in, as flow.py's
        // loose dust pulls onto a cord's height past CONVERGE_FROM.
        if (near < 90) { s.vx *= 1.02 ** dt; s.vy = Math.max(s.vy - 0.04 * dt, -1.2); }
        s.y += s.vy * dt;
        if (near <= target.half) {
          flow.join(s.y / Z, s.vx, side < 0, s.big);
          this.spawn(s, false);
        }
      } else {
        s.x -= s.vx * dt;
        s.y += s.vy * dt;
      }
      if (s.x < -2 || s.y < -2 || s.x > this.cols + 40) this.spawn(s, false);
    }
  }

  draw(ctx, target) {
    for (const s of this.specks) {
      if (!fadeOk(s.y)) continue;
      const x = Math.round(s.x), y = Math.round(s.y);
      // Coming up to the flow, a speck starts to grow: it is lifting off the glass.
      const close = target && Math.abs(target.x - s.x) < target.half + 24;
      ctx.fillRect(x, y, close || s.big ? 2 : 1, close && s.big ? 2 : 1);
    }
  }
}

// A box blowing away into the flow: cards.py's Dematerialise. Specks leave
// from the edge nearest the flow first, each accelerating toward it and
// drifting toward the box's middle line; most burn out on the way and the
// rest are handed to the flow. The screens burn 55% of a 128x64 card; a row
// on the page has many more pixels, so 80% go here, or the flow floods.
// Twice the screens' pace: a decision is quick.
const BURN_CHANCE = 0.8;
class Leavers {
  constructor() { this.specks = []; }

  // `box` in canvas pixels; `target` as for the field (null: they only burn out).
  add(box, target) {
    const mid = box.y + box.h / 2;
    const toX = target ? target.x + target.half : -10;
    for (let y = Math.floor(box.y); y < box.y + box.h; y++) {
      for (let x = Math.floor(box.x); x < box.x + box.w; x++) {
        if (Math.random() > 0.07) continue;      // about the share of a row's pixels that are lit
        const reach = Math.max(8, x - toX);
        const time = rnd(0.55, 1.05) * FPS;      // ticks to reach the flow once moving
        this.specks.push({
          x, y, x0: x, y0: y, mid,
          delay: ((x - box.x) / box.w) * 0.8 * FPS + rnd(0, 0.45 * FPS),
          acc: (2 * reach) / (time * time), dy: rnd(-0.25, 0.25), t: 0,
          burn: Math.random() < BURN_CHANCE ? rnd(toX, x) : -Infinity,
        });
      }
    }
  }

  tick(dt, target, flow) {
    const drift = 1.25 * FPS;
    const toX = target ? target.x + target.half : -10;
    for (const s of this.specks) {
      s.t += dt;
      const t = s.t - s.delay;
      if (t < 0) continue;
      s.x = s.x0 - 0.5 * s.acc * t * t;
      s.y = s.y0 + s.dy * t + (s.mid - s.y0) * Math.min(1, t / drift) * 0.25;
      if (s.x <= s.burn) s.gone = true;
      else if (s.x <= toX) {
        s.gone = true;
        if (target) flow.join(s.y / Z, (s.acc * t) * 0.5, true, false);
      }
    }
    this.specks = this.specks.filter((s) => !s.gone);
  }

  draw(ctx) { for (const s of this.specks) ctx.fillRect(Math.round(s.x), Math.round(s.y), 1, 1); }
}

// Start the dust on `canvas`, which fills the page. `anchor` is the element
// the flow rises through (Home's strip); while it is not shown, the field
// only drifts. Returns { set, dustify }: set(state) with { busy, idle,
// failed, stale }, and dustify(element) to blow a box away into the flow.
export function startDust(canvas, anchor) {
  const ctx = canvas.getContext("2d");
  const flow = new Flow(), field = new Field(), leavers = new Leavers();
  const state = { target: 0, amount: BARE, failed: false, stale: false, known: false };
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let level = 0, ticks = 0, timer = null;

  const target = () => {
    const r = anchor.getBoundingClientRect();
    if (!r.width) return null;
    const c = canvas.getBoundingClientRect();
    // The flow runs a whole flow's width left of the strip, so its readings
    // sit clear of it; never so far that half of it leaves the glass.
    const half = (FLOW_COLS * Z) / 2;
    return { x: Math.max(half, (r.left - c.left) / PX - 2 * half), half };
  };

  const step = (t, c = null) => {
    const trickle = state.stale;
    const lv = trickle ? 0 : level, dt = trickle ? TRICKLE : 1;
    const frozen = state.failed && ticks % STUTTER_PERIOD >= STUTTER_PERIOD - STUTTER_FROZEN;
    ticks += 1;
    if (frozen) return;
    if (t) flow.tick(lv, dt, state.amount, c);
    field.tick(lv, dt, t, flow, state.amount);
    leavers.tick(dt, t, flow);
  };

  const fit = () => {
    const cols = Math.max(1, Math.round(canvas.clientWidth / PX));
    const rows = Math.max(1, Math.round(canvas.clientHeight / PX));
    if (cols === canvas.width && rows === canvas.height) return;
    const first = canvas.width === 300 && canvas.height === 150;   // a canvas's default size: never drawn yet
    canvas.width = cols; canvas.height = rows;
    flow.resize(Math.ceil(rows / Z));
    field.resize(cols, rows);
    if (first) warm();
  };

  // Open on dust already flowing, not on specks still below the edge.
  const warm = () => { const t = target(); for (let i = 0; i < canvas.height; i++) step(t); };

  const draw = (t) => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = getComputedStyle(canvas).color;
    ctx.globalAlpha = 0.42;                    // the field: far off, on the glass
    field.draw(ctx, t);
    ctx.globalAlpha = 0.9;                     // the flow: nearer, brighter
    leavers.draw(ctx);
    if (t) {
      const ox = Math.round(t.x - (FLOW_COLS * Z) / 2);
      flow.draw((x, y) => ctx.fillRect(ox + Math.round(x) * Z, Math.round(y) * Z, Z, Z));
    }
  };

  // The pointer, for the flow to feel (the canvas itself takes no pointer
  // events). Each frame turns it into flow pixels, with how far it moved.
  let pointer = null, last = null;
  window.addEventListener("pointermove", (e) => { pointer = { x: e.clientX, y: e.clientY }; }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { pointer = null; });
  window.addEventListener("blur", () => { pointer = null; });

  const cursor = (t) => {
    if (!pointer || !t) { last = null; return null; }
    const c = canvas.getBoundingClientRect();
    const ox = Math.round(t.x - (FLOW_COLS * Z) / 2);
    const x = ((pointer.x - c.left) / PX - ox) / Z, y = (pointer.y - c.top) / PX / Z;
    const from = last || { x, y };
    last = { x, y };
    return { ax: from.x, ay: from.y, bx: x, by: y, vx: clamp(x - from.x, -8, 8), vy: clamp(y - from.y, -8, 8) };
  };

  const frame = () => {
    fit();
    level += (state.target - level) * (state.target > level ? RISE : FALL) / (FPS / 2);
    const t = target();
    step(t, cursor(t));
    draw(t);
  };

  // Reduced motion: one settled frame, redrawn only when something changes.
  const still = () => {
    fit();
    level = state.target;
    const t = target();
    for (let i = 0; i < 120; i++) step(t);
    draw(t);
  };

  const run = () => {
    clearInterval(timer); timer = null;
    if (reduced.matches) { still(); return; }
    if (document.visibilityState === "visible") timer = setInterval(frame, 1000 / FPS);
  };

  new ResizeObserver(() => { fit(); if (reduced.matches) still(); }).observe(canvas);
  document.addEventListener("visibilitychange", run);
  reduced.addEventListener("change", run);
  run();

  const set = ({ busy = 0, idle = 0, failed = 0, stale = false, floors = 0 }) => {
    state.target = busy + idle ? busy / (busy + idle) : 0;
    state.amount = amountFor(floors);
    // The first word from the hub: run the dust in again at the real amount,
    // rather than have it fill in from below over half a minute.
    if (!state.known) { state.known = true; level = state.target; warm(); }
    state.failed = failed > 0;
    state.stale = stale;
    if (reduced.matches) still();
  };

  // The element's pixels become specks; the element itself fades as they go.
  // Reduced motion: nothing moves, the element just goes.
  const dustify = (el) => {
    el.classList.add("is-dusting");
    if (reduced.matches) return;
    const r = el.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    if (!r.width) return;
    leavers.add({ x: (r.left - c.left) / PX, y: (r.top - c.top) / PX, w: r.width / PX, h: r.height / PX }, target());
  };

  return { set, dustify };
}
