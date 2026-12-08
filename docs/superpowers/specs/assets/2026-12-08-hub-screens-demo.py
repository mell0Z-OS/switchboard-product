# REFERENCE SKETCH ONLY, not product code. The approved look for the hub screens,
# as watched on tenant-seeder-1 on 2026-12-08. Run on the Pi: sudo python3 - < this file.
# It writes /dev/i2c-1 directly; stop switchboard-display and tenant-seeder-oled first.
import os, fcntl, time, math, random, json
FONT_JSON = '{" ": [0, 0, 0, 0, 0, 0, 0, 0], "!": [4, 4, 4, 4, 4, 0, 4, 0], "\\"": [10, 10, 10, 0, 0, 0, 0, 0], "#": [10, 10, 31, 10, 31, 10, 10, 0], "$": [4, 30, 5, 14, 20, 15, 4, 0], "%": [19, 19, 8, 4, 2, 25, 25, 0], "&": [6, 9, 5, 2, 21, 9, 22, 0], "\'": [4, 4, 2, 0, 0, 0, 0, 0], "(": [8, 4, 2, 2, 2, 4, 8, 0], ")": [2, 4, 8, 8, 8, 4, 2, 0], "*": [0, 4, 21, 14, 21, 4, 0, 0], "+": [0, 4, 4, 31, 4, 4, 0, 0], ",": [0, 0, 0, 0, 6, 6, 2, 0], "-": [0, 0, 0, 31, 0, 0, 0, 0], ".": [0, 0, 0, 0, 0, 6, 6, 0], "/": [16, 16, 8, 4, 2, 1, 1, 0], "0": [14, 17, 25, 21, 19, 17, 14, 0], "1": [4, 6, 4, 4, 4, 4, 14, 0], "2": [14, 17, 16, 8, 4, 2, 31, 0], "3": [15, 16, 16, 14, 16, 16, 15, 0], "4": [8, 12, 10, 9, 31, 8, 8, 0], "5": [31, 1, 15, 16, 16, 17, 14, 0], "6": [12, 2, 1, 15, 17, 17, 14, 0], "7": [31, 16, 8, 4, 2, 2, 2, 0], "8": [14, 17, 17, 14, 17, 17, 14, 0], "9": [14, 17, 17, 30, 16, 8, 6, 0], ":": [0, 6, 6, 0, 0, 6, 6, 0], ";": [0, 6, 6, 0, 6, 6, 2, 0], "<": [8, 4, 2, 1, 2, 4, 8, 0], "=": [0, 0, 31, 0, 31, 0, 0, 0], ">": [2, 4, 8, 16, 8, 4, 2, 0], "?": [14, 17, 16, 8, 4, 0, 4, 0], "@": [14, 17, 29, 21, 29, 1, 14, 0], "A": [14, 17, 17, 31, 17, 17, 17, 0], "B": [15, 17, 17, 15, 17, 17, 15, 0], "C": [14, 17, 1, 1, 1, 17, 14, 0], "D": [7, 9, 17, 17, 17, 9, 7, 0], "E": [31, 1, 1, 15, 1, 1, 31, 0], "F": [31, 1, 1, 15, 1, 1, 1, 0], "G": [14, 17, 1, 29, 17, 17, 14, 0], "H": [17, 17, 17, 31, 17, 17, 17, 0], "I": [14, 4, 4, 4, 4, 4, 14, 0], "J": [28, 8, 8, 8, 8, 9, 6, 0], "K": [17, 9, 5, 3, 5, 9, 17, 0], "L": [1, 1, 1, 1, 1, 1, 31, 0], "M": [17, 27, 21, 21, 17, 17, 17, 0], "N": [17, 17, 19, 21, 25, 17, 17, 0], "O": [14, 17, 17, 17, 17, 17, 14, 0], "P": [15, 17, 17, 15, 1, 1, 1, 0], "Q": [14, 17, 17, 17, 21, 9, 22, 0], "R": [15, 17, 17, 15, 5, 9, 17, 0], "S": [30, 1, 1, 14, 16, 16, 15, 0], "T": [31, 4, 4, 4, 4, 4, 4, 0], "U": [17, 17, 17, 17, 17, 17, 14, 0], "V": [17, 17, 17, 17, 17, 10, 4, 0], "W": [17, 17, 17, 21, 21, 27, 17, 0], "X": [17, 17, 10, 4, 10, 17, 17, 0], "Y": [17, 17, 10, 4, 4, 4, 4, 0], "Z": [31, 16, 8, 4, 2, 1, 31, 0], "[": [14, 2, 2, 2, 2, 2, 14, 0], "\\\\": [1, 1, 2, 4, 8, 16, 16, 0], "]": [14, 8, 8, 8, 8, 8, 14, 0], "^": [4, 10, 17, 0, 0, 0, 0, 0], "_": [0, 0, 0, 0, 0, 0, 0, 63], "`": [2, 4, 0, 0, 0, 0, 0, 0], "a": [0, 0, 14, 16, 30, 17, 30, 0], "b": [1, 1, 13, 19, 17, 17, 15, 0], "c": [0, 0, 14, 17, 1, 17, 14, 0], "d": [16, 16, 22, 25, 17, 17, 30, 0], "e": [0, 0, 14, 17, 31, 1, 14, 0], "f": [12, 18, 2, 7, 2, 2, 2, 0], "g": [0, 0, 30, 17, 17, 30, 16, 14], "h": [1, 1, 13, 19, 17, 17, 17, 0], "i": [4, 0, 6, 4, 4, 4, 14, 0], "j": [8, 0, 12, 8, 8, 8, 8, 6], "k": [1, 1, 9, 5, 3, 5, 9, 0], "l": [6, 4, 4, 4, 4, 4, 14, 0], "m": [0, 0, 11, 21, 21, 21, 21, 0], "n": [0, 0, 13, 19, 17, 17, 17, 0], "o": [0, 0, 14, 17, 17, 17, 14, 0], "p": [0, 0, 13, 19, 17, 17, 15, 1], "q": [0, 0, 22, 25, 17, 17, 30, 16], "r": [0, 0, 13, 19, 1, 1, 1, 0], "s": [0, 0, 30, 1, 14, 16, 15, 0], "t": [0, 2, 15, 2, 2, 18, 12, 0], "u": [0, 0, 17, 17, 17, 25, 22, 0], "v": [0, 0, 17, 17, 17, 10, 4, 0], "w": [0, 0, 17, 17, 21, 21, 10, 0], "x": [0, 0, 17, 10, 4, 10, 17, 0], "y": [0, 0, 17, 17, 17, 10, 4, 2], "z": [0, 0, 31, 8, 4, 2, 31, 0], "{": [12, 2, 2, 1, 2, 2, 12, 0], "|": [4, 4, 4, 4, 4, 4, 4, 4], "}": [6, 8, 8, 16, 8, 8, 6, 0], "~": [0, 0, 22, 13, 0, 0, 0, 0]}'
A_LEFT = False  # Square A sits to the RIGHT of the strip
FPS, SECS = 16, 75
R = random.Random()
SW, SH = 32, 128         # strip, portrait
AW, AH = 128, 64         # square A

def rd(n): return int(open('/sys/class/net/eth0/statistics/'+n).read())
def bnow(): return rd('rx_bytes') + rd('tx_bytes')
level = 0.0; last_b = bnow(); last_t = time.monotonic(); rate = 0.0

# ---------- square A frame helpers ----------
def apx(buf, x, y, on=1):
    x, y = int(round(x)), int(round(y))
    if not A_LEFT: x = AW - 1 - x
    if 0 <= x < AW and 0 <= y < AH:
        if on: buf[(y >> 3) * AW + x] |= 1 << (y & 7)
        else:  buf[(y >> 3) * AW + x] &= ~(1 << (y & 7)) & 0xFF
def arect(buf, x0, y0, x1, y1, on=1):
    for y in range(int(round(y0)), int(round(y1))):
        for x in range(int(round(x0)), int(round(x1))): apx(buf, x, y, on)
S = 1.25
def U(u): return 64 + (u - 24) * S
def V(u): return 32 + (u - 24) * S
CORD_Y = [V(16), V(24), V(32)]                      # 22, 32, 42
JL = [(U(13.5), V(13.5 + 8*i), U(18.5), V(18.5 + 8*i)) for i in range(3)]
JR = [(U(29.5), V(13.5 + 8*i), U(34.5), V(18.5 + 8*i)) for i in range(3)]
BAR = (U(21), V(12), U(27), V(36))
LEFT_END, RIGHT_START = JL[0][0], JR[0][2]

def jack(buf, j, mode):  # mode 0 solid, 1 hollow+dot
    x0, y0, x1, y1 = j
    arect(buf, x0, y0, x1, y1, 1)
    for (cx, cy) in ((x0, y0), (x1-1, y0), (x0, y1-1), (x1-1, y1-1)): apx(buf, cx, cy, 0)
    if mode:
        arect(buf, x0+1, y0+1, x1-1, y1-1, 0)
        mx, my = (x0+x1)/2 - 1, (y0+y1)/2 - 1
        arect(buf, mx, my, mx+2, my+2, 1)

def logo(buf):
    # open frame, stroke 3px: M18 41 H7 V7 H41 V41 H30
    h = 1.5
    for (a, b, c, d) in ((7, 41, 18, 41), (7, 7, 7, 41), (7, 7, 41, 7), (41, 7, 41, 41), (30, 41, 41, 41)):
        arect(buf, min(U(a), U(c)) - h, min(V(b), V(d)) - h, max(U(a), U(c)) + h, max(V(b), V(d)) + h, 1)
    # clear a moat inside the frame so cords stop at it cleanly
    arect(buf, U(7)+h, V(7)+h, U(41)-h, V(41)-h, 0)
    arect(buf, *BAR, 1)

# ---------- strip helpers ----------
def spx(fb, x, y):
    x, y = int(round(x)), int(round(y))
    if 0 <= x < SW and 0 <= y < SH: fb[y][x] = 1
def fade_ok(y):
    if y > 22: return True
    return R.random() < max(0.0, y / 22.0) ** 1.4

class Dust:
    def __init__(s, i): s.i = i; s.on = i < 10; s.reset(R.uniform(0, SH))
    def reset(s, y): s.x = R.uniform(0, SW-1); s.y = y; s.vy = R.uniform(0.12, 0.45); s.ph = R.uniform(0, 6.28); s.on = True
    def step(s, t, n, sp):
        if not s.on:
            if s.i < n: s.reset(SH + R.uniform(1, 30))
            return
        s.y -= s.vy * sp * 1.5; s.x += 0.15 * math.sin(t * 0.07 + s.ph)
        if s.y < 0:
            if s.i < n: s.reset(SH + 1)
            else: s.on = False
    def draw(s, fb):
        if s.on and fade_ok(s.y): spx(fb, s.x, s.y)

class Packet:
    def __init__(s, i): s.i = i; s.on = False; s.trail = []
    def reset(s):
        s.x0 = R.uniform(4, SW-5); s.y = SH + R.uniform(2, 40); s.vy = R.uniform(1.4, 3.2)
        s.amp = R.uniform(0, 3.0); s.ph = R.uniform(0, 6.28); s.big = R.random() < 0.45; s.trail = []; s.on = True
    def x(s): return s.x0 + s.amp * math.sin(s.y * 0.09 + s.ph)
    def step(s, t, n, sp):
        if not s.on:
            if s.i < n: s.reset()
            return
        s.trail.insert(0, (s.x(), s.y)); del s.trail[10:]
        s.y -= s.vy * sp
        if s.y < -14:
            if s.i < n: s.reset()
            else: s.on = False
    def draw(s, fb):
        if not s.on: return
        x, y = s.x(), s.y
        if fade_ok(y):
            spx(fb, x, y); spx(fb, x+1, y)
            if s.big: spx(fb, x, y+1); spx(fb, x+1, y+1)
        for i, (tx, ty) in enumerate(s.trail):
            if i % 2 == 1 and R.random() < 1 - i / 11 and fade_ok(ty): spx(fb, tx, ty + 1)

class Lane:
    def __init__(s, x, sp, ph): s.cx, s.sp, s.ph = x, sp, ph; s.off = 0.0
    def step(s, m): s.off = (s.off + s.sp * m * 1.5) % 7
    def draw(s, fb, t):
        for k in range(-1, SH // 7 + 2):
            y = k * 7 - s.off + 7
            x = s.cx + 2.5 * math.sin(y * 0.045 + t * 0.045 + s.ph)
            if fade_ok(y): spx(fb, x, y); spx(fb, x, y+1)

K = 1.31                 # one square row = 1.31 strip rows (0.23 mm vs 0.175 mm pitch)
Y0 = SH / 2 - 32 * K     # squares centred vertically on the strip
class Merge:
    # continues a speck that just left a square's edge: same frame, same height, same speed
    def __init__(s, ya, vxa, vya, big, from_left, over=0.0):
        s.dir = 1 if from_left else -1
        s.x = (over * K) if from_left else (SW - 1 - over * K)
        s.y = Y0 + ya * K; s.vx = abs(vxa) * K; s.vy = vya * K; s.big = big; s.trail = []
    def step(s):
        s.trail.insert(0, (s.x, s.y)); del s.trail[6:]
        s.x += s.vx * s.dir; s.y += s.vy
        s.vx *= 0.88; s.vy = max(s.vy - 0.16, -3.0)
        if s.x < 0: s.x = 0; s.vx = 0
        if s.x > SW - 1: s.x = SW - 1; s.vx = 0
    def alive(s): return s.y > -10
    def draw(s, fb):
        if fade_ok(s.y):
            spx(fb, s.x, s.y)
            if s.big: spx(fb, s.x + s.dir, s.y); spx(fb, s.x, s.y + 1)
        for i, (tx, ty) in enumerate(s.trail):
            if i % 2 == 1 and fade_ok(ty): spx(fb, tx, ty)

# ---------- square A actors ----------
class Call:
    # pulse in on a left cord -> left jack seats -> notch crosses bar -> right jack seats -> pulse out
    def __init__(s):
        s.L = R.randrange(3); s.Rj = R.randrange(3); s.x = -8.0; s.stage = 0; s.t = 0
    def step(s, flash, merges):
        if s.stage == 0:
            s.x += 4
            if s.x >= LEFT_END - 6: s.stage, s.t = 1, 0
        elif s.stage in (1, 2, 3):
            s.t += 1
            if s.t >= 6: s.stage += 1; s.t = 0
            if s.stage == 4: s.x = RIGHT_START
        elif s.stage == 4:
            s.x += 4
            if s.x + 5 >= AW:
                merges.append(Merge(CORD_Y[s.Rj], 4, 0, True, A_LEFT, s.x + 5 - AW)); s.stage = 5
        if s.stage == 1: flash[s.L] = 1
        if s.stage == 3: flash[3 + s.Rj] = 1
    def draw(s, buf):
        if s.stage in (0, 4):
            y = CORD_Y[s.L if s.stage == 0 else s.Rj]
            for k in range(6):
                apx(buf, s.x + k, y)
            apx(buf, s.x + 5, y - 1); apx(buf, s.x + 5, y + 1); apx(buf, s.x + 4, y - 1); apx(buf, s.x + 4, y + 1)
        if s.stage == 2:  # dark notch travelling through the bar
            y0, y1 = (JL[s.L][1] + JL[s.L][3]) / 2, (JR[s.Rj][1] + JR[s.Rj][3]) / 2
            y = y0 + (y1 - y0) * s.t / 5
            arect(buf, BAR[0] + 2, y - 1, BAR[2] - 2, y + 1, 0)

class ADust:
    def __init__(s): s.reset(R.uniform(0, AW))
    def reset(s, x=-2):
        s.x = x; s.y = R.uniform(1, AH-2); s.vx = R.uniform(0.6, 1.6); s.tgt = R.choice(CORD_Y + [s.y])
    def step(s, merges):
        s.x += s.vx; dy = 0.0
        if s.x > 92: dy = (s.tgt - s.y) * 0.06; s.y += dy; s.vx *= 1.03     # converge onto the outgoing cords
        if s.x >= AW:
            merges.append(Merge(s.y, s.vx, dy, False, A_LEFT, s.x - AW)); s.reset()
    def draw(s, buf):
        if 39 < s.x < 89 and 7 < s.y < 57: return                   # keep the logo clean
        apx(buf, s.x, s.y)


# ---------- square B: one agent card at a time ----------
FONT = json.loads(FONT_JSON)
def bpx(buf, x, y):
    if 0 <= x < 128 and 0 <= y < 64: buf[(y >> 3) * 128 + x] |= 1 << (y & 7)
def btext(buf, x, y, s, k=1):
    for ch in s:
        rows = FONT.get(ch, FONT['?'])
        for r, bits in enumerate(rows):
            for c in range(6):
                if bits >> c & 1:
                    for a in range(k):
                        for b in range(k): bpx(buf, x + c*k + a, y + r*k + b)
        x += 6 * k
ICONS = {
 'busy': ["......####......", ".....######.....", ".....######.....", ".....######.....", "......####......",
          ".......##.......", "...##########...", "..############..", ".##############.", ".##############.", ".##############."],
 'idle': ["......####......", ".....#....#.....", ".....#....#.....", ".....#....#.....", "......####......",
          ".......##.......", "...##########...", "..#..........#..", ".#............#.", ".#............#.", ".##############."],
 'fail': [".......##.......", "......####......", "......#..#......", ".....#.##.#.....", ".....#.##.#.....", "....#..##..#....",
          "....#..##..#....", "...#...##...#...", "...#........#...", "..#....##....#..", "..#....##....#..", ".#............#.", ".##############."],
}
def wrap(s, n=21):
    out, line = [], ''
    for w in s.split():
        if len(line) + len(w) + (1 if line else 0) > n: out.append(line); line = w
        else: line = (line + ' ' + w) if line else w
    out.append(line); return out[:2]
CARDS = [("SCOUT", "busy", "drafting the weekly network report", "busy 4m"),
         ("LEDGER", "busy", "reconciling November invoices", "busy 12m"),
         ("INDEXER", "idle", "waiting for work", "idle"),
         ("COURIER", "fail", "stopped on its own", "failed 2m ago")]
HOLD, SLIDE = int(6.5 * FPS), int(0.6 * FPS)
def ease(u): return 1 - (1 - u) ** 3
def draw_card(buf, card, ox, age, f):
    name, kind, job, status = card
    icon = ICONS[kind]
    blink = kind == 'fail' and (f // 6) % 2
    for r, row in enumerate(icon):
        for c, p in enumerate(row):
            if (p == '#') != bool(blink and r > 1 and 1 < c < 15 and row.strip('.') != ''): pass
            if p == '#' and not (blink and r in (3,4,5,6,7,9,10) and 6 <= c <= 9): bpx(buf, ox + 2 + c, 3 + r)
    if kind == 'busy':                       # a dot orbiting the head: working
        a = f * 0.35
        bpx(buf, int(round(ox + 10 + 7 * math.cos(a))), int(round(5 + 5 * math.sin(a))))
    btext(buf, ox + 22, 2, name[:8], 2)
    for x in range(2, 126, 2): bpx(buf, ox + x, 21)
    lines = wrap(job); shown = int(age * 1.6)
    for i, ln in enumerate(lines):
        btext(buf, ox + 2, 26 + i * 10, ln[:max(0, shown)]); shown -= len(ln)
    btext(buf, ox + 2, 55, status)
    if kind == 'busy':                       # marching dashes after the status
        x0 = 2 + 6 * len(status) + 6
        for x in range(x0, 126):
            if (x + f) % 6 < 3: bpx(buf, ox + x, 58)
TI, HO, TO, OV = 5 * FPS, 8 * FPS, 5 * FPS, 2 * FPS
P = TI + HO + OV
def lit(buf):
    return [(x, y) for y in range(64) for x in range(128) if buf[(y >> 3) * 128 + x] >> (y & 7) & 1]

class BDust:
    def __init__(s, x=None): s.reset(R.uniform(0, 128) if x is None else x)
    def reset(s, x=-2):
        s.x = x; s.y0 = R.uniform(46, 53); s.vx = R.uniform(0.9, 2.2); s.ph = R.uniform(0, 6.28); s.amp = R.uniform(0.5, 2.0)
        s.stray = R.random() < 0.12
        if s.stray: s.y0 = R.uniform(1, 62)
    def step(s, f, buf, merges):
        s.x += s.vx
        y = s.y0 + s.amp * math.sin(s.x * 0.08 + s.ph)
        if s.x >= 128:
            vy = s.amp * math.cos(s.x * 0.08 + s.ph) * 0.08 * s.vx
            merges.append(Merge(y, s.vx, vy, False, True, s.x - 128)); s.reset(); return
        x, yy = int(round(s.x)), int(round(y))
        if 0 <= x < 128 and 0 <= yy < 64 and not (buf[(yy >> 3) * 128 + x] >> (yy & 7) & 1):
            bpx(buf, x, yy)
            if not s.stray and x > 0 and (f + x) % 3 == 0: bpx(buf, x - 2, yy)   # faint tail
bstream = [BDust() for _ in range(16)]
trans = {}
def card_frame(f, merges):
    buf = bytearray(1024)
    for k in range(max(0, f // P - 1), f // P + 1):
        card = CARDS[k % len(CARDS)]; local = f - k * P
        if 0 <= local < TI:                                  # materialise from dust arriving from the left
            key = ('in', k)
            if key not in trans:
                b = bytearray(1024); draw_card(b, card, 0, 999, f)
                trans[key] = [(tx, ty, -R.uniform(4, 110), R.uniform(-6, 70),
                               (tx / 128) * 2.3 * FPS + R.uniform(0, 0.4 * FPS), R.uniform(1.5, 2.2) * FPS, R.uniform(0, 6.28))
                              for (tx, ty) in lit(b)]
            for (tx, ty, x0, y0, d, du, ph) in trans[key]:
                if local < d: continue
                u = min(1.0, (local - d) / du); e = 1 - (1 - u) ** 3
                x = x0 + (tx - x0) * e; y = y0 + (ty - y0) * e + 7 * math.sin(ph + local * 0.22) * (1 - e) ** 1.5
                bpx(buf, int(round(x)), int(round(y)))
        elif TI <= local < TI + HO:                           # hold: crisp and live
            draw_card(buf, card, 0, 999, f)
        elif TI + HO <= local < TI + HO + TO:                # dematerialise to the right, into the stream
            key = ('out', k); lo = local - TI - HO
            if key not in trans:
                b = bytearray(1024); draw_card(b, card, 0, 999, f)
                trans[key] = [[tx, ty, (tx / 128) * 1.6 * FPS + R.uniform(0, 0.9 * FPS), R.uniform(45, 90) / FPS / FPS,
                               R.uniform(-0.25, 0.25), False, R.uniform(30, 125) if R.random() < 0.55 else 999] for (tx, ty) in lit(b)]
            for p in trans[key]:
                tx, ty, d, acc, dy, gone, burn = p
                if gone: continue
                if lo < d: bpx(buf, tx, ty); continue
                t = lo - d
                x = tx + 0.5 * acc * t * t; y = ty + dy * t + (32 - ty) * min(1.0, t / (2.5 * FPS)) * 0.25
                if x >= burn: p[5] = True; continue
                if x >= 128:
                    p[5] = True
                    vy = dy + ((32 - ty) * 0.25 / (2.5 * FPS) if t < 2.5 * FPS else 0)
                    merges.append(Merge(y, acc * t, vy, False, True, x - 128))
                    continue
                bpx(buf, int(round(x)), int(round(y)))
        for key in [kk for kk in trans if kk[1] < k - 1]: del trans[key]
    for d in bstream: d.step(f, buf, merges)
    return buf

# ---------- run ----------
fd = os.open('/dev/i2c-1', os.O_RDWR)
def a(x): fcntl.ioctl(fd, 0x0703, x)
def sel(ch): a(0x70); os.write(fd, bytes([1 << ch])); a(0x3C)
def cmds(*c):
    for b in c: os.write(fd, bytes([0, b]))

base = bytearray(AW * AH // 8); logo(base)
dust = [Dust(i) for i in range(90)]; packets = [Packet(i) for i in range(14)]
lanes = [Lane(7, 0.55, 0.0), Lane(24, 0.8, 2.1)]
calls = []; merges = []; adust = [ADust() for _ in range(30)]
prevB = None; comp = io = 0.0
prevA = None; nextcall = 0; t0 = time.monotonic(); late = 0; nextlog = 0
for f in range(FPS * SECS):
    now = time.monotonic()
    if now - last_t >= 0.5:
        b = bnow(); rate = (b - last_b) / (now - last_t); last_b, last_t = b, now
        target = min(1.0, max(0.0, (math.log10(max(rate, 1)) - 3.0) / 4.0))
        level += (target - level) * (0.6 if target > level else 0.15)
    sp = 1 + 1.5 * level
    # --- square A ---
    buf = bytearray(AW * AH // 8)
    for i, y in enumerate(CORD_Y):                       # dotted cords creeping toward the strip
        ph = int(f * 0.5) % 3
        for x in range(0, int(LEFT_END)):
            if (x - ph) % 3 == 0: apx(buf, x, y)
        for x in range(int(RIGHT_START), AW):
            if (x - ph) % 3 == 0: apx(buf, x, y)
    na = int(6 + 24 * level)
    for d in adust[:na]: d.step(merges); d.draw(buf)
    for i in range(len(buf)): buf[i] |= base[i]
    flash = [0] * 6
    if f >= nextcall:
        calls.append(Call()); nextcall = f + R.randint(int(14 / sp), int(34 / sp))
    for c in calls: c.step(flash, merges)
    calls = [c for c in calls if c.stage < 5]
    for i in range(3): jack(buf, JL[i], flash[i]); jack(buf, JR[i], flash[3 + i])
    for c in calls: c.draw(buf)
    bb = card_frame(f, merges)
    # --- strip ---
    fb = [[0] * SW for _ in range(SH)]
    for y in range(SH-10, SH):
        d = (y - (SH-10)) / 10
        for x in range(SW):
            if R.random() < (0.04 + 0.2 * level) * d * d: fb[y][x] = 1
    nd = int(10 + 80 * level); npk = int(1 + 13 * level)
    for o in dust: o.step(f, nd, sp); o.draw(fb)
    for l in lanes: l.step(sp); l.draw(fb, f)
    for p in packets: p.step(f, npk, sp); p.draw(fb)
    for m in merges: m.step(); m.draw(fb)
    merges = [m for m in merges if m.alive()]
    sbuf = bytearray(512)
    for y in range(SH):
        X = 127 - y; row = fb[y]
        for x in range(SW):
            if row[x]: sbuf[(x >> 3) * 128 + X] |= 1 << (x & 7)
    # --- write: strip whole, A only changed pages ---
    tc = time.monotonic(); comp += tc - now; sel(0); cmds(0x21, 0, 127, 0x22, 0, 3); os.write(fd, bytes([0x40]) + sbuf)
    sel(4)
    for p in range(8):
        seg = buf[p*AW:(p+1)*AW]
        if prevA is None or seg != prevA[p*AW:(p+1)*AW]:
            cmds(0x21, 0, 127, 0x22, p, p); os.write(fd, bytes([0x40]) + seg)
    prevA = buf
    sel(7)
    for p in range(8):
        seg = bb[p*128:(p+1)*128]
        if prevB is None or seg != prevB[p*128:(p+1)*128]:
            cmds(0x21, 0, 127, 0x22, p, p); os.write(fd, bytes([0x40]) + seg)
    prevB = bb; io += time.monotonic() - tc
    if now - t0 >= nextlog:
        print(f"{int(now-t0):3d}s {rate/1024:8.1f} KB/s level {level:.2f}", flush=True); nextlog += 15
    w = t0 + (f + 1) / FPS - time.monotonic()
    if w > 0: time.sleep(w)
    else: late += 1
a(0x70); os.write(fd, bytes([0])); print("done, late frames:", late, "| per frame: compute %.1f ms, i2c %.1f ms" % (comp / FPS / SECS * 1000, io / FPS / SECS * 1000))
