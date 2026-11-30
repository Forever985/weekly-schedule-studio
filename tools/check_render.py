"""check_render.py — 对渲染出的 PNG 做区域级断言（替代肉眼检查）

布局参数不靠手写常量，而是从 core.js 的 computeBox 直接取（由 render-suite.js
写入 boxes.json），这样排版一改，断言跟着走，不会出现「工具和实现各说各话」。

用法（在仓库根目录）：
    node tools/render-suite.js        # 产出 tools/out/renders/*.png + boxes.json
    python tools/check_render.py      # 校验

需要：pip install pillow
"""
import json
import os
import sys

from PIL import Image

OUTDIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out')


def diff(a, b):
    return abs(a[0] - b[0]) + abs(a[1] - b[1]) + abs(a[2] - b[2])


def count_ink(im, box, bg, thr):
    """统计 box 内明显区别于背景的像素数"""
    x0, y0, x1, y1 = box
    px = im.load()
    W, H = im.size
    n = 0
    tot = 0
    for y in range(max(0, y0), min(H, y1), 2):
        for x in range(max(0, x0), min(W, x1), 2):
            tot += 1
            if diff(px[x, y], bg) > thr:
                n += 1
    return n, tot


def check(path, box, layout, expect_rows=7):
    im = Image.open(path).convert('RGB')
    W, H = im.size
    px = im.load()

    fails = []
    info = {'px': f'{W}x{H}', 'layout': layout}

    # 1) 画布尺寸必须与 computeBox 完全一致
    want_w = round(box['W'] * box.get('scale', 1))
    want_h = round(box['H'] * box.get('scale', 1))
    if (W, H) != (want_w, want_h):
        fails.append(f'画布尺寸 {W}x{H} 与 computeBox 期望 {want_w}x{want_h} 不符')

    bg = px[min(W - 1, box['padX'] // 2), min(H - 1, H // 2)]
    info['bg'] = bg

    # 2) 四边安全边距：靠近边缘的窄条里不应有墨（防止内容溢出画布）
    edge = max(4, min(box['padX'], box['padY']) // 3)
    for name, strip in [
        ('上', (0, 0, W, edge)),
        ('下', (0, H - edge, W, H)),
        ('左', (0, 0, edge, H)),
        ('右', (W - edge, 0, W, H)),
    ]:
        n, t = count_ink(im, strip, bg, 40)
        if n > t * 0.30:
            fails.append(f'{name}边缘 {edge}px 内墨迹过多（{n}/{t}），内容可能溢出')

    # 3) 头部：标题必须有墨
    hx0, hy0 = box['padX'], box['padY']
    hx1 = hx0 + int(box['contentW'] * 0.62)
    hy1 = hy0 + box['headerH']
    n, t = count_ink(im, (hx0, hy0, hx1, hy1), bg, 55)
    info['header_ink'] = n
    if n < 30:
        fails.append(f'头部标题区几乎没有字（{n} px）')

    # 4) 逐行：每行都要有墨
    if layout == 'card':
        region_y0 = box['tableTop']
        region_y1 = box['tableTop'] + box['tableH']
        n, t = count_ink(im, (box['padX'], region_y0,
                              box['padX'] + box['contentW'], region_y1), bg, 55)
        info['grid_ink'] = n
        if n < 300:
            fails.append(f'宫格区域墨迹过少（{n} px）')
    else:
        rows_ink = []
        for i in range(expect_rows):
            y0 = box['tableTop'] + i * (box['rowH'] + box['rowGap'])
            y1 = y0 + box['rowH']
            # 列表条的正文在「徽章 + 时间列」之后，而这两者都按 rowH 定宽，
            # 所以起点必须跟着 rowH 走，不能按 contentW 的百分比猜。
            # 3.2 * rowH 大约是「徽章 + 间距 + 时间 + 间距」的宽度。
            x0 = box['padX'] + (int(box['rowH'] * 0.05) if layout == 'minimal'
                                else int(box['rowH'] * 3.2))
            n, t = count_ink(im, (x0, y0 + 3,
                                  box['padX'] + box['contentW'] - 4, y1 - 3), bg, 55)
            rows_ink.append(n)
            if n < 12:
                fails.append(f'第{i+1}行内容区几乎没有字（{n} px）')
        info['row_ink'] = rows_ink

    # 5) 列表版：七天分别有左侧徽章色块
    if layout == 'list':
        found = 0
        for i in range(expect_rows):
            y0 = box['tableTop'] + i * (box['rowH'] + box['rowGap'])
            cx = box['padX'] + max(2, int(box['rowH'] * 0.31))
            cy = y0 + box['rowH'] // 2
            if 0 <= cx < W and 0 <= cy < H and diff(px[cx, cy], bg) > 30:
                found += 1
        info['badges'] = f'{found}/7'
        if found < 5:
            fails.append(f'星期徽章只有 {found}/7 有颜色')

    # 6) 不该出现「长条连续空白」（排版塌陷 / 大块漏画）
    #    行间隙本来就是空白，所以要按连续长度判断，而不是数散点。
    step = max(1, int(box['rowH'] / 8) if box['rowH'] > 8 else 1)
    blank_flags = []
    for y in range(box['padY'], H - box['padY'], step):
        n, t = count_ink(im, (box['padX'], y,
                              box['padX'] + box['contentW'], y + 1), bg, 45)
        blank_flags.append(n == 0)

    longest, cur = 0, 0
    for f in blank_flags:
        cur = cur + 1 if f else 0
        longest = max(longest, cur)
    longest_px = longest * step
    info['longest_blank'] = f'{longest_px}px'
    # 极简版整行只有一行字，垂直居中后上下留白本来就大（这是它的设计语言），
    # 所以判据放宽到一行高度；列表条有徽章+标签撑满，可以更严。
    factor = 1.05 if layout == 'minimal' else 0.60
    limit = max(24, int(box['rowH'] * factor))
    if longest_px > limit:
        fails.append(f'存在 {longest_px}px 连续空白（上限 {limit}px），排版可能有塌陷')

    # 7) 主题色确实被用上了：整图不能几乎只有背景色
    colors = im.getcolors(maxcolors=600000) or []
    info['colors'] = len(colors)
    if len(colors) < 60:
        fails.append(f'画面颜色过少（{len(colors)} 种），可能只画了背景')

    return info, fails


def main():
    boxes_path = os.path.join(OUTDIR, 'boxes.json')
    if not os.path.exists(boxes_path):
        print('缺少 boxes.json —— 先运行：node tools/render-suite.js')
        return 2
    with open(boxes_path, encoding='utf-8') as f:
        cases = json.load(f)

    total = 0
    for c in cases:
        path = os.path.join(OUTDIR, c['file'])
        if not os.path.exists(path):
            print(f'[MISSING] {c["file"]}')
            total += 1
            continue
        info, fails = check(path, c['box'], c['layout'])
        status = 'PASS' if not fails else 'FAIL'
        print(f'[{status}] {c["file"]:<38} {c["size"]:<5} {c["layout"]:<8} {c["theme"]:<10} {info}')
        for msg in fails:
            print('         - ' + msg)
        total += len(fails)

    print(f'\n=== {len(cases)} cases, {total} problems ===')
    return 0 if total == 0 else 1


if __name__ == '__main__':
    sys.exit(main())