// The Home strip's dust: display/sbdisplay/flow.py's Stream, drawn on a canvas.
// The constants and the motion are the screens' own, so the web strip reads
// like the one in the closet: dust drifting up with a sway, packets with broken
// trails, two bending lanes, a shimmer along the bottom, and specks arriving
// from the right edge (where Square A hands them over) that slow, then rise.
//
// One screen pixel is one canvas pixel; CSS scales the canvas up with
// image-rendering: pixelated, so a 64px strip is the panel's 32 columns.
// The level comes from how many staff are busy, where the screens use the
// network's bytes a second. A failure stutters the stream as it does there,
// and a hub that is not answering slows it to a trickle.

const PX = 2;                       // CSS pixels per screen pixel
const FPS = 16;                     // the show's frame rate
const PANEL_ROWS = 128;             // counts below are per 128 rows, scaled to the strip's height
const FADE_ROWS = 22, SOURCE_ROWS = 10;
const MIN_DUST = 10, MAX_DUST = 90, MIN_PACKETS = 1, MAX_PACKETS = 14;
const STUTTER_PERIOD = 32, STUTTER_FROZEN = 4, TRICKLE = 0.4;
const RISE = 0.6, FALL = 0.15;      // how the level follows its target, per update
const MAX_MERGES = 200, TRAIL = 10;

const rnd = (a, b) => a + Math.random() * (b - a);
const fadeOk = (y) => y > FADE_ROWS || Math.random() < Math.max(0, y / FADE_ROWS) ** 1.4;

class Stream {
  // density: specks per 32x128 of panel, as a share of the screens' own.
  // lanes: draw the two bending lanes. drift: specks from the right keep
  // their push and rise gently, crossing the whole width (the page backdrop),
  // where on the strip they stop within a few columns and rise.
  constructor(cols, rows, { density = 1, lanes = true, drift = false } = {}) {
    Object.assign(this, { density, drift, showLanes: lanes });
    this.t = 0; this.ticks = 0; this.level = 0;
    this.dust = []; this.packets = []; this.merges = [];
    this.lanes = [{ x: 7, speed: 0.55, ph: 0, off: 0 }, { x: 24, speed: 0.8, ph: 2.1, off: 0 }];
    this.resize(cols, rows);
  }

  resize(cols, rows) {
    if (cols !== this.cols) for (const d of this.dust) d.x = rnd(0, cols - 1);
    this.cols = cols; this.rows = rows;
    const scale = this.area();
    this.maxDust = Math.round(MAX_DUST * scale);
    this.maxPackets = Math.round(MAX_PACKETS * scale);
    while (this.dust.length < this.maxDust) this.dust.push(this.newDust(rnd(0, rows), this.dust.length));
    while (this.packets.length < this.maxPackets) this.packets.push({ i: this.packets.length, on: false, trail: [] });
    this.dust.length = this.maxDust;
    this.packets.length = this.maxPackets;
  }

  area() { return (this.rows / PANEL_ROWS) * (this.cols / 32) * this.density; }

  newDust(y, i) {
    return { i, x: rnd(0, this.cols - 1), y, vy: rnd(0.12, 0.45), ph: rnd(0, 6.28), on: i < MIN_DUST };
  }

  resetPacket(p) {
    Object.assign(p, { x0: rnd(4, this.cols - 5), y: this.rows + rnd(2, 40), vy: rnd(1.4, 3.2), amp: rnd(0, 3),
      ph: rnd(0, 6.28), big: Math.random() < 0.45, trail: [], on: true });
  }

  // A speck from Square A, crossing in at the right edge: it keeps its push
  // to the left, loses it, and is carried up with the rest.
  arrive() {
    const big = Math.random() < 0.12;
    this.merges.push({ x: this.cols - 1, y: rnd(this.rows * 0.15, this.rows - 2), vx: rnd(0.6, 1.6) * 1.31,
      vy: rnd(-0.3, 0.1), big, trail: [] });
    if (this.merges.length > MAX_MERGES * Math.max(1, this.rows / PANEL_ROWS)) this.merges.shift();
  }

  tick(level, { stutter = false, trickle = false } = {}) {
    level = trickle ? 0 : Math.min(1, Math.max(0, level));
    const dt = trickle ? TRICKLE : 1;
    this.level = level;
    const frozen = stutter && this.ticks % STUTTER_PERIOD >= STUTTER_PERIOD - STUTTER_FROZEN;
    this.ticks += 1;
    if (frozen) return;
    const scale = this.area();
    const flow = 1 + 1.5 * level;
    const nDust = Math.round((MIN_DUST + (MAX_DUST - MIN_DUST) * level) * scale);
    const nPackets = Math.max(1, Math.round((MIN_PACKETS + (MAX_PACKETS - MIN_PACKETS) * level) * scale));
    this.t += dt;

    for (const d of this.dust) {
      if (!d.on) {
        if (d.i < nDust) Object.assign(d, this.newDust(this.rows + rnd(1, 30), d.i), { on: true });
        continue;
      }
      d.y -= d.vy * flow * 1.5 * dt;
      d.x += 0.15 * Math.sin(this.t * 0.07 + d.ph) * dt;
      if (d.y < 0) {
        if (d.i < nDust) Object.assign(d, this.newDust(this.rows + 1, d.i), { on: true });
        else d.on = false;
      }
    }

    for (const lane of this.lanes) lane.off = (lane.off + lane.speed * flow * 1.5 * dt) % 7;

    for (const p of this.packets) {
      if (!p.on) { if (p.i < nPackets) this.resetPacket(p); continue; }
      p.trail.unshift([this.px(p), p.y]);
      p.trail.length = Math.min(p.trail.length, TRAIL);
      p.y -= p.vy * flow * dt;
      if (p.y < -14) { if (p.i < nPackets) this.resetPacket(p); else p.on = false; }
    }

    for (const m of this.merges) {
      m.trail.unshift([m.x, m.y]);
      m.trail.length = Math.min(m.trail.length, 6);
      m.x -= m.vx * dt;
      m.y += m.vy * dt;
      if (this.drift) {
        m.vy = Math.max(m.vy - 0.02 * dt, -0.5);
      } else {
        m.vx *= 0.94 ** dt;                        // 0.88 on the screens, where they have crossed Square A first
        m.vy = Math.max(m.vy - 0.16 * dt, -3);
      }
      if (m.x < 0 && !this.drift) { m.x = 0; m.vx = 0; }
    }
    this.merges = this.merges.filter((m) => m.y > -10 && m.x > -2);

    // Square A's loose dust: 6 to 30 specks crossing about 100 frames each,
    // so this many reach the edge a frame.
    let perTick = (6 + 24 * level) / 100 * dt * (this.drift ? (this.rows / PANEL_ROWS) * this.density * 4 : 1);
    for (; perTick > 0; perTick -= 1) if (Math.random() < perTick) this.arrive();
  }

  px(p) { return p.x0 + p.amp * Math.sin(p.y * 0.09 + p.ph); }

  draw(ctx) {
    const { cols, rows } = this;
    ctx.clearRect(0, 0, cols, rows);
    const dot = (x, y) => ctx.fillRect(Math.round(x), Math.round(y), 1, 1);

    const top = rows - SOURCE_ROWS;
    const base = 0.04 + 0.2 * this.level;
    for (let y = top; y < rows; y++) {
      const p = base * ((y - top) / SOURCE_ROWS) ** 2;
      for (let x = 0; x < cols; x++) if (Math.random() < p) dot(x, y);
    }
    for (const d of this.dust) if (d.on && fadeOk(d.y)) dot(d.x, d.y);
    for (const lane of this.showLanes ? this.lanes : []) {
      for (let k = -1; k < rows / 7 + 2; k++) {
        const y = k * 7 - lane.off + 7;
        const x = lane.x + 2.5 * Math.sin(y * 0.045 + this.t * 0.045 + lane.ph);
        if (fadeOk(y)) { dot(x, y); dot(x, y + 1); }
      }
    }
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
        dot(m.x, m.y);
        if (m.big) { dot(m.x - 1, m.y); dot(m.x, m.y + 1); }
      }
      m.trail.forEach(([tx, ty], i) => { if (i % 2 === 1 && fadeOk(ty)) dot(tx, ty); });
    }
  }
}

// Start the dust on `canvas` (the strip, or with options the page backdrop).
// Returns set(state), to be called with { busy, idle, failed, stale }
// whenever the page learns more.
export function startDust(canvas, options) {
  const ctx = canvas.getContext("2d");
  const stream = new Stream(32, PANEL_ROWS, options);
  const state = { target: 0, failed: false, stale: false };
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let timer = null;

  const fit = () => {
    const cols = Math.max(1, Math.round(canvas.clientWidth / PX));
    const rows = Math.max(1, Math.round(canvas.clientHeight / PX));
    if (cols === canvas.width && rows === canvas.height) return;
    const first = canvas.width === 300 && canvas.height === 150;   // a canvas's default size: never drawn yet
    canvas.width = cols; canvas.height = rows;
    stream.resize(cols, rows);
    ctx.fillStyle = getComputedStyle(canvas).color;
    // Open on a stream already flowing, not on specks still below the edge.
    if (first) for (let i = 0; i < rows * 1.5; i++) stream.tick(stream.level);
  };

  const frame = () => {
    if (!canvas.clientHeight) return;            // Home is not the tab: nothing to draw
    fit();
    stream.level += (state.target - stream.level) * (state.target > stream.level ? RISE : FALL) / (FPS / 2);
    stream.tick(stream.level, { stutter: state.failed, trickle: state.stale });
    stream.draw(ctx);
  };

  // Reduced motion: one settled frame, redrawn only when something changes.
  const still = () => {
    fit();
    stream.level = state.target;
    for (let i = 0; i < 120; i++) stream.tick(stream.level);
    stream.draw(ctx);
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

  return ({ busy = 0, idle = 0, failed = 0, stale = false }) => {
    state.target = busy + idle ? busy / (busy + idle) : 0;
    state.failed = failed > 0;
    state.stale = stale;
    if (reduced.matches) still();
  };
}
