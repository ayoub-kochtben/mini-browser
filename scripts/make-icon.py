#!/usr/bin/env python3
"""Generate the application icon (build/icon.ico + build/icon.png).

Design: a dark browser window with its three dots, cut through by an orange
"pause" glyph -- the app is a browser that can stop traffic.

    python scripts/make-icon.py
"""
from pathlib import Path

from PIL import Image, ImageDraw

BG = (23, 26, 33, 255)        # --panel
EDGE = (58, 66, 82, 255)      # --line, lightened
CHROME = (33, 38, 48, 255)
PAGE = (14, 17, 21, 255)
ACC = (255, 106, 43, 255)     # --acc
MUT = (139, 147, 165, 255)

SIZE = 1024                   # drawn big, downsampled for crispness
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "build"


def rounded(draw, box, radius, fill, outline=None, width=0):
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def draw_icon() -> Image.Image:
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    u = SIZE / 1024.0

    # app tile
    rounded(d, (40 * u, 40 * u, 984 * u, 984 * u), 180 * u, BG, EDGE, int(10 * u))

    # browser window
    win = (150 * u, 240 * u, 874 * u, 790 * u)
    rounded(d, win, 48 * u, PAGE, EDGE, int(8 * u))

    # title bar
    d.rounded_rectangle((150 * u, 240 * u, 874 * u, 372 * u), radius=48 * u, fill=CHROME)
    d.rectangle((150 * u, 320 * u, 874 * u, 372 * u), fill=CHROME)
    d.line((150 * u, 372 * u, 874 * u, 372 * u), fill=EDGE, width=int(8 * u))

    # three dots
    for i, cx in enumerate((236, 316, 396)):
        c = ACC if i == 0 else MUT
        r = 24 * u
        d.ellipse((cx * u - r, 306 * u - r, cx * u + r, 306 * u + r), fill=c)

    # address bar
    rounded(d, (470 * u, 282 * u, 824 * u, 330 * u), 24 * u, (16, 19, 25, 255))

    # page content lines
    for i, (x2, y) in enumerate(((700, 470), (780, 560), (640, 650))):
        rounded(d, (230 * u, y * u, x2 * u, (y + 44) * u), 22 * u,
                (44, 50, 62, 255) if i else (72, 80, 96, 255))

    # intercept glyph: orange pause bars on a dark disc
    cx, cy, r = 740 * u, 700 * u, 190 * u
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=BG)
    d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=ACC, width=int(22 * u))
    bar_w, bar_h, gap = 42 * u, 150 * u, 36 * u
    for sign in (-1, 1):
        x = cx + sign * (gap / 2 + bar_w / 2)
        rounded(d, (x - bar_w / 2, cy - bar_h / 2, x + bar_w / 2, cy + bar_h / 2),
                bar_w / 2, ACC)
    return img


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    master = draw_icon()
    master.resize((512, 512), Image.LANCZOS).save(OUT / "icon.png")
    sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)]
    master.resize((256, 256), Image.LANCZOS).save(OUT / "icon.ico", sizes=sizes)
    print("ecrit", OUT / "icon.ico", "et", OUT / "icon.png")


if __name__ == "__main__":
    main()
