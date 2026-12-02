from PIL import Image
import os

d = 'tools/out/docs'
for f in sorted(os.listdir(d)):
    if not f.endswith('.png'):
        continue
    im = Image.open(os.path.join(d, f)).convert('RGB')
    w, h = im.size
    bg = im.getpixel((3, 3))
    px = im.load()
    rows = []
    for y in range(h):
        c = 0
        for x in range(0, w, 3):
            p = px[x, y]
            if abs(p[0] - bg[0]) + abs(p[1] - bg[1]) + abs(p[2] - bg[2]) > 45:
                c += 1
        rows.append(c)
    run = 0
    start = 0
    found = []
    for y, c in enumerate(rows):
        if c < 3:
            if run == 0:
                start = y
            run += 1
        else:
            if run >= 50:
                found.append((start, y - 1, run))
            run = 0
    if run >= 50:
        found.append((start, h - 1, run))
    inner = [x for x in found if x[0] > 60 and x[1] < h - 30]
    desc = ', '.join('{}-{} ({}px)'.format(s, e, n) for s, e, n in inner) or 'none'
    print('{:24} inner blanks >=50px: {}'.format(f, desc))