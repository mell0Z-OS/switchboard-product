// The heading scramble's pure half (public/scramble.js). The DOM half, watch(),
// is checked in a browser: headless Chrome starves requestAnimationFrame.
import { test } from "node:test";
import assert from "node:assert/strict";
import { frame, movers, timing } from "../public/scramble.js";

test("first paint tumbles every character but the kept ones", () => {
  assert.deepEqual(movers(null, "AB C"), [0, 1, 3]);
});

test("a changed heading tumbles only what differs", () => {
  assert.deepEqual(movers("Needs you · 3", "Needs you · 2"), [12]);
});

test("identical text tumbles nothing", () => {
  assert.deepEqual(movers("Needs you · 3", "Needs you · 3"), []);
});

test("a frame is always the target's length and keeps the settled characters", () => {
  const out = frame("Needs you · 3", [12], 0.5);
  assert.equal(out.length, 13);
  assert.equal(out.slice(0, 12), "Needs you · ");
  assert.notEqual(out, "Needs you · 3");
});

test("the last frame is the target itself", () => {
  assert.equal(frame("Needs you · 3", [12], 1), "Needs you · 3");
  assert.equal(frame("Needs you · 3", [], 0.1), "Needs you · 3");
});

test("no heading takes longer than the cap, however long it is", () => {
  const long = "A".repeat(80);
  assert.ok(timing(movers(null, long).length).total <= 1100);
  assert.equal(frame(long, movers(null, long), 1), long);
});
