# Agent faces — design

One icon per member of staff, drawn the same on the hub's three screens and
on every page of the web app.

**Status:** short design, for approval.
**Related:** [the tenant home page](2026-12-08-tenant-home-design.md).

## Why

Nine agents in a list are nine lines of monospace text. On the Staff tab,
the Directory, the Home roster and the queue, telling `sentinel` from
`switchboard-lead` means reading. A picture is recognised before it is read.

The hub already draws icons: the three OLED screens stamp `busy`, `idle` or
`warning` beside each agent's name. Those say what an agent is *doing*, not
*who it is* — every busy agent looks identical. Giving each agent its own
icon, and drawing that same icon in the browser, makes one visual identity
for a member of staff whether you are looking at the device or at a page.

## Goals

- Every agent has an icon from the moment it is first reported, with nobody
  doing anything.
- The same icon on the screens and in the browser — one drawing, one
  algorithm, no chance of the two drifting apart.
- The owner can override it where the automatic one does not suit.
- Nothing new to back up, nothing new to serve, no third-party origin.

## Non-goals

- Photographs or uploaded image files.
- An icon for people (hub accounts). They keep the initials chip in the bar.
- Colour. The screens are 1-bit and colour already means state here.

## Anti-goals — a failure even if it works

- **Noise that looks like a bug.** A grid of random pixels that reads as a
  glitch rather than an emblem.
- **An icon that moves.** If an agent's icon changes between polls, the page
  looks broken and the recognition is worth nothing.
- **An icon that hides the state.** On the screens, losing *busy* or
  *failed* at a glance would be a worse trade than any gain in recognition.
- **Two implementations.** The screens drawing one thing and the browser
  another is the failure this design exists to avoid.

## Constraints

- Node ≥ 22.13, `node:sqlite`, no runtime dependencies, no build step.
- Strict CSP: `script-src 'self'`, no third-party origin — so no Gravatar
  and no hosted avatar service.
- View logic stays DOM-free and tested with `node --test`; `app.js` holds
  all the DOM. The screens are Python, tested with their own suite.
- The screens are 128 × 64 per card, 1-bit. The icon slot is at (2, 3) and
  the name starts at x = 22, so an icon is **16 wide** and at most ~13 tall
  (`busy.txt` is 16 × 11, `warning.txt` 16 × 13).

## Approaches considered (chosen by Ethan: B, drawn on the screens too)

- **A — generated only.** An icon derived from the agent's id, no override.
  Smallest, but `sentinel` can never look like a sentinel.
- **B — generated, with a house set to override (chosen).** Every agent gets
  an icon automatically; the owner may pick a drawn emblem instead.
- **C — uploaded images.** A route, files under the data dir, size and type
  limits, bigger backups. The screens could not draw it at all.
- **D — initials chip everywhere.** Cheapest, but it is a label, not an
  icon, and the screens have no font small enough to spare the room.

## The design

### One module, both ends

`hub/public/face.js` — pure, no DOM, no Node APIs, tested with
`node --test`:

| Export | What it gives |
|---|---|
| `FACES` | the named emblems, as 16 × 12 `.`/`#` row strings |
| `sigil(id)` | the generated 16 × 12 grid for an agent id |
| `faceRows(id, name)` | the emblem when `name` is one of `FACES`, else the sigil |
| `facePath(rows)` | one SVG path `d` for the browser |

The browser imports it as `/face.js`. `hub/src/display.js` imports it as
`../public/face.js` and puts the finished rows in the screens' payload, so
**the device never computes an icon** — it stamps what the hub sends with
the `icon()` it already has. That is what keeps the two ends identical: one
algorithm, in one file, with one set of tests. The screens endpoint is
loopback-only on this machine, so the extra ~200 bytes an agent cost
nothing.

### The generated icon

A logical **8 × 6** grid, mirrored down the middle, so four columns of bits
make a symmetric emblem — symmetry is what makes arbitrary bits read as
designed rather than as noise. Twenty-four bits, taken from FNV-1a over the
agent's **id**, not its name, so renaming an agent does not change its face.
One 32-bit word covers it; no crypto import, same answer in Node and in the
browser.

Rendered at 2× into the 16 × 12 slot, so the pixels are chunky and read at
icon size, on the glass and on the screens alike.

### The house set

A dozen emblems hand-drawn at 16 × 12 in the same `.`/`#` text the screens
already use:

    shield · eye · wrench · ledger · antenna · flask
    gear   · key · stack  · clock  · star    · moon

**Built differently from the design, and on purpose.** The design put the
emblems in `display/art/faces/` and mirrored them into `face.js` with a
generator and a drift test. Once the hub was the one computing the pixels,
Python stopped reading face art at all: the screens are handed rows of
`.`/`#` over `/api/display` and stamp them. So the emblems live only in
`hub/public/face.js` — one copy, no generator, no drift test, nothing that
can fall out of step.

### Where it stores

`profiles` gains one column:

    ALTER TABLE profiles ADD COLUMN face TEXT;

`NULL` means the generated icon. Any other value is a name from `FACES`; the
server rejects a name it does not know, so a bad client cannot write a face
that renders as nothing. `decorate()` adds `face` to each public agent, and
`POST /api/profile` accepts it beside `kind` and the rest. The face is kept
whatever the kind, because equipment shows in the Directory too.

The owner picks it in the staff profile dialog, where the first choice is
**Automatic** (the generated icon) and the rest are the set, each shown as
itself.

### Where it draws

In the browser, one helper at three sizes:

| Where | Size |
|---|---|
| Directory panel head | lg (32px) |
| Staff card | md (24px) |
| Home roster rail | sm (18px) |
| Home queue row | sm (18px) |
| Directory table row | sm (18px) |
| Staff rows view | sm (18px) |
| Memo and agent pickers | sm (18px) |

**Not done:** conversation and handoff lines carry no face. Those lines hold
a name and nothing else — the ledger does not record which agent wrote them
— so giving them a face means threading an agent id through `handoffs.js`
and the ledger. Worth doing, but it is its own change.

On rows that carry a state, the face goes **beside** the busy/idle/failed
glyph, never instead of it.

On the screens, the face takes the icon slot — that is the whole point — but
not at the cost of the state:

- **busy**: the agent's face, and it keeps the dot orbiting it.
- **idle**: the agent's face.
- **failed**: the warning icon, unchanged, still blinking its `!`.

A failure is the one thing on those screens that must never be missed, so it
keeps the icon that means failure.

### Accessibility

In the browser the face is decorative — `aria-hidden="true"` — because the
agent's name is always beside it. The picker's buttons carry real names
("Automatic", "Shield", …) and the usual focus ring.

## Designer's calls (check these)

- **The screens trade the idle icon for the face.** Idle is then carried by
  the status line alone ("idle"), while busy keeps its orbiting dot and a
  failure keeps the warning. This is the one place the change takes
  something away.
- **Mirrored, not free.** A free grid gives more variety but reads as noise.
- **Hashed from the id, not the name**, so a face survives a rename.
- **The hub sends the pixels, the device stamps them.** The alternative —
  the same algorithm written twice, once in JS and once in Python — is the
  anti-goal above.
- **16 × 12**, between the existing `busy.txt` (11) and `warning.txt` (13).

## Left to the builder

- The exact bits of the twelve emblems.
- Whether the picker is a radio group or buttons (whichever gets the focus
  ring and arrow keys for free).
