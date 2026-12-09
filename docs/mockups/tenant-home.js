/* Number scramble for titles and headings.
   Characters tumble through the screen font's own glyphs and settle left to
   right, the way a card resolves out of dust on Square B. No inline script, so
   this is fine under script-src 'self'.

   It runs on first paint, and again whenever a heading's text actually
   changes — NEEDS YOU · 3 becoming NEEDS YOU · 2 tumbles, so a count moving
   catches the eye. It does not run when a poll redraws the same words, which
   on a two-second poll would never stop. On a change only the characters that
   differ tumble; the rest hold still, so the heading stays readable and the
   eye goes to what moved.

   Three things keep it safe rather than clever:
   - It scrambles the real text in place. It never blanks the heading first, so
     a stall leaves a readable heading rather than an empty one.
   - Progress comes from elapsed time, not a frame count, so a throttled or
     skipped frame cannot strand a heading mid-tumble.
   - A timer at the known end writes the final text whatever the frame loop did.

   Accessibility: the final text is the element's accessible name before the
   first frame and is updated the moment a change is seen, so assistive tech
   reads the real words and never the tumbling characters. Under
   prefers-reduced-motion nothing moves: text is swapped straight in. Every
   frame is the same length as its target, so nothing reflows. */
(function () {
  "use strict";

  var GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/\\|<>_-=+*#%".split("");
  var SHADES = "░▒▓█".split("");         // ░ ▒ ▓ █
  var CHAR_MS = 150;          // how long one character tumbles
  var MAX_TOTAL = 1100;       // no heading takes longer than this
  var START_GAP = 80;         // between one heading starting and the next, on first paint
  var KEEP = /[\s·—–:.,()-]/;                 // spaces and punctuation hold the line's shape

  var SELECTOR = ".page__title, .section-head, .sub-head, .glass__name, .rost__cap, .side__cap";

  var state = new WeakMap();
  var reduced = window.matchMedia("(prefers-reduced-motion: reduce)");

  function pick(list) { return list[(Math.random() * list.length) | 0]; }

  function put(el, meta, text) {           // every write goes through here, so the
    meta.written = text;                   // observer can tell our frames from a
    el.textContent = text;                 // real change made by the page
  }

  /* Which positions should tumble. On first paint, all of them. On a change,
     only where the old and new text differ. */
  function movers(from, to) {
    var out = [];
    for (var i = 0; i < to.length; i++) {
      if (KEEP.test(to[i])) continue;
      if (from === null || from[i] !== to[i]) out.push(i);
    }
    return out;
  }

  function scramble(el, meta, target, from) {
    if (meta.timer) { clearTimeout(meta.timer); meta.timer = 0; }
    meta.run++;
    var run = meta.run;
    meta.target = target;
    if (!el.hasAttribute("data-no-label")) el.setAttribute("aria-label", target);

    if (reduced.matches) { put(el, meta, target); return; }

    var chars = Array.from(target);
    var move = movers(from, target);
    if (!move.length) { put(el, meta, target); return; }

    var step = move.length > 1 ? Math.min(55, (MAX_TOTAL - CHAR_MS) / (move.length - 1)) : 0;
    var endAt = {};
    move.forEach(function (idx, k) { endAt[idx] = k * step + CHAR_MS; });
    var total = CHAR_MS + step * (move.length - 1);
    var start = performance.now();

    function finish() {
      if (meta.run !== run) return;
      meta.timer = 0;
      put(el, meta, target);
    }

    function frame(now) {
      if (meta.run !== run) return;            // a newer change took over
      var t = now - start;
      if (t >= total) { finish(); return; }
      var out = "";
      for (var i = 0; i < chars.length; i++) {
        var done = !(i in endAt) || t >= endAt[i];
        if (done) { out += chars[i]; continue; }
        out += (endAt[i] - t) < CHAR_MS * 0.35 ? pick(SHADES) : pick(GLYPHS);
      }
      put(el, meta, out);
      requestAnimationFrame(frame);
    }

    requestAnimationFrame(frame);
    meta.timer = setTimeout(finish, total + 60);
  }

  function adopt(el, delay) {
    if (state.has(el)) return;
    var text = el.textContent;
    if (!text.trim()) return;
    var meta = { run: 0, timer: 0, target: text, written: text };
    state.set(el, meta);
    if (delay) setTimeout(function () { scramble(el, meta, text, null); }, delay);
    else scramble(el, meta, text, null);
  }

  /* A heading the page rewrote: scramble from what was there to what is there
     now. Our own frames are ignored, so this never feeds on itself. */
  function changed(el) {
    var meta = state.get(el);
    if (!meta) { adopt(el, 0); return; }
    var now = el.textContent;
    if (now === meta.written || now === meta.target) return;
    scramble(el, meta, now, meta.target);
  }

  function sweep(root) {
    var n = 0;
    (root || document).querySelectorAll(SELECTOR).forEach(function (el) { adopt(el, n++ * START_GAP); });
  }

  function watch() {
    if (!window.MutationObserver) return;
    new MutationObserver(function (records) {
      var seen = [];
      for (var i = 0; i < records.length; i++) {
        var node = records[i].target;
        var el = (node.nodeType === 1 ? node : node.parentElement);
        if (!el) continue;
        var head = el.closest(SELECTOR);
        if (head) { if (seen.indexOf(head) < 0) seen.push(head); continue; }
        if (node.nodeType === 1) sweep(node);          // new markup: pick up any headings in it
      }
      seen.forEach(changed);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  }

  function go() { sweep(); watch(); }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go);
  else go();
})();
