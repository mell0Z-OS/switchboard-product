// An agent's face (public/face.js): the generated icon, the house set, and
// the SVG path the browser draws. No DOM in any of it, so the hub's display
// feed can import the same module the page does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FACES, FACE_NAMES, H, W, faceRows, facePath, sigil } from "../public/face.js";

const shaped = (rows) => rows.length === H && rows.every((r) => r.length === W && /^[.#]+$/.test(r));

test("a generated face is a 16 x 12 grid of lit and dark pixels", () => {
  assert.ok(shaped(sigil("hq/sentinel")));
});

test("a generated face is mirrored, so arbitrary bits read as an emblem", () => {
  for (const row of sigil("hq/registrar")) assert.equal(row, [...row].reverse().join(""));
});

test("a generated face is drawn in 2 x 2 blocks, so it reads at icon size", () => {
  const rows = sigil("hq/operator");
  for (let y = 0; y < H; y += 2) {
    assert.equal(rows[y], rows[y + 1], `rows ${y} and ${y + 1} differ`);
    for (let x = 0; x < W; x += 2) assert.equal(rows[y][x], rows[y][x + 1], `columns ${x} and ${x + 1} of row ${y} differ`);
  }
});

test("the same agent always gets the same face, and two agents do not share one", () => {
  assert.deepEqual(sigil("hq/sentinel"), sigil("hq/sentinel"));
  assert.notDeepEqual(sigil("hq/sentinel"), sigil("hq/operator"));
});

test("a face is pinned to the id, so renaming an agent does not change it", () => {
  // The id the floor reports, not the display name the owner types.
  assert.deepEqual(faceRows("hq/sentinel"), faceRows("hq/sentinel"));
  assert.notDeepEqual(faceRows("hq/sentinel"), faceRows("pi/sentinel"));
});

test("a face never comes out blank or solid, whatever the id", () => {
  for (const id of ["hq/a", "hq/sentinel", "pi/mell0z-digest", "x/y", "hq/switchboard-lead"]) {
    const lit = sigil(id).join("").split("").filter((c) => c === "#").length;
    assert.ok(lit > 16 && lit < W * H - 16, `${id} lit ${lit} of ${W * H}`);
  }
});

test("every emblem in the house set is the same shape as a generated one", () => {
  assert.ok(FACE_NAMES.length >= 8);
  for (const name of FACE_NAMES) assert.ok(shaped(FACES[name]), `${name} is not ${W} x ${H}`);
});

test("a named emblem is used when it is one of ours, and ignored when it is not", () => {
  assert.deepEqual(faceRows("hq/sentinel", "shield"), FACES.shield);
  assert.deepEqual(faceRows("hq/sentinel", "not-an-emblem"), sigil("hq/sentinel"));
  assert.deepEqual(faceRows("hq/sentinel", null), sigil("hq/sentinel"));
});

test("the path draws one rectangle per run of lit pixels, and nothing for none", () => {
  assert.equal(facePath(["..", ".."]), "");
  assert.equal(facePath(["##", ".."]), "M0 0h2v1h-2z");
  assert.equal(facePath(["#.", ".#"]), "M0 0h1v1h-1zM1 1h1v1h-1z");
});
