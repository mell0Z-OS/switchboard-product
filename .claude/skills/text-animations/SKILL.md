---
name: text-animations
description: Use when someone wants a text animation on a website, hero, headline, counter, badge, or video title, or names one of these effects - split-flap, typewriter, scramble decode, mask rise, gradient flow, word stagger, variable weight, marker highlight, number count-up or odometer, rotating word, scroll reveal, outline to fill, RGB glitch, text on a path, squiggle underline, 3D extrude, text mask, strike and replace. Gives the timing, easing and build trick for each so the result looks crafted.
---

# Text animations

18 text animations with the numbers that make them look good. Build the one that was asked for in whatever the project already uses (plain CSS and JS, React, Motion, GSAP). If nothing was named, pick the one that fits the job: counters get the odometer, hero headlines get mask rise or word stagger, "before and after" copy gets strike and replace.

Rules for all of them:

- The main move takes 500 to 800ms. Nothing that matters moves faster than 350ms, or people miss it.
- Ease out for things arriving (`cubic-bezier(.16,1,.3,1)`), ease in for things leaving (`cubic-bezier(.7,0,.84,0)`), ease in-out for things that travel (`cubic-bezier(.65,0,.35,1)`).
- Stagger letters 25 to 40ms apart and words 120 to 150ms apart.
- Animate only `transform`, `opacity` and `filter`. Split text into spans with `aria-hidden="true"` and keep the full string in an `aria-label` on the parent so screen readers read it once.
- Under `prefers-reduced-motion: reduce`, show the final state with no motion.
- Run it once when it comes into view (IntersectionObserver), not on page load below the fold.

## 1. Split-flap

Like an airport departures board. One tile per letter: a dark rounded box split by a 3px seam. Each tile flips through the alphabet in order, one letter every 45 to 60ms, and stops on its own letter. Start each tile 5 + i letters before its target so the left tiles land first and the rest follow.

Each flip uses four halves: a static top half showing the next letter, a static bottom half showing the current letter, a top flap with the current letter that rotates `rotateX(0 → -90deg)` around the seam, then a bottom flap with the next letter that rotates `rotateX(90 → 0deg)`. Put `perspective: 420px` on the tile and darken each flap as it turns (`brightness` 1 → 0.1) so it reads as 3D. Use a monospace font so letters don't change the tile width.

## 2. Typewriter

Type with a human rhythm: 40 to 60ms between letters, about 150ms after punctuation. Each letter drops in 10px over 110ms with ease out. Keep the caret solid while typing and only start blinking (260ms on, 260ms off) once it's done, like a real text field. Reserve the full width up front (render the untyped letters invisible after the caret) so centred text doesn't slide as it types.

## 3. Scramble decode

Letters appear left to right as random symbols (`!<>-_/[]{}=+*^?#%&01`) about 30ms apart, swap symbols every 45ms, then lock into the real letter one at a time, 85ms apart. When a letter locks, flash it in the accent colour with a glow and scale it from 1.18 to 1 over 220ms, then settle to the text colour. Use a monospace font and a fixed width per letter so nothing jumps.

## 4. Mask rise

Wrap each line in a box with `overflow: hidden` and the line's exact height. Each letter starts at `translateY(110%) rotate(9deg)` with `transform-origin: 0 100%` and rises to 0 over 620ms with ease out, letters 32ms apart, the second line 60ms behind the first. The small tilt that straightens out is what makes it feel physical. To exit, send the letters up through the same mask with ease in.

## 5. Gradient flow

Clip a gradient to the text (`background-clip: text; color: transparent`) and move it. Use 4 colours with the first repeated at the end, `background-size: 200% 100%`, and animate `background-position` by exactly one period so the loop has no seam. Add a second background layer: a narrow white sheen at 105deg that sweeps across once. Put a blurred copy of the text (blur 40px, opacity .55) behind it for a soft glow.

## 6. Word stagger

Each word comes in from `translateY(-60px)`, `blur(16px)` and opacity 0, 140ms apart, over 520ms with ease out. Falling into place reads better than rising. After the last word lands, wipe a highlight behind it: a coloured block with `scaleX(0 → 1)` from the left over 360ms.

## 7. Variable weight

Needs a variable font with a wide weight range (Fraunces, Roboto Flex, Recursive). Split into letters and set `font-variation-settings: 'wght' N` on each. Roll a wave through the word: each letter's weight follows a cosine of time minus its index, so a heavy patch travels from thin (100) to black (900) and back. One full pass every 1.2 to 1.6s.

## 8. Marker highlight

Draw the highlight as an SVG path with rough, uneven ends, rotate it about -1.5deg, put it behind the text with `mix-blend-mode: multiply`, and add a slightly darker stripe along the bottom where a real marker presses harder. Reveal it left to right with a clip rect over 700ms, ease in-out.

## 9. Number count-up

Build it as an odometer. Each digit is a column with `overflow: hidden` holding a strip of 0 to 9 repeated a few times. Roll each column to its digit with `translateY`, and make the right columns spin more full turns (0, 1, 2, 3...) and finish 70ms later than the one to their left. Use ease out, about 700 to 900ms total, `font-variant-numeric: tabular-nums`, and fade the top and bottom of each column with `mask-image: linear-gradient(transparent, #000 22%, #000 78%, transparent)`.

## 10. Rotating word

"Ship it faster / better / today". The changing word sits in a slot with `overflow: hidden`. The old word rolls up out of view while the next one rolls up into place, 350ms with ease in-out. Animate the slot's width from one word's width to the next at the same time (measure with `canvas.measureText` or `getBoundingClientRect`) so the text before it never jumps. Hold each word about 1.5 to 2s.

## 11. Scroll reveal

A paragraph where words go from light to full ink as you scroll. Split into words and tie each word's opacity (0.16 → 1) to scroll progress, with each word turning on just after the one before it. Use a scroll-driven animation (`animation-timeline: view()`) or a scroll listener that sets one progress variable. Keep the text big (48px+) so it reads as a big moment on the page.

## 12. Outline to fill

Draw the word as an outline (`fill: none; stroke` in SVG, or `-webkit-text-stroke` with transparent fill). Behind it, fill the same word with liquid: an SVG path with a sine wave on top (amplitude about 12px), clipped to the text with a `clipPath`, rising from below the letters to above them over 900ms with ease in-out while the wave keeps moving sideways.

## 13. RGB glitch

Stack three copies: red and cyan copies with `mix-blend-mode: screen`, and the white text on top. Glitch in short bursts: 300 to 500ms of chaos, then clean. During a burst, every 50ms pick new random offsets: the red and cyan copies split up to 22px apart, and 3 or 4 extra copies cut into thin horizontal bands (`clip-path: inset(top% 0 bottom% 0)`) jump sideways up to 45px. Outside bursts, keep a 2 to 3px colour split. Faint scanlines on top help.

## 14. Text on a path

The circular "available for work" badge. In SVG, put a `<textPath>` on a circle path and set `textLength` to the full circumference so the text closes on itself exactly. Repeat the phrase 2 or 3 times with a separator. Rotate the whole text slowly (about 10s per turn) around a solid centre button with an arrow, and scale the button up about 6% on hover.

## 15. Squiggle underline

Draw a sine-wave path under the word (amplitude about 10px, wavelength about 160px, 8 to 10px stroke, round caps). Reveal it with `stroke-dasharray` and animate `stroke-dashoffset` from the full length to 0 over 600ms with ease in-out. Once it's drawn, keep shifting the wave's phase slowly so the line wiggles.

## 16. 3D extrude

Stack 20 to 30 copies of the word behind the front one, each shifted one step further along the same angle (`translate(cos(a) * k, sin(a) * k)`), with each step a little darker further back. Grow the depth from 0 to full over 600ms with ease out so the word pulls out of the page, then swing the angle about ±35deg slowly, like a light moving. A thin dark stroke on the front face keeps the edge crisp.

## 17. Text mask

Put a photo or video inside very heavy letters (`background-clip: text` with the image as background, or an SVG `clipPath` of the text over a `<video>`). Pan the image slowly inside the letters. For the payoff, scale the word up into the inside of one letter (scale 1 → 9, ease in, about 600ms) while the full image fades in behind it, so it feels like diving through the word into the picture.

## 18. Strike and replace

"Cheap → Premium". Draw a thick red line through the old word from left to right (`scaleX(0 → 1)`, tilted about -3deg, 350ms). Then shrink the old word up and out of the way (move up, scale to 0.55, fade to 45%) and bring the new word up from below out of a 10px blur, about 450ms with ease out. Make the new word feel expensive: a metallic gold gradient (light at the top, dark band through the middle, light again near the bottom), a thin dark bronze outline, a small hard shadow, and one light glint that sweeps across after it lands.

## Quick checks

- Does the main move finish in under a second, so people see it before they scroll on?
- Does any text jump sideways while it animates?
- Does a screen reader get the full text once?
- Is it off under reduced motion?
