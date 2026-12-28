"""Generate the 复盘台 app icon set（白蓝 · 简约）.

白底淡蓝描边的圆角方块 + 三根由浅到深的蓝色 K 线，干净、扁平、没有金色/阴影/渐变堆叠。

Run: python scripts/make_icons.py
Outputs:
  assets/icon.ico                多尺寸 Windows 图标（exe 与快捷方式用）
  assets/icon-256.png            文档 / 预览
  public/icons/favicon.ico
  public/icons/favicon-32.png
  public/icons/apple-touch-icon.png
  public/icons/icon-192.png
  public/icons/icon-512.png
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
PUBLIC_ICONS = ROOT / "public" / "icons"
ASSETS.mkdir(exist_ok=True)
PUBLIC_ICONS.mkdir(parents=True, exist_ok=True)

S = 1024
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img, "RGBA")

# ---------- 白底圆角方块：干净的白 -> 极淡冰蓝竖向过渡，配一圈很淡的白蓝描边 ----------
tile_box = (36, 36, S - 36, S - 36)
radius = 224
for y in range(tile_box[1], tile_box[3] + 1):
    k = (y - tile_box[1]) / (tile_box[3] - tile_box[1])
    # 上：纯白 #ffffff；下：极淡蓝 #f1f7ff
    color = (int(255 + (241 - 255) * k), int(255 + (247 - 255) * k), int(255 + (255 - 255) * k), 255)
    d.line((tile_box[0] + radius, y, tile_box[2] - radius, y), fill=color)
d.rounded_rectangle(tile_box, radius=radius, fill=(255, 255, 255, 255))
# 竖向淡蓝过渡（只在内部，保留圆角）
inner = Image.new("RGBA", (S, S), (0, 0, 0, 0))
idraw = ImageDraw.Draw(inner, "RGBA")
for y in range(tile_box[1] + 14, tile_box[3] - 14 + 1):
    k = (y - tile_box[1]) / (tile_box[3] - tile_box[1])
    c = (int(255 + (242 - 255) * k), int(255 + (248 - 255) * k), 255, 255)
    idraw.line((tile_box[0] + 14, y, tile_box[2] - 14, y), fill=c)
mask = Image.new("L", (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle((tile_box[0] + 14, tile_box[1] + 14, tile_box[2] - 14, tile_box[3] - 14), radius=radius - 14, fill=255)
img.paste(inner, (0, 0), mask)
d = ImageDraw.Draw(img, "RGBA")
# 淡蓝描边：细而清晰，小尺寸下也不会脏
d.rounded_rectangle(tile_box, radius=radius, outline=(206, 226, 250, 255), width=10)

# ---------- 三根蓝色 K 线：浅蓝 -> 亮蓝 -> 深蓝，简洁的上升节奏 ----------
# (center x, wick top, body top, body bottom, wick bottom, body width, color)
candles = [
    (318, 646, 666, 810, 846, 104, (147, 197, 253, 255)),   # #93c5fd 浅蓝
    (512, 486, 508, 724, 784, 112, (59, 130, 246, 255)),    # #3b82f6 亮蓝
    (706, 286, 314, 592, 668, 120, (29, 78, 216, 255)),     # #1d4ed8 深蓝
]
wick_w = 20
for cx, wtop, btop, bbot, wbot, bw, color in candles:
    # 影线（细圆角竖线）
    d.rounded_rectangle((cx - wick_w // 2, wtop, cx + wick_w // 2, wbot), radius=wick_w // 2, fill=color)
    # 实体（圆角矩形，扁平纯色，不加描边/高光/阴影）
    d.rounded_rectangle((cx - bw // 2, btop, cx + bw // 2, bbot), radius=28, fill=color)

# 白蓝极简：不加金色、不加箭头、不加星光。右侧最后一根最高，一眼是「上涨的复盘台」。

# ---------- save ----------
img = img.resize((512, 512), Image.LANCZOS) if S != 512 else img
img.save(ASSETS / "icon-256.png")
img.resize((256, 256), Image.LANCZOS).save(ASSETS / "icon-256.png")
img.resize((512, 512), Image.LANCZOS).save(PUBLIC_ICONS / "icon-512.png")
img.resize((192, 192), Image.LANCZOS).save(PUBLIC_ICONS / "icon-192.png")
img.resize((180, 180), Image.LANCZOS).save(PUBLIC_ICONS / "apple-touch-icon.png")
img.resize((32, 32), Image.LANCZOS).save(PUBLIC_ICONS / "favicon-32.png")

ico_sizes = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (24, 24), (16, 16)]
img.save(ASSETS / "icon.ico", sizes=ico_sizes, format="ICO")
img.save(PUBLIC_ICONS / "favicon.ico", sizes=ico_sizes, format="ICO")

print("icons written:")
for p in [ASSETS / "icon.ico", ASSETS / "icon-256.png", PUBLIC_ICONS / "favicon.ico", PUBLIC_ICONS / "favicon-32.png", PUBLIC_ICONS / "apple-touch-icon.png", PUBLIC_ICONS / "icon-192.png", PUBLIC_ICONS / "icon-512.png"]:
    print(" ", p.relative_to(ROOT), p.stat().st_size, "bytes")
