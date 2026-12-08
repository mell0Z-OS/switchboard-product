// Number scramble for titles and headings. Characters tumble through the
// screen font's own glyphs and settle left to right, the way a card resolves
// out of dust on the hub's own panels. No inline script, so this is fine under
// script-src 'self'.
//
// It runs on first paint, and again whenever a heading's text actually
// changes — "Needs you · 3" becoming "Needs you · 2" tumbles, so a count
// moving catches the eye. It does nothing when a poll redraws the same words,
// which on a two-second poll would never stop. On a change only the characters
// that differ tumble; the rest hold still, so the heading stays readable and
// the eye goes to what moved.
//
// Three things keep it safe rather than clever:
// - It scrambles the real text in place. It never blanks the heading first, so
//   a stall leaves a readable heading rather than an empty one.
// - Progress comes from elapsed time, not a frame count, so a throttled or
//   skipped frame cannot strand a heading mid-tumble.
// - A timer at the known end writes the final text whatever the frame loop did.
//
// Accessibility: the final text is the element's accessible name before the
// first frame and is updated the moment a change is seen, so assistive tech
// reads the real words and never the tumbling characters. Under
// prefers-reduced-motion nothing moves: text is swapped straight in. Every
// frame is the same length as its target, so nothing reflows.

const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/\\|<>_-=+*#%".split("");
const SHADES = "░▒▓█".split("");
const CHAR_MS = 150;        // how long one character tumbles
const MAX_TOTAL = 1100;     // no heading takes longer than this
const START_GAP = 80;       // between one heading starting and the next, on first paint
const SHADE_AT = 0.35;      // the last third of a character's tumble is a shade block
const KEEP = /[\s·—–:.,()-]/;   // spaces and punctuation hold the line's shape

export const SELECTOR = ".page__title, .section-head, .sub-head, .glass__name, .rost__cap, .side__cap";

const pick = (list, rand) => list[(rand() * list.length) | 0];

// Which positions tumble. On first paint (from === null), all of them. On a
// change, only where the old and the new text differ.
export function movers(from, to) {
  const out = [];
  for (let i = 0; i < to.length; i++) {
    if (KEEP.test(to[i])) continue;
    if (from === null || from === undefined || from[i] !== to[i]) out.push(i);
  }
  return out;
}

// How long the whole run takes, and the fraction of it at which each mover
// settles. One character's tumble is CHAR_MS; starts are staggered.
export function timing(count) {
  const step = count > 1 ? Math.min(55, (MAX_TOTAL - CHAR_MS) / (count - 1)) : 0;
  const total = CHAR_MS + step * Math.max(0, count - 1);
  const ends = [];
  for (let k = 0; k < count; k++) ends.push((k * step + CHAR_MS) / total);
  return { total, ends };
}

// One frame: the target with the still-tumbling positions replaced. Always the
// target's own length, so nothing reflows; at progress 1 it is the target.
export function frame(target, move, progress, rand = Math.random) {
  const chars = Array.from(target);
  if (progress >= 1 || !move.length) return target;
  const { total, ends } = timing(move.length);
  const at = new Map(move.map((idx, k) => [idx, ends[k]]));
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const end = at.get(i);
    if (end === undefined || progress >= end) { out += chars[i]; continue; }
    out += (end - progress) * total < CHAR_MS * SHADE_AT ? pick(SHADES, rand) : pick(GLYPHS, rand);
  }
  return out;
}

// ---- the DOM half ----

const state = new WeakMap();

export function watch(root = document.body) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

  // Every write goes through here, so the observer can tell our own frames
  // from a real change the page made.
  const put = (el, meta, text) => {
    meta.written = text;
    el.textContent = text;
  };

  function run(el, meta, target, from) {
    if (meta.timer) { clearTimeout(meta.timer); meta.timer = 0; }
    meta.run++;
    const mine = meta.run;
    meta.target = target;
    el.setAttribute("aria-label", target);
    if (reduced.matches) return put(el, meta, target);

    const move = movers(from, target);
    if (!move.length) return put(el, meta, target);
    const { total } = timing(move.length);
    const start = performance.now();

    const finish = () => {
      if (meta.run !== mine) return;
      meta.timer = 0;
      put(el, meta, target);
    };
    const tick = (now) => {
      if (meta.run !== mine) return;          // a newer change took over
      const progress = (now - start) / total;
      if (progress >= 1) return finish();
      put(el, meta, frame(target, move, progress));
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    // The guaranteed finish: the heading lands even if frames never come.
    meta.timer = setTimeout(finish, total + 60);
  }

  function adopt(el, delay) {
    if (state.has(el)) return;
    const text = el.textContent;
    if (!text.trim()) return;
    const meta = { run: 0, timer: 0, target: text, written: text };
    state.set(el, meta);
    if (delay) setTimeout(() => run(el, meta, text, null), delay);
    else run(el, meta, text, null);
  }

  // A heading the page rewrote: tumble from what was there to what is there
  // now. Our own frames are ignored, so this never feeds on itself.
  function changed(el) {
    const meta = state.get(el);
    if (!meta) return adopt(el, 0);
    const now = el.textContent;
    if (now === meta.written || now === meta.target) return;
    run(el, meta, now, meta.target);
  }

  const sweep = (where) => {
    let n = 0;
    where.querySelectorAll(SELECTOR).forEach((el) => adopt(el, n++ * START_GAP));
  };

  sweep(root);
  if (!window.MutationObserver) return;
  new MutationObserver((records) => {
    const seen = new Set();
    for (const record of records) {
      const node = record.target;
      const el = node.nodeType === 1 ? node : node.parentElement;
      if (!el) continue;
      const head = el.closest(SELECTOR);
      if (head) { seen.add(head); continue; }
      if (node.nodeType === 1) sweep(node);   // new markup: pick up its headings
    }
    seen.forEach(changed);
  }).observe(root, { subtree: true, childList: true, characterData: true });
}
