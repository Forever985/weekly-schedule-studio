"""grid_scan.py - 逐格检查 card 版式的卡片是否"均匀装了东西"

为什么要单独写：图像预览工具不可用，2x2 改动的效果没法用眼睛确认。
但"卡片里空不空""字有没有跑出格子"这两件事是可以量出来的。

判据要分三层，否则会被底色和装饰骗过去：
  page  —— 页面底色（bg），四角取亮色
  chip  —— 卡片底色，必须显式传入（--chip），因为 pop 的 #fffbe8
           和 #ffffff 只差 27，靠聚类分不开
  content —— 既不是 page 也不是 chip 的像素，才算真正的内容

检查三件事：
  1. 每格内 content 占格面积比（太低 = 卡片里空得能养鱼）
  2. 格间缝隙里有没有 chip 色（说明卡片越界压到邻居）
  3. 各格 content 比的离散度（差太多 = 有的塞满、有的空着）

几何直接从 core 算，不猜：--geom 取自 `core.computeBox(sizeId, week)`，
见 tools/probe_grid_geom.js。

用法：
  python tools/grid_scan.py tools/out/docs/promo_16x9.png \\
      --chip ffffff \\
      --geom '{"left":106,"top":246,"w":1708,"h":782,"gap":26,"rows":2,"cols":2}'
"""
import sys
import os
import json
import argparse
from PIL import Image


def near(c, ref, tol):
    return abs(c[0] - ref[0]) + abs(c[1] - ref[1]) + abs(c[2] - ref[2]) <= tol


def corner_bg(img):
    w, h = img.size
    px = img.convert('RGB').load()
    pts = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3)]
    vals = [px[x, y] for x, y in pts]
    return max(vals, key=lambda c: sum(c))


def scan_cell(px, x0, y0, w, h, bg, chip):
    content = chipPx = 0
    for y in range(y0, y0 + h):
        for x in range(x0, x0 + w):
            c = px[x, y]
            if near(c, chip, 10):
                chipPx += 1
            elif not near(c, bg, 24):
                content += 1
    total = w * h
    return {
        'content': content / total if total else 0.0,
        'chip': chipPx / total if total else 0.0,
        'ink': content,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('png')
    ap.add_argument('--geom', required=True, help='JSON: left,top,w,h,gap,rows,cols')
    ap.add_argument('--chip', default=None, help='卡片底色，如 ffffff。缺省时自动取格中心色')
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args()

    g = json.loads(args.geom)
    left, top = int(g['left']), int(g['top'])
    W, H = int(g['w']), int(g['h'])
    gap = int(g['gap'])
    rows, cols = int(g['rows']), int(g['cols'])

    img = Image.open(args.png).convert('RGB')
    px = img.load()
    bg = corner_bg(img)

    cw = (W - gap * (cols - 1)) // cols
    ch = (H - gap * (rows - 1)) // rows

    if args.chip:
        hx = args.chip.lstrip('#')
        chip = (int(hx[0:2], 16), int(hx[2:4], 16), int(hx[4:6], 16))
    else:
        # 第一格右侧靠内的位置通常在卡片留白上，不是文字
        chip = px[left + cw - 6, top + 4]

    cells = []
    for r in range(rows):
        for c in range(cols):
            x0 = left + c * (cw + gap)
            y0 = top + r * (ch + gap)
            s = scan_cell(px, x0, y0, cw, ch, bg, chip)
            s['r'], s['c'] = r, c
            cells.append(s)

    ratios = [c['content'] for c in cells]
    mean = sum(ratios) / len(ratios)
    spread = max(ratios) - min(ratios)

    # 缝隙里出现卡片色 = 卡片压过界（装饰纹理不会是这个颜色）
    seam = 0
    if cols > 1:
        for c in range(cols - 1):
            sx = left + (c + 1) * cw + c * gap + gap // 2
            for y in range(top, top + H):
                if near(px[sx, y], chip, 10):
                    seam += 1
    if rows > 1:
        for r in range(rows - 1):
            sy = top + (r + 1) * ch + r * gap + gap // 2
            for x in range(left, left + W):
                if near(px[x, sy], chip, 10):
                    seam += 1

    out = {
        'png': os.path.basename(args.png), 'grid': f'{rows}x{cols}',
        'cell': [cw, ch], 'bg': bg, 'chip': chip, 'cells': cells,
        'mean': round(mean, 4), 'spread': round(spread, 4), 'seam_ink': seam,
    }
    if args.json:
        print(json.dumps(out, ensure_ascii=False))
        return 0

    print(f"{out['png']}  {rows}x{cols}  格 {cw}x{ch}  page={bg} chip={chip}")
    for c in cells:
        print(f"  [{c['r']},{c['c']}] 内容 {c['content'] * 100:5.1f}%  "
              f"卡片底 {c['chip'] * 100:5.1f}%  {'#' * int(c['content'] * 400)}")
    print(f"  均值 {mean * 100:.1f}%  离散 {spread * 100:.1f}%  缝隙卡片色 {seam}px")

    bad = 0
    if mean < 0.02:
        print('  ! 卡片里几乎没内容（均值 < 2%）'); bad += 1
    if spread > 0.10:
        print(f'  ! 格间不均（离散 {spread * 100:.1f}% > 10%）'); bad += 1
    if seam > 0:
        print(f'  ! 卡片压进格间缝隙（{seam}px）'); bad += 1
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())