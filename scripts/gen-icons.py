#!/usr/bin/env python3
"""生成 PWA 图标:同心年轮(与界面里的品牌标记同一图形),输出到 apps/web/public/icons。

为什么自己画:项目没有图片资产,CSP 也不允许外链;图标必须与界面里的标记一致,
所以用同一套几何(三个同心圆 + 中心实心)按尺寸重画。

用法:python3 scripts/gen-icons.py
"""
import pathlib

from PIL import Image, ImageDraw

OUT = pathlib.Path(__file__).resolve().parents[1] / "apps" / "web" / "public" / "icons"
GROUND = (242, 244, 246, 255)  # --ground
INK = (10, 10, 10, 255)  # --text


def draw(size: int, *, padding: float, scale: int = 4) -> Image.Image:
    """画一枚图标。padding 是四周留白占比(maskable 要 10~20%)。"""
    s = size * scale
    img = Image.new("RGBA", (s, s), GROUND)
    d = ImageDraw.Draw(img)
    inner = s * (1 - 2 * padding)
    cx = cy = s / 2
    # 半径按界面里的 24 视框等比:9.25 / 5.75 / 2.25
    for r, w in ((9.25 / 24 * inner, 1.4 / 24 * inner), (5.75 / 24 * inner, 1.4 / 24 * inner)):
        d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=INK, width=max(2, int(round(w))))
    r = 2.25 / 24 * inner
    d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=INK)
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    jobs = [
        ("icon-192.png", 192, 0.16),
        ("icon-512.png", 512, 0.16),
        ("icon-maskable-192.png", 192, 0.24),
        ("icon-maskable-512.png", 512, 0.24),
        ("apple-touch-icon.png", 180, 0.14),
    ]
    for name, size, pad in jobs:
        draw(size, padding=pad).save(OUT / name, optimize=True)
        print("wrote", OUT / name)


if __name__ == "__main__":
    main()
