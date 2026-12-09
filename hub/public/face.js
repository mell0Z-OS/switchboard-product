// An agent's face: the one icon that stands for a member of staff, drawn the
// same on the hub's three screens and on every page here.
//
// This module is the only place a face is worked out. The page imports it as
// /face.js; hub/src/display.js imports it as ../public/face.js and puts the
// finished rows in what the screens poll for, so the device never computes an
// icon — it stamps what it is given with the icon() it already has. One
// algorithm, in one file, is what keeps the glass and the glass panels the
// same. There is no DOM in here, so it runs under `node --test` too.
//
// A face is 16 x 12 of "#" (lit) and "." (dark): the same plain-text grid the
// screens' own art uses (display/art/*.txt), and the same 16-wide icon slot a
// card leaves at (2, 3), between busy.txt's 11 rows and warning.txt's 13.
//
// With no emblem chosen, the face is generated from the agent's id: a logical
// 8 x 6 grid mirrored down the middle, drawn at 2x. Three things matter about
// that, and each is pinned by a test:
// - It is mirrored. Free bits read as a glitch; symmetric bits read as a mark
//   somebody drew.
// - It comes from the id the floor reports, never the display name, so
//   renaming an agent does not change its face.
// - It is drawn in 2 x 2 blocks, so it still reads at 18px in a dense row and
//   on a 1-bit panel.

export const W = 16;
export const H = 12;

const COLS = W / 2 / 2;   // 4 free columns: half the logical width, which is half W
const ROWS = H / 2;       // 6 logical rows

// The house set: emblems for the roles this lab actually has — a sentinel
// carries a shield, a registrar keeps a ledger — for when the generated mark
// does not suit. Drawn here rather than in display/art/ because the hub sends
// the screens the pixels, so these are read by one program, not two, and
// cannot fall out of step with a second copy.
export const FACES = {
  shield: [
    "..############..",
    ".##############.",
    ".##..........##.",
    ".##..######..##.",
    ".##..######..##.",
    ".##..........##.",
    ".##############.",
    "..############..",
    "...##########...",
    "....########....",
    "......####......",
    ".......##.......",
  ],
  eye: [
    "................",
    ".....######.....",
    "...##########...",
    "..####....####..",
    ".###..####..###.",
    "###..######..###",
    "###..######..###",
    ".###..####..###.",
    "..####....####..",
    "...##########...",
    ".....######.....",
    "................",
  ],
  wrench: [
    "..####..........",
    ".##..##.........",
    ".##..##.........",
    ".######.........",
    "..####..........",
    "...####.........",
    "....####........",
    ".....####.......",
    "......####......",
    ".......####.....",
    "........####....",
    ".........###....",
  ],
  ledger: [
    "..############..",
    "..#..........#..",
    "..#..######..#..",
    "..#..........#..",
    "..#..######..#..",
    "..#..........#..",
    "..#..######..#..",
    "..#..........#..",
    "..#..####....#..",
    "..#..........#..",
    "..############..",
    "................",
  ],
  antenna: [
    ".#............#.",
    "..#....##....#..",
    ".#.#...##...#.#.",
    "..#.#..##..#.#..",
    ".....#.##.#.....",
    ".......##.......",
    ".......##.......",
    ".......##.......",
    "......####......",
    ".....######.....",
    "....########....",
    "................",
  ],
  flask: [
    ".....######.....",
    ".......##.......",
    ".......##.......",
    "......####......",
    "......####......",
    ".....######.....",
    "....########....",
    "...##########...",
    "...##########...",
    "...##########...",
    "....########....",
    "................",
  ],
  gear: [
    "....##....##....",
    "....##....##....",
    "..############..",
    "..############..",
    "######....######",
    "######....######",
    "######....######",
    "######....######",
    "..############..",
    "..############..",
    "....##....##....",
    "....##....##....",
  ],
  key: [
    "................",
    "....####........",
    "...##..##.......",
    "..##....##......",
    "..##....##......",
    "...##..##.......",
    "....####........",
    ".....##########.",
    ".......#..#..#..",
    ".......#..#..#..",
    "................",
    "................",
  ],
  clock: [
    ".....######.....",
    "...####..####...",
    "..##...##...##..",
    ".##....##....##.",
    ".##....##....##.",
    ".##....#####.##.",
    ".##..........##.",
    "..##........##..",
    "...####..####...",
    ".....######.....",
    "................",
    "................",
  ],
  stack: [
    "................",
    "..############..",
    "..#..........#..",
    "..#.##.......#..",
    "..############..",
    "..#..........#..",
    "..#.##.......#..",
    "..############..",
    "..#..........#..",
    "..#.##.......#..",
    "..############..",
    "................",
  ],
  moon: [
    "........###.....",
    "......#####.....",
    ".....#####......",
    "....#####.......",
    "....####........",
    "....####........",
    "....####........",
    "....#####.......",
    ".....#####......",
    "......#####.....",
    "........###.....",
    "................",
  ],
  star: [
    ".......##.......",
    "......####......",
    "......####......",
    ".##############.",
    "..############..",
    "...##########...",
    "....########....",
    "...##########...",
    "..####....####..",
    ".###........###.",
    ".##..........##.",
    "................",
  ],
};

export const FACE_NAMES = Object.keys(FACES);

// FNV-1a over the id. Small, dependency-free, and the same answer in Node and
// in the browser, which is the whole requirement: 24 bits is one word.
function hash(id) {
  let h = 0x811c9dc5;
  const s = String(id);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// The generated face for an agent id: 16 x 12, mirrored, in 2 x 2 blocks.
export function sigil(id) {
  const bits = hash(id);
  const rows = [];
  for (let y = 0; y < ROWS; y++) {
    let half = "";
    for (let x = 0; x < COLS; x++) half += (bits >>> (y * COLS + x)) & 1 ? "##" : "..";
    // The right half is the left one back to front, which is what makes the
    // bits look drawn rather than spilled.
    const line = half + [...half].reverse().join("");
    rows.push(line, line);
  }
  return rows;
}

// What to draw for an agent: the emblem it was given, or its generated face.
// An unknown name falls back rather than drawing nothing, so a face is never
// missing however the profile was written.
export function faceRows(id, name = null) {
  return (name && FACES[name]) || sigil(id);
}

// One SVG path for a whole face: each run of lit pixels in a row is one
// rectangle, so a face is a single element rather than sixty-four.
export function facePath(rows) {
  let d = "";
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (row[x] !== "#") { x++; continue; }
      let run = 0;
      while (row[x + run] === "#") run++;
      d += `M${x} ${y}h${run}v1h-${run}z`;
      x += run;
    }
  });
  return d;
}
