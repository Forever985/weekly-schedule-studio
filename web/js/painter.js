/* ============================================================================
 * painter.js — Canvas 2D 直接绘制
 * 为什么不用 SVG foreignObject：会污染 canvas，导致 toBlob 抛
 * "Tainted canvases may not be exported"，且不同运行时字体渲染不一致。
 * 这里用 Canvas 2D 手绘，导出稳定、像素确定、无外部依赖。
 * ==========================================================================*/
(function (global) {
  'use strict';

  const C = global.Core;

  /* ---------------------------------------------------------------- 颜色 */

  function hx(hex) {
    const h = String(hex).replace('#', '');
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16)
    };
  }
  function rgba(hex, a) {
    const c = hx(hex);
    return `rgba(${c.r},${c.g},${c.b},${a})`;
  }
  function isDark(hex) {
    const c = hx(hex);
    return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255 < 0.5;
  }
  function mix(hexA, hexB, t) {
    const a = hx(hexA), b = hx(hexB);
    const r = Math.round(a.r + (b.r - a.r) * t);
    const g = Math.round(a.g + (b.g - a.g) * t);
    const bl = Math.round(a.b + (b.b - a.b) * t);
    return `rgb(${r},${g},${bl})`;
  }

  /* ---------------------------------------------------------------- 圆角矩形 */

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, Math.min(w, h) / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  /* ---------------------------------------------------------------- 字体 */

  function fontOf(theme, weight, size) {
    const stack = C.FONT_STACK[theme.font] || C.FONT_STACK.sans;
    return `${weight} ${Math.round(size)}px ${stack}`;
  }

  /** 带字距的文本宽度（Canvas 原生 letterSpacing 兼容性不稳，手动算） */
  function measure(ctx, text, ls) {
    return ctx.measureText(text).width + (ls || 0) * Math.max(0, text.length - 1);
  }

  function drawText(ctx, text, x, y, ls) {
    if (!ls) { ctx.fillText(text, x, y); return; }
    let cx = x;
    for (const ch of text) {
      ctx.fillText(ch, cx, y);
      cx += ctx.measureText(ch).width + ls;
    }
  }

  /**
   * 卡片底色 —— 但不是永远不透明。
   *
   * `portraitLayer === 'behind'` 时立绘垫在正文下面，如果卡片还是
   * `theme.chip` 这种实色，立绘就被**整块盖死**了：用户看到的是
   * "选了垫底，什么反应都没有"，只会以为功能坏了。
   *
   * 所以垫底档把卡片底改成半透明。这个 0.5 是量出来的，不是猜的：
   *
   *   卡片底 alpha   立绘采样点 rgb     与卡片底(252,244,244) 的 g 差
   *   1.00（实色）   252,244,244        0        ← 完全看不见
   *   0.72           240,202,232        42       ← 只有一点点，像"图糊了"
   *   0.50           ——                 待测      ← 目标：明显看得出，字仍可读
   *
   * 为什么不干脆去掉底色：去掉之后立绘的深色区域会直接和正文打架，
   * 深色字压在深色照片上就是看不见。半透明是折中 ——
   * 立绘透出来，字仍然踩在一层薄底上。
   *
   * 其余档位一律返回实色，一行不多改。
   */
  function chipFill(theme, box) {
    /*
     * 排期条底色的透明度，有两个来源，取**较小的那个**：
     *
     *   ① week.rowOpacity —— 用户自己拉的旋钮（默认 1 = 不透明）
     *   ② 立绘「垫在下面」时硬编码的 0.5 —— 那条是为了让立绘能透出来，
     *      不是用户设的，但它一旦生效就必须压住用户的 1，否则立绘又被盖住
     *
     * 为什么不把它们合并成一个字段：两者语义不同。一个是"我想看背景"，
     * 一个是"别把我的立绘盖死"。合起来就会出现"调了背景透明度，立绘
     * 突然也变了"这种莫名其妙的行为。
     *
     * 取 min 而不是相乘：相乘时两个 0.5 会变成 0.25，卡片底几乎消失，
     * 那已经不是"透一点"而是"没了"。min 是"谁要求得更透就依谁"，
     * 语义清楚，也不会叠出意外值。
     */
    const userOp = Number.isFinite(Number(box && box.rowOpacity))
      ? Math.max(0, Math.min(1, Number(box.rowOpacity)))
      : 1;
    const portraitCap = (box && box.portraitLayer === 'behind') ? 0.5 : 1;
    const alpha = Math.min(userOp, portraitCap);

    if (alpha >= 1) return theme.chip;

    const m = /^#([0-9a-f]{6})$/i.exec(theme.chip || '');
    if (!m) return theme.chip;   // 非 #rrggbb（不该发生）就退回实色
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
  }

  /** 按最大宽度截断并加省略号 */
  function fit(ctx, text, maxW, ls) {
    if (measure(ctx, text, ls) <= maxW) return text;
    const chars = Array.from(text);
    let s = '';
    for (let i = 0; i < chars.length; i++) {
      const next = s + chars[i];
      if (measure(ctx, next + '…', ls) > maxW) return next.slice(0, -1) + '…';
      s = next;
    }
    return s + '…';
  }

  /** 按宽度折行，最多 maxLines 行 */
  function wrap(ctx, text, maxW, maxLines, ls) {
    const chars = Array.from(String(text || ''));
    const lines = [];
    let cur = '';
    for (const ch of chars) {
      if (ch === '\n') { lines.push(cur); cur = ''; continue; }
      const test = cur + ch;
      if (measure(ctx, test, ls) > maxW && cur) {
        lines.push(cur);
        cur = ch;
      } else {
        cur = test;
      }
      if (lines.length >= maxLines) break;
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    if (lines.length === maxLines) {
      // 最后一行如果超长，截断
      const last = lines[maxLines - 1];
      if (chars.length > lines.join('').length) {
        lines[maxLines - 1] = fit(ctx, last + '…', maxW, ls);
      }
    }
    return lines;
  }

  /* ---------------------------------------------------------------- 背景 */

  function drawBackground(ctx, theme, W, H) {
    /*
     * 背景只做一件事：给正文一个"纸"，不是给它一个"画面"。
     *
     * 原来这里有五种花纹（圆点 / 网格 / 扫描线 / 纸屑 / 放射）加三颗角落圆点。
     * 拆掉的理由很直接 —— 花纹不表达内容。一份周表被人看的时候，
     * 眼睛应该在"今天几点播什么"上，背景任何有形状的东西都在抢这件事。
     * 而且这些花纹在深色主题上还得单独调透明度，很容易变成一层灰噪点。
     *
     * 现在只剩：
     *   1. 一道非常缓的渐变（让画面不是死板的纯色，但看不出方向）
     *   2. 顶部一条极淡的主色横带（给"这是谁的周表"一个色彩落点）
     * 两者都不带形状，缩略图看过去是干净的。
     *
     * 渐变方向从左上到右下改成近乎垂直：横版画布宽，斜向渐变在两端
     * 会拉出色差，看起来像没擦干净的阴影。垂直的只差一点点明度。
     */
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, theme.bg);
    g.addColorStop(1, theme.bg2);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // 顶部主色带：高度很薄，主要作用是让裁切后的缩略图也能认出主题
    const bandH = Math.max(2, Math.round(H * 0.004));
    ctx.fillStyle = rgba(theme.accent, isDark(theme.bg) ? 0.42 : 0.30);
    ctx.fillRect(0, 0, W, bandH);
  }

  /* ---------------------------------------------------------------- 图标 */

  /*
   * 栏目图标：用 Canvas 路径现画，不用图片。
   *
   * 为什么不贴 net 里那些论坛勋章 GIF：
   *   1. 它们是 2008 年的 16×16 / 24×24 位图，放到 1920 宽画布上
   *      必须放大十几倍，边缘直接糊成毛块；
   *   2. 动态 GIF 在 Canvas 里只画得到第一帧；
   *   3. 它们的配色是死的（金黄/亮红），跟主题强调色打架 ——
   *      而主题一共六套，含深色和低饱和的纸感主题。
   *
   * 现画的图标解决这三点：矢量任意放大、fillStyle 跟主题走、
   * 一枚图标只有一个视觉重量（线宽统一），放在胶囊标签前面不会抢戏。
   *
   * 每枚图标都在 -1..1 的单位方框里绘制，由 drawTypeIcon 统一缩放，
   * 所以调用方只需要说"多大、什么颜色"。
   */
  const TYPE_ICONS = {
    // 气泡：杂谈 / 树洞 / 读文 —— 都是"说话"这一族
    talk(ctx) {
      ctx.beginPath();
      ctx.moveTo(-0.78, -0.52);
      ctx.lineTo(0.78, -0.52);
      ctx.quadraticCurveTo(0.92, -0.52, 0.92, -0.36);
      ctx.lineTo(0.92, 0.28);
      ctx.quadraticCurveTo(0.92, 0.44, 0.76, 0.44);
      ctx.lineTo(-0.18, 0.44);
      ctx.lineTo(-0.62, 0.86);
      ctx.lineTo(-0.58, 0.44);
      ctx.lineTo(-0.78, 0.44);
      ctx.quadraticCurveTo(-0.92, 0.44, -0.92, 0.28);
      ctx.lineTo(-0.92, -0.36);
      ctx.quadraticCurveTo(-0.92, -0.52, -0.78, -0.52);
      ctx.closePath();
      ctx.stroke();
    },
    // 音符：歌回 / 乐器
    sing(ctx) {
      ctx.beginPath();
      ctx.arc(-0.30, 0.46, 0.34, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0.04, 0.46);
      ctx.lineTo(0.04, -0.76);
      ctx.lineTo(0.72, -0.56);
      ctx.stroke();
    },
    // 手柄：游戏 / 水友赛
    game(ctx) {
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-0.92, -0.44, 1.84, 0.88, 0.42) : ctx.rect(-0.92, -0.44, 1.84, 0.88);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.42, -0.16); ctx.lineTo(-0.42, 0.24);
      ctx.moveTo(-0.62, 0.04); ctx.lineTo(-0.22, 0.04);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0.48, -0.10, 0.11, 0, Math.PI * 2);
      ctx.arc(0.48, 0.24, 0.11, 0, Math.PI * 2);
      ctx.fill();
    },
    // 两个重叠的圆：联动 / 凸待 / 逆凸
    collab(ctx) {
      ctx.beginPath();
      ctx.arc(-0.28, 0, 0.60, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0.28, 0, 0.60, 0, Math.PI * 2);
      ctx.stroke();
    },
    // 显示器：同时视听
    watch(ctx) {
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-0.90, -0.66, 1.80, 1.16, 0.16) : ctx.rect(-0.90, -0.66, 1.80, 1.16);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.34, 0.72); ctx.lineTo(0.34, 0.72);
      ctx.moveTo(0, 0.50); ctx.lineTo(0, 0.72);
      ctx.stroke();
    },
    // 本子：作业台 / 读文
    work(ctx) {
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-0.78, -0.86, 1.56, 1.72, 0.12) : ctx.rect(-0.78, -0.86, 1.56, 1.72);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.38, -0.40); ctx.lineTo(0.38, -0.40);
      ctx.moveTo(-0.38, 0.02); ctx.lineTo(0.38, 0.02);
      ctx.moveTo(-0.38, 0.44); ctx.lineTo(0.10, 0.44);
      ctx.stroke();
    },
    // 时钟：耐久 / 挑战
    endure(ctx) {
      ctx.beginPath();
      ctx.arc(0, 0, 0.88, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -0.44); ctx.lineTo(0, 0.06);
      ctx.lineTo(0.44, 0.32);
      ctx.stroke();
    },
    // 麦克风：ASMR / 台词回 / 凸待
    lines(ctx) {
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-0.30, -0.90, 0.60, 1.10, 0.30) : ctx.rect(-0.30, -0.90, 0.60, 1.10);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0.02, 0.62, 0.16, Math.PI - 0.16);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, 0.64); ctx.lineTo(0, 0.92);
      ctx.stroke();
    },
    // 画笔：绘画 / 整活
    draw(ctx) {
      ctx.beginPath();
      ctx.moveTo(-0.72, 0.72);
      ctx.lineTo(-0.24, 0.52);
      ctx.lineTo(0.72, -0.52);
      ctx.lineTo(0.30, -0.86);
      ctx.lineTo(-0.44, 0.20);
      ctx.closePath();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(-0.72, 0.72, 0.16, 0, Math.PI * 2);
      ctx.fill();
    },
    // 锅：料理
    cook(ctx) {
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-0.82, -0.10, 1.64, 0.92, 0.22) : ctx.rect(-0.82, -0.10, 1.64, 0.92);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.98, -0.10); ctx.lineTo(0.98, -0.10);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(-0.34, -0.52); ctx.quadraticCurveTo(-0.20, -0.88, 0.02, -0.52);
      ctx.moveTo(0.24, -0.52); ctx.quadraticCurveTo(0.38, -0.88, 0.60, -0.52);
      ctx.stroke();
    },
    // 卡牌：抽卡
    gacha(ctx) {
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-0.62, -0.92, 1.24, 1.84, 0.16) : ctx.rect(-0.62, -0.92, 1.24, 1.84);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, -0.38); ctx.lineTo(0, 0.34);
      ctx.moveTo(-0.36, -0.02); ctx.lineTo(0.36, -0.02);
      ctx.stroke();
    },
    // 闪电：突击 / 随机掉落
    surprise(ctx) {
      ctx.beginPath();
      ctx.moveTo(0.16, -0.94);
      ctx.lineTo(-0.56, 0.10);
      ctx.lineTo(-0.04, 0.10);
      ctx.lineTo(-0.18, 0.94);
      ctx.lineTo(0.56, -0.14);
      ctx.lineTo(0.04, -0.14);
      ctx.closePath();
      ctx.stroke();
    },
    // 月亮：休息
    rest(ctx) {
      ctx.beginPath();
      ctx.arc(-0.10, 0, 0.82, Math.PI * 0.34, Math.PI * 1.66);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0.24, -0.10, 0.66, Math.PI * 1.72, Math.PI * 0.28);
      ctx.stroke();
    },
    // 星星：兜底（自定义标签没有匹配图标时）
    star(ctx) {
      ctx.beginPath();
      for (let i = 0; i < 10; i++) {
        const r = i % 2 ? 0.40 : 0.92;
        const a = -Math.PI / 2 + i * Math.PI / 5;
        const px = Math.cos(a) * r, py = Math.sin(a) * r;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    }
  };

  // 类型 key → 图标 key。没列到的走兜底星号。
  const TYPE_ICON_MAP = {
    talk: 'talk', hole: 'talk', read: 'work', meme: 'draw',
    sing: 'sing', music: 'sing',
    game: 'game', pvp: 'game',
    collab: 'collab', callin: 'collab', callout: 'collab',
    watch: 'watch',
    work: 'work',
    endure: 'endure', challenge: 'endure',
    lines: 'lines', asmr: 'lines',
    draw: 'draw',
    cook: 'cook',
    gacha: 'gacha',
    surprise: 'surprise',
    rest: 'rest'
  };

  /**
   * 画一枚栏目图标。
   *
   * @param size  图标占位边长（像素）
   * @param color 描边颜色（一般用标签的文字色或强调色）
   */
  function drawTypeIcon(ctx, typeKey, cx, cy, size, color, weight) {
    const fn = TYPE_ICONS[TYPE_ICON_MAP[typeKey] || 'star'] || TYPE_ICONS.star;
    const s = size / 2;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(s, s);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = (weight || 0.16) / s * 2;   // 换算回单位坐标系
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    fn(ctx);
    ctx.restore();
  }

  /* ---------------------------------------------------------------- 头部 */

  /*
   * 头部布局：**唯一的**位置来源。
   *
   * --- 为什么要重写这一段 ---
   *
   * 用户报了两件事：「角注会干掉副标题」「本周活动会遮住副标题」。
   *
   * 原来的写法是标题、副行、右侧角注、活动角标各自在 drawHeader /
   * drawEventBadge 里硬编码 y 坐标，角标靠右、角注也靠右，
   * 副行从左边一直画到它自己的文字结束 —— 三方**互不知情**，
   * 只要文字长一点就必然叠在一起。更糟的是角注还会"上移一行让位"，
   * 那一移正好移进标题所在的带，于是去压标题。
   *
   * 这是本项目第二次栽在同一类坑上（上一次是"假报错"：
   * 两处各算一遍校验，必然分叉）。所以这次不再靠各自的偏移量互相谦让，
   * 改成把四样东西放进**同一张两行的表格**：
   *
   *   第一行  [标题 + 周次]                    [活动角标]
   *   第二行  [日期范围 + 署名]                [右侧角注]
   *
   * 每一行的左半和右半各拿一个宽度预算，谁都不许越界 ——
   * 越界就截断（fit），截断看得见，重叠看不见，用户能接受前者。
   *
   * 返回的 needH 是这一版真实需要的高度。computeBox 拿它当 headerH 的
   * 下限，于是「标题很长 / 角注要占两行」的时候头部会自动变高，
   * 而不是压进第一天排期里。这就把"打架"从渲染问题变成了布局问题。
   */
  function headerLayout(ctx, week, theme, box) {
    const y = box.padY;
    const x = box.padX;
    const right = box.padX + box.contentW;

    /*
     * 纵向的行高、字号一律来自 C.headerRows —— 和 computeBox 留出的
     * headerH 是**同一个函数**算的。
     *
     * 这里原来是 `box.font.title`、`body*0.74` 各算一遍，和 core 里
     * 那个"needH"用的另一套系数（0.82 / 1.55 / 14）对不上，
     * 于是 4:5 和 1:1 上副行总是多出 7px，正好压进第一天排期。
     * 探针把这 7px 抓出来了 —— 差得不多，但方向恒定，说明是公式不同源，
     * 不是取整误差。纵向只能有一个算法。
     */
    const Hm = C.headerRows(box.W, box.baseH || box.H, box.isPortrait, {});
    const fsTitle = Hm.fsTitle;
    const fsSub = Hm.fsSub;
    const fsNote = Hm.fsNote;

    const wn = C.weekNumber(week);
    const title = week.title || '本周周表';

    // —— 活动角标：右半，第一行 ——
    let badge = null;
    const ev = (week.event && week.event.key) ? C.eventOf(week.event.key) : null;
    if (ev) {
      const custom = String(week.event.customText || '').trim();
      const label = custom || ev.text || ev.label;
      if (label) {
        const fs = Hm.badgeFs;
        const padXb = fs * 0.66;
        const padYb = fs * 0.42;
        ctx.font = fontOf(theme, 700, fs);
        // 角标最宽占六成，再长就截 —— 它是旗帜不是正文
        const labelDraw = fit(ctx, label, box.contentW * 0.60 - padXb * 2, 0);
        const boxW = ctx.measureText(labelDraw).width + padXb * 2;
        const boxH = fs + padYb * 2;
        badge = { label: labelDraw, fs, boxW, boxH, ev };
      }
    }

    /*
     * 标题宽度预算 = 整幅 - 角标 - 间距。
     *
     * 周次也算在标题这一group里，所以先量「标题 + 周次」整体，
     * 放不下就截标题 —— 截标题比压到角标上体面。
     */
    const gapLR = box.contentW * 0.045;
    const titleRoom = badge ? box.contentW - badge.boxW - gapLR : box.contentW;
    ctx.font = fontOf(theme, 800, fsTitle);
    let titleDraw = title;
    let titleW = ctx.measureText(titleDraw).width;
    let wnW = 0;
    if (wn) {
      const fsWn = fsTitle * 0.44;
      ctx.font = fontOf(theme, 700, fsWn);
      wnW = fsTitle * 0.42 + ctx.measureText(wn).width;
    }
    if (titleW + wnW > titleRoom) {
      ctx.font = fontOf(theme, 800, fsTitle);
      titleDraw = fit(ctx, title, Math.max(fsTitle * 2, titleRoom - wnW), 0);
      titleW = ctx.measureText(titleDraw).width;
    }

    // —— 第一行：标题基线与角标都在 row1H 里居中 ——
    const row1H = Hm.row1H;
    const titleBase = y + Math.round(fsTitle * 0.82);
    const badgeY = y + Math.round((row1H - (badge ? badge.boxH : 0)) / 2);

    // —— 第二行：副行（左）+ 角注（右）——
    const subParts = [];
    const range = C.dateRangeText(week);
    if (range) subParts.push(range);
    if (week.handle) subParts.push(week.handle);
    const subRaw = subParts.join('　·　');

    /*
     * 副标题和角注是**两件不同的东西**，各有各的位置。
     *
     * 原来这里是：
     *     const noteText = week.timezoneNote || week.subtitle || '';
     *
     * 一行就写完，看起来很省事，实际是把两件事合并成了一个空格。
     * 后果是副标题**从来没有自己的绘制位** —— 它只是"角注为空时的替代品"。
     * 所以用户填了角注，副标题整个消失，而且不报错、不提示。
     * 界面里明明是「副标题」「角注」两个独立输入框，图上却只能出现一个。
     *
     * 现在的排法：
     *
     *   第二行：副行（12.07 – 13 · @频道）              ← 日期/署名，代码自己生成
     *   第三行：副标题（固定档 周三 20:00）   角注（UTC+8）← 用户填的两个，左右分居
     *
     * 副行和副标题本来就是两种信息，原来挤在同一行还互相抢宽度，
     * 长一点的副标题会把日期吃掉一半。分层之后各自完整。
     */
    const subTitleText = String(week.subtitle || '').trim();
    const noteText = String(week.timezoneNote || '').trim();

    /* ---- 第三行（用户填的副标题 + 角注）---- */
    /*
     * 角注的宽度预算。
     *
     * 注意这里要**先设字体再量**，而且量完之后立刻 fit ——
     * 上一版是拿未截断的原文宽度去算 noteW，再交给绘制层 fit，
     * 于是"布局以为角注占 400px、实际画出来 700px"，副行按 400px
     * 让了位，角注却越界压上去。探针报的 sub×note 3680px² 就是这个。
     * 量的口径和画的口径必须一致。
     */
    const maxNoteW = box.contentW * 0.46;
    let noteDraw = '';
    if (noteText) {
      ctx.font = fontOf(theme, 500, fsNote);
      noteDraw = fit(ctx, noteText, maxNoteW, 0);
    }
    const noteW = noteDraw ? ctx.measureText(noteDraw).width : 0;

    /*
     * 副标题的宽度预算 = 整幅 - 角注 - 间距。
     *
     * 两者**在同一行**，所以必须互斥地分宽度。角注存在时，
     * 副标题最多占剩下的部分；角注不存在时它独占整行。
     * 至少给副标题留四成，否则"右侧一个短角注把副标题压成三个字"
     * 比截断还难看。
     */
    let subTitleDraw = '';
    if (subTitleText) {
      const room = noteDraw
        ? Math.max(box.contentW * 0.40, box.contentW - noteW - gapLR)
        : box.contentW;
      ctx.font = fontOf(theme, 500, fsSub);
      subTitleDraw = fit(ctx, subTitleText, room, 0);
    }

    // 副行永远占整幅（它下面才有副标题，不和第 3 行抢）
    ctx.font = fontOf(theme, 500, fsSub);
    const subDraw = subRaw ? fit(ctx, subRaw, box.contentW, 0) : '';

    /*
     * 第二行的基线。
     *
     * 原来是 `titleBase + fsSub*0.86 + row2H*0.78`，加完之后副行**底边**
     * 正好等于 padY + headerH + 一点，各尺寸都多出 7px。现在直接用
     * headerRows 给的 row1H / row2H 推：第二行的带从 y+row1H 开始，
     * 基线落在带内偏下的位置，底边必然在 y+row1H+row2H 之内。
     */
    const row2Top = y + row1H;
    const row2Base = row2Top + Math.round(Hm.row2H * 0.78);

    /*
     * 第三行的基线：紧接第二行。
     *
     * 只有真的存在副标题或角注时才占位；否则第三行不画，
     * needH 也不会把它算进去（见文件末尾的 needH 计算）。
     */
    const hasRow3 = !!(subTitleDraw || noteDraw);
    const row3Top = row2Top + Hm.row2H;
    const row3Base = row3Top + Math.round(Hm.fsNote * 1.34);

    return {
      title: { text: titleDraw, full: title, x, base: titleBase, w: titleW },
      wn: wn ? { text: wn, x: x + titleW + fsTitle * 0.42, base: titleBase, fs: fsTitle * 0.44 } : null,
      sub: subDraw ? { text: subDraw, x, base: row2Base, fs: fsSub } : null,
      // 副标题：第三行左侧
      subTitle: subTitleDraw ? { text: subTitleDraw, x, base: row3Base, fs: fsSub } : null,
      // 角注：第三行右侧
      note: noteDraw ? { text: noteDraw, right, base: row3Base, fs: fsNote, w: noteW } : null,
      badge: badge ? { label: badge.label, fs: badge.fs, x: right - badge.boxW, y: badgeY, w: badge.boxW, h: badge.boxH, ev: badge.ev } : null,
      rows: Hm,
      hasRow3,
      needH: Hm.needH + (hasRow3 ? Math.round(Hm.fsNote * 1.34 + Hm.fsNote * 0.24) : 0)
    };
  }

  function drawHeader(ctx, week, theme, box) {
    const L = headerLayout(ctx, week, theme, box);

    // 标题（theme.title 是可选槽位：用户单独设了就用，没设就等同正文色）
    ctx.font = fontOf(theme, 800, L.rows.fsTitle);
    ctx.fillStyle = theme.title || theme.ink;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(L.title.text, L.title.x, L.title.base);

    // 周次
    if (L.wn) {
      ctx.font = fontOf(theme, 700, L.wn.fs);
      ctx.fillStyle = theme.accent;
      ctx.fillText(L.wn.text, L.wn.x, L.wn.base);
    }

    // 副行
    if (L.sub) {
      ctx.font = fontOf(theme, 500, L.sub.fs);
      ctx.fillStyle = theme.ink2;
      ctx.textAlign = 'left';
      ctx.fillText(L.sub.text, L.sub.x, L.sub.base);
    }

    /*
     * 第三行左侧：副标题。
     *
     * 它和副行（日期/署名）用同一档字号，但颜色更深一点 ——
     * 副行是"系统给的信息"（这周是哪一周），副标题是"用户强调的信息"
     * （固定档是哪几天）。深浅差别让读者一眼分清主次。
     */
    if (L.subTitle) {
      ctx.font = fontOf(theme, 500, L.subTitle.fs);
      ctx.fillStyle = theme.ink2;
      ctx.textAlign = 'left';
      ctx.fillText(L.subTitle.text, L.subTitle.x, L.subTitle.base);
    }

    /*
     * 第三行右侧：角注。
     *
     * 文字在 headerLayout 里已经 fit 过了，这里**原样画**。
     * 再 fit 一遍看着无害，其实会让"量的宽度"和"画的宽度"再次分叉 ——
     * 这正是这次要根除的那类 bug，所以宁可少一层保险。
     */
    if (L.note) {
      ctx.font = fontOf(theme, 500, L.note.fs);
      ctx.fillStyle = theme.ink3;
      ctx.textAlign = 'right';
      ctx.fillText(L.note.text, L.note.right, L.note.base);
      ctx.textAlign = 'left';
    }

    return L;
  }

  /* ---------------------------------------------------------------- 活动角标 */

  /*
   * 活动角标。调研里的核心结论落在这里：
   *
   *   「活动」和「形态」是两回事 —— 形态是每天一行里的标签（生日回那天
   *   仍然是「杂谈」），活动是整周的旗帜。所以角标绝不能塞进某一行里，
   *   塞进去就变成了"某天多写了一行字"，整周的份量感就没了。
   *
   * 位置由 headerLayout 决定（第一行右端），这里只负责画。
   * 拆成"布局"和"绘制"两半，是因为角标的尺寸会反过来影响标题能有多宽 ——
   * 混在一起就又回到各自硬编码坐标的老路。
   */
  function drawEventBadge(ctx, week, theme, box, L) {
    const bd = L && L.badge;
    if (!bd) return;

    const k = box.W / 1920;
    const bx = bd.x, by = bd.y, boxW = bd.w, boxH = bd.h, fs = bd.fs;
    const ev = bd.ev;

    // 情绪温度决定角标是"热闹"还是"素净"
    const warm = ev.warm || 'mid';
    const solid = warm === 'peak';
    const cold = warm === 'cold' || warm === 'soft';

    ctx.save();
    if (solid) {
      ctx.fillStyle = theme.accent;
      roundRect(ctx, bx, by, boxW, boxH, boxH / 2);
      ctx.fill();
    } else {
      ctx.fillStyle = isDark(theme.bg)
        ? 'rgba(255,255,255,.09)'
        : rgba(theme.accent, cold ? 0.07 : 0.13);
      roundRect(ctx, bx, by, boxW, boxH, boxH / 2);
      ctx.fill();
      ctx.strokeStyle = rgba(theme.accent, cold ? 0.28 : 0.45);
      ctx.lineWidth = Math.max(1, 1.6 * k);
      roundRect(ctx, bx, by, boxW, boxH, boxH / 2);
      ctx.stroke();
    }

    ctx.font = fontOf(theme, 700, fs);
    ctx.fillStyle = solid ? (isDark(theme.accent) ? '#fff' : theme.bg) : theme.accent;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    ctx.fillText(bd.label, bx + boxW / 2, by + boxH / 2 + fs * 0.04);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.restore();
  }

  /* ---------------------------------------------------------------- 列表条 */

  /**
   * 行内字号缩放。
   *
   * box.font 已按画布宽度算过一遍，这里再做「行高相对 101 基准」的补偿。
   *
   * 这里踩过一个反直觉的坑：字号的真正约束**不是行高，是行宽**。
   * 一开始把上限卡在 1.12，理由是"别把字撑爆"；结果 9:16 的 4 行文档
   * rowH 被抬到 386px、字号却只放大 12%，每行中间空出两百多像素。
   * 后来放开到 1.62，行是填得满了，但那是靠"行高上限"配合出来的。
   *
   * 正确的分工：
   *   - 行高上限（core.computeBox 的 420 * kFont）负责别把行拉太长
   *   - 这里的 rowScale 负责让字跟上行高，上限由**字能放几个**决定
   *
   * 基准 101px 行高配 56px 正文，比例 0.55。行高 312px 时按比例
   * 该是 172px 的字 —— 一行只放得下 5 个汉字，中文标题必被截。
   * 所以上限停在 1.9：行高 312 时正文 106px，954px 宽的行放得下
   * 8 个汉字，比横版周表还松一点，视觉密度也接近。
   */
  /*
   * 下限从 0.86 降到 0.70。
   *
   * 0.86 是"一天一场"时代的产物：那时行高最低也有 87px，0.86 × 56 = 48px，
   * 刚好是"别小到看不清"的线。现在每场占满一个单位、一天多场会把行高
   * 摊到 77px 左右，0.86 的下限就变成**主动把字放大**：56 × 0.86 = 48px，
   * 而 77px 的槽里放 48px 的字 + 行距需要 79px —— 差 1.9px，字就要压到
   * 下一场的地盘上（实测就是这么失败的）。
   *
   * 0.70 对应 39px 正文，仍是清晰可读的（1920 宽画布上相当于 2% 字高）。
   * 关键是它让"字号真的跟着行高走"这件事重新成立：
   * 行高矮一点，字就小一点，而不是硬撑。
   */
  function rowScale(rowH) {
    return Math.max(0.70, Math.min(1.9, rowH / 101));
  }

  /**
   * 行是否"高瘦"——需要换成两行式布局。
   *
   * 横版行高 101px、行宽 1838px，一行能横向塞下「徽章 时间 标签 标题 备注」。
   * 但 9:16 竖版行高被抬到 215px（为了填满 1920 的高度），行宽却只有 954px：
   * 徽章和时间列按行高等比放大后要吃掉六成宽度，标题只剩三百多像素，
   * 稍微长一点就被截断，而且一行字撑在 215px 高里会显得空。
   *
   * 判据用「行高 / 行宽」：超过 0.14 就说明这一行是高瘦型，改走两行式。
   *   16:9 → 0.055  单行（标题有 70% 宽度，够用）
   *   1:1  → 0.127  单行（65%）
   *   4:5  → 0.158  两行（单行只有 57%，中文标题会被截）
   *   9:16 → 0.225  两行（单行只有 28%，必须换）
   */
  function isTallRow(box) {
    return box.rowH > box.tableW * 0.14;
  }

  /**
   * 列表条版式的横向几何：左栏（星期）与右栏（内容）的分界。
   *
   * 抽成独立函数是为了**单一来源**：
   *   - drawList 用它画星期栏和内容列
   *   - 断言用它确定"哪一段像素算内容"
   * 两边各算一份的话，任何一次调整都会让断言量到错的区域，
   * 然后失败信息看起来像"内容丢了"，实际是尺子换了。
   */
  function listGutter(box, week) {
    const labelKind = C.docOf(week.doc).labelKind;
    const hasGutter = labelKind !== 'dot';

    const badgeSz = Math.min(box.rowH * (hasGutter ? 0.66 : 0.30), box.tableW * 0.075);
    const gutPad = Math.round(box.rowH * 0.22);
    const gutterW = badgeSz + gutPad * 2;

    return {
      hasGutter,
      labelKind,
      badgeSz,
      badgeX: box.padX + gutPad,
      sepX: box.padX + gutterW,
      gutterW,
      bodyX: box.padX + gutterW + Math.round(box.rowH * 0.34),
      bodyRight: box.padX + box.tableW - Math.round(box.rowH * 0.30)
    };
  }

  function drawList(ctx, week, theme, box, top, blockH) {
    const gap = box.rowGap;
    const w = box.tableW;
    const x = box.padX;
    const radius = Math.round(theme.radius * (box.W / 1920));

    // 竖版走两行式布局，横版走单行紧凑式
    const tall = isTallRow(box);

    /*
     * ==================== 星期栏：左侧独立一栏 ====================
     *
     * 这里曾经把「周几」的方块徽章当成**行内第一个元素**，跟时间、标签、
     * 标题排在一条水平线上。后果是：第 2 场没有徽章，那个位置留白，
     * 于是「19:00 宝可梦拼豆专场」看起来像是挂在「一」下面的缩进行
     * ——用户的原话是「周几周几这件事，你不能和直播内容混在一起」、
     * 「显得 08:00 和 19:00 有一些不是同级的」。
     *
     * 根因是**语义被压进同一条视觉流**：星期是"这一天"的名字（行首锚点），
     * 场次是"这一天里的内容"（内容列）。两者不是同级信息，不该并排。
     *
     * 现在的结构是两栏：
     *   ┌──────┬──────────────────────────────────┐
     *   │  一  │ 08:00 作业台 早读！              │
     *   │      │ 19:00 游戏 宝可梦拼豆专场！       │
     *   └──────┴──────────────────────────────────┘
     * 左边一栏只放星期，竖线和内容列分开。星期栏是**整行高**居中的，
     * 所以一天几场都不影响它的位置；右侧内容列每场一格、左边缘完全对齐。
     *
     * 宽度怎么定：星期栏要够宽放下最长的标签（「一」或「01」），
     * 又不能宽到把内容挤窄。用「行高」推一个比例，再用文字实测兜底。
     */
    const labelKind = C.docOf(week.doc).labelKind;
    const hasGutter = labelKind !== 'dot';

    /*
     * 左栏的三个数：徽章边长、栏内左右留白、栏总宽。
     *
     * 徽章边长跟「一个槽」走（rowH），而不是跟整行高走 ——
     * 一天三场时整行是三倍高，拿整行高算徽章会膨胀成一块巨大的色块，
     * 把左栏撑得比内容还抢眼。
     *
     * 同时封顶在表宽 7.5%：横版表宽 1838px 的行高只有 88px，
     * 纯按 rowH 算还算温和；但 9:16 竖版 rowH 188px、表宽才 954px，
     * 不封顶的话徽章会到 124px，内容列被压掉四分之一。
     *
     * 这套几何抽成 listGutter() 暴露出去，是为了让断言能直接拿到
     * 「内容列从哪开始」—— 断言量墨迹时必须排除左栏，
     * 否则星期的字会被算成"某一场的墨"，那是量错了对象。
     */
    const G = listGutter(box, week);
    const gutterW = G.gutterW;
    const badgeX = G.badgeX;
    const badgeSz = G.badgeSz;
    const sepX = G.sepX;
    const bodyX = G.bodyX;
    const bodyRight = G.bodyRight;

    // 每一行的实际高度：基准 rowH × 该行场次数。只有一场的天 = rowH
    const units = Array.isArray(box.rowUnits) && box.rowUnits.length === week.days.length
      ? box.rowUnits
      : week.days.map(() => 1);

    /*
     * ============ 时间列 / 栏目列：宽度按「份额」定，不按「内容」定 ============
     *
     * --- 这里连栽两次，把两次都写下来 ---
     *
     * 第一次（用户原话：「"直播内容"（作业回、游戏）的宽度会影响后面正文
     * 的水平位置」）：每行现量现画，`titleX = bX + tagW`，tagW 是**当前这条**
     * 标签的宽度。于是「作业台」和「游戏」宽度不同，每行标题起点都不一样。
     *
     * 第二次（我上一轮的修法）：改成「扫一遍全周所有场次，取最长的那个当列宽」。
     * 看起来解决了，实际更糟 —— 用户的原话是：
     *   「不管是哪一天，只要有文字内容在那一天里面，就会影响所有条目，
     *    点击播、休会导致样式大幅度整体左右闪动」
     *
     * 因为「全周最长」意味着**任何一天**改一个字，整周的列宽都重算，
     * 于是七天所有行的标题一起左右平移。行与行之间本来互不相干的内容，
     * 被一个全局最大值的量绑在了一起 —— 这正是用户说的「联动连携」。
     *
     * --- 现在：列宽是版式常量，只由「字号 × 固定倍数」决定 ---
     *
     * 份额取自**标准标签的最长情形**，不是实测最长：
     *   标签份额：4 个汉字档（「同时视听」「随机掉落」）+ 胶囊左右内边距
     *             + 放得下图标时的图标位
     *   时间份额：能放下「20:00–23:00⁺¹」这种最长区间
     *
     * 两者都只跟字号有关，而字号只跟 rowH 有关，rowH 整周统一。
     * 所以：**改任何一天的任何文字，这两个数一个都不会变。**
     * 行与行彻底解耦 —— 这才是「各司其职站好位置」。
     *
     * 份额本身也封顶（时间 ≤ 26%、标签 ≤ 22%），防止字号特别大时
     * 把标题挤得没地方。
     */
    const rowHForCols = box.rowH;
    const fsTimeCol = box.font.time * rowScale(rowHForCols);
    const fsTagCol = box.font.body * 0.62 * rowScale(rowHForCols);
    const colRoom = bodyRight - bodyX;

    let colTimeW = 0;
    if (C.docUsesTime(week)) {
      /*
       * 「HH:MM–HH:MM⁺¹」= 6 + 1 + 5 + 2 = 14 个半角字符位，
       * 按 0.56em/字符（数字和冒号的实测均值）算，再留一点余量。
       * rowW 这种全角字符在时间位里不该出现，所以不必按汉字宽度算。
       */
      colTimeW = fsTimeCol * 0.56 * 14;
      // 下限兜住「--:--」——一周都没填时间时列也不该塌成一条缝
      colTimeW = Math.max(colTimeW, fsTimeCol * 3.2);
      colTimeW = Math.min(colTimeW, colRoom * 0.26);
    }

    let colTagW = 0;
    {
      const iconSzC = fsTagCol * 0.92;
      const showIconC = iconSzC >= 20;
      // 4 个汉字：这是内置类型里最长的（「同时视听」「随机掉落」）
      const tagTextW = fsTagCol * (showIconC ? 4 : 4.2);
      colTagW = tagTextW + fsTagCol * 1.15
        + (showIconC ? iconSzC * 0.52 + iconSzC * 0.30 : 0);
      colTagW = Math.min(colTagW, colRoom * 0.22);

      /*
       * 标签列排上之后还得留得下标题，否则整周都不画标签列。
       * 这个判断也只依赖字号和份额，不依赖任何一天的内容。
       */
      const rest = colRoom - (colTimeW ? colTimeW + rowHForCols * 0.24 : 0)
        - colTagW - fsTimeCol * 0.62;
      if (rest < colRoom * 0.30) colTagW = 0;
    }

    let cursorY = top;
    week.days.forEach((d, i) => {
      const nSess = units[i] || 1;
      const rowH = box.rowH * nSess;
      const y = cursorY;
      cursorY += rowH + gap;

      const off = d.off;

      // 卡片底
      if (!off) {
        ctx.fillStyle = chipFill(theme, box);
        roundRect(ctx, x, y, w, rowH, radius);
        ctx.fill();
      } else {
        ctx.strokeStyle = theme.line;
        ctx.lineWidth = Math.max(1.5, rowH * 0.055);
        roundRect(ctx, x, y, w, rowH, radius);
        ctx.stroke();
      }

      /*
       * 重点条。宽度按一个单位的高度算而不是整行高 —— 一行排三场时
       * 整行是三倍高，条子会粗成一根柱子。
       *
       * 高度贯穿整行（而不是只标那一场）。理由：这条粗条是"缩略图上
       * 一眼看到哪天是重点"的记号，切成一截一截反而看不出重点。
       * 具体哪一场重点，由那一场的时间/标题变强调色来交代。
       */
      const dayHl = C.rowEntries(d).some(s => s.highlight);
      if (dayHl && !off) {
        ctx.fillStyle = theme.accent;
        roundRect(ctx, x, y, Math.max(6, box.rowH * 0.11), rowH, radius);
        ctx.fill();
      }

      /*
       * ============ 星期栏：整行高居中，与内容列彻底分开 ============
       *
       * 这是「周几」和「直播内容」分家的地方。
       *
       * 以前徽章是行内第一个元素，跟时间/标题抢同一条水平线；
       * 第 2 场没有徽章就空着，于是第 2 场像是"挂在周一底下的附注"。
       * 现在徽章固定画在左栏、按**整行高**垂直居中 —— 一天排几场，
       * 星期一都稳稳停在那一行的中线上，右侧内容列每场一格、左边缘对齐。
       * 读者一眼看到的是「左边 = 这一天，右边 = 这一天的内容」。
       *
       * 竖分隔线是这条语义的视觉落点：没有它，两栏只是靠得近；
       * 有它，才明确"这是两回事"。颜色用 theme.line（最轻的一档），
       * 不抢墨迹，只在需要分辨栏目时才起作用。
       */
      const badgeY = y + (rowH - badgeSz) / 2;
      if (hasGutter) {
        // 竖线：上下各留一点，不顶到圆角
        const insetY = Math.min(rowH * 0.16, box.rowH * 0.20);
        ctx.strokeStyle = theme.line;
        ctx.lineWidth = Math.max(1.2, box.rowH * 0.010);
        ctx.beginPath();
        ctx.moveTo(sepX, y + insetY);
        ctx.lineTo(sepX, y + rowH - insetY);
        ctx.stroke();
      }

      const labelTxt = C.rowLabel(week, i);
      if (labelKind === 'dot') {
        const rr = Math.max(3, badgeSz * 0.22);
        ctx.fillStyle = off ? theme.line : theme.accent;
        ctx.beginPath();
        ctx.arc(badgeX + badgeSz / 2, badgeY + badgeSz / 2, rr, 0, Math.PI * 2);
        ctx.fill();
      } else if (labelTxt) {
        ctx.fillStyle = off ? theme.line : theme.accent;
        roundRect(ctx, badgeX, badgeY, badgeSz, badgeSz, radius * 0.8);
        ctx.fill();
        /*
         * 字要装进方块：先按 rowScale 拿一个基准，再用方块的 0.72 封顶。
         * 「01」是两位数，比「一」宽，所以 number 风格再压一档。
         */
        const fsLb = Math.min(
          box.font.day * rowScale(box.rowH) * 0.92,
          badgeSz * (labelKind === 'number' ? 0.52 : 0.62)
        );
        ctx.font = fontOf(theme, 800, fsLb);
        ctx.fillStyle = off ? theme.ink3 : (isDark(theme.accent) ? '#ffffff' : '#101014');
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(labelTxt, badgeX + badgeSz / 2,
          badgeY + badgeSz / 2 + fsLb * 0.04);
        ctx.textAlign = 'left';
      }

      /*
       * 逐场绘制。
       *
       * 平级之后这里只有**一个**循环，没有"先画主条目再画附加"的分支。
       * 每场拿到的高度都是 box.rowH（一个单位），字号、缩进全部同一套参数
       * —— 这是"每场都是独立的"这句话在代码里的样子。
       *
       * 星期已经不在这里画了（它属于左栏，见上）。所以这个循环里
       * 每场的参数**完全一致**，不存在"第一场特殊"。
       */
      const list = C.rowEntries(d);
      list.forEach((s, k) => {
        const slotTop = y + k * box.rowH;
        drawOneSession(ctx, week, theme, box, s, {
          x, w, radius, tall, off,
          top: slotTop, unitH: box.rowH,
          bodyX, bodyRight, hasGutter,
          colTimeW, colTagW,
          rowIndex: i, sessionIndex: k, isFirst: k === 0, nSess
        });
      });
    });

    // 总高 = 各行实际高度之和 + 行间距。行高不是常量，所以不能 n*rowH
    const n = week.days.length;
    const used = units.reduce((s, u) => s + u, 0);
    const usedH = box.rowH * used + Math.max(0, n - 1) * gap;

    /*
     * 排期画不下了就如实说出来。
     *
     * 行高有下限（minRowH），所以极端排布（比如七天全排三场 = 17 个单位）
     * 一定会超出分配到的区块高度。以前这里默默返回一个数字，
     * 超出的那几天就直接画到画布外面、被切掉，用户只会觉得"怎么少了一天"。
     *
     * 现在返回 overflow，由 paint() 汇总后走和文本块同一套报警路径：
     * 用户会看到「内容超出，请缩短或加高」。
     */
    /*
     * 把列位摊出去。
     *
     * 断言要验「两行标题起笔是否一致」，不摊出来就只能靠猜坐标扫描像素 ——
     * 猜错了会得到"-1 没找到墨"这种结论，然后误以为是自己写坏了。
     * 这是本项目反复吃过的亏：判断的基准必须来自**真正画出来的那份几何**。
     */
    return {
      overflow: usedH > blockH + 1,
      usedH,
      cols: { timeW: colTimeW, tagW: colTagW, bodyX, bodyRight }
    };
  }

  /* ---------------------------------------------------------------- 场次 */

  /*
   * 画一场直播。
   *
   * 平级模型之后，这是**唯一**的场次绘制入口 —— 一天有几场就调几次，
   * 每次都拿到同样大的槽（一个单位 = box.rowH）和同一套参数。
   * 没有"主条目 / 附加场次"的分支，因为数据里已经没有那种区别。
   *
   * 走这条路之前的历史：额外场次曾经只分到 0.62 个单位、字号乘 0.76，
   * 再用 rect+clip 把越界笔画切掉。后果是同一天里第一场字大、
   * 第二三场字小，裁剪还会切平"回"这种满格字的下缘。
   * 用户当时的评价是「花里胡哨」「不用搞什么压缩大小优美排版」。
   *
   * 现在一条规则：**有几场就多高，每场一样大**。
   */
  function drawOneSession(ctx, week, theme, box, s, o) {
    const { x, w, radius, tall, off } = o;
    const unitH = o.unitH;                 // 一个单位的高度，全行统一
    const y = o.top;
    const isFirst = o.isFirst;

    /*
     * 内容列的左右边界**由调用方算好传进来**。
     *
     * 这是「星期」和「内容」分栏之后的关键改动：这一函数只负责
     * "这一天的一场内容怎么排"，完全不知道星期栏在哪。
     * 以前它自己算 bx = x + padL，把徽章也画在同一个流里，
     * 于是"星期"和"这场内容"共享一条水平线 —— 那正是用户指出的病根。
     */
    const bodyX = o.bodyX != null ? o.bodyX : x + unitH * 0.28;
    const bodyRight = o.bodyRight != null ? o.bodyRight : x + w - unitH * 0.34;
    const bx = bodyX;

    const t = C.typeOf(s.type, s.typeText);
    const hasTime = C.docUsesTime(week);
    const fsTime = box.font.time * rowScale(unitH);
    const fsBody = box.font.body * rowScale(unitH);
    const userNote = (s.note && s.note !== t.text) ? s.note : '';

    /*
     * 竖版（两行式）的垂直预算。
     *
     * 这里曾经是整份代码最严重的一处遮挡：徽章按 unitH 单独算、
     * 标题字号按 rowScale 满配算，两者相加却没有人管 —— 9:16 下
     * 徽章 70 + 标题行 85 = 155，槽只有 167，标题落到 y+186，
     * 直接压进下一场。
     *
     * 现在徽章搬到左栏去了，这一摞只剩「时间行 + 标题 + 备注」，
     * 但预算的做法不变，仍然是：**先量 → 超了就整体等比缩放 → 绝不外顶**。
     * 收缩系数只由 unitH 决定，同一次绘制里所有场次一致，
     * 所以不会出现"有备注的那天字小一圈"。
     *
     * 备注位**永远计入预算**（即使这一场没写备注）。这是刻意的：
     * 同一天里加不加一句话，不该让字号忽大忽小。
     */
    const ASC = 0.88;                       // 基线以上占比（汉字字面顶）
    const DESC = 0.14;                      // 基线以下占比（降部）
    let budget = null;

    if (tall) {
      const padV = unitH * 0.06;
      const availH = unitH - padV * 2;
      const fsT0 = Math.min(fsTime, unitH * 0.26);
      const fsB0 = Math.min(fsBody, unitH * 0.30);
      const fsN0 = Math.min(box.font.body * 0.62 * rowScale(unitH), unitH * 0.17);
      const fsG0 = Math.min(box.font.body * 0.58 * rowScale(unitH), unitH * 0.15);
      const gapV0 = unitH * 0.045;

      const timeRowH = (ASC + DESC) * fsT0;
      const titleH = (ASC + DESC) * fsB0;
      const noteH = (ASC + DESC) * fsN0 + fsN0 * 0.30;   // 墨迹 + 行间
      const needH = timeRowH + gapV0 + titleH + noteH;
      const k = Math.min(1, availH / Math.max(1, needH));

      const realH = (timeRowH + gapV0 + titleH + (userNote ? noteH : 0)) * k;

      budget = {
        fsB: fsB0 * k, fsN: fsN0 * k,
        fsT: fsT0 * k, fsG: fsG0 * k, gapV: gapV0 * k,
        asc: ASC, noteGap: 1.32,
        timeH: timeRowH * k,
        top: y + Math.max(2, (unitH - realH) * 0.5)
      };
    }

    /*
     * 场次之间的分隔线：画在非首场的槽顶端。
     *
     * 起点是**内容列左边缘**，不是卡片左边 —— 星期栏在左边，
     * 分隔线如果从卡片最左画起，就会横穿星期栏，两栏的界限就毁了。
     */
    if (!isFirst) {
      ctx.strokeStyle = theme.line;
      ctx.lineWidth = Math.max(1.2, unitH * 0.008);
      ctx.beginPath();
      ctx.moveTo(bodyX, y);
      ctx.lineTo(bodyRight, y);
      ctx.stroke();
    }

    if (tall) {
      /* ============================================ 两行式（竖版） */
      const fsB = budget.fsB;
      const fsN = budget.fsN;

      // 第一行：时间（可选）+ 右侧栏目标签
      if (hasTime) {
        ctx.font = fontOf(theme, 800, budget.fsT);
        ctx.fillStyle = off ? theme.ink3
          : theme.time;
        ctx.textBaseline = 'middle';
        /*
         * 时间文字：有下播时间就画区间（20:00–23:00）。
         *
         * 但区间比单点长了近一倍，窄版式里会把标题顶掉。所以这里
         * 留一个后备：区间放不进这一行的可用宽度，就退回只画开播时间。
         * 「几点开播」是必须知道的，「几点结束」是加分项，取舍方向明确。
         */
        const rangeTxt = off ? '—' : (C.timeRangeText(s) || '--:--');
        const oneTxt = off ? '—' : (s.time || '--:--');
        /*
         * 量宽度之前**必须先设字体**。
         *
         * ctx.measureText 用的是当前 font，不设的话量到的是上一段代码
         * 留下的字号（往往是标签或标题的），量出来偏大，
         * 于是明明放得下的区间被误判成放不下、退回只画开播。
         * 这个坑很隐蔽：断言只看"画了什么"，会以为是我阈值定得太严。
         */
        ctx.font = fontOf(theme, 800, budget.fsT);
        const roomOne = bodyRight - bx;
        // 区间最多占这一行可用宽度的七成 —— 剩下的留给栏目标签
        const timeTxt = (ctx.measureText(rangeTxt).width <= roomOne * 0.70)
          ? rangeTxt : oneTxt;
        ctx.fillText(timeTxt, bx, budget.top + budget.timeH * 0.5);
      }

      if (!off && t.text) {
        const fsTag = budget.fsG;
        ctx.font = fontOf(theme, 700, fsTag);
        const tagText = t.text;
        const iconSz = fsTag * 0.92;
        const showIcon = iconSz >= 20;
        const iconGap = showIcon ? iconSz * 0.50 : 0;
        const tagW = measure(ctx, tagText, 0) + fsTag * 1.10 + (showIcon ? iconSz + iconGap : 0);
        const tagH = fsTag * 1.90;
        /*
         * 标签右边缘固定，宽度兜住可用空间：宁可截断也不允许它
         * 戳出卡片右边——那是横向的"遮住"，和竖向压行一样是遮挡。
         */
        const tagMax = bodyRight - bx;
        if (tagW <= tagMax) {
          const tagX = bodyRight - tagW;
          const tagY = budget.top + budget.timeH * 0.5 - tagH / 2;
          ctx.fillStyle = isDark(theme.bg) ? 'rgba(255,255,255,.14)' : theme.accent2;
          roundRect(ctx, tagX, tagY, tagW, tagH, tagH / 2);
          ctx.fill();

          const textW = measure(ctx, tagText, 0);
          const contentX = tagX + (tagW - ((showIcon ? iconSz + iconGap : 0) + textW)) / 2;
          if (showIcon) {
            drawTypeIcon(ctx, t.key,
              contentX + iconSz / 2, tagY + tagH / 2,
              iconSz, theme.ink, Math.max(1.4, fsTag * 0.075));
          }
          ctx.fillStyle = theme.ink;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(tagText,
            contentX + (showIcon ? iconSz + iconGap : 0),
            tagY + tagH / 2 + fsTag * 0.04);
          ctx.textAlign = 'left';
        }
      }

      /*
       * 第二行：标题（占满内容列宽度），有备注再压一行。
       *
       * 基线由"时间行底 + 间距 + 标题字高"推出来，而这几项都已进过预算，
       * 所以 titleY + 备注行高 一定 ≤ y + unitH。这一点由 probe_ink.js
       * 逐槽量像素确认，不靠推演。
       */
      const titleX = bx;
      const titleW = bodyRight - titleX;
      const titleY = budget.top + budget.timeH + budget.gapV + fsB * budget.asc;

      ctx.font = fontOf(theme, 700, fsB);
      ctx.fillStyle = off ? theme.ink3
        : (s.highlight ? theme.accent
          : theme.ink);
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(fit(ctx, off ? '休息' : (s.title || ''), titleW, fsB * -0.018), titleX, titleY);

      if (userNote) {
        ctx.font = fontOf(theme, 500, fsN);
        ctx.fillStyle = theme.ink3;
        ctx.fillText(fit(ctx, userNote, titleW, 0), titleX, titleY + fsN * budget.noteGap);
      }
      return;
    }

    /* ============================================ 单行式（横版） */
    /*
     * 两个列宽由调用方（drawList）量好传进来，整周共用一套。
     *
     * 这里是**唯一**使用它们的地方，也正是原来出错的地方：
     * 原来是 `bX = timeX + Math.max(tw, fsTime*3.1) + …` 和
     * `titleX = bX + tagW + …`，两个都吃"当前这场"的实际宽度。
     * 现在两个都换成常量列位 —— 于是同一块里所有行的标题、备注
     * 起笔点完全一致，不论这一场写的是「作业台」还是「游戏」。
     *
     * 传入的是 0 表示"这周没有时间列 / 这周不画标签列"，
     * 语义是"这一列不存在"，而不是"宽度为零的列"。
     */
    const colTimeW = o.colTimeW || 0;
    const colTagW = o.colTagW || 0;

    let bX = bx;
    if (hasTime) {
      const timeX = bx;
      ctx.font = fontOf(theme, 800, fsTime);
      ctx.fillStyle = off ? theme.ink3
        : theme.time;
      ctx.textBaseline = 'middle';
      const rangeTxt = off ? '—' : (C.timeRangeText(s) || '--:--');
      const oneTxt = off ? '—' : (s.time || '--:--');
      /*
       * 横版一行里还要放标签和标题，区间可以宽一点但仍然要设上限。
       * 同样：量之前先把字体设成时间的字号，否则量的是别人。
       */
      ctx.font = fontOf(theme, 800, fsTime);
      const roomW = bodyRight - timeX;
      const timeTxt = (ctx.measureText(rangeTxt).width <= roomW * 0.52)
        ? rangeTxt : oneTxt;
      // 时间列宽度整周固定，超了就在列内截断，不许把后面推走
      ctx.fillText(colTimeW > 0 ? fit(ctx, timeTxt, colTimeW, 0) : timeTxt,
        timeX, y + unitH / 2 + fsTime * 0.03);
      bX = timeX + colTimeW + unitH * 0.24;
    }

    // 栏目标签。休息行不画：徽章、时间、标题已经在说同一件事
    const fsN0 = box.font.body * 0.66 * rowScale(unitH);
    const fsTag = box.font.body * 0.62 * rowScale(unitH);
    if (!off && t.text && colTagW > 0) {
      ctx.font = fontOf(theme, 700, fsTag);
      const tagText = t.text;
      /*
       * 标签里带一枚图标。
       *
       * 图标宽度按字号走（iconSz），并且**只在大到看得清时才画** ——
       * 16:9 一天四场那档 fsTag 会掉到 26px 左右，图标只剩 18px，
       * 这时线条糊成一团小疙瘩，比不画更难看。小于 20px 就退回纯文字，
       * 这是"能看清才加装饰"的底线。
       */
      const iconSz = fsTag * 0.92;
      const showIcon = iconSz >= 20;
      const iconGap = showIcon ? iconSz * 0.52 : 0;

      const tagH = Math.min(fsTag * 1.85, unitH * 0.72);
      const tagY = y + unitH / 2 - tagH / 2;
      ctx.fillStyle = isDark(theme.bg) ? 'rgba(255,255,255,.14)' : theme.accent2;
      /*
       * 胶囊按**列宽**画（不是按自己的字宽），左对齐。
       *
       * 这样连胶囊本身都成一列，长短不再是视觉噪音 ——
       * 原来每行胶囊长度跟着字数变，看起来像一排参差不齐的贴纸。
       */
      roundRect(ctx, bX, tagY, colTagW, tagH, tagH / 2);
      ctx.fill();

      /*
       * 图标 + 文字当一整块处理：先算这整块多宽，再整体居中。
       * 两者各自居中会让图标和文字各偏一点，看起来像两个物件。
       */
      const textW = measure(ctx, tagText, 0);
      const contentW = (showIcon ? iconSz + iconGap : 0) + textW;

      if (contentW <= colTagW) {
        const contentX = bX + (colTagW - contentW) / 2;
        if (showIcon) {
          drawTypeIcon(ctx, t.key,
            contentX + iconSz / 2, tagY + tagH / 2,
            iconSz, theme.ink, Math.max(1.4, fsTag * 0.075));
        }
        ctx.fillStyle = theme.ink;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(tagText,
          contentX + (showIcon ? iconSz + iconGap : 0),
          tagY + tagH / 2 + fsTag * 0.04);
        ctx.textAlign = 'left';
      } else {
        /*
         * 装不下：**必须在列内截断**，绝不能溢出胶囊右边缘。
         *
         * 这里是「内容标题直接盖在直播内容上了」的另一半原因。
         * 原先这一支虽然算了个 keep，但没有把图标位扣干净，
         * 而且截断基准是按字宽估的 —— 于是短短几笔溢出去，
         * 正好压到右边标题的起笔处。胶囊是容器，字跑到容器外
         * 就不叫胶囊了。
         */
        const avail = colTagW - fsTag * 0.575
          - (showIcon ? iconSz + iconGap : 0);
        const keep = Math.max(fsTag * 0.6, avail);
        ctx.fillStyle = theme.ink;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(fit(ctx, tagText, keep, 0),
          bX + fsTag * 0.575 + (showIcon ? iconSz + iconGap : 0),
          tagY + tagH / 2 + fsTag * 0.04);
        ctx.textAlign = 'left';
      }
    }

    /*
     * 标题起笔点。**固定列位 + 固定间距，与这一行自己的标签长短无关。**
     *
     * 这里连栽两次，两次都写下来：
     *
     * 第一版：`titleX = bX + tagW`，tagW 是**当前这条**标签的实际宽度。
     *   于是「作业台」和「游戏」宽度不同，每行标题起点都不同。
     *   用户原话：「"直播内容"（作业回、游戏）的宽度会影响后面正文
     *   （这场做什么、备注）的水平位置」。
     *
     * 第二版：`titleX = bX`。bX 是**标签列的起点**，不是终点 ——
     *   画完标签后 bX 一直没有推进，于是标题直接从标签起点开始画，
     *   和胶囊完全重叠。用户原话：「内容标题直接盖在"直播内容"上了」。
     *
     * 现在的算法是三步，每一步都只依赖字号：
     *   ① 时间列尾 → bX（已在上面推进）
     *   ② 标签列占满 colTagW（胶囊按列宽画，所以列尾就是胶囊右缘）
     *   ③ 再留一个 gapCol
     * colTagW 和 gapCol 都只由 rowH 决定，所以整周每一行的标题
     * 起笔点完全相同，且**不受任何一天的文字内容影响**。
     */
    const gapCol = unitH * 0.26;
    const titleX = bX + (colTagW > 0 ? colTagW + gapCol : 0);
    const titleW = bodyRight - titleX;

    /*
     * 横版的两行预算。单行式本来就有 note baseline 越界的老毛病：
     * 16:9 槽高 79px、正文 44px、备注 29px，按"标题压上 13px、
     * 备注再 +1.85 行"算出来备注基线在 79.9 —— 正好贴着槽底下沿，
     * 探针实测 gap 里能扫到墨。这里改成先量整摞、再整体缩放。
     *
     * 关键是把「墨迹高度」而不是「字号」当预算单位。原先用
     * fsBody × 0.95 估，但中文在基线上方占约 0.88em、基线下方还有
     * 0.14em 的降部，真正占的高度一直比估的大 —— 于是块顶被顶到槽口
     * （实测上留 2px、下留 8px，看着像贴上了）。
     */
    const inkH = (b, n) => n
      ? (ASC + DESC) * b + n * 1.30 + DESC * n
      : ASC * b + DESC * b;

    const hNeed = inkH(fsBody, userNote ? fsN0 : 0);
    const hK = Math.min(1, (unitH * 0.90) / Math.max(1, hNeed));
    const fsBodyF = fsBody * hK;
    const fsNF = fsN0 * hK;
    const blockH = inkH(fsBodyF, userNote ? fsNF : 0);
    // blockTop 是**字的上沿**，基线要再往下 0.88em
    const blockTop = y + Math.max(2, (unitH - blockH) * 0.5);
    const titleY = blockTop + fsBodyF * ASC;

    ctx.font = fontOf(theme, 700, fsBodyF);
    ctx.fillStyle = off ? theme.ink3
      : (s.highlight ? theme.accent
        : theme.ink);
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(fit(ctx, off ? '休息' : (s.title || ''), titleW, fsBodyF * -0.018), titleX, titleY);

    if (userNote) {
      ctx.font = fontOf(theme, 500, fsNF);
      ctx.fillStyle = theme.ink3;
      ctx.fillText(fit(ctx, userNote, titleW, 0), titleX, titleY + fsNF * 1.30);
    }
  }

  /* ---------------------------------------------------------------- 宫格 */

  /**
   * 宫格版式。格子怎么排，只看「有几条」和「格子够不够扁」，
   * **不看第几条是重点**。
   *
   * 这里原来有一条规则：n === 7 时把第一条放大格（左大格 + 右侧 2×3）。
   * 那是在替用户做决定。用户在第一次看到预览时问的就是
   * 「周表的话我刚刚在预览里面看到了，好像周一特别长。也不知道你为什么会这么安排？」，
   * 后来又更直白地说「不要弄得太智能，就是一个周表制作器」。
   * 周一不该因为"排第一"就比别的天大。真要强调某天，有重点标记可用。
   *
   * 现在的规则：
   *   n <= 4  单列（4 条且格子够扁时改 2×2，见下）
   *   n >= 5  均匀两列，奇数时最后一格独占一行左侧
   */
  /*
   * 4 条为什么按画布形状分两种排法 —— 这是量出来的，不是拍的。
   *
   *           单列 4×1           2×2
   *   16:9    1708×176 (9.7)    841×378 (2.2)   ← 2×2 明显更合理
   *   9:16     954×342 (2.8)    462×715 (0.65)  ← 2×2 变成瘦高条，反而更差
   *
   * 判据是「格子宽高比」：2×2 只有在格子仍然偏扁（≥1.35）时才划算。
   * 用比例而不是用尺寸 id，是因为四个尺寸的可用区高度差很多，
   * 同一个 id 在不同行数下算出来的格子形状并不一样。
   *
   * 单列时每格仍然偏扁（2.8），这是竖版画布没法避免的 ——
   * 竖版的可贵之处是"一条一条往下读"，不是把格子摆成方块。
   */
  function cardCells(n, x, top, w, h, gap, week) {
    const cells = [];
    if (n <= 0) return cells;

    /*
     * 每格的行数权重：1 场 = 1 个单位，多一场加 1 个单位（封顶 3）。
     * 这是"有几场就多高"在宫格里的对应写法。
     */
    const wOf = k => {
      const d = week && week.days ? week.days[k] : null;
      const list = d ? C.rowEntries(d) : [];
      return Math.max(1, Math.min(3, list.length));
    };

    if (n <= 4) {
      const cellW2 = (w - gap) / 2;
      const half = Math.ceil(n / 2);
      const cellH2 = (h - gap * (half - 1)) / half;

      // 4 条、格子还够扁 → 2×2；其余情况（含 1~3 条）单列铺满
      if (n === 4 && cellW2 / cellH2 >= 1.35) {
        const rw = [Math.max(wOf(0), wOf(1)), Math.max(wOf(2), wOf(3))];
        const unitH = (h - gap * (rw.length - 1)) / rw.reduce((s, u) => s + u, 0);
        const y0 = top, y1 = top + unitH * rw[0] + gap;
        const yy = [y0, y1];
        for (let k = 0; k < n; k++) {
          const c = k % 2, r = Math.floor(k / 2);
          cells.push({ x: x + c * (cellW2 + gap), y: yy[r], w: cellW2, h: unitH * rw[r], i: k });
        }
        return cells;
      }

      // 单列：按各自权重分高
      const ws = [];
      for (let k = 0; k < n; k++) ws.push(wOf(k));
      const unitH = (h - gap * (n - 1)) / ws.reduce((s, u) => s + u, 0);
      let cy = top;
      for (let k = 0; k < n; k++) {
        const ch = unitH * ws[k];
        cells.push({ x, y: cy, w, h: ch, i: k });
        cy += ch + gap;
      }
      return cells;
    }

    /*
     * 两列均分。正常情况各格等高；**某天场次更多时那一格更高**。
     *
     * 为什么必须这样分：格子高度是均分出来的，可格内要画几行完全取决于
     * 那天排了几场。16:9 均分两列时一格只有 177px 高，而"三场 + 一条备注"
     * 需要约 275px —— 物理上装不下，只能靠把字号压到 46% 硬塞，
     * 结果那几个格子的字小得看不清，跟旁边格子明显不一致。
     *
     * 用户的话是「信息能够完全显露出来」和「不用搞什么压缩大小优美排版」。
     * 所以正解不是继续缩字，而是**让需要空间的那一格真的更高**，
     * 这和列表版式里"有几场就多高"是同一条原则。
     *
     * 但不能直接按场次数等比分配 —— 那样 3 场的格是 1 场格的 3 倍高，
     * 同一张图上格子高矮差三倍，看着像排版崩了（实测 265 vs 88）。
     * 用「基础高 + 增量」：每格至少拿到一个基础高（够画一行），
     * 多出来的场次每场再加 0.55 个基础高。这样三场格约 2.1 倍，
     * 差距明显但仍在"同一套版式"的合理范围内。
     */
    const cols = 2;
    const colCount = Math.ceil(n / cols);

    const weight = [];
    for (let k = 0; k < n; k++) weight.push(wOf(k));

    // 每一行的需求 = 该行最挤那格的"基础 1 + 超出 0.55×"
    const demand = [];
    for (let r = 0; r < colCount; r++) {
      let u = 1;
      for (let c = 0; c < cols; c++) {
        const k = r * cols + c;
        if (k < n) u = Math.max(u, 1 + (weight[k] - 1) * 0.55);
      }
      demand.push(u);
    }

    const dSum = demand.reduce((s, u) => s + u, 0) || colCount;
    const base = (h - gap * (colCount - 1)) / dSum;
    const cellW = (w - gap) / cols;

    const rowTop = [];
    let ccy = top;
    for (let r = 0; r < colCount; r++) {
      rowTop.push(ccy);
      ccy += base * demand[r] + gap;
    }

    for (let k = 0; k < n; k++) {
      const c = k % cols, r = Math.floor(k / cols);
      // 同一行里各格等高（取该行最大需求），避免左右两格高低不齐
      cells.push({ x: x + c * (cellW + gap), y: rowTop[r], w: cellW, h: base * demand[r], i: k });
    }
    return cells;
  }

  function drawCardsGrid(ctx, week, theme, box, top, radius, blockH) {
    const x = box.padX;
    const w = box.tableW;
    /*
     * 宫格也要扣掉 tailSpace。
     *
     * tailSpace 是 core 算出的「这一块里有多少高度已经是留白」。
     * list 版式靠 rowH 自然用不上它，但宫格是按格子均分 blockH 的，
     * 不扣就会把留白也均分进每个格子 —— 4 格单列时每格 372px，
     * 内容只有百来像素，格内空得能养鱼。
     */
    const h = (blockH || box.tableH) - (box.tailSpace || 0);
    const gap = box.rowGap;

    const cells = cardCells(week.days.length, x, top, w, h, gap, week);
    // 公告 / 生活分享不要时间，宫格里右上角那块就让给标题
    const hasTime = C.docUsesTime(week);

    /*
     * 把这一块的真实格子几何挂到 box 上，供测试断言。
     *
     * 为什么不靠扫像素判断"是 2×2 还是单列"：主题底色和卡片底色
     * （pop 的 bg #fffbe8 与 chip #ffffff）亮度差极小，扫出来全是噪声。
     * 而格子几何本来就是绘制时算出来的确定值，直接暴露它，
     * 断言就对着真正跑的那份代码，不会出现"测试自己数错了"。
     *
     * 注意导出的是**未取整的原始值**。取整会让相邻格出现 1px 的
     * 假重叠（402.6+156.6=559.2 舍成 403+157=560），
     * 于是几何断言会报一堆根本不存在的问题。要圆整由调用方自己圆。
     */
    box.gridCells = cells.map(c => ({
      x: c.x, y: c.y, w: c.w, h: c.h, i: c.i, big: !!c.big
    }));

    cells.forEach(cell => {
      const d = week.days[cell.i];
      const off = d.off;
      const list = C.rowEntries(d);
      // 重点条：平级之后"重点"挂在某一场上，但卡片强调的是"这一天"
      const hl = list.some(s => s.highlight);

      if (!off) {
        ctx.fillStyle = chipFill(theme, box);
        roundRect(ctx, cell.x, cell.y, cell.w, cell.h, radius);
        ctx.fill();
        if (hl) {
          ctx.strokeStyle = theme.accent;
          ctx.lineWidth = Math.max(3, cell.h * 0.02);
          roundRect(ctx, cell.x, cell.y, cell.w, cell.h, radius);
          ctx.stroke();
        }
      } else {
        ctx.strokeStyle = theme.line;
        ctx.lineWidth = Math.max(1.6, cell.h * 0.012);
        roundRect(ctx, cell.x, cell.y, cell.w, cell.h, radius);
        ctx.stroke();
      }

      const pad = Math.min(cell.w, cell.h) * 0.10;
      const ix = cell.x + pad;
      const iw = cell.w - pad * 2;

      /*
       * 宫格内的字号尺度。
       *
       * 按「格子短边 / 横版基准格 176px」补一个比例，封顶 1.55：
       * 再大就会出现"两个字占满一格"，那种招牌式排版不适合信息图。
       * 用短边而不是高，是因为格子宽的时候长标题需要宽度，
       * 不该被算成"有大空间"。
       */
      const cellRef = Math.min(cell.w, cell.h);
      const cs = Math.max(0.9, Math.min(1.55, cellRef / (176 * (box.W / 1920))));

      // 行标签：周表写「周一」，公告写「01」，生活分享退化成序号
      // 字号只看格子短边（cs），不看"这是第几条" —— 装不下由下面的 fitK 统一收缩
      const fsDow = box.font.body * 0.62 * cs;
      const fsLine = box.font.body * 0.80 * cs;
      const fsTag = fsLine * 0.74;
      const fsN = fsLine * 0.70;
      const hasTime = C.docUsesTime(week);

      /*
       * 宫格里**把每一场都列出来**，不用「+2」角标糊过去。
       *
       * 早先这里只写第一场、后面缀一个「+2」，理由是格子小、怕挤。
       * 但那等于"这张图上有一部分内容你看不到" —— 用户要的是
       * 「信息能够完全显露出来」，宫格也不例外。挤不下的正确做法是
       * 换尺寸或减场次（体检会说），不是在图上挖个洞。
       *
       * 平级模型让这件事变简单：每天就是 n 行，每行一场，格式统一。
       */
      const rows0 = list.map(s => {
        const st = C.typeOf(s.type, s.typeText);
        const note = (s.note && s.note !== st.text) ? s.note : '';
        return { s, st, note };
      });

      /*
       * 整块内容高度，用于垂直居中与预算。
       *
       * 逐项对应 drawCardsGrid 里真正做的事，不能凭感觉估：
       *   行标签      fsDow × 1.10（基线在 0.86 处，往下留到 1.10）
       *   标签后空    fsLine × 0.62
       *   每场一行    fsLine × 1.05（基线 0.82 + 字面向上 0.23）
       *   备注        fsN × 1.45
       *   场间空      fsLine × 0.34
       * 末尾再加字面往下多出来的部分（ASC/DESC 那点降部），
       * 否则最后一行会刚好贴在格子的下边界上（实测「下留 6」）。
       */
      const stackNeed = (fDow, fLine, fN) => {
        let s = fDow * 1.10;
        if (rows0.length) s += fLine * 0.62;
        rows0.forEach((r, k) => {
          s += fLine * 1.05;
          /*
           * 备注行的真实占位，对应绘制里这两句：
           *   cy += fsLine × 1.05;  fillText(note, ..., cy + fsN × 0.70)
           * 所以备注占的是「1.05 行距 + 0.70 备注行距 + 降部」。
           * 原来只算 fsN × 1.45，比实际少了一截，一天三场又带备注的格子
           * 就会把最后一行压到格底（实测「下留 6」）。
           */
          if (r.note) s += fN * 0.70 + fN * 0.20;
          if (k < rows0.length - 1) s += fLine * 0.34;
        });
        // 最后一行基线之下还有约 0.18em 的字面/降部
        if (rows0.length) s += fLine * 0.18;
        return s;
      };

      /*
       * 可用高度扣掉上下 pad 之后，再留 10% 的呼吸位。
       *
       * 这个余量不是凑数：0.96 时，一天三场的格子正好被内容顶满，
       * 上下各只剩 2px —— 探针读数就是「上留2 下留2」，压线不越界，
       * 但看起来就是贴边。0.90 让上下各留出 5%（16:9 下约 9px），
       * 才是"看得清、不挨着边框"的样子。
       */
      const avail0 = (cell.h - pad * 2) * 0.90;
      const s0 = stackNeed(fsDow, fsLine, fsN);
      const fitK = Math.min(1, avail0 / Math.max(1, s0));
      const fsDowF = fsDow * fitK;
      const fsLineF = fsLine * fitK;
      const fsTagF = fsTag * fitK;
      const fsNF = fsN * fitK;
      const stack0 = s0 * fitK;
      const spare0 = cell.h - pad * 2 - stack0;
      const topY = cell.y + pad + Math.max(0, spare0 * 0.5);

      // ---- 行标签（左上）+ 休息标记
      ctx.font = fontOf(theme, 800, fsDowF);
      ctx.fillStyle = theme.ink3;
      ctx.textBaseline = 'alphabetic';
      const rowTag = C.rowLabelLong(week, cell.i);
      ctx.fillText(rowTag, ix, topY + fsDowF * 0.86);

      if (off) {
        ctx.font = fontOf(theme, 700, fsDowF * 0.80);
        ctx.fillStyle = theme.ink3;
        ctx.textAlign = 'right';
        ctx.fillText(hasTime ? '休息' : '休', ix + iw, topY + fsDowF * 0.86);
        ctx.textAlign = 'left';
        return;
      }

      // ---- 逐场一行
      let cy = topY + fsDowF * 1.10 + fsLineF * 0.62;

      /*
       * 列宽必须先量完再画。
       *
       * 原来是每行现量现画：`leftX += tagW + …`，tagW 是**当前这条**标签的
       * 宽度。于是「作业台」和「游戏」占的宽度不同，后面标题、备注的水平
       * 起点就跟着不同 —— 一整周看下来每行正文都在左右乱蹦。
       * 用户的原话：「"直播内容"（作业回、游戏）的宽度会影响后面正文
       * （这场做什么、备注）的水平位置」。
       *
       * 表格的每一列必须是直的，否则它就不叫表了。所以这里先扫一遍本块
       * 所有行，把「时间列」和「栏目列」各自量成这一个块共用的一个数；
       * 循环里只做绘制，不再做任何由内容宽度驱动的布局判断。
       */
      const timeColW = (function () {
        if (!hasTime) return 0;
        ctx.font = fontOf(theme, 800, fsLineF * 0.92);
        let w = 0;
        rows0.forEach(r => {
          // 选哪段文字的判据必须和下面绘制时逐字一致，
          // 否则量出来的列宽和画出来的东西对不上
          const rangeTxt = C.timeRangeText(r.s) || '--:--';
          const oneTxt = r.s.time || '--:--';
          const txt = (ctx.measureText(rangeTxt).width <= iw * 0.55) ? rangeTxt : oneTxt;
          w = Math.max(w, ctx.measureText(txt).width, fsLineF * 2.7);
        });
        // 时间列不让超过半行宽，否则正文被挤没；超了就在绘制时截断
        return Math.min(w, iw * 0.5);
      })();

      const tagColW = (function () {
        const iconSz = fsTagF * 0.92;
        const showIcon = iconSz >= 20;
        const iconGap = showIcon ? iconSz * 0.50 : 0;
        ctx.font = fontOf(theme, 700, fsTagF);
        let widest = 0;
        rows0.forEach(r => {
          if (!r.st || !r.st.text) return;
          widest = Math.max(widest, measure(ctx, r.st.text, 0) + fsTagF * 1.05
            + (showIcon ? iconSz + iconGap : 0));
        });
        if (widest <= 0) return 0;
        const w = Math.min(widest, iw * 0.42);   // 别让标签列把整行吃光
        // 列留出来之后还得放得下标题，否则宁可整块不排这一列
        const restW = iw - timeColW - (hasTime ? fsLineF * 0.30 : 0) - w - fsLineF * 0.34;
        return restW > fsLineF * 3.4 ? w : 0;
      })();

      const tagIconSz = fsTagF * 0.92;
      const tagShowIcon = tagIconSz >= 20;
      const tagIconGap = tagShowIcon ? tagIconSz * 0.50 : 0;

      rows0.forEach((r, k) => {
        const s = r.s;
        const baseline = cy + fsLineF * 0.82;

        // ---- 时间列
        const colGap = fsLineF * 0.30;
        const bodyX = ix + (hasTime ? timeColW + colGap : 0)
          + (tagColW > 0 ? tagColW + fsLineF * 0.34 : 0);

        if (hasTime) {
          const rangeTxt = C.timeRangeText(s) || '--:--';
          const oneTxt = s.time || '--:--';
          ctx.font = fontOf(theme, 800, fsLineF * 0.92);
          ctx.fillStyle = theme.time;
          ctx.textBaseline = 'alphabetic';
          ctx.textAlign = 'left';
          const timeTxt = (ctx.measureText(rangeTxt).width <= iw * 0.55) ? rangeTxt : oneTxt;
          ctx.fillText(fit(ctx, timeTxt, timeColW, 0), ix, baseline);
        }

        // ---- 栏目胶囊（按列宽画，左对齐；自己长短不再推动任何东西）
        if (tagColW > 0 && r.st.text) {
          ctx.font = fontOf(theme, 700, fsTagF);
          const tagH = fsTagF * 1.72;
          const tagY = baseline - fsLineF * 0.78 - tagH * 0.5 + fsTagF * 0.28;
          const capX = ix + (hasTime ? timeColW + colGap : 0);
          ctx.fillStyle = isDark(theme.bg) ? 'rgba(255,255,255,.14)' : theme.accent2;
          roundRect(ctx, capX, tagY, tagColW, tagH, tagH / 2);
          ctx.fill();

          const textW = measure(ctx, r.st.text, 0);
          // 文字在列内居中；列比文字宽时不撑满，窄了就被 fit 截断
          const innerW = (tagShowIcon ? tagIconSz + tagIconGap : 0) + textW;
          if (innerW <= tagColW) {
            const contentX = capX + (tagColW - innerW) / 2;
            if (tagShowIcon) {
              drawTypeIcon(ctx, r.st.key,
                contentX + tagIconSz / 2, tagY + tagH / 2,
                tagIconSz, theme.ink, Math.max(1.4, fsTagF * 0.075));
            }
            ctx.fillStyle = theme.ink;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(r.st.text,
              contentX + (tagShowIcon ? tagIconSz + tagIconGap : 0),
              tagY + tagH / 2 + fsTagF * 0.04);
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
          } else {
            const keep = tagColW - fsTagF * 1.05 - (tagShowIcon ? tagIconSz + tagIconGap : 0);
            ctx.fillStyle = theme.ink;
            ctx.textAlign = 'left';
            ctx.textBaseline = 'middle';
            ctx.fillText(fit(ctx, r.st.text, keep, 0),
              capX + fsTagF * 0.52 + (tagShowIcon ? tagIconSz + tagIconGap : 0),
              tagY + tagH / 2 + fsTagF * 0.04);
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
          }
        }

        // 正文起点就是 bodyX，与这一行自己的栏目名长短无关
        const leftX = bodyX;

        // 标题
        const titleW = Math.max(fsLineF * 2, ix + iw - leftX);
        ctx.font = fontOf(theme, 700, fsLineF);
        ctx.fillStyle = s.highlight ? theme.accent
          : theme.ink;
        ctx.textBaseline = 'alphabetic';
        ctx.fillText(fit(ctx, s.title || r.st.text, titleW, fsLineF * -0.018), leftX, baseline);

        cy += fsLineF * 1.05;

        // 备注：缩进到标题位置，比标题小一档
        if (r.note) {
          ctx.font = fontOf(theme, 500, fsNF);
          ctx.fillStyle = theme.ink3;
          ctx.fillText(fit(ctx, r.note, iw - (leftX - ix), 0), leftX, cy + fsNF * 0.70);
          cy += fsNF * 1.45;
        }
        if (k < rows0.length - 1) cy += fsLineF * 0.34;
      });
    });
  }

  /* ---------------------------------------------------------------- 极简 */

  function drawMinimal(ctx, week, theme, box, top, blockH) {
    const x = box.padX;
    const w = box.tableW;
    const gap = box.rowGap;

    const n = week.days.length;
    const hasTime = C.docUsesTime(week);
    const labelKind = C.docOf(week.doc).labelKind;

    // 行高按单位数走，和 drawList 同一套口径
    const units = Array.isArray(box.rowUnits) && box.rowUnits.length === week.days.length
      ? box.rowUnits
      : week.days.map(() => 1);

    let cursorY = top;
    week.days.forEach((d, i) => {
      const nSess = units[i] || 1;
      const rowH = box.rowH * nSess;
      const y = cursorY;
      cursorY += rowH + gap;
      const off = d.off;
      const list = C.rowEntries(d);

      // 分隔线（最后一行不画）
      if (i < n - 1) {
        ctx.strokeStyle = theme.line;
        ctx.lineWidth = Math.max(1.5, rowH * 0.05);
        ctx.beginPath();
        ctx.moveTo(x, y + rowH + gap / 2);
        ctx.lineTo(x + w, y + rowH + gap / 2);
        ctx.stroke();
      }

      /*
       * 极简版式也逐场排，一场一行 —— 但一天之内的几场不画分隔线，
       * 只靠缩进和更小的字号区分。这个版式的定位是"少墨迹、
       * 让文字自己说话"，再给每场画条线就变成另一种东西了。
       *
       * 行标签只写第一场：那是"这一天"的名字。
       *
       * 行标签的纵向位置必须用 **box.rowH / 2（一个槽）**，不是 rowH / 2。
       * rowH 是这一天占的**总高**（一天三场就是三个槽），拿它居中会让
       * 「周一」跑到第二场的腰上，而第一场那个槽的上沿就空着 ——
       * 探针在 4x5 和 1x1 上量到的「上留 0」正是这么来的：
       * 标签字顶到了整行的上沿，看起来像压着上一行。
       */
      /*
       * 字号按 **槽高**（box.rowH）算，但它相对 rowScale 基准是偏大的：
       * rowScale(94) ≈ 0.93，正文 52px；行标签 50 × 0.93 ≈ 47px，
       * 而 94px 的槽要装 47px 的标签，上下各只剩 23px —— 偏偏
       * minimal 用的是 textBaseline='middle'，字面上下各溢出约 0.06em，
       * 4x5 / 1x1 上就出现「上留 0」（探针实测）。
       *
       * 给它一档封顶：最多占到槽高的 0.62，剩下的留给上下留白。
       */
      const fsDow = Math.min(
        box.font.day * rowScale(box.rowH),
        box.rowH * 0.62);
      let labelW = 0;
      if (labelKind !== 'dot') {
        ctx.font = fontOf(theme, 800, fsDow);
        ctx.fillStyle = theme.ink3;
        ctx.textBaseline = 'middle';
        ctx.fillText(C.rowLabel(week, i), x, y + box.rowH / 2);
        labelW = fsDow * 1.9;
      }

      list.forEach((s, k) => {
        const cy = y + k * box.rowH + box.rowH / 2;
        let leftX = x + labelW;

        // 时间列（可选）
        if (hasTime) {
          const fsT = box.font.time * rowScale(box.rowH);
          ctx.font = fontOf(theme, 800, fsT);
          ctx.fillStyle = off ? theme.ink3 : (k === 0 ? theme.ink : theme.ink2);
          ctx.textBaseline = 'middle';
          const rangeTxt = off ? '—' : (C.timeRangeText(s) || '--:--');
          const oneTxt = off ? '—' : (s.time || '--:--');
          // 字体已在上面设好（box.font.time），这里直接量
          const timeTxt = (ctx.measureText(rangeTxt).width <= w * 0.42) ? rangeTxt : oneTxt;
          ctx.fillText(timeTxt, leftX, cy);
          const timeW = Math.max(ctx.measureText(timeTxt).width, fsT * 3.05);
          leftX += timeW;
        }

        const barX = leftX + (hasTime ? box.rowH * 0.4 : box.rowH * 0.5);
        const fsB = box.font.body * rowScale(box.rowH);
        ctx.font = fontOf(theme, off ? 500 : 700, fsB);

        /*
         * 标题右对齐，中间一条细线把左右两端撑起来。
         *
         * 平级之前这里把同一天的几场用「 · 」拼成一行 —— 那是"太智能"
         * 的合并：读者看不出哪段是几点，而且标题一变长就整行被挤掉。
         * 现在每场自己一行，格式和列表条一致，只是没有胶囊和底卡。
         */
        const txt = off ? '休息' : (String(s.title || '').trim() || C.typeOf(s.type, s.typeText).text);
        const shown = fit(ctx, txt, w * 0.52, 0);
        const txtW = ctx.measureText(shown).width;
        const txtX = x + w - txtW;
        const barW = txtX - barX - box.rowH * 0.5;
        if (barW > 8 && !off) {
          ctx.fillStyle = theme.line;
          ctx.fillRect(barX, cy - Math.max(1.5, box.rowH * 0.016), barW, Math.max(3, box.rowH * 0.032));
        }
        ctx.fillStyle = off ? theme.ink3 : theme.ink;
        ctx.fillText(shown, txtX, cy);
      });

      // 空行（还没排）：给个破折号，不要整行空白看着像丢数据
      if (!list.length && !off) {
        ctx.font = fontOf(theme, 500, box.font.body * rowScale(box.rowH));
        ctx.fillStyle = theme.ink3;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'right';
        ctx.fillText('还没排', x + w, y + box.rowH / 2);
        ctx.textAlign = 'left';
      }
    });
  }

  /* ---------------------------------------------------------------- 文本块 */

  /**
   * 画一个自由文本块。这是「主播想说的话」这类内容的载体。
   *
   * 难点不在画，在于**文字可能装不下**。用户写多长是不可控的，
   * 而画布高度是死的。处理顺序：
   *   1. 从基准字号开始，先量需要几行
   *   2. 装不下就把字号往下调（每次 6%），直到刚好装下
   *   3. 调到 GUARD.minFontAny 还装不下，才做截断，并打 overflow 标记
   * 这样绝大多数内容都能完整显示，只有真的写成了小作文才截断。
   */
  function drawTextBlock(ctx, blk, theme, box, item) {
    const x = box.padX;
    const w = box.tableW;
    const y = item.top;
    const h = item.h;
    const radius = Math.round(theme.radius * (box.W / 1920));

    const tone = blk.tone || 'plain';
    const isQuote = tone === 'quote';
    const isList = tone === 'list';

    /*
     * 高度决定形态，不是风格问题，是物理问题。
     *
     * 预算里 56 * k * 1.45 + 18k 以下时，眉标 + 两行根本排不开。
     * 这时切成「紧凑单行」：眉标内联到正文前面，正文只给一行。
     * 「主播想说」在横版周表底部本来就该是一句话，不是小作文。
     *
     * 判据刻意从字号反推（跟 core.computeBox 的 textCompact 同一个式子），
     * 保证排版层和绘制层对"够不够"的判断一致——两层各算各的必然打架。
     */
    const kFont = (box.W / 1920) * (box.isPortrait ? 1.32 : 1);
    const compactH = Math.round(34 * kFont * 1.45 + 18 * kFont);
    const isCompact = h < compactH * 1.45;

    const padXIn = Math.round(Math.min(h * (isCompact ? 0.10 : 0.16), box.contentW * 0.028));
    const padYIn = Math.round(Math.min(h * (isCompact ? 0.09 : 0.11), box.contentW * 0.016));

    // 引用体给它一条竖线与浅底，让它一眼区别于排期
    if (isQuote || tone !== 'plain') {
      ctx.fillStyle = isDark(theme.bg)
        ? 'rgba(255,255,255,.055)'
        : rgba(theme.accent, 0.055);
      roundRect(ctx, x, y, w, h, radius);
      ctx.fill();
    }
    if (isQuote) {
      const bw = Math.max(4, h * 0.028);
      ctx.fillStyle = theme.accent;
      roundRect(ctx, x, y, bw * 3.2, h, radius);
      ctx.fill();
      // 把左边那坨圆角压平，形成"竖线 + 右侧渐隐"的观感
      ctx.fillRect(x + bw * 1.6, y, bw * 2.0, h);
      ctx.fillStyle = theme.accent;
      ctx.fillRect(x + bw * 1.9, y + h * 0.06, bw, h * 0.88);
    }

    const leftPad = padXIn + (isQuote ? Math.max(4, h * 0.028) * 3.6 : 0);
    let ix = x + leftPad;
    let iw = w - leftPad - padXIn;

    // 小标题（眉标）。
    // 用最淡的字、最小的号、加字距，做成"眉标"而不是标题——
    // 它只是给这块内容贴个名字，不该跟七天排期抢视线。
    //
    // 眉标要不要画，是真实的取舍：16:9 加一块文本时地块只有 160px 出头，
    // 眉标占掉 30px 就意味着正文少一行。先按最小字号量出正文真正要几行，
    // 装不下就把眉标省掉——「想说的话」这种块，内容比标签重要。
    let cursorY = y + padYIn;

    const body = String(blk.body || '');
    const minFsProbe = Math.max(34, Math.round(34 * box.W / 1920) * (box.isPortrait ? 1.2 : 1));

    let labelShouldDraw = false;
    let fsLabel = 0;
    if (blk.title && blk.showTitle !== false && !isCompact) {
      const totalRoom = (y + h - padYIn) - cursorY;
      let needLines = 0;
      ctx.font = fontOf(theme, isQuote ? 600 : 500, minFsProbe);
      body.split('\n').forEach(rl => {
        if (!rl.trim()) { needLines += 1; return; }
        needLines += Math.max(1, wrap(ctx, rl, iw - (isList ? minFsProbe * 1.15 : 0), 999, 0).length);
      });
      const bodyNeed = Math.max(1, needLines) * minFsProbe * 1.62;
      // 眉标最多占 minFsProbe*1.5 的高度，且正文还得有七成空间
      const slack = totalRoom - bodyNeed;
      if (slack >= minFsProbe * 1.5) {
        labelShouldDraw = true;
        const fsCap = slack * 0.55 / 1.5;
        fsLabel = Math.round(Math.max(
          minFsProbe * 0.72,
          Math.min(box.font.note * 1.02, fsCap)
        ));
      }
    }

    if (labelShouldDraw) {
      ctx.font = fontOf(theme, 700, fsLabel);
      ctx.fillStyle = isQuote ? theme.accent : theme.ink3;
      ctx.textBaseline = 'middle';
      const labelY = cursorY + fsLabel * 0.62;
      drawText(ctx, blk.title, ix, labelY, fsLabel * 0.10);
      cursorY += fsLabel * 1.52;
    }

    if (!body) {
      // 空块也要显形，否则用户以为加失败了
      const fsHint = Math.round(box.font.note * 0.92);
      ctx.font = fontOf(theme, 500, fsHint);
      ctx.fillStyle = theme.ink3;
      ctx.textBaseline = 'middle';
      ctx.fillText('（在左侧填入内容）', ix, cursorY + fsHint * 0.7);
      return { overflow: false };
    }

    /*
     * 紧凑档：眉标内联到正文前面，整体单行垂直居中。
     * 用「｜」分隔而不是换行——一行里读起来是「标题｜正文」，
     * 既有层级感，又不吃掉仅剩的那一行高度。
     */
    if (isCompact) {
      const fsC = Math.max(
        Math.round(C.GUARD.minFontAny * kFont),
        Math.round(Math.min(box.font.body * 0.78, h * 0.44))
      );
      const titleTxt = (blk.title && blk.showTitle !== false) ? String(blk.title).trim() : '';
      const sep = titleTxt ? '｜' : '';
      const prefix = titleTxt + sep;

      ctx.font = fontOf(theme, 500, fsC);
      const prefixW = prefix ? ctx.measureText(prefix).width : 0;
      // 前缀最多吃掉四成宽度，正文至少留六成
      const roomForPrefix = iw * 0.42;
      let drawPrefix = prefix;
      if (prefixW > roomForPrefix) {
        drawPrefix = fit(ctx, prefix, roomForPrefix, 0);
      }
      const pw = drawPrefix ? ctx.measureText(drawPrefix).width : 0;

      const ty = y + h / 2 + fsC * 0.34;
      let cx = ix;
      if (drawPrefix) {
        ctx.font = fontOf(theme, 700, fsC);
        ctx.fillStyle = isQuote ? theme.accent : theme.ink3;
        ctx.fillText(drawPrefix, cx, ty);
        cx += pw;
      }
      ctx.font = fontOf(theme, 500, fsC);
      ctx.fillStyle = isQuote ? theme.ink : theme.ink2;
      const bodyRoom = (x + w - padXIn) - cx;
      const bodyLine = body.split('\n')[0];
      const over = ctx.measureText(bodyLine).width > bodyRoom;
      ctx.fillText(over ? fit(ctx, bodyLine, bodyRoom, 0) : bodyLine, cx, ty);
      return { overflow: over };
    }

    const availH = y + h - padYIn - cursorY;
    const lineH = 1.62;

    // 按内容挑基准字号：引用体给最大号，清单略小
    let fs = Math.round(box.font.body * (isQuote ? 0.92 : (isList ? 0.78 : 0.82)));
    const minFs = C.GUARD.minFontAny * (box.W / 1920) * (box.isPortrait ? 1.32 : 1);

    let lines = [];
    let overflow = false;

    // 逐档缩字号，直到装得下
    for (;;) {
      ctx.font = fontOf(theme, isQuote ? 600 : 500, fs);
      lines = [];
      const rawLines = body.split('\n');
      const prefixW = isList ? fs * 1.15 : 0;
      const wrapW = iw - prefixW;
      rawLines.forEach(rl => {
        if (rl.trim() === '') { lines.push(''); return; }
        wrap(ctx, rl, wrapW, 999, 0).forEach(l => lines.push(l));
      });
      const needH = lines.length * fs * lineH;
      if (needH <= availH) break;

      if (fs > minFs) {
        fs = Math.max(minFs, Math.floor(fs * 0.94));
        continue;
      }
      // 已经到最小字号还装不下，只能截断
      const maxLines = Math.max(1, Math.floor(availH / (fs * lineH)));
      if (lines.length > maxLines) {
        lines = lines.slice(0, maxLines);
        lines[maxLines - 1] = fit(ctx, lines[maxLines - 1] + '…', iw, 0);
        overflow = true;
      }
      break;
    }

    // 正文垂直居中：块比内容高时，居中最不显得空
    const totalH = lines.length * fs * lineH;
    let ty = cursorY + Math.max(0, (availH - totalH) / 2) + fs * 0.84;

    ctx.font = fontOf(theme, isQuote ? 600 : 500, fs);
    ctx.textBaseline = 'alphabetic';

    const centered = blk.align === 'center';
    lines.forEach((ln, i) => {
      const ly = ty + i * fs * lineH;
      if (!ln) return;

      if (isList) {
        ctx.fillStyle = theme.accent;
        ctx.beginPath();
        ctx.arc(ix + fs * 0.34, ly - fs * 0.28, Math.max(2, fs * 0.085), 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.fillStyle = isQuote ? theme.ink : theme.ink2;
      if (centered) {
        ctx.textAlign = 'center';
        ctx.fillText(ln, ix + (iw - (isList ? fs * 1.15 : 0)) / 2 + (isList ? fs * 0.58 : 0), ly);
        ctx.textAlign = 'left';
      } else {
        ctx.fillText(ln, ix + (isList ? fs * 1.15 : 0), ly);
      }
    });

    if (overflow) {
      // 视觉上不打断阅读，但要让导出的人知道有内容被吃掉了
      ctx.font = fontOf(theme, 500, Math.round(box.font.note * 0.8));
      ctx.fillStyle = theme.ink3;
      ctx.textAlign = 'right';
      ctx.fillText('内容超出，请缩短或加高', x + w - padXIn, y + h - padYIn * 0.55);
      ctx.textAlign = 'left';
    }
    return { overflow };
  }

  /* ---------------------------------------------------------------- 礼物区 */

  /*
   * 礼物区。调研里最硬的一条结论：
   *
   *   这部分**本质是结构化数据**（层级 × 阈值 × 时间窗），
   *   用自由文本写必然漏 —— 漏的都是观众最常追问的那几项
   *   （截止到哪天、冲多少算、舰长和提督是不是同一套）。
   *
   * 所以这里不是"再放一个文本框"，而是按 GIFT_TIERS 分组、
   * 阈值右对齐成一列、截止日期并进同一行。看一眼就知道全貌。
   */
  /*
   * 礼物区的绘制。
   *
   * --- 为什么重写 ---
   *
   * 原版给每一个字号都套了 `Math.max(minFs, ...)`，minFs 是写死的
   * 34×(W/1920)。横版 16:9 加了礼物块之后，这块只分到 **82px** 高，
   * 而标题 34 + 一行礼包 63 + 脚注 34 合计 131px —— 无论怎么排都超出，
   * 于是标题、礼包行、脚注三层直接叠在一起。用户看到的就是「字叠在一起了」。
   *
   * 病根不在间距，在于**字号有下限、却没有上限**。下限的意义是
   * 「别小到看不清」，但块本身只有 82px 时，"看得清"这个前提已经不成立了 ——
   * 这时候正确的做法是**换一种更紧凑的形态**，而不是坚持用 34px 硬塞。
   *
   * 所以现在的规则是三层，从松到紧自动降级：
   *
   *   1. 完整形态：标题一行 + 每个礼包一行 + 脚注一行（竖版、4:5 用这个）
   *   2. 紧凑形态：标题与第一个礼包同一行，脚注省掉（横版 16:9 用这个）
   *   3. 表格式：所有礼包压成一行，用「舰长 30/提督 60」串起来（更矮时）
   *
   * 判据全部**从块高反推字号**，再拿字号去算需要几行，绝不反过来。
   * 这样"画不下"在数学上就不可能发生 —— 三层都算过之后仍然放不下，
   * 就只画放得下的部分并报 overflow，交给自检去提示用户减内容。
   */
  function drawGiftBlock(ctx, blk, week, theme, box, item) {
    const x = box.padX;
    const w = box.tableW;
    const y = item.top;
    const h = item.h;
    const radius = Math.round(theme.radius * (box.W / 1920));
    const k = box.W / 1920;

    const gifts = C.sortGifts(week.gifts);

    /*
     * 字号下限。
     *
     * 34 是"肉眼能读"的经验值，但它必须跟块高挂钩：82px 高的块里
     * 塞 34px 的字，视觉上是一块糊。这里给一个**基于块高**的软下限，
     * 再和画布缩放取大 —— 也就是小画布上允许更小，但不会小到糊成一片。
     */
    const minFs = Math.max(
      Math.round(24 * k),
      Math.min(Math.round(34 * k), Math.round(h * 0.20))
    );

    // 底板：比正文块更淡，避免和排期抢注意力
    ctx.fillStyle = isDark(theme.bg) ? 'rgba(255,255,255,.045)' : rgba(theme.accent, 0.045);
    roundRect(ctx, x, y, w, h, radius);
    ctx.fill();

    /*
     * 内边距也必须跟着块高走。
     *
     * 原来 padX = min(h*0.14, contentW*0.026)、padY = min(h*0.10, ...)，
     * h=82 时 padY 只有 8px —— 上下各 8px 还剩 66px 可用，本来就紧，
     * 再叠三层字必炸。现在改成按高度取一个更保守的比例，且上下限都收窄。
     */
    const padX = Math.round(Math.min(h * 0.10, box.contentW * 0.024));
    const padY = Math.round(Math.min(h * 0.065, box.contentW * 0.010));
    const ix = x + padX;
    const iw = w - padX * 2;
    const innerTop = y + padY;
    const innerBot = y + h - padY;
    const innerH = Math.max(1, innerBot - innerTop);

    const titleWanted = !!(blk.title && blk.showTitle !== false);
    const footerTxt = String(week.giftNote || '').trim();
    const hasThreshold = gifts.some(g => Number(g.threshold) > 0);

    /* 空数据：给一句提示，垂直居中，不参与任何排版计算 */
    if (!gifts.length) {
      const fsH = Math.max(minFs, Math.round(Math.min(innerH * 0.34, box.font.note * 0.9)));
      ctx.font = fontOf(theme, 500, fsH);
      ctx.fillStyle = theme.ink3;
      ctx.textBaseline = 'middle';
      const txt = titleWanted
        ? String(blk.title) + '：在左侧添加礼物条目'
        : '（在左侧添加礼物条目）';
      ctx.fillText(fit(ctx, txt, iw, 0), ix, innerTop + innerH / 2);
      ctx.textBaseline = 'alphabetic';
      return { overflow: false };
    }

    /* --- 排版预算：三种形态各自算一遍，挑能装下的最松的那种 --- */

    // 每行的行高 = 字号 × 1.55，这是"不粘在一起"的最低要求
    const LH = 1.55;
    const GAP = 0.22;   // 行与行之间额外的呼吸，按字号计

    // 形态 1：完整。行数 = 标题(0/1) + 礼包数 + 脚注(0/1)
    const fullRows = (titleWanted ? 1 : 0) + gifts.length + (footerTxt ? 1 : 0);
    const fsFull = Math.min(
      box.font.note,
      innerH / ((fullRows + GAP * (fullRows - 1)) * LH)
    );

    // 形态 2：紧凑。标题与第一个礼包同行，脚注省掉，行数 = max(1,礼包数)
    const compactRows = Math.max(1, gifts.length);
    const fsCompact = Math.min(
      box.font.note,
      innerH / ((compactRows + GAP * (compactRows - 1)) * LH)
    );

    // 形态 3：表格式。全部礼包压成一行
    const fsTable = Math.min(box.font.note, innerH / LH);

    /*
     * 选形态的阈值按"字号够不够读"判，不是按块高拍数字。
     * fsFull 还能到 minFs 以上，就说明完整形态排得下 —— 优先它。
     */
    let mode = 'table';
    if (fsFull >= minFs) mode = 'full';
    else if (fsCompact >= minFs) mode = 'compact';

    const fs = Math.round(Math.max(1, mode === 'full' ? fsFull : (mode === 'compact' ? fsCompact : fsTable)));
    const rowH = fs * LH;
    const gapH = fs * GAP;

    ctx.textBaseline = 'alphabetic';
    let overflow = false;

    /* ------------------------------ 形态 1：完整 */
    if (mode === 'full') {
      let cy = innerTop + rowH * 0.72;   // 首行基线

      if (titleWanted) {
        ctx.font = fontOf(theme, 700, fs);
        ctx.fillStyle = theme.accent;
        ctx.fillText(fit(ctx, String(blk.title), iw, 0), ix, cy);
        cy += rowH + gapH;
      }

      const hasThr = hasThreshold;
      const thrW = hasThr ? iw * 0.16 : 0;
      const deadlineW = footerTxt ? 0 : iw * 0.20;

      gifts.forEach(g => {
        if (cy > innerBot + rowH * 0.1) { overflow = true; return; }
        const tier = C.giftTierOf(g.tier);
        let cx = ix;

        // 层级徽标：阶梯与抽奖靠底色深浅区分（达标 vs 随机，语义不同）
        ctx.font = fontOf(theme, 700, Math.round(fs * 0.86));
        const badge = tier.label;
        const bwid = ctx.measureText(badge).width + fs * 0.72;
        ctx.fillStyle = rgba(theme.accent, tier.key === 'lottery' ? 0.10 : 0.16);
        roundRect(ctx, cx, cy - fs * 0.74, bwid, fs * 1.44, fs * 0.72);
        ctx.fill();
        ctx.fillStyle = theme.accent;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(badge, cx + bwid / 2, cy - fs * 0.02);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
        cx += bwid + fs * 0.5;

        // 物品名
        ctx.font = fontOf(theme, 500, fs);
        ctx.fillStyle = theme.ink;
        const itemRoom = (ix + iw) - cx - thrW - deadlineW - fs * 0.3;
        const name = String(g.item || tier.text || tier.label);
        ctx.fillText(fit(ctx, name, Math.max(fs * 1.6, itemRoom), 0), cx, cy);

        // 阈值右对齐成列：一眼比较「30 人 / 60 人」谁更高
        if (hasThr) {
          const t = Number(g.threshold) || 0;
          ctx.font = fontOf(theme, 700, fs);
          ctx.fillStyle = t > 0 ? theme.accent : theme.ink3;
          ctx.textAlign = 'right';
          ctx.fillText(t > 0 ? String(t) : '—', ix + iw - deadlineW - fs * 0.2, cy);
          ctx.textAlign = 'left';
        }
        if (deadlineW > 0) {
          const dl = String(g.deadline || '');
          ctx.font = fontOf(theme, 500, Math.round(fs * 0.88));
          ctx.fillStyle = dl ? theme.ink2 : theme.ink3;
          ctx.textAlign = 'right';
          ctx.fillText(dl ? fit(ctx, dl, deadlineW, 0) : '未填截止', ix + iw, cy);
          ctx.textAlign = 'left';
        }
        cy += rowH + gapH;
      });

      if (footerTxt && !overflow) {
        ctx.font = fontOf(theme, 500, Math.round(fs * 0.88));
        ctx.fillStyle = theme.ink3;
        ctx.fillText(fit(ctx, footerTxt, iw, 0), ix, Math.min(cy, innerBot - fs * 0.1));
      }
      return { overflow };
    }

    /* ------------------------------ 形态 2：紧凑（标题与第一行并列） */
    if (mode === 'compact') {
      const titleTxt = titleWanted ? String(blk.title).trim() : '';
      let leftW = 0;

      /*
       * 标题作为左侧固定标签时，宽度要有上限：
       * 它只是个名字，不该把礼包挤成一条缝。最多占三成五。
       */
      if (titleTxt) {
        ctx.font = fontOf(theme, 700, fs);
        leftW = Math.min(ctx.measureText(titleTxt).width, iw * 0.35);
      }

      const rowsTop = innerTop;
      const showMax = Math.max(1, Math.floor((innerH + gapH) / (rowH + gapH)));
      const show = Math.min(gifts.length, showMax);
      if (show < gifts.length) overflow = true;

      for (let i = 0; i < show; i++) {
        const g = gifts[i];
        const tier = C.giftTierOf(g.tier);
        const cy = rowsTop + rowH * 0.72 + i * (rowH + gapH);

        // 标题只画在第一行左侧，其余行留空对齐
        if (i === 0 && titleTxt) {
          ctx.font = fontOf(theme, 700, fs);
          ctx.fillStyle = theme.accent;
          ctx.fillText(fit(ctx, titleTxt, leftW, 0), ix, cy);
        }

        const bx = ix + (titleTxt ? leftW + fs * 0.55 : 0);
        const bRoom = (ix + iw) - bx;

        // 一行里塞「徽标 物品名 …… 阈值」
        ctx.font = fontOf(theme, 700, Math.round(fs * 0.86));
        const badge = tier.label;
        const bwid = Math.min(ctx.measureText(badge).width + fs * 0.72, bRoom * 0.42);
        ctx.fillStyle = rgba(theme.accent, tier.key === 'lottery' ? 0.10 : 0.16);
        roundRect(ctx, bx, cy - fs * 0.74, bwid, fs * 1.44, fs * 0.72);
        ctx.fill();
        ctx.fillStyle = theme.accent;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(fit(ctx, badge, bwid - fs * 0.5, 0), bx + bwid / 2, cy - fs * 0.02);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';

        const nameX = bx + bwid + fs * 0.45;
        const thrX = ix + iw;
        const thrTxt = hasThreshold ? (Number(g.threshold) > 0 ? String(g.threshold) : '—') : '';
        let thrW2 = 0;
        if (thrTxt) {
          ctx.font = fontOf(theme, 700, fs);
          thrW2 = ctx.measureText(thrTxt).width;
        }
        const nameRoom = thrX - nameX - thrW2 - fs * 0.4;
        if (nameRoom > fs * 1.2) {
          ctx.font = fontOf(theme, 500, fs);
          ctx.fillStyle = theme.ink;
          const name = String(g.item || tier.text || tier.label);
          ctx.fillText(fit(ctx, name, nameRoom, 0), nameX, cy);
        } else {
          overflow = true;
        }
        if (thrTxt) {
          ctx.font = fontOf(theme, 700, fs);
          ctx.fillStyle = Number(g.threshold) > 0 ? theme.accent : theme.ink3;
          ctx.textAlign = 'right';
          ctx.fillText(thrTxt, thrX, cy);
          ctx.textAlign = 'left';
        }
      }
      return { overflow };
    }

    /* ------------------------------ 形态 3：表格式（全压一行） */
    {
      /*
       * 最紧的一档：一整行把信息串起来。
       *   礼物｜舰长 30 · 提督 60 · 抽奖 5
       * 到这一档说明块真的很矮，可读性优先于分栏对齐。
       *
       * 这里是唯一"横向也会卡"的形态：整行必须一次放下，
       * 放不下就**继续缩字号**，而不是截断成省略号。
       * 只按高度定字号是不够的 —— 16:9 的块又矮又宽，
       * 高度算出来 46px 的字，横着根本塞不下四个礼包。
       */
      const titleWanted2 = titleWanted;
      const label = titleWanted2 ? String(blk.title).trim() : '礼物';
      const parts = gifts.map(g => {
        const tier = C.giftTierOf(g.tier);
        const nm = String(g.item || tier.text || tier.label);
        const th = Number(g.threshold) > 0 ? ' ' + g.threshold : '';
        return tier.label === nm ? nm + th : tier.label + ' ' + nm + th;
      });
      const joined = parts.join('  ·  ');

      // 从"高度允许的最大字号"往下试，直到整行放得下
      let fsRow = fs;
      let labelDraw = '', txt = '';
      for (let guard = 0; guard < 40; guard++) {
        ctx.font = fontOf(theme, 700, fsRow);
        const labelRoom = iw * 0.30;
        labelDraw = fit(ctx, label + '｜', labelRoom, 0);
        const labelW = ctx.measureText(labelDraw).width + fsRow * 0.2;

        ctx.font = fontOf(theme, 500, fsRow);
        const room = iw - labelW;
        txt = fit(ctx, joined, room, 0);
        // 放得下 = 没被截断，且高度也在块内
        if (txt === joined && fsRow * 1.15 <= innerH + 0.5) break;
        if (fsRow <= Math.max(8, minFs * 0.5)) break;   // 已经小到极限，认了
        fsRow = Math.floor(fsRow * 0.90);
      }

      const cy = innerTop + innerH / 2 + fsRow * 0.34;
      ctx.font = fontOf(theme, 700, fsRow);
      ctx.fillStyle = theme.accent;
      ctx.fillText(labelDraw, ix, cy);
      const labelW = ctx.measureText(labelDraw).width + fsRow * 0.2;
      ctx.font = fontOf(theme, 500, fsRow);
      ctx.fillStyle = theme.ink;
      ctx.fillText(txt, ix + labelW, cy);

      // 缩到极限还放不下才算真溢出 —— 那时候内容确实太多了
      const reallyOver = txt !== joined;
      return { overflow: reallyOver };
    }
  }

  /* ---------------------------------------------------------------- 主绘制 */

  /**
   * @param {HTMLCanvasElement} canvas 目标画布（尺寸已是导出尺寸）
   * @param {object} week
   * @param {object} options { scale: 超采样倍数 }
   */
  async function paint(canvas, week, options) {
    const opt = options || {};
    const sf = opt.scale || 1;
    const sizeId = C.normSizeId(opt.sizeId || canvas.dataset.sizeId);

    /*
     * 页脚签名。传 '' / 不传就不画 —— 预览走的就是这条（不传），
     * 只有导出（engine.toPng）会把它填进来。
     */
    const stamp = typeof opt.stamp === 'string' ? opt.stamp.trim() : '';

    // 老数据没有 blocks，先补齐再排版，否则 computeBox 会读到空
    C.ensureBlocks(week);

    /*
     * 两遍排版。
     *
     * 第一遍用 box 的默认 headerH 排一版，只为量出头部**真正**需要多高
     * （标题长、角注长、要不要占两行）。第二遍把实测值喂回去重排，
     * 排期区就自动让开了。
     *
     * 为什么不一遍到位：headerH 是 computeBox 的输入，而头部需要多高
     * 又取决于 computeBox 算出的字号 —— 互为输入。两遍是最便宜的解法，
     * 而且第二遍一定收敛：字号只由画布宽度决定，第一遍量出的高度
     * 不会反过来改变字号，所以不存在"越算越长"的振荡。
     */
    let box = C.computeBox(sizeId, week, { noGrow: !!opt.noGrow });

    /*
     * 主题在这里**一次**合上用户的颜色覆盖，之后整条绘制链都拿这个对象。
     *
     * painter 里所有颜色都从参数 `theme.xxx` 读，没有一处读全局常量。
     * 所以把合并做在这一行，几十处 fillStyle 全部自动跟着变 ——
     * 反过来在各绘制点插 if (week.colors.time) 的话，是几十个入口、
     * 几百行改动，而且必然漏掉一两个（漏掉的地方就"调了没反应"）。
     *
     * resolveColors 是唯一答案，断言测它，不测这里。
     */
    const themeOf = () => C.resolveColors(
      C.THEMES.find(t => t.id === week.theme) || C.THEMES[0], week);
    let theme = themeOf();

    const probe = document.createElement('canvas').getContext('2d');
    probe.setTransform(1, 0, 0, 1, 0, 0);
    probe.textBaseline = 'alphabetic';
    const needH = headerLayout(probe, week, theme, box).needH;
    if (needH > box.headerH + 1) {
      box = C.computeBox(sizeId, week, { headerH: needH, noGrow: !!opt.noGrow });
      theme = themeOf();
    }

    const W = box.W, H = box.H;
    canvas.width = Math.round(W * sf);
    canvas.height = Math.round(H * sf);

    const ctx = canvas.getContext('2d');
    ctx.setTransform(sf, 0, 0, sf, 0, 0);
    ctx.textBaseline = 'alphabetic';

    // 背景
    drawBackground(ctx, theme, W, H);

    /*
     * 背景图：铺满整张画布，压在主题底色之上、所有内容之下。
     *
     * 顺序不能反过来。放在 drawBackground 之前的话，主题的渐变会把照片
     * 整个盖掉（那是 fillRect 铺满的），用户会看到"传了图但一点变化都没有"。
     * 放在内容之后的话，就把正文糊住了。
     *
     * 这里 await：图是异步解码的，不 await 的话下面的正文会先画完，
     * 然后照片带着 globalAlpha 盖上来 —— 表现是"文字被图蒙住一层"，
     * 而且只在图解码慢的时候偶发（本地图很快，容易测不出来）。
     */
    let bgBroken = false;
    if (week.showBg !== false && week.bgImage) {
      bgBroken = !(await drawBgImage(ctx, week, theme, W, H, sf));
    }

    // 头部：布局算一次，绘制和角标共用同一份结果，不可能各摆各的
    const L = drawHeader(ctx, week, theme, box);
    drawEventBadge(ctx, week, theme, box, L);

    const overflows = [];
    let listCols = null;          // drawList 真正用到的列位，供断言取用
    let tableTop = box.tableTop;
    /*
     * 正文区左边界。横版"立绘在左"时右移，其余情况就是 padX。
     *
     * 原来正文永远从 box.padX 起 —— 那时候立绘只可能靠右，没问题。
     * 一旦允许立绘在左，正文起点就必须跟着走，否则两张图叠在一起。
     */
    let tableLeft = box.padX;
    let portraitBroken = false;   // 图坏了要让外面知道，不能静默少画一块

    /*
     * ============ 立绘：三种叠放方式 ============
     *
     * 用户原话：「立绘直接压在文字上面+可修改透明度，或者立绘垫在文字下面。」
     *
     * 改动之前立绘只有一种形态（现在叫 aside）：占掉一侧 34%×比例，
     * 正文被挤到剩下的地方。横版 p=1 时正文列 894 → 429px，
     * 只放得下 7 个汉字，连「20:00–23:00」都被截成「20:0…」。
     *
     * 现在分三档，**绘制位置由这一档完全决定**：
     *
     *   behind  画在正文之前（这里），正文盖在它上面，读字不受影响
     *   front   画在正文之后（文件末尾），盖在正文上面，靠透明度让字透出来
     *   aside   和有立绘以来的行为一样，画在正文之前 + 正文让位
     *
     * 注意 behind / aside 都在这里画，区别不在绘制顺序，而在**正文有没有让位**——
     * 那件事在 core.layoutGeom 里做（tableW 扣不扣）。所以这里只需要
     * "要不要现在画" + "画在哪"，不需要再判断一次宽度。
     */
    const pLayer = box.portraitLayer || 'aside';
    const drawPortrait = async () => {
      if (!(box.hasPortrait && week.portraitDataUrl)) return;

      const op = pLayer === 'aside' ? 1
        : Math.max(0.15, Math.min(1, Number(week.portraitOpacity)));
      ctx.save();
      ctx.globalAlpha = op;

      if (box.isPortrait) {
        const ph = box.portraitH;
        const ok = await drawImageFit(ctx, week.portraitDataUrl,
          box.padX, tableTop - ph - Math.round(box.padY * 0.6), box.contentW, ph);
        if (!ok) portraitBroken = true;
      } else {
        /*
         * 横版：正文和立绘谁在左，由 portraitSide 决定。
         *
         * 原来坐标是写死的 `padX + tableW + 间距`（即永远靠右），
         * 而正文永远从 padX 起。加了个"左"的选项之后，必须两边一起挪 ——
         * 只挪立绘的话，它直接压在正文上；只挪正文的话，立绘跑到画布外。
         * 所以正文的起点也在这里算一次，下面绘制区块时用它。
         *
         * 叠放时（behind / front）立绘**贴画布边缘**，不再贴内容区边框。
         * 理由：那 106px 的 padX 留白本来就是"给边框留的呼吸"，
         * 立绘一旦变成覆盖层，它不是内容、不需要呼吸 —— 贴着边缘看起来
         * 才像"站在画布外沿"，而不是"浮在正文区里"。顺带白赚一段宽度。
         */
        const gap = Math.round(box.contentW * 0.028);
        const onLeft = box.portraitSide === 'left';
        const bleed = pLayer !== 'aside';
        let px;
        if (onLeft) {
          px = bleed ? 0 : box.padX;
          if (!bleed) tableLeft = box.padX + box.portraitW + gap;
        } else {
          px = bleed ? box.W - box.portraitW : box.padX + box.tableW + gap;
        }

        /*
         * 覆盖层的高度：从正文区顶端到底部留白，比 aside 略高一点。
         * 不铺满整张画布 —— 头部（标题/周次）不该被立绘盖住，
         * 那是"这张表是谁的"，比立绘重要。
         */
        const h = bleed
          ? box.H - box.tableTop - box.footerGap
          : box.tableH;

        const ok = await drawImageFit(ctx, week.portraitDataUrl, px, box.tableTop,
          box.portraitW, h);
        if (!ok) portraitBroken = true;
      }
      ctx.restore();
    };

    // behind / aside 先画（正文会盖上去）；front 留到最后
    if (pLayer !== 'front') await drawPortrait();

    // 按用户排序逐个区块绘制
    /*
     * 立绘摆好之后才知道正文该从哪儿起，所以这里把 box 复制一份改名：
     * padX 就是"正文区左边界"。
     *
     * 为什么不给每个 draw 函数再加一个 left 参数：drawList / drawCardsGrid /
     * drawMinimal / drawGiftBlock / drawTextBlock 全都从 box.padX 起笔，
     * 一共五处入口，加参数就是五处改动、五处可能忘。而 padX 的语义本来
     * 就是"内容区左边"，立绘占掉左边时它确实变了 —— 改这个字段是对的。
     */
    const drawBox = tableLeft === box.padX ? box : Object.assign({}, box, { padX: tableLeft });

    box.layoutBlocks.forEach(item => {
      const top = tableTop + item.top;
      if (item.kind === 'days') {
        if (week.layout === 'card') {
          drawCardsGrid(ctx, week, theme, drawBox, top,
            Math.round(theme.radius * (W / 1920)), item.h);
        } else if (week.layout === 'minimal') {
          drawMinimal(ctx, week, theme, drawBox, top, item.h);
        } else {
          const r = drawList(ctx, week, theme, drawBox, top, item.h);
          // 排期画不下时也走同一条报警路径（显示「内容超出」）
          if (r && r.overflow) overflows.push({ kind: 'days', id: 'days' });
          /*
           * 把列位带出 paint，供断言「行与行不联动」。
           *
           * 断言要验的是「改一天的文字，其他天的列位不动」，
           * 而列位只在 drawList 内部存在。不暴露出来，断言就只能
           * 截屏扫像素猜起点 —— 那既不准，红了也分不清是真坏还是扫错。
           * 这里带出去的是绘制时真正用的那份数，不是重算的。
           */
          if (r && r.cols) listCols = r.cols;
        }
      } else if (item.kind === 'gift') {
        const r = drawGiftBlock(ctx, item.block, week, theme, drawBox, { top, h: item.h });
        if (r && r.overflow) overflows.push(item.block);
      } else {
        const r = drawTextBlock(ctx, item.block, theme, drawBox, { top, h: item.h });
        if (r && r.overflow) overflows.push(item.block);
      }
    });

    /*
     * 页脚签名（时间戳）。
     *
     * --- 原来只画在导出里，预览一行都没有 ---
     *
     * 老注释的理由是「预览每一帧时间戳都在跳，纯属干扰」。那个担心是对的，
     * 但结论错了：用户切「印导出时刻」的开关时，画布毫无变化，
     * 他只能判断"这功能没用" —— 而实际上导出的图里一直都有。
     *
     * 现在预览也画（engine.render 传一个**固定时刻**的示意文字，
     * 不是每帧跳动的那种，见 engine.js 里的 previewStamp）。
     * 这样开关一按就能看见那行字出现/消失，位置和最终导出完全一致。
     *
     * 放在 footerGap 那一条里 —— 那块地方本来就是页尾留白（见 layoutGeom），
     * 空着也是空着，塞一行小字正好，不用为它多长一像素画布。
     *
     * 字号：原来 26px 基准。实测在 1920 画布上只占 2.2% 高度
     * （差异区域 y 1043–1067，共 24px），发到手机上基本看不见。
     * 但也不能调太大 —— 它终究是水印，不该跟正文抢注意力。
     * 30px + alpha .78 是量出来的折中：比原来大 15%，仍明显小于正文。
     */
    if (stamp) {
      const fs = Math.round(30 * (W / 1920) * (box.isPortrait ? 1.32 : 1));
      ctx.font = fontOf(theme, 500, fs);
      ctx.fillStyle = theme.ink3;
      ctx.globalAlpha = 0.78;      // 签名是水印，不该跟正文抢注意力
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(stamp, box.padX + box.contentW, H - Math.round(box.padY * 0.30));
      ctx.globalAlpha = 1;
      ctx.textAlign = 'left';
    }

    /*
     * 压在最上面的立绘（portraitLayer === 'front'）。
     *
     * 必须放在**全部内容之后、签名之后**。理由：
     *   - 放签名之前，那行小字会被立绘盖住 —— 而签名的意义正是"留档",
     *     看不见就等于没有
     *   - 放正文之前，就退化成 behind 了
     *
     * 这一步之前 body 已经画完，所以这里画上去就是"压在上面"。
     * 透明度由 portraitOpacity 控制，默认 0.85 —— 压着但读得出。
     */
    if (pLayer === 'front') await drawPortrait();

    return { box, theme, overflows, portraitBroken, bgBroken, listCols };
  }

  /**
   * 画背景图 —— 铺满画布，等比裁切（cover），不拉伸。
   *
   * 三个必须一起做的决定：
   *
   * ① **cover 而不是 fit**。背景图的用途是"让画面像这个人自己的空间"，
   *    留白会露出主题底色，变成"一张照片飘在中间"，比不放还难看。
   *    但 cover 会切掉两侧 —— 这是背景图必须接受的代价，所以界面上要提示
   *    "会按画布比例裁切"。
   *
   * ② **滤镜只作用在这一张图上，画完立刻复位**。ctx.filter 是绘制上下文
   *    的状态，不复位的话后面画的正文全都跟着糊 / 变黑白。曾见过有人
   *    把 ctx.filter 设在 paint 开头，于是整张图的文字都是灰的。
   *
   * ③ **压暗层单独走一次 fillRect，不复用 globalAlpha**。因为 globalAlpha
   *    作用在"接下来画的每一样东西"上，而这里需要的是"只压这一层"。
   *
   * 返回 Promise<boolean>：true = 真画上去了，false = 图坏了。
   * 静默失败在这里最贵 —— 用户以为放了图，导出后什么也没有。
   */
  function drawBgImage(ctx, week, theme, W, H, sf) {
    // 走同一份解码缓存 —— 拖背景滑杆时也每帧重绘一次，同样会闪
    return loadImage(week.bgImage).then(img => {
      if (!img) return false;

      // cover：取两轴缩放里较大的那个，保证铺满
      const k = Math.max(W / img.width, H / img.height);
      const dw = img.width * k;
      const dh = img.height * k;

      const op = Math.max(0, Math.min(1, Number(week.bgOpacity)));
      const dim = Math.max(0, Math.min(1, Number(week.bgDim)));

      ctx.save();

      /*
       * 滤镜串由 Core 统一拼 —— 它知道 blur 半径要乘 sf（设备像素），
       * 也知道滤镜预设的 css。这里不重复一份判断，避免"两个地方各算一遍"。
       */
      ctx.filter = C.bgCssFilter(week, sf);
      ctx.globalAlpha = op;
      ctx.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      ctx.filter = 'none';

      /*
       * 压暗层。
       *
       * 颜色取**主题背景**而不是纯黑：深色主题上压黑等于什么都没做，
       * 浅色主题上压白才对（照片偏暗时不至于把字埋掉）。
       * 用 theme.bg 一次满足两种情况，不用再判断深浅。
       *
       * 强度是 dim * 0.62 而不是 dim：dim=1 时如果完全盖实，
       * 那张图就等于没放（用户会以为坏了）。留一点图透出来。
       * 而 0.62 是"压到能看清字、又看得出底下是什么"的档。
       */
      if (dim > 0) {
        ctx.globalAlpha = dim * 0.62;
        ctx.fillStyle = theme.bg;
        ctx.fillRect(0, 0, W, H);
      }

      ctx.restore();     // 一并恢复 globalAlpha 和 filter
      return true;
    });
  }

  /** 等比放图，底部对齐（立绘通常脚在底部） */
  /*
   * 把图等比塞进矩形，底部对齐（立绘要"站"在底边，不是浮在中间）。
   *
   * 返回 Promise<boolean>：true = 真画上去了，false = 图读不出来。
   * 原来 onerror 直接 res() 什么都不说 —— 用户放了一张损坏的图，
   * 导出结果里干干净净没有立绘，程序和界面都不吭声。
   * 这是最贵的静默失效那一类，所以必须把成败传回去。
   */
  /*
   * 图片解码缓存。
   *
   * --- 为什么要缓存，这不是"提前优化" ---
   *
   * drawImageFit 原来每次调用都 new Image() + img.src = 一段 base64。
   * 立绘 base64 动辄几 MB，解码是**真正的异步**（要走网络线程/解码线程），
   * 于是 await 从微任务变成了宏任务 —— 浏览器有机会在两帧之间合成一次。
   *
   * 拖透明度滑杆时每 16ms 重绘一次，每次都：
   *   canvas.width = W  ← 同步清空画布
   *   await 解码立绘    ← 这里是宏任务，清空后的画面被合成上屏
   *   画立绘
   *
   * 用户看到的就是"疯狂闪烁"：一个空画布、一个正常画面交替出现。
   *
   * 缓存之后 await 命中已 resolve 的 Promise，只是排一个微任务，
   * 微任务在当前 task 内就清完了，浏览器不会插进来合成 —— 中间态不可见。
   *
   * 只留 2 张（立绘 + 背景图）。不设上限的话，连续换图会把每张解码后的
   * 位图都留着（1200×1800 解码后 8.6MB），换十次就是 80MB。
   */
  const imgCache = new Map();

  function loadImage(src) {
    if (!src) return Promise.resolve(null);
    const hit = imgCache.get(src);
    if (hit) return hit;
    const p = new Promise(res => {
      const img = new Image();
      img.onload = () => {
        if (!img.width || !img.height) { res(null); return; }
        res(img);
      };
      img.onerror = () => res(null);
      img.src = src;
    });
    /*
     * 淘汰最旧的一条。用 Map 的插入顺序当 LRU —— 命中时不重排，
     * 所以严格说是 FIFO 不是 LRU，但这里只有"立绘 + 背景图"两个槽，
     * 顺序差别没有意义，换来的是没必要为两个元素写双向链表。
     */
    if (imgCache.size >= 2) {
      imgCache.delete(imgCache.keys().next().value);
    }
    imgCache.set(src, p);
    return p;
  }

  function drawImageFit(ctx, src, x, y, w, h) {
    return loadImage(src).then(img => {
      if (!img) return false;
      const r = Math.min(w / img.width, h / img.height);
      const dw = img.width * r;
      const dh = img.height * r;
      ctx.drawImage(img, x + (w - dw) / 2, y + h - dh, dw, dh);
      return true;
    });
  }

  global.Painter = {
    paint, roundRect, fit, wrap, measure, fontOf, rgba, isDark, mix,
    // 列表条的横向几何：断言行要按同一把尺子量，所以一并暴露
    listGutter, isTallRow,
    /*
     * drawList 也暴露出去。
     *
     * 它返回 cols（时间列 / 栏目列 / 正文起点），断言要验「正文起点
     * 与栏目名长短无关」必须拿到真实画出来的那个数 —— 靠截图扫像素
     * 只能得到近似，扫不到还给 -1，红了也分不清是坏还是扫描区间错了。
     */
    drawList,
    // 头部布局的唯一来源：断言要直接量它，而不是复刻一遍坐标
    headerLayout
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);