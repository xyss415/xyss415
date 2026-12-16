#!/usr/bin/env python3
"""把一张人像/头像图片转成点阵数据 assets/dots.json。

抠背景用饱和度而不是亮度：白底、灰地砖、投影的饱和度都很低，
用亮度阈值会把它们和主体混成一片。
流程：
  1. 每格按"高饱和像素占比 > sat_ratio"判定为前景；
  2. 只保留面积最大的连通域（去掉画面里别的彩色杂物）；
  3. 从边框做泛洪，没被淹到的空格视为"内部空洞"（眼白、瞳孔、高光）并补回前景；
  4. 前景格取平均色，k-means 量化成 palette 索引。

用法：
  python tools/image_to_dots.py source/profile-pic.jpg assets/dots.json --cols 48
  python tools/image_to_dots.py --preview assets/dots.json preview.png
"""
import argparse
import json
import math
import random
import sys
from collections import deque

from PIL import Image


def rgb_to_hsv_sat(r, g, b):
    mx, mn = max(r, g, b), min(r, g, b)
    return 0.0 if mx == 0 else (mx - mn) / mx


def build_mask(img, cols, rows, sat_min, sat_ratio):
    w, h = img.size
    px = img.load()
    mask = [[False] * cols for _ in range(rows)]
    colors = [[None] * cols for _ in range(rows)]
    for ry in range(rows):
        y0, y1 = round(ry * h / rows), round((ry + 1) * h / rows)
        for rx in range(cols):
            x0, x1 = round(rx * w / cols), round((rx + 1) * w / cols)
            hot = total = 0
            sr = sg = sb = 0
            for y in range(y0, y1):
                for x in range(x0, x1):
                    r, g, b = px[x, y]
                    total += 1
                    if rgb_to_hsv_sat(r, g, b) >= sat_min:
                        hot += 1
                    sr += r
                    sg += g
                    sb += b
            colors[ry][rx] = (sr // total, sg // total, sb // total)
            if total and hot / total >= sat_ratio:
                mask[ry][rx] = True
    return mask, colors


def largest_component(mask, rows, cols):
    seen = [[False] * cols for _ in range(rows)]
    best = []
    for sy in range(rows):
        for sx in range(cols):
            if not mask[sy][sx] or seen[sy][sx]:
                continue
            comp, q = [], deque([(sy, sx)])
            seen[sy][sx] = True
            while q:
                y, x = q.popleft()
                comp.append((y, x))
                for dy in (-1, 0, 1):
                    for dx in (-1, 0, 1):
                        ny, nx = y + dy, x + dx
                        if 0 <= ny < rows and 0 <= nx < cols and mask[ny][nx] and not seen[ny][nx]:
                            seen[ny][nx] = True
                            q.append((ny, nx))
            if len(comp) > len(best):
                best = comp
    keep = [[False] * cols for _ in range(rows)]
    for y, x in best:
        keep[y][x] = True
    return keep


def fill_holes(mask, rows, cols):
    outside = [[False] * cols for _ in range(rows)]
    q = deque()
    for y in range(rows):
        for x in range(cols):
            if y in (0, rows - 1) or x in (0, cols - 1):
                if not mask[y][x] and not outside[y][x]:
                    outside[y][x] = True
                    q.append((y, x))
    while q:
        y, x = q.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < rows and 0 <= nx < cols and not mask[ny][nx] and not outside[ny][nx]:
                outside[ny][nx] = True
                q.append((ny, nx))
    return [[mask[y][x] or not outside[y][x] for x in range(cols)] for y in range(rows)]


def kmeans(points, k, iters=12, seed=7):
    rnd = random.Random(seed)
    centers = [points[rnd.randrange(len(points))]]
    while len(centers) < k:
        far = max(points, key=lambda p: min(sum((p[i] - c[i]) ** 2 for i in range(3)) for c in centers))
        centers.append(far)
    for _ in range(iters):
        sums = [[0.0, 0.0, 0.0, 0] for _ in range(k)]
        for p in points:
            idx = min(range(k), key=lambda i: sum((p[j] - centers[i][j]) ** 2 for j in range(3)))
            s = sums[idx]
            s[0] += p[0]; s[1] += p[1]; s[2] += p[2]; s[3] += 1
        for i, s in enumerate(sums):
            if s[3]:
                centers[i] = (s[0] / s[3], s[1] / s[3], s[2] / s[3])
    return centers


def to_hex(c, gain=1.0):
    r, g, b = (max(0, min(255, round(v * gain))) for v in c)
    return f"#{r:02x}{g:02x}{b:02x}"


def convert(path, out, cols, sat_min, sat_ratio, k, gain):
    img = Image.open(path).convert("RGB")
    w, h = img.size
    rows = round(cols * h / w)
    mask, colors = build_mask(img, cols, rows, sat_min, sat_ratio)
    mask = largest_component(mask, rows, cols)
    mask = fill_holes(mask, rows, cols)
    pts = [colors[y][x] for y in range(rows) for x in range(cols) if mask[y][x]]
    centers = kmeans(pts, k)
    palette = [to_hex(c, gain) for c in centers]
    grid = []
    for y in range(rows):
        row = []
        for x in range(cols):
            if not mask[y][x]:
                row.append(-1)
            else:
                c = colors[y][x]
                idx = min(range(k), key=lambda i: sum((c[j] - centers[i][j]) ** 2 for j in range(3)))
                row.append(idx)
        grid.append(row)
    data = {"cols": cols, "rows": rows, "palette": palette, "grid": grid}
    with open(out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
    filled = sum(v >= 0 for row in grid for v in row)
    print(f"{out}: {cols}x{rows}, foreground {filled}/{cols * rows} ({filled * 100 // (cols * rows)}%), palette {len(palette)}")


def preview(dots_path, png_path, cell=10):
    with open(dots_path, encoding="utf-8") as f:
        d = json.load(f)
    cols, rows, pal, grid = d["cols"], d["rows"], d["palette"], d["grid"]
    img = Image.new("RGB", (cols * cell, rows * cell), "#0d1117")
    px = img.load()
    for y in range(rows):
        for x in range(cols):
            v = grid[y][x]
            if v < 0:
                continue
            col = tuple(int(pal[v][i:i + 2], 16) for i in (1, 3, 5))
            cx, cy, r = x * cell + cell / 2, y * cell + cell / 2, cell * 0.38
            for py in range(int(cy - r), int(cy + r) + 1):
                for pxx in range(int(cx - r), int(cx + r) + 1):
                    if (pxx + 0.5 - cx) ** 2 + (py + 0.5 - cy) ** 2 <= r * r and 0 <= pxx < cols * cell and 0 <= py < rows * cell:
                        px[pxx, py] = col
    img.save(png_path)
    print(f"preview -> {png_path}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input", nargs="?")
    ap.add_argument("output", nargs="?")
    ap.add_argument("--cols", type=int, default=48)
    ap.add_argument("--sat-min", type=float, default=0.28)
    ap.add_argument("--sat-ratio", type=float, default=0.30)
    ap.add_argument("--palette", type=int, default=12)
    ap.add_argument("--gain", type=float, default=1.08)
    ap.add_argument("--preview")
    a = ap.parse_args()
    if a.preview:
        preview(a.input, a.preview)
        return
    if not a.input or not a.output:
        sys.exit("usage: image_to_dots.py INPUT OUTPUT [--cols N]  |  INPUT --preview PNG")
    convert(a.input, a.output, a.cols, a.sat_min, a.sat_ratio, a.palette, a.gain)


if __name__ == "__main__":
    main()
