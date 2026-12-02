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


def longest_blank_run(im, box, bg, thr=45):
    """正文区内最长的连续空白高度（px）。

    只扫 tableTop 起的正文区，不含头部到正文之间的分隔留白 ——
    那块是「头部下沿 + 首行上留白」的叠加，是设计的一部分。
    """
    px = im.load()
    W, H = im.size
    step = max(1, int(box['rowH'] / 8) if box['rowH'] > 8 else 1)
    scan_y0 = int(box['tableTop'])
    scan_y1 = int(min(H - box['padY'], box['tableTop'] + box['tableH']))
    longest, cur = 0, 0
    for y in range(scan_y0, scan_y1, step):
        n, t = count_ink(im, (box['padX'], y, box['padX'] + box['contentW'], y + 1), bg, thr)
        cur = cur + 1 if n == 0 else 0
        longest = max(longest, cur)
    return longest * step


def blank_limit(box, layout):
    """连续空白的上限。

    参照基准是「行高 + 行间距」而不是 rowH：
    塌陷表现为「本该有内容的一整行空了」，量级是 rowH+rowGap；
    而行内上下留白 + 行间距是行距本身，本来就在 rowH 量级内，
    用 rowH 当分母等于把行距当成塌陷（16:9 list 版 54px 就是这么误报的）。
    """
    pitch = box['rowH'] + box['rowGap']
    factor = 1.05 if layout == 'minimal' else 0.72
    return max(24, int(pitch * factor))


def self_test(case, bg):
    """判据自检：能通过，也必须抓得住真的塌陷。

    一个只会在正常图上打勾的判据是没有价值的 —— 它放宽到多大都没人知道。
    这里主动抹掉一整行，要求判据必须报警；抓不到就说明阈值被改松了。
    """
    from PIL import ImageDraw
    path = os.path.join(OUTDIR, case['file'])
    box = case['box']
    im = Image.open(path).convert('RGB')
    base = longest_blank_run(im, box, bg)
    limit = blank_limit(box, case['layout'])

    # 抹掉第 4 行（索引 3），模拟漏画一整行
    mut = im.copy()
    d = ImageDraw.Draw(mut)
    y0 = int(box['tableTop'] + 3 * (box['rowH'] + box['rowGap']))
    d.rectangle([int(box['padX']), y0,
                 int(box['padX'] + box['contentW']), y0 + int(box['rowH'])],
                fill=bg)
    erased = longest_blank_run(mut, box, bg)
    ok = erased > limit
    return base, erased, limit, ok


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
    #
    #    例外：顶部的主色边饰带。
    #    背景现在只在最上方画一条极薄的主色横带（有意为之的装饰），
    #    它贯穿整幅宽度、厚度只有几个像素。判据本意是抓"正文被挤出画布"，
    #    而正文溢出绝不会表现为"一条从头到尾均匀、贴着第 0 行的色带"。
    #    所以先量一下最上面几行的墨迹覆盖宽度：如果连续若干行都是
    #    "整行 90% 以上都有墨"，那就是边饰带，往下跳过它的厚度再判。
    #    否则 9:16 这种窄画布上，2160px 的整条带子会被当成溢出（实测误报）。
    edge = max(4, min(box['padX'], box['padY']) // 3)

    def band_thickness():
        """最顶上有多少行是"整行铺满"的边饰带

        不能用 count_ink —— 它隔 2 像素取样，而边饰带只有 4px 高，
        取样点会漏掉整条。这里逐行全宽度数，判据是"这一行 90% 以上
        的列都与背景不同"。正文溢出永远不是这个形状。
        """
        if W <= 0:
            return 0
        row_full = 0
        for y in range(min(edge, H)):
            same = 0
            for x in range(0, W, 2):
                if diff(px[x, y], bg) <= 40:
                    same += 1
            total = len(range(0, W, 2))
            if total and (total - same) > total * 0.90:
                row_full += 1
            else:
                break
        return row_full

    top_skip = band_thickness()
    if top_skip:
        info['top_band'] = top_skip

    for name, strip in [
        ('上', (0, top_skip, W, max(top_skip + 1, edge))),
        ('下', (0, H - edge, W, H)),
        ('左', (0, top_skip, edge, H)),
        ('右', (W - edge, top_skip, W, H)),
    ]:
        y0s, y1s = strip[1], strip[3]
        if y1s <= y0s:
            continue          # 边饰带把整条上边都吃掉了，没有可判的区域
        n, t = count_ink(im, strip, bg, 40)
        if t > 0 and n > t * 0.30:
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
    #    检测范围与上限的推导见 longest_blank_run / blank_limit。
    longest_px = longest_blank_run(im, box, bg)
    info['longest_blank'] = f'{longest_px}px'
    limit = blank_limit(box, layout)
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

    # 判据自检：拿第一张 list 版当作靶子，抹掉一行必须报警
    probe = next((c for c in cases if c['layout'] == 'list'), None)
    if probe and os.path.exists(os.path.join(OUTDIR, probe['file'])):
        pim = Image.open(os.path.join(OUTDIR, probe['file'])).convert('RGB')
        bg = pim.getpixel((2, 2))
        try:
            base, erased, limit, ok = self_test(probe, bg)
            status = 'OK' if ok else 'FAIL'
            print(f'[判据自检 {status}] 基线 {base}px / 上限 {limit}px / 抹掉一行后 {erased}px')
            if not ok:
                print('         - 阈值过松：抹掉一整行都没报警，这条判据已经失效')
                total += 1
        except Exception as e:  # noqa: BLE001 自检失败不该掩盖主结果
            print(f'[判据自检 SKIP] {e}')

    return 0 if total == 0 else 1


if __name__ == '__main__':
    sys.exit(main())