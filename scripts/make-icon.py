#!/usr/bin/env python3
"""Regenerate tray/exe icon assets (double-bubble bridge mark).

Draws the mark with Pillow at 1024px and writes multi-size .ico + previews
into rs/hub/assets/. Run after changing colors/shapes here:
    python scripts/make-icon.py
"""
from pathlib import Path
from PIL import Image, ImageDraw

S = 1024
BG = (47, 65, 86, 255)        # deep slate blue
MINT = (110, 231, 183, 255)
WHITE = (255, 255, 255, 255)

im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(im)
d.rounded_rectangle([0, 0, S, S], radius=210, fill=BG)
# bridge arc behind bubbles
d.arc([300, 250, 724, 620], start=180, end=360, fill=MINT, width=42)
# left (mint) bubble
d.rounded_rectangle([150, 390, 560, 730], radius=110, fill=MINT)
d.polygon([(230, 720), (360, 720), (250, 850)], fill=MINT)
# right (white) bubble
d.rounded_rectangle([470, 430, 880, 760], radius=110, fill=WHITE)
d.polygon([(660, 750), (790, 750), (780, 880)], fill=WHITE)
# node dot on arc apex
d.ellipse([472, 215, 552, 295], fill=WHITE)

assets = Path(__file__).resolve().parent.parent / "rs" / "hub" / "assets"
sizes = [16, 20, 24, 32, 48, 64, 128, 256]
im.save(assets / "agent-bridge.ico", sizes=[(x, x) for x in sizes])
im.resize((256, 256), Image.LANCZOS).save(assets / "icon-256.png")
im.resize((32, 32), Image.LANCZOS).save(assets / "tray-preview.png")
sheet = Image.new("RGBA", (640, 160), (255, 255, 255, 255))
x = 10
for sz in [16, 24, 32, 48, 64, 128]:
    r = im.resize((sz, sz), Image.LANCZOS)
    sheet.paste(r, (x, 10), r)
    x += sz + 16
sheet.save(assets / "contact-sheet.png")
print("icon assets written to", assets)
