"""Composites the overlay (or a HUD) screenshot over the shell screenshot, optionally cropping to the top-left fraction.

Pages are separate native views, so page areas appear white/empty in shell captures; screenshot the page target
separately when its content matters.

Usage: python3 composite.py shell.png overlay.png out.png [0.4x0.6]
       python3 composite.py shell.png - out.png 1x0.3        (crop only)
"""
import sys

from PIL import Image

shell, overlay, out = sys.argv[1:4]
crop = sys.argv[4] if len(sys.argv) > 4 else None
s = Image.open(shell).convert('RGBA')
if overlay != '-':
    o = Image.open(overlay).convert('RGBA').resize(s.size)
    s.alpha_composite(o)
if crop:
    fx, fy = map(float, crop.split('x'))
    s = s.crop((0, 0, int(s.size[0] * fx), int(s.size[1] * fy)))
s.convert('RGB').save(out)
print(out)
