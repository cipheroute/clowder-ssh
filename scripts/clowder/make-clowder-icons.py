"""Clowder (fork): build every app icon from one logo render.

Source: docs/clowder/design/logo/clowder-logo-2048.png — three cats, no tile,
transparent background (Blender render, see docs/clowder/design/README.md).
Writes the same files, names and grids the upstream icons use, so packaging and
the runtime icon manager pick them up unchanged:

  public/clowder-logo.png            in-app logo (sidebar, lock screen, splash, settings)
  public/icon.png                    macOS packaged icon, 902 px box at 61 px
  public/icon-win.png                Windows packaged icon, full width
  public/icons/variants/*.png        runtime icon (every variant = the logo)
  public/icons/variants/macos/*.png  runtime Dock icon, 824 px box at 100 px
  public/tray-icon*.png|.ico         Windows/Linux tray
  public/tray-iconTemplate*.png      macOS menu bar template (black silhouette)
  build/icon.icns                    macOS bundle icon (PNG + ARGB entries)
  build/icons/<n>x<n>.png            Linux icons

Run: python scripts/clowder/make-clowder-icons.py   (needs Pillow)
"""
import io
import os
import struct

from PIL import Image

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
SRC = os.path.join(ROOT, "docs", "clowder", "design", "logo", "clowder-logo-2048.png")
VARIANTS = ["original", "bright", "dark", "colorful", "high-contrast", "white-navy", "white-sky",
            "white-rose", "white-emerald", "white-amber", "white-violet", "rainbow"]


def path(*parts):
    full = os.path.join(ROOT, *parts)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    return full


art = Image.open(SRC).convert("RGBA")
art = art.crop(art.getchannel("A").point(lambda v: 255 if v > 6 else 0).getbbox())


def fit(canvas, box_x, box_y, box):
    """Logo scaled to `box` px wide (it is wider than tall), centred in the box."""
    scale = box / max(art.size)
    w, h = round(art.width * scale), round(art.height * scale)
    out = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    out.paste(art.resize((w, h), Image.LANCZOS), (box_x + (box - w) // 2, box_y + (box - h) // 2))
    return out


mac = fit(1024, 61, 61, 902)
mac.save(path("public", "icon.png"))
win = fit(1024, 0, 0, 1024)
win.save(path("public", "icon-win.png"))
fit(512, 0, 0, 512).save(path("public", "clowder-logo.png"))
dock = fit(1024, 100, 100, 824)
for name in VARIANTS:
    mac.save(path("public", "icons", "variants", f"{name}.png"))
    dock.save(path("public", "icons", "variants", "macos", f"{name}.png"))
for size in (16, 32, 48, 64, 128, 256, 512):
    win.resize((size, size), Image.LANCZOS).save(path("build", "icons", f"{size}x{size}.png"))

# tray: the logo itself (Windows/Linux); macOS template is a black silhouette
win.resize((16, 16), Image.LANCZOS).save(path("public", "tray-icon.png"))
win.resize((32, 32), Image.LANCZOS).save(path("public", "tray-icon@2x.png"))
win.save(path("public", "tray-icon.ico"), sizes=[(s, s) for s in (16, 20, 24, 32, 40, 48, 64)])
for size, name in ((22, "tray-iconTemplate.png"), (44, "tray-iconTemplate@2x.png")):
    alpha = win.getchannel("A").resize((size, size), Image.LANCZOS)
    tpl = Image.new("RGBA", (size, size), (0, 0, 0, 255))
    tpl.putalpha(alpha)
    tpl.save(path("public", name))


def png_bytes(img):
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def argb_rle(img):
    """ICNS ARGB entry (ic04/ic05): 'ARGB' + each channel packed with the icns RLE."""
    out = bytearray(b"ARGB")
    r, g, b, a = img.split()
    for channel in (a, r, g, b):
        data = channel.tobytes()
        i = 0
        while i < len(data):
            run = 1
            while i + run < len(data) and run < 130 and data[i + run] == data[i]:
                run += 1
            if run >= 3:
                out += bytes([run + 125, data[i]])
                i += run
                continue
            j = i
            while j < len(data) and j - i < 128:
                if j + 2 < len(data) and data[j] == data[j + 1] == data[j + 2]:
                    break
                j += 1
            out += bytes([j - i - 1]) + data[i:j]
            i = j
    return bytes(out)


entries = [("ic04", argb_rle(mac.resize((16, 16), Image.LANCZOS))),
           ("ic05", argb_rle(mac.resize((32, 32), Image.LANCZOS))),
           ("ic11", png_bytes(mac.resize((32, 32), Image.LANCZOS))),
           ("ic12", png_bytes(mac.resize((64, 64), Image.LANCZOS))),
           ("ic07", png_bytes(mac.resize((128, 128), Image.LANCZOS))),
           ("ic08", png_bytes(mac.resize((256, 256), Image.LANCZOS))),
           ("ic13", png_bytes(mac.resize((256, 256), Image.LANCZOS))),
           ("ic09", png_bytes(mac.resize((512, 512), Image.LANCZOS))),
           ("ic14", png_bytes(mac.resize((512, 512), Image.LANCZOS))),
           ("ic10", png_bytes(mac))]
body = b"".join(t.encode() + struct.pack(">I", len(d) + 8) + d for t, d in entries)
with open(path("build", "icon.icns"), "wb") as f:
    f.write(b"icns" + struct.pack(">I", len(body) + 8) + body)
print("clowder icons written")
