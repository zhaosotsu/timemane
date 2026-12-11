"""
生成 TimeMane 品牌图标（Pillow 矢量绘制，无外部素材、运行期零依赖）

Logo：一个时钟环（刻度 + 指针感）套着日文「マネ」（time + mane）。
- 完整版（应用图标）：深色圆角底 + 青色时钟环 + 琥珀色「マネ」
- 紧凑版（侧栏/关于页的小标志）：粗环 + 单个「マ」

字形轮廓来自系统日文字体 Yu Gothic Bold 的「マ」「ネ」，已固化为路径常量，
因此重新生成本文件不需要安装字体，也不依赖 fontTools。

输出：
  public/icons/icon-192.png / icon-512.png        普通图标
  public/icons/maskable-512.png                   Android 自适应图标（内容留安全边距）
  public/icons/apple-touch-icon.png               180x180（iOS）
  public/icons/favicon-32.png                     浏览器标签页（紧凑版）
  public/icons/logo.svg                           完整版 SVG（文档/设计参考）
  public/icons/logo-mark.svg                      紧凑版 SVG
  public/js/logo-mark.js                          运行时内嵌的 SVG 字符串模块
  public/icons/favicon.ico                        （可选）标签页旧格式

运行：python tools/gen-icons.py
"""

from __future__ import annotations

import json
import math
import os
import re
import sys

from PIL import Image, ImageDraw, ImageFilter

try:  # 兼容中文 Windows 的控制台编码
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "public", "icons")
JS_OUT = os.path.join(ROOT, "public", "js", "logo-mark.js")

# ---------------------------------------------------------------- 调色板
BG_TOP = (10, 18, 32)
BG_BOTTOM = (18, 48, 78)
CYAN = (46, 230, 214)
CYAN_DEEP = (56, 189, 248)
AMBER = (247, 185, 85)
AMBER_DEEP = (232, 152, 46)

# ---------------------------------------------------------------- 字形轮廓
# 来源：C:\Windows\Fonts\YuGothB.ttc（Yu Gothic Bold），unitsPerEm = 2048，Y 轴向上
UPEM = 2048
GLYPH_MA = (
    "M1198 430Q1288 340 1378 225Q1392 208 1392 195Q1392 180 1374 162Q1298 86 1240 41"
    "Q1223 31 1214 31Q1202 31 1189 49Q899 423 532 686Q634 783 679 823Q693 833 702 833"
    "Q709 833 731 819Q936 669 1021 590Q1248 786 1495 1073L632 1069Q407 1069 251 1054"
    "Q221 1054 215 1091Q196 1200 190 1310Q329 1296 636 1296H1476Q1606 1296 1646 1315"
    "Q1663 1325 1675 1325Q1693 1325 1709 1309Q1793 1234 1857 1145Q1873 1118 1873 1100"
    "Q1873 1074 1846 1057Q1769 1001 1748 979Q1474 676 1198 430Z"
)
GLYPH_NE = (
    "M1144 707V272L1150 -96Q1150 -123 1111 -123Q1069 -126 1023 -126Q977 -126 935 -123"
    "Q896 -123 896 -94L906 270V535Q638 339 343 192Q322 182 308 182Q287 182 267 205"
    "Q178 298 103 330Q489 506 762 698Q1000 867 1160 1030L687 1020Q535 1014 416 1006"
    "Q388 1006 382 1045Q371 1093 359 1245Q503 1229 610 1229Q632 1229 644 1229L1238 1235"
    "Q1335 1235 1384 1258Q1400 1266 1414 1266Q1433 1266 1449 1250Q1483 1222 1551 1129"
    "Q1564 1110 1564 1094Q1564 1069 1533 1057Q1499 1041 1468 1010Q1304 843 1144 707Z"
    "M713 1507Q734 1540 773 1608Q801 1656 811 1671Q825 1692 841 1692Q846 1692 854 1690"
    "Q1064 1628 1288 1511Q1311 1499 1311 1489Q1311 1479 1303 1468Q1259 1380 1219 1317"
    "Q1207 1296 1192 1296Q1181 1296 1170 1304Q967 1430 713 1507Z"
    "M1248 588Q1324 699 1364 746Q1375 760 1385 760Q1390 760 1405 754Q1638 659 1851 504"
    "Q1870 492 1870 480Q1870 469 1862 455Q1797 350 1761 307Q1748 291 1737 291"
    "Q1729 291 1708 305Q1530 449 1248 588Z"
)
# 两个字的「视觉」范围（不是 advance）：マ = (190,31)-(1873,1325)，ネ 平移 2048 后取并集
TEXT_BOX = (190.0, -126.0, 3918.0, 1692.0)  # x0, y0, x1, y1（字体坐标，Y 向上）
MA_BOX = (190.0, 31.0, 1873.0, 1325.0)


# ---------------------------------------------------------------- 路径 → 多边形
_TOKEN_RE = re.compile(r"[MQLHVCSZ]|-?\d*\.?\d+(?:e-?\d+)?", re.IGNORECASE)


def sample_path(path_d, steps=14):
    """把 SVG path 采样成若干多边形（字体轮廓只含 M/L/Q/H/V/C/Z，无需处理圆弧）。"""
    tokens = _TOKEN_RE.findall(path_d)
    polygons = []
    current = None
    start = None
    cursor = 0

    def num():
        nonlocal cursor
        value = float(tokens[cursor])
        cursor += 1
        return value

    command = None
    while cursor < len(tokens):
        token = tokens[cursor]
        if re.fullmatch(r"[A-Za-z]", token):
            command = token.upper()
            cursor += 1
            if command == "Z":
                if current and len(current) > 2:
                    polygons.append(current)
                current = None
                if start:
                    current = [start]
                continue
        if command is None:
            cursor += 1
            continue
        if command == "M":
            x, y = num(), num()
            if current and len(current) > 2:
                polygons.append(current)
            current = [(x, y)]
            start = (x, y)
            command = "L"  # 后续隐式 L
        elif command == "L":
            x, y = num(), num()
            if current is None:
                current = [(x, y)]
            current.append((x, y))
        elif command == "H":
            x = num()
            if current is None:
                current = [(x, 0)]
            current.append((x, current[-1][1]))
        elif command == "V":
            y = num()
            if current is None:
                current = [(0, y)]
            current.append((current[-1][0], y))
        elif command == "Q":
            cx, cy, x, y = num(), num(), num(), num()
            x0, y0 = current[-1]
            for i in range(1, steps + 1):
                t = i / steps
                mt = 1 - t
                current.append((
                    mt * mt * x0 + 2 * mt * t * cx + t * t * x,
                    mt * mt * y0 + 2 * mt * t * cy + t * t * y,
                ))
        elif command == "C":
            c1x, c1y, c2x, c2y, x, y = num(), num(), num(), num(), num(), num()
            x0, y0 = current[-1]
            for i in range(1, steps + 1):
                t = i / steps
                mt = 1 - t
                current.append((
                    mt ** 3 * x0 + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t ** 3 * x,
                    mt ** 3 * y0 + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t ** 3 * y,
                ))
        else:
            cursor += 1
            continue
    if current and len(current) > 2:
        polygons.append(current)
    return polygons


def glyph_transform(box, center, target_height):
    """字体坐标（Y 向上）→ 屏幕坐标（Y 向下）的缩放/平移参数。"""
    x0, y0, x1, y1 = box
    width = x1 - x0
    height = y1 - y0
    scale = target_height / height
    cx = (x0 + x1) / 2
    cy = (y0 + y1) / 2
    tx = center[0] - cx * scale
    ty = center[1] + cy * scale
    return scale, tx, ty, width * scale


def screen_polygons(box, center, target_height, glyphs):
    """返回 [(points, 颜色)]，points 已换算到目标坐标系。"""
    scale, tx, ty, _width = glyph_transform(box, center, target_height)
    out = []
    for glyph in glyphs:
        d, dx = glyph["d"], glyph.get("dx", 0.0)
        for poly in sample_path(d):
            pts = [((dx + x) * scale + tx, ty - y * scale) for x, y in poly]
            out.append(pts)
    return out


# ---------------------------------------------------------------- SVG 输出
def svg_text_group(center, target_height):
    """把两个字放进 SVG：使用 font units + 缩放/翻转。"""
    scale, tx, ty, _width = glyph_transform(TEXT_BOX, center, target_height)
    return (
        f'<g transform="translate({tx:.3f} {ty:.3f}) scale({scale:.6f} {-scale:.6f})">'
        f'<path d="{GLYPH_MA}"/>'
        f'<g transform="translate({UPEM} 0)"><path d="{GLYPH_NE}"/></g>'
        "</g>"
    )


def build_icon_svg(size=512, padding=0.0):
    """完整版 logo SVG（深色圆角底 + 时钟环 + マネ）。"""
    r = size * 0.219
    cx = cy = size / 2
    ring = size * 0.297
    stroke = size * 0.035
    tick_in = ring - stroke / 2
    amber = size * 0.196  # 「マネ」视觉高度
    ticks = []
    for i in range(12):
        angle = math.radians(i * 30)
        dx, dy = math.sin(angle), -math.cos(angle)
        major = i % 3 == 0
        length = size * (0.050 if major else 0.024)
        width = size * (0.019 if major else 0.010)
        x0 = cx + dx * tick_in
        y0 = cy + dy * tick_in
        x1 = cx + dx * (tick_in - length)
        y1 = cy + dy * (tick_in - length)
        ticks.append(
            f'<line x1="{x0:.2f}" y1="{y0:.2f}" x2="{x1:.2f}" y2="{y1:.2f}" '
            f'stroke="url(#cy)" stroke-width="{width:.2f}" stroke-linecap="round" '
            f'opacity="{0.95 if major else 0.55}"/>'
        )
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0" stop-color="#0a1220"/>
      <stop offset="1" stop-color="#12304e"/>
    </linearGradient>
    <linearGradient id="cy" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2ee6d6"/>
      <stop offset="1" stop-color="#38bdf8"/>
    </linearGradient>
    <linearGradient id="am" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffd27f"/>
      <stop offset="1" stop-color="#f0a83c"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.32" cy="0.22" r="0.75">
      <stop offset="0" stop-color="#12475c" stop-opacity="0.85"/>
      <stop offset="1" stop-color="#12475c" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="{size}" height="{size}" rx="{r:.2f}" fill="url(#bg)"/>
  <rect width="{size}" height="{size}" rx="{r:.2f}" fill="url(#glow)"/>
  <circle cx="{cx}" cy="{cy}" r="{ring}" fill="none" stroke="url(#cy)" stroke-width="{stroke}"/>
  {"".join(ticks)}
  <g fill="url(#am)">{svg_text_group((cx, cy + size * 0.004), amber)}</g>
</svg>"""


def build_mark_svg(size=96):
    """内联标志（透明底：时钟环 + 「マネ」），用于侧栏/关于页。"""
    cx = cy = size / 2
    ring = size * 0.402
    stroke = size * 0.062
    tick_in = ring - stroke / 2
    ticks = []
    for i in range(12):
        angle = math.radians(i * 30)
        dx, dy = math.sin(angle), -math.cos(angle)
        major = i % 3 == 0
        length = size * (0.062 if major else 0.030)
        width = size * (0.030 if major else 0.016)
        ticks.append(
            f'<line x1="{cx + dx * tick_in:.2f}" y1="{cy + dy * tick_in:.2f}" '
            f'x2="{cx + dx * (tick_in - length):.2f}" y2="{cy + dy * (tick_in - length):.2f}" '
            f'stroke="url(#cy)" stroke-width="{width:.2f}" stroke-linecap="round" '
            f'opacity="{0.95 if major else 0.55}"/>'
        )
    scale, tx, ty, _w = glyph_transform(TEXT_BOX, (cx, cy + size * 0.008), size * 0.300)
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">
  <defs>
    <linearGradient id="cy" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2ee6d6"/>
      <stop offset="1" stop-color="#38bdf8"/>
    </linearGradient>
    <linearGradient id="am" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffd27f"/>
      <stop offset="1" stop-color="#f0a83c"/>
    </linearGradient>
  </defs>
  <circle cx="{cx}" cy="{cy}" r="{ring}" fill="none" stroke="url(#cy)" stroke-width="{stroke}"/>
  {"".join(ticks)}
  <g fill="url(#am)"><g transform="translate({tx:.3f} {ty:.3f}) scale({scale:.6f} {-scale:.6f})"><path d="{GLYPH_MA}"/><g transform="translate({UPEM} 0)"><path d="{GLYPH_NE}"/></g></g></g>
</svg>"""


def build_clock_svg(size=64):
    """超小尺寸标志（时钟）：粗环 + 指针，用作 favicon。"""
    cx = cy = size / 2
    ring = size * 0.385
    stroke = size * 0.095
    tick_in = ring - stroke / 2
    ticks = []
    for i in range(12):
        angle = math.radians(i * 30)
        dx, dy = math.sin(angle), -math.cos(angle)
        major = i % 3 == 0
        length = size * (0.095 if major else 0.045)
        width = size * (0.045 if major else 0.022)
        ticks.append(
            f'<line x1="{cx + dx * tick_in:.2f}" y1="{cy + dy * tick_in:.2f}" '
            f'x2="{cx + dx * (tick_in - length):.2f}" y2="{cy + dy * (tick_in - length):.2f}" '
            f'stroke="#e8fbff" stroke-width="{width:.2f}" stroke-linecap="round" '
            f'opacity="{0.95 if major else 0.55}"/>'
        )
    hand_hour = size * 0.205
    hand_min = size * 0.285
    a_hour = math.radians(300)  # 10 点
    a_min = math.radians(60)    # 2 点
    return f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">
  <defs>
    <linearGradient id="cy" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2ee6d6"/>
      <stop offset="1" stop-color="#38bdf8"/>
    </linearGradient>
  </defs>
  <circle cx="{cx}" cy="{cy}" r="{ring}" fill="none" stroke="url(#cy)" stroke-width="{stroke}"/>
  {"".join(ticks)}
  <line x1="{cx}" y1="{cy}" x2="{cx + math.sin(a_hour) * hand_hour:.2f}" y2="{cy - math.cos(a_hour) * hand_hour:.2f}" stroke="#ffd27f" stroke-width="{size * 0.062:.2f}" stroke-linecap="round"/>
  <line x1="{cx}" y1="{cy}" x2="{cx + math.sin(a_min) * hand_min:.2f}" y2="{cy - math.cos(a_min) * hand_min:.2f}" stroke="#ffd27f" stroke-width="{size * 0.048:.2f}" stroke-linecap="round"/>
  <circle cx="{cx}" cy="{cy}" r="{size * 0.032:.2f}" fill="#ffd27f"/>
</svg>"""


# ---------------------------------------------------------------- 位图绘制
class Canvas:
    def __init__(self, size, ss=4):
        self.size = size
        self.ss = ss
        self.px = size * ss
        self.img = Image.new("RGBA", (self.px, self.px), (0, 0, 0, 0))
        self.draw = ImageDraw.Draw(self.img)

    def scale(self, value):
        return value * self.ss

    def point(self, xy):
        return (xy[0] * self.ss, xy[1] * self.ss)


def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def paint_background(size, radius, rounded=True):
    ss = 4
    px = size * ss
    img = Image.new("RGB", (px, px), BG_TOP)
    d = ImageDraw.Draw(img)
    for y in range(px):
        d.line([(0, y), (px, y)], fill=lerp(BG_TOP, BG_BOTTOM, y / (px - 1)))
    glow = Image.new("RGB", (px, px), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    for r in range(int(px * 0.62), 0, -max(1, int(px * 0.01))):
        t = 1 - r / (px * 0.62)
        gd.ellipse((px * 0.34 - r, px * 0.24 - r, px * 0.34 + r, px * 0.24 + r),
                   fill=lerp((0, 0, 0), (14, 76, 100), t * 0.75))
    glow = glow.filter(ImageFilter.GaussianBlur(px * 0.05))
    img = Image.blend(img, glow, 0.5)
    out = img.convert("RGBA")
    if rounded:
        mask = Image.new("L", (px, px), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, px - 1, px - 1), radius=radius * ss, fill=255)
        out.putalpha(mask)
    return out


def draw_logo_content(canvas, size, design="full", content_scale=1.0, content_offset=(0.0, 0.0)):
    """在透明画布上画时钟环 + 刻度 + 文字；content_scale 用于 maskable 安全区缩放。"""
    d = canvas.draw
    ss = canvas.ss
    s = content_scale
    cx = size / 2 + content_offset[0]
    cy = size / 2 + content_offset[1]

    if design == "inline":
        ring = size * 0.402 * s
        stroke = size * 0.062 * s
        tick_in = ring - stroke / 2
        for i in range(12):
            angle = math.radians(i * 30)
            dx, dy = math.sin(angle), -math.cos(angle)
            major = i % 3 == 0
            length = size * (0.062 if major else 0.030) * s
            width = size * (0.030 if major else 0.016) * s
            color = (CYAN[0], CYAN[1], CYAN[2], 242 if major else 140)
            d.line([(cx + dx * tick_in, cy + dy * tick_in), (cx + dx * (tick_in - length), cy + dy * (tick_in - length))],
                   fill=color, width=max(1, round(width * ss)))
            _round_cap(canvas, cx + dx * tick_in, cy + dy * tick_in, width / 2, color)
            _round_cap(canvas, cx + dx * (tick_in - length), cy + dy * (tick_in - length), width / 2, color)
        _ring(canvas, cx, cy, ring, stroke, CYAN + (255,))
        text_height = size * 0.300 * s
        glyphs = [{"d": GLYPH_MA, "dx": 0.0}, {"d": GLYPH_NE, "dx": float(UPEM)}]
        for pts in screen_polygons(TEXT_BOX, (cx, cy + size * 0.008 * s), text_height, glyphs):
            d.polygon([(p[0] * ss, p[1] * ss) for p in pts], fill=AMBER + (255,))
        return

    if design == "clock":
        ring = size * 0.385 * s
        stroke = size * 0.095 * s
        tick_in = ring - stroke / 2
        white = (232, 251, 255)
        for i in range(12):
            angle = math.radians(i * 30)
            dx, dy = math.sin(angle), -math.cos(angle)
            major = i % 3 == 0
            length = size * (0.095 if major else 0.045) * s
            width = size * (0.045 if major else 0.022) * s
            color = white + (242 if major else 150,)
            d.line([(cx + dx * tick_in, cy + dy * tick_in), (cx + dx * (tick_in - length), cy + dy * (tick_in - length))],
                   fill=color, width=max(1, round(width * ss)))
            _round_cap(canvas, cx + dx * tick_in, cy + dy * tick_in, width / 2, color)
            _round_cap(canvas, cx + dx * (tick_in - length), cy + dy * (tick_in - length), width / 2, color)
        _ring(canvas, cx, cy, ring, stroke, CYAN + (255,), glow=True)
        hand_hour = size * 0.205 * s
        hand_min = size * 0.285 * s
        a_hour = math.radians(300)
        a_min = math.radians(60)
        amber = AMBER + (255,)
        d.line([(cx, cy), (cx + math.sin(a_hour) * hand_hour, cy - math.cos(a_hour) * hand_hour)],
               fill=amber, width=max(1, round(size * 0.062 * s * ss)))
        d.line([(cx, cy), (cx + math.sin(a_min) * hand_min, cy - math.cos(a_min) * hand_min)],
               fill=amber, width=max(1, round(size * 0.048 * s * ss)))
        dot = size * 0.032 * s
        d.ellipse((cx * ss - dot * ss, cy * ss - dot * ss, cx * ss + dot * ss, cy * ss + dot * ss), fill=amber)
        return

    ring = size * 0.297 * s
    stroke = size * 0.035 * s
    tick_in = ring - stroke / 2
    for i in range(12):
        angle = math.radians(i * 30)
        dx, dy = math.sin(angle), -math.cos(angle)
        major = i % 3 == 0
        length = size * (0.050 if major else 0.024) * s
        width = size * (0.019 if major else 0.010) * s
        color = (CYAN[0], CYAN[1], CYAN[2], 242 if major else 140)
        d.line([(cx + dx * tick_in, cy + dy * tick_in), (cx + dx * (tick_in - length), cy + dy * (tick_in - length))],
               fill=color, width=max(1, round(width * ss)))
        _round_cap(canvas, cx + dx * tick_in, cy + dy * tick_in, width / 2, color)
        _round_cap(canvas, cx + dx * (tick_in - length), cy + dy * (tick_in - length), width / 2, color)
    # 内环光晕
    _ring(canvas, cx, cy, ring, stroke, CYAN + (255,), glow=True)
    text_height = size * 0.196 * s
    glyphs = [{"d": GLYPH_MA, "dx": 0.0}, {"d": GLYPH_NE, "dx": float(UPEM)}]
    for pts in screen_polygons(TEXT_BOX, (cx, cy + size * 0.004 * s), text_height, glyphs):
        d.polygon([(p[0] * ss, p[1] * ss) for p in pts], fill=AMBER + (255,))


def _round_cap(canvas, x, y, radius, color):
    if radius <= 0:
        return
    ss = canvas.ss
    r = radius * ss
    canvas.draw.ellipse((x * ss - r, y * ss - r, x * ss + r, y * ss + r), fill=color)


def _ring(canvas, cx, cy, radius, stroke, color, glow=False):
    ss = canvas.ss
    box = ((cx - radius) * ss, (cy - radius) * ss, (cx + radius) * ss, (cy + radius) * ss)
    if glow:
        layer = Image.new("RGBA", canvas.img.size, (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        ld.ellipse(box, outline=(CYAN[0], CYAN[1], CYAN[2], 90), width=round(stroke * ss * 2.4))
        layer = layer.filter(ImageFilter.GaussianBlur(stroke * ss * 0.9))
        canvas.img.alpha_composite(layer)
    canvas.draw.ellipse(box, outline=color, width=max(1, round(stroke * ss)))


def render_icon(size, design="full", rounded=True, content_scale=1.0, with_bg=True):
    ss = 4
    canvas = Canvas(size, ss)
    if with_bg:
        bg = paint_background(size, 0 if not rounded else size * 0.219, rounded=rounded)
        canvas.img.alpha_composite(bg)
    draw_logo_content(canvas, size, design=design, content_scale=content_scale)
    out = canvas.img.resize((size, size), Image.LANCZOS)
    return out


def main():
    os.makedirs(OUT, exist_ok=True)
    os.makedirs(os.path.dirname(JS_OUT), exist_ok=True)

    icon512 = render_icon(512, design="full", rounded=True)
    icon512.save(os.path.join(OUT, "icon-512.png"), optimize=True)
    icon512.resize((192, 192), Image.LANCZOS).save(os.path.join(OUT, "icon-192.png"), optimize=True)
    render_icon(512, design="full", rounded=False, content_scale=0.78).save(
        os.path.join(OUT, "maskable-512.png"), optimize=True)
    render_icon(180, design="full", rounded=False, content_scale=0.92).save(
        os.path.join(OUT, "apple-touch-icon.png"), optimize=True)
    render_icon(96, design="clock", rounded=True).resize((32, 32), Image.LANCZOS).save(
        os.path.join(OUT, "favicon-32.png"), optimize=True)

    with open(os.path.join(OUT, "logo.svg"), "w", encoding="utf-8") as fh:
        fh.write(build_icon_svg())
    with open(os.path.join(OUT, "logo-mark.svg"), "w", encoding="utf-8") as fh:
        fh.write(build_mark_svg())
    with open(os.path.join(OUT, "logo-clock.svg"), "w", encoding="utf-8") as fh:
        fh.write(build_clock_svg())

    mark = build_mark_svg()
    full = build_icon_svg()
    clock = build_clock_svg()
    js = (
        "/**\n"
        " * 品牌标志（由 tools/gen-icons.py 生成，请勿手改）\n"
        " * - LOGO_MARK_SVG：时钟环 + マネ（透明底），用于侧栏 / 关于页\n"
        " * - LOGO_FULL_SVG：完整版（深色圆角底 + 时钟环 + マネ），用于登录页\n"
        " * - LOGO_CLOCK_SVG：超小尺寸时钟（透明底），用于极小的展示位置\n"
        " */\n"
        f"export const LOGO_MARK_SVG = {json.dumps(mark, ensure_ascii=False)};\n\n"
        f"export const LOGO_FULL_SVG = {json.dumps(full, ensure_ascii=False)};\n\n"
        f"export const LOGO_CLOCK_SVG = {json.dumps(clock, ensure_ascii=False)};\n"
    )
    with open(JS_OUT, "w", encoding="utf-8") as fh:
        fh.write(js)

    for name in ("icon-192.png", "icon-512.png", "maskable-512.png", "apple-touch-icon.png", "favicon-32.png"):
        path = os.path.join(OUT, name)
        print(f"{name:24s} {os.path.getsize(path) / 1024:7.1f} KB  {Image.open(path).size}")
    print("已生成 logo.svg / logo-mark.svg / logo-clock.svg / js/logo-mark.js")


if __name__ == "__main__":
    main()
