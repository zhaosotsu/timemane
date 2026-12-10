"""
生成 TimeMane PWA 图标（Pillow 绘制，无外部素材）
输出到 public/icons/：
  icon-192.png / icon-512.png        普通图标
  maskable-512.png                   Android 自适应图标（内容留安全边距）
  apple-touch-icon.png               180x180（iOS 添加到主屏幕）
  favicon-32.png                     浏览器标签页

运行：python tools/gen-icons.py
"""
from __future__ import annotations

import math
import os
import sys

from PIL import Image, ImageDraw, ImageFilter

try:  # 兼容中文 Windows 的控制台编码
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "public", "icons")

BG_TOP = (11, 18, 32)
BG_BOTTOM = (18, 34, 58)
CYAN = (46, 230, 214)
AMBER = (247, 185, 85)
DARK = (10, 16, 28)

S = 1024  # 超采样画布


def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def rounded_mask(size, radius):
    mask = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def draw_background(img):
    """竖直渐变 + 顶部径向光晕 + 细网格"""
    d = ImageDraw.Draw(img)
    for y in range(S):
        d.line([(0, y), (S, y)], fill=lerp(BG_TOP, BG_BOTTOM, y / (S - 1)))
    glow = Image.new("RGB", (S, S), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    for r in range(560, 0, -8):
        t = 1 - r / 560
        color = lerp((0, 0, 0), (16, 74, 96), t * 0.55)
        gd.ellipse((S * 0.5 - r, S * 0.30 - r, S * 0.5 + r, S * 0.30 + r), fill=color)
    glow = glow.filter(ImageFilter.GaussianBlur(60))
    img2 = Image.blend(img, glow, 0.45)
    img.paste(img2, (0, 0))

    grid = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    step = 64
    for x in range(0, S, step):
        gd.line([(x, 0), (x, S)], fill=(120, 200, 220, 10))
    for y in range(0, S, step):
        gd.line([(0, y), (S, y)], fill=(120, 200, 220, 10))
    img.paste(Image.alpha_composite(img.convert("RGBA"), grid).convert("RGB"), (0, 0))


def bell_polygon(cx, cy, scale):
    """生成钟形轮廓点（左右对称，上窄下宽），cy 为钟顶"""
    left, right = [], []
    steps = 60
    for i in range(steps + 1):
        t = i / steps
        y = cy + t * 210 * scale
        w = (26 + 88 * (t ** 1.12)) * scale
        left.append((cx - w, y))
        right.append((cx + w, y))
    return left + list(reversed(right))


def draw_clock_ring(d):
    cx, cy = S * 0.5, S * 0.52
    r = 330
    d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=CYAN, width=26)
    # 12 个刻度
    for i in range(12):
        ang = i * math.pi / 6 - math.pi / 2
        r1, r2 = r - 42, r - 22
        w = 10 if i % 3 else 16
        x1, y1 = cx + r1 * math.cos(ang), cy + r1 * math.sin(ang)
        x2, y2 = cx + r2 * math.cos(ang), cy + r2 * math.sin(ang)
        d.line([(x1, y1), (x2, y2)], fill=(120, 235, 225), width=w)
    # 高光弧
    d.arc((cx - r, cy - r, cx + r, cy + r), start=200, end=330, fill=(160, 255, 245), width=26)


def draw_bell(d):
    cx = S * 0.5
    top = S * 0.47
    s = 0.9
    # 挂环
    d.ellipse((cx - 30 * s, top - 74 * s, cx + 30 * s, top - 8 * s), fill=AMBER)
    d.ellipse((cx - 16 * s, top - 58 * s, cx + 16 * s, top - 24 * s), fill=DARK)
    # 钟体
    d.polygon(bell_polygon(cx, top, s), fill=AMBER)
    # 钟口
    d.rounded_rectangle(
        (cx - 140 * s, top + 196 * s, cx + 140 * s, top + 238 * s),
        radius=18 * s,
        fill=(255, 208, 126),
    )
    # 钟体高光（左侧窄条）
    d.rounded_rectangle(
        (cx - 62 * s, top + 46 * s, cx - 34 * s, top + 160 * s),
        radius=12 * s,
        fill=(255, 220, 150),
    )
    # 钟锤
    d.ellipse((cx - 40 * s, top + 252 * s, cx + 40 * s, top + 324 * s), fill=(238, 170, 70))
    d.ellipse((cx - 22 * s, top + 266 * s, cx + 8 * s, top + 296 * s), fill=(255, 230, 180))
    # 声波
    for i, r in enumerate((420, 486)):
        box = (cx - r, top + 50 - r, cx + r, top + 50 + r)
        d.arc(box, start=-56, end=-26 + i * 6, fill=(46, 230, 214), width=14)


def render(scale: float = 1.0, radius_ratio: float = 0.22, full_bleed: bool = True) -> Image.Image:
    """scale 用于缩放内容（maskable 留边）"""
    img = Image.new("RGB", (S, S), BG_TOP)
    draw_background(img)
    content = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    dc = ImageDraw.Draw(content)
    draw_clock_ring(dc)
    draw_bell(dc)
    if scale != 1.0:
        scaled = content.resize((round(S * scale), round(S * scale)), Image.LANCZOS)
        content = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        content.paste(scaled, ((S - scaled.width) // 2, (S - scaled.height) // 2), scaled)
    img = Image.alpha_composite(img.convert("RGBA"), content).convert("RGB")
    if not full_bleed:
        mask = rounded_mask(S, round(S * radius_ratio))
        out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        out.paste(img, (0, 0), mask)
        return out
    return img


def save(img: Image.Image, name: str, size: int):
    resized = img.resize((size, size), Image.LANCZOS)
    path = os.path.join(OUT, name)
    resized.save(path, "PNG", optimize=True)
    print(f"  ✓ {name} {size}x{size}")


def main():
    os.makedirs(OUT, exist_ok=True)
    print("生成 TimeMane 图标 …")
    normal = render(1.0, full_bleed=False)
    maskable = render(0.78, full_bleed=True)
    save(normal, "icon-192.png", 192)
    save(normal, "icon-512.png", 512)
    save(maskable, "maskable-512.png", 512)
    save(normal, "apple-touch-icon.png", 180)
    save(normal, "favicon-32.png", 32)
    print(f"完成：{OUT}")


if __name__ == "__main__":
    main()
