#!/usr/bin/env python3
"""
Puts the two screens taken by web/tests/e2e/readme-picture.mjs together into assets/screenshot.png.

    cd web && node tests/e2e/readme-picture.mjs && python3 ../tools/readme-picture.py      # needs Pillow
"""
import os

from PIL import Image, ImageDraw, ImageFilter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, 'web', 'tests', 'e2e', 'out')
W, H = 3200, 1960
INK = (26, 24, 22)


def rounded(image, radius, border=(74, 69, 62), width=3):
    mask = Image.new('L', image.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, image.size[0] - 1, image.size[1] - 1), radius, fill=255)
    out = Image.new('RGBA', image.size, (0, 0, 0, 0))
    out.paste(image, (0, 0), mask)
    half = width // 2
    ImageDraw.Draw(out).rounded_rectangle((half, half, image.size[0] - 1 - half, image.size[1] - 1 - half), radius, outline=border + (255,), width=width)
    return out


def shadow(size, radius, blur, alpha):
    pad = blur * 3
    layer = Image.new('RGBA', (size[0] + pad * 2, size[1] + pad * 2), (0, 0, 0, 0))
    ImageDraw.Draw(layer).rounded_rectangle((pad, pad, pad + size[0], pad + size[1]), radius, fill=(0, 0, 0, alpha))
    return layer.filter(ImageFilter.GaussianBlur(blur)), pad


def main():
    desktop = Image.open(os.path.join(SHOTS, 'desktop.png')).convert('RGB')
    phone = Image.open(os.path.join(SHOTS, 'phone.png')).convert('RGB')

    # a warm glow behind the screens, drawn small and blurred, then scaled up
    glow = Image.new('RGB', (W // 8, H // 8), INK)
    pen = ImageDraw.Draw(glow)
    pen.ellipse((W // 8 * 0.50, H // 8 * 0.25, W // 8 * 1.02, H // 8 * 1.05), fill=(92, 48, 32))
    pen.ellipse((-W // 8 * 0.1, -H // 8 * 0.2, W // 8 * 0.4, H // 8 * 0.5), fill=(52, 40, 30))
    glow = glow.filter(ImageFilter.GaussianBlur(26)).resize((W, H), Image.BICUBIC)
    canvas = Image.blend(Image.new('RGB', (W, H), INK), glow, 0.85).convert('RGBA')

    dw = 2560
    dh = round(desktop.size[1] * dw / desktop.size[0])
    dx, dy = 130, 150
    layer, pad = shadow((dw, dh), 30, 40, 150)
    canvas.alpha_composite(layer, (dx - pad, dy - pad + 30))
    canvas.alpha_composite(rounded(desktop.resize((dw, dh), Image.LANCZOS), 30), (dx, dy))

    ph = 1560
    pw = round(phone.size[0] * ph / phone.size[1])
    px, py = W - pw - 150, H - ph - 110
    layer, pad = shadow((pw, ph), 70, 46, 190)
    canvas.alpha_composite(layer, (px - pad, py - pad + 28))
    canvas.alpha_composite(rounded(phone.resize((pw, ph), Image.LANCZOS), 70, width=5), (px, py))

    target = os.path.join(ROOT, 'assets', 'screenshot.png')
    canvas.convert('RGB').save(target)
    print(f'Wrote {target}')


if __name__ == '__main__':
    main()
