# Erzeugt die App-Icons (einmalig ausführen: python tools/make_icons.py)
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "icons"
OUT.mkdir(exist_ok=True)

def icon(size: int) -> Image.Image:
    s = 1024
    img = Image.new("RGB", (s, s), (17, 20, 24))
    d = ImageDraw.Draw(img)
    # Filmstreifen
    d.rounded_rectangle((170, 300, 854, 724), radius=70, fill=(255, 90, 31))
    for x in range(215, 830, 110):
        d.rounded_rectangle((x, 330, x + 60, 380), radius=12, fill=(17, 20, 24))
        d.rounded_rectangle((x, 644, x + 60, 694), radius=12, fill=(17, 20, 24))
    # Play-Dreieck
    d.polygon([(445, 430), (445, 594), (590, 512)], fill=(255, 255, 255))
    # Schnittlinie
    d.line((700, 220, 640, 804), fill=(255, 255, 255), width=26)
    return img.resize((size, size), Image.LANCZOS)

for n in (180, 192, 512):
    icon(n).save(OUT / f"icon-{n}.png")
print("ok", list(OUT.iterdir()))
