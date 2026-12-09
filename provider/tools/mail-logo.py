#!/usr/bin/env python3
"""Render the animated Switchboard mark as a GIF for email, plus a still PNG.

Email clients do not play SVG, so the loop in public/brand/favicon-smil.svg is
stepped frame by frame here and saved as public/brand/mail-logo.gif. The still
public/brand/mail-avatar.png is for avatar slots (Gravatar, Microsoft, BIMI
proofs), which never animate.

Needs cairosvg and Pillow (not project dependencies):
  python3 -m venv /tmp/v && /tmp/v/bin/pip install cairosvg pillow
  /tmp/v/bin/python provider/tools/mail-logo.py
"""
import io
from pathlib import Path

import cairosvg
from PIL import Image

BRAND = Path(__file__).resolve().parent.parent / "public" / "brand"
PERIOD = 3.2  # seconds, as in favicon-smil.svg
FPS = 20
SIZE = 96  # pixels; shown at 48 in the letter, so sharp on 2x screens
BG = "#15191c"
IDLE = "#e7eaec"

# (cable end x1, x2, y, colour, SMIL begin offset)
CABLES = [
    (16, -10, 16, "#12a5a5", 0.0),
    (16, -10, 24, "#d3227a", -2.67),
    (16, -10, 32, "#bad411", -2.13),
    (32, 58, 16, "#b42dbe", -1.6),
    (32, 58, 24, "#2badee", -1.07),
    (32, 58, 32, "#8550e2", -0.53),
]
SEATS = [(13.5, 13.5), (13.5, 21.5), (13.5, 29.5), (29.5, 13.5), (29.5, 21.5), (29.5, 29.5)]


def lerp(a, b, f):
    return a + (b - a) * f


def mix(c1, c2, f):
    a = [int(c1[i : i + 2], 16) for i in (1, 3, 5)]
    b = [int(c2[i : i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(lerp(x, y, f)):02x}" for x, y in zip(a, b))


def frame_svg(t, animated=True):
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="{SIZE}" height="{SIZE}">',
        '<defs><clipPath id="t"><rect width="48" height="48" rx="10"/></clipPath></defs>',
        f'<rect width="48" height="48" fill="{BG}"/>',
        '<g clip-path="url(#t)">',
    ]
    seats = []
    for (x1, x2, y, colour, begin), (sx, sy) in zip(CABLES, SEATS):
        p = ((t - begin) % PERIOD) / PERIOD
        parts.append(f'<line x1="{x1}" y1="{y}" x2="{x2}" y2="{y}" stroke="{colour}" stroke-width="1.8"/>')
        if animated and p < 0.29:
            offset = lerp(6, -32, min(p / 0.28, 1))
            opacity = 1 if p <= 0.28 else 0
            for stroke, width, extra in (("#ffffff", 2.8, ""), (colour, 4.2, ' stroke-opacity=".55"')):
                parts.append(
                    f'<line x1="{x1}" y1="{y}" x2="{x2}" y2="{y}" stroke="{stroke}" stroke-width="{width}" '
                    f'stroke-linecap="round" stroke-dasharray="6 60" stroke-dashoffset="{offset:.2f}" opacity="{opacity}"{extra}/>'
                )
        if not animated or p >= 0.22:
            fill = IDLE
        elif p <= 0.14:
            fill = colour
        else:
            fill = mix(colour, IDLE, (p - 0.14) / 0.08)
        seats.append(f'<rect x="{sx}" y="{sy}" width="5" height="5" rx="1" fill="{fill}"/>')
    parts.append(f'<rect x="21" y="12" width="6" height="24" rx="1.5" fill="{IDLE}"/>')
    parts += seats
    parts.append(f'<path d="M18 41H7V7h34v34H30" fill="none" stroke="{IDLE}" stroke-width="4" stroke-linecap="square"/>')
    parts.append("</g></svg>")
    return "".join(parts)


def render(svg, size):
    png = cairosvg.svg2png(bytestring=svg.encode(), output_width=size, output_height=size)
    return Image.open(io.BytesIO(png)).convert("RGB")


def main():
    count = round(PERIOD * FPS)
    # Start mid-cycle so the first frame, which Outlook for Windows shows alone,
    # already has jacks lit.
    start = 0.35
    frames = [render(frame_svg(start + i / FPS), SIZE) for i in range(count)]
    sheet = Image.new("RGB", (SIZE * count, SIZE))
    for i, f in enumerate(frames):
        sheet.paste(f, (SIZE * i, 0))
    palette = sheet.quantize(colors=96, method=Image.Quantize.MEDIANCUT)
    frames = [f.quantize(palette=palette, dither=Image.Dither.NONE) for f in frames]
    frames[0].save(
        BRAND / "mail-logo.gif",
        save_all=True,
        append_images=frames[1:],
        duration=int(1000 / FPS),
        loop=0,
        optimize=True,
        disposal=1,
    )
    render(frame_svg(start), 512).save(BRAND / "mail-avatar.png", optimize=True)
    print((BRAND / "mail-logo.gif").stat().st_size, "bytes gif,", count, "frames")


if __name__ == "__main__":
    main()
