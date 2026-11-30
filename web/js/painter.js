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
    const g = ctx.createLinearGradient(0, 0, W * 0.7, H);
    g.addColorStop(0, theme.bg);
    g.addColorStop(1, theme.bg2);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    const dark = isDark(theme.bg);

    if (theme.pattern === 'dots') {
      const step = Math.round(W / 26);
      ctx.fillStyle = rgba(theme.accent, 0.13);
      for (let y = step / 2; y < H; y += step) {
        for (let x = step / 2; x < W; x += step) {
          ctx.beginPath();
          ctx.arc(x, y, Math.max(1, step * 0.085), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else if (theme.pattern === 'grid') {
      const step = Math.round(W / 30);
      ctx.strokeStyle = rgba(theme.ink, 0.05);
      ctx.lineWidth = Math.max(1, W / 1280);
      ctx.beginPath();
      for (let x = 0; x <= W; x += step) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
      for (let y = 0; y <= H; y += step) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
      ctx.stroke();
    } else if (theme.pattern === 'scan') {
      ctx.fillStyle = 'rgba(255,255,255,0.022)';
      for (let y = 0; y < H; y += 6) ctx.fillRect(0, y, W, 2.6);
    } else if (theme.pattern === 'paper') {
      ctx.fillStyle = rgba(theme.ink, 0.05);
      const seedR = 12345;
      let seed = seedR;
      const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      for (let i = 0; i < 900; i++) {
        const x = rnd() * W, y = rnd() * H;
        ctx.beginPath();
        ctx.arc(x, y, rnd() * 1.2 + 0.3, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (theme.pattern === 'burst') {
      const cx = W * 0.84, cy = H * 0.10;
      const R = Math.min(W * 0.34, H * 0.34);
      ctx.fillStyle = rgba(theme.accent2, 0.11);
      for (let i = 0; i < 18; i++) {
        const a1 = (i / 18) * Math.PI * 2;
        const a2 = a1 + Math.PI / 18;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + Math.cos(a1) * R, cy + Math.sin(a1) * R);
        ctx.lineTo(cx + Math.cos(a2) * R, cy + Math.sin(a2) * R);
        ctx.closePath();
        ctx.fill();
      }
    }

    // 角落装饰
    if (theme.deco) {
      const r = W * 0.009;
      ctx.fillStyle = rgba(theme.accent, 0.28);
      ctx.beginPath(); ctx.arc(W * 0.958, H * 0.055, r, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = rgba(theme.accent, 0.17);
      ctx.beginPath(); ctx.arc(W * 0.988, H * 0.108, r * 0.52, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = rgba(theme.accent, 0.15);
      ctx.beginPath(); ctx.arc(W * 0.042, H * 0.958, r * 0.66, 0, Math.PI * 2); ctx.fill();
    }
  }

  /* ---------------------------------------------------------------- 头部 */

  function drawHeader(ctx, week, theme, box, y) {
    const x = box.padX;
    const headH = box.headerH;

    // 标题
    const fsTitle = box.font.title;
    ctx.font = fontOf(theme, 800, fsTitle);
    ctx.fillStyle = theme.ink;
    ctx.textBaseline = 'alphabetic';
    const title = week.title || '本周周表';
    ctx.fillText(title, x, y + fsTitle * 0.82);
    const titleW = ctx.measureText(title).width;

    // 周次
    const wn = C.weekNumber(week);
    if (wn) {
      const fsWn = fsTitle * 0.44;
      ctx.font = fontOf(theme, 700, fsWn);
      ctx.fillStyle = theme.accent;
      ctx.fillText(wn, x + titleW + fsTitle * 0.42, y + fsTitle * 0.82);
    }

    // 副行：日期范围 + 署名
    const subParts = [];
    const range = C.dateRangeText(week);
    if (range) subParts.push(range);
    if (week.handle) subParts.push(week.handle);
    if (subParts.length) {
      const fsSub = box.font.body * 0.74;
      ctx.font = fontOf(theme, 500, fsSub);
      ctx.fillStyle = theme.ink2;
      ctx.fillText(subParts.join('　·　'), x, y + fsTitle * 0.82 + fsSub * 1.55);
    }

    // 右侧角注
    const noteText = week.timezoneNote || week.subtitle || '';
    if (noteText) {
      const fsNote = box.font.body * 0.72;
      ctx.font = fontOf(theme, 500, fsNote);
      ctx.fillStyle = theme.ink3;
      ctx.textAlign = 'right';
      const lines = wrap(ctx, noteText, box.contentW * 0.44, 2, 0);
      const baseY = y + fsTitle * 0.82;
      lines.forEach((ln, i) => {
        ctx.fillText(ln, box.padX + box.contentW, baseY + (i - lines.length + 1) * fsNote * 1.45);
      });
      ctx.textAlign = 'left';
    }
  }

  /* ---------------------------------------------------------------- 列表条 */

  /**
   * 行内字号缩放。
   * box.font 已按画布宽度算过一遍，这里只做「行高相对 101 基准」的轻微补偿，
   * 上限 1.28 防止竖版把字撑爆。
   */
  function rowScale(rowH) {
    return Math.max(0.86, Math.min(1.12, rowH / 101));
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

  function drawList(ctx, week, theme, box, top, blockH) {
    const accentTarget = week.accentTarget || 'time';
    const rowH = box.rowH;
    const gap = box.rowGap;
    const w = box.tableW;
    const x = box.padX;
    const radius = Math.round(theme.radius * (box.W / 1920));

    // 竖版走两行式布局，横版走单行紧凑式
    const tall = isTallRow(box);

    week.days.forEach((d, i) => {
      const y = top + i * (rowH + gap);
      const t = C.typeOf(d.type);
      const off = d.off;

      // 卡片底
      if (!off) {
        ctx.fillStyle = theme.chip;
        roundRect(ctx, x, y, w, rowH, radius);
        ctx.fill();
      } else {
        ctx.strokeStyle = theme.line;
        ctx.lineWidth = Math.max(1.5, rowH * 0.055);
        roundRect(ctx, x, y, w, rowH, radius);
        ctx.stroke();
      }

      // 重点条
      if (d.highlight && !off) {
        ctx.fillStyle = theme.accent;
        roundRect(ctx, x, y, Math.max(6, rowH * 0.11), rowH, radius);
        ctx.fill();
      }

      /* ------------------------------------------------ 几何：单行式 / 两行式 */
      // 徽章边长：单行式跟行高走；两行式必须受行宽约束，否则会顶满整行
      const bw = tall
        ? Math.min(rowH * 0.42, w * 0.085)
        : rowH * 0.62;
      const bh = bw;
      const padL = tall ? Math.min(rowH * 0.20, w * 0.032) : rowH * 0.28;
      const bx = x + padL;
      const by = tall ? y + padL : y + (rowH - bh) / 2;

      // 星期徽章
      ctx.fillStyle = off ? theme.line : theme.accent;
      roundRect(ctx, bx, by, bw, bh, radius * 0.8);
      ctx.fill();

      ctx.font = fontOf(theme, 800, box.font.day * rowScale(rowH) * (tall ? 0.92 : 1));
      ctx.fillStyle = off
        ? theme.ink3
        : (isDark(theme.accent) ? '#ffffff' : '#101014');
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(C.WEEKDAY[i], bx + bw / 2, by + bh / 2 + box.font.day * 0.035);
      ctx.textAlign = 'left';

      const fsTime = box.font.time * rowScale(rowH);

      if (tall) {
        /* ============================================ 两行式（竖版） */
        // 第一行：徽章 + 时间 + 右侧栏目标签
        ctx.font = fontOf(theme, 800, fsTime);
        ctx.fillStyle = off ? theme.ink3
          : (accentTarget === 'time' ? theme.accent : theme.ink);
        ctx.textBaseline = 'middle';
        const timeTxt = off ? '—' : (d.time || '--:--');
        const timeX = bx + bw + rowH * 0.13;
        ctx.fillText(timeTxt, timeX, by + bh / 2 + fsTime * 0.03);

        const fsTag = box.font.body * 0.60 * rowScale(rowH);
        let tagW = 0;
        if (!off) {
          ctx.font = fontOf(theme, 700, fsTag);
          const tagText = t.text;
          tagW = measure(ctx, tagText, 0) + fsTag * 1.30;
          const tagH = fsTag * 1.90;
          const tagX = x + w - padL - tagW;
          const tagY = by + bh / 2 - tagH / 2;

          ctx.fillStyle = isDark(theme.bg) ? 'rgba(255,255,255,.14)' : theme.accent2;
          roundRect(ctx, tagX, tagY, tagW, tagH, tagH / 2);
          ctx.fill();

          ctx.fillStyle = theme.ink;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(tagText, tagX + tagW / 2, tagY + tagH / 2 + fsTag * 0.04);
          ctx.textAlign = 'left';
        }

        // 第二行：标题（占满整行宽度），有备注就再压一行
        const fsBody = box.font.body * rowScale(rowH) * 1.02;
        const userNote = (d.note && d.note !== t.text) ? d.note : '';
        const hasNote = !!userNote;

        const line1H = bh;
        const titleX = bx;
        const titleW = x + w - padL - titleX;
        const remain = rowH - padL * 2 - line1H;
        const titleY = hasNote
          ? y + padL + line1H + remain * 0.42
          : y + padL + line1H + remain * 0.66;

        ctx.font = fontOf(theme, 700, fsBody);
        ctx.fillStyle = off ? theme.ink3
          : (accentTarget === 'title' ? theme.accent : theme.ink);
        ctx.textBaseline = 'alphabetic';
        const ttl = off ? '休息' : (d.title || '');
        ctx.fillText(fit(ctx, ttl, titleW, fsBody * -0.018), titleX, titleY);

        if (hasNote) {
          const fsN = box.font.body * 0.62 * rowScale(rowH);
          ctx.font = fontOf(theme, 500, fsN);
          ctx.fillStyle = theme.ink3;
          ctx.fillText(fit(ctx, userNote, titleW, 0), titleX, titleY + fsN * 1.7);
        }

        return; // 两行式到此结束
      }

      /* ============================================ 单行式（横版） */
      // 时间
      const timeX = bx + bw + rowH * 0.30;
      ctx.font = fontOf(theme, 800, fsTime);
      ctx.fillStyle = off ? theme.ink3
        : (accentTarget === 'time' ? theme.accent : theme.ink);
      ctx.textBaseline = 'middle';
      ctx.fillText(off ? '—' : (d.time || '--:--'), timeX, y + rowH / 2 + fsTime * 0.03);

      const timeW = ctx.measureText(off ? '—' : (d.time || '--:--')).width;

      // 内容
      const bodyX = timeX + Math.max(timeW, fsTime * 3.1) + rowH * 0.24;
      const bodyRight = x + w - rowH * 0.34;

      // 栏目标签
      // 休息行不画标签：徽章、时间、标题都已经在说同一件事，
      // 再叠一个「休息」胶囊只是重复噪音。
      const fsTag = box.font.body * 0.62 * rowScale(rowH);
      let tagW = 0;
      if (!off) {
        ctx.font = fontOf(theme, 700, fsTag);
        const tagText = t.text;
        tagW = measure(ctx, tagText, 0) + fsTag * 1.15;
        const tagH = fsTag * 1.85;
        const tagY = y + rowH / 2 - tagH / 2;

        ctx.fillStyle = isDark(theme.bg) ? 'rgba(255,255,255,.14)' : theme.accent2;
        roundRect(ctx, bodyX, tagY, tagW, tagH, tagH / 2);
        ctx.fill();

        ctx.fillStyle = theme.ink;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(tagText, bodyX + tagW / 2, tagY + tagH / 2 + fsTag * 0.04);
        ctx.textAlign = 'left';
      }

      // 标题
      const fsBody = box.font.body * rowScale(rowH);
      const titleX = bodyX + (tagW ? tagW + fsBody * 0.62 : 0);
      const titleW = bodyRight - titleX;
      // 休息行不写备注（除非用户自己填了），只用标题一个词交代
      const userNote = (d.note && d.note !== t.text) ? d.note : '';
      const hasNote = !!userNote;
      const titleY = hasNote
        ? y + rowH / 2 - fsBody * 0.30
        : y + rowH / 2 + fsBody * 0.34;

      ctx.font = fontOf(theme, 700, fsBody);
      ctx.fillStyle = off ? theme.ink3
        : (accentTarget === 'title' ? theme.accent : theme.ink);
      ctx.textBaseline = 'alphabetic';
      const ttl = off ? '休息' : (d.title || '');
      ctx.fillText(fit(ctx, ttl, titleW, fsBody * -0.018), titleX, titleY);

      // 备注
      if (hasNote) {
        const fsN = box.font.body * 0.66 * rowScale(rowH);
        ctx.font = fontOf(theme, 500, fsN);
        ctx.fillStyle = theme.ink3;
        ctx.fillText(fit(ctx, userNote, titleW, 0), titleX, titleY + fsN * 1.85);
      }
    });

    return 7 * rowH + 6 * gap;
  }

  /* ---------------------------------------------------------------- 宫格 */

  /** 宫格最终实现：左大格(2x2) + 右侧 2 列 × 3 行 = 6 小格，合计 7 */
  function drawCardsGrid(ctx, week, theme, box, top, radius, accentTarget, blockH) {
    const x = box.padX;
    const w = box.tableW;
    const h = blockH || box.tableH;
    const gap = box.rowGap;

    const bigW = (w - gap) * 0.46;
    const rightW = w - bigW - gap;
    const smallW = (rightW - gap) / 2;
    const smallH = (h - gap * 2) / 3;

    const cells = [];
    cells.push({ x, y: top, w: bigW, h, i: 0, big: true });
    for (let k = 0; k < 6; k++) {
      const col = k % 2, row = Math.floor(k / 2);
      cells.push({
        x: x + bigW + gap + col * (smallW + gap),
        y: top + row * (smallH + gap),
        w: smallW, h: smallH, i: k + 1
      });
    }

    cells.forEach(cell => {
      const d = week.days[cell.i];
      const t = C.typeOf(d.type);
      const off = d.off;

      if (!off) {
        ctx.fillStyle = theme.chip;
        roundRect(ctx, cell.x, cell.y, cell.w, cell.h, radius);
        ctx.fill();
        if (d.highlight) {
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

      const pad = cell.big ? cell.h * 0.075 : Math.min(cell.w, cell.h) * 0.11;
      const ix = cell.x + pad;
      const iw = cell.w - pad * 2;

      // 星期
      const fsDow = cell.big ? box.font.body * 0.78 : box.font.body * 0.55;
      ctx.font = fontOf(theme, 800, fsDow);
      ctx.fillStyle = cell.big ? theme.accent : theme.ink3;
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(C.WEEKDAY_FULL[cell.i], ix, cell.y + pad + fsDow * 0.86);

      // 时间（右上）
      const fsT = cell.big ? box.font.time * 1.02 : box.font.body * 0.62;
      ctx.font = fontOf(theme, 800, fsT);
      ctx.fillStyle = off ? theme.ink3
        : (accentTarget === 'time' ? theme.accent : theme.ink);
      ctx.textAlign = 'right';
      ctx.fillText(off ? '休息' : (d.time || '--:--'), ix + iw, cell.y + pad + fsDow * 0.86);
      ctx.textAlign = 'left';

      // 标签
      const fsTag = cell.big ? box.font.body * 0.56 : box.font.body * 0.48;
      ctx.font = fontOf(theme, 700, fsTag);
      const tagW = measure(ctx, t.text, 0) + fsTag * 1.1;
      const tagH = fsTag * 1.8;
      const tagY = cell.y + pad + fsDow * 1.4;
      ctx.fillStyle = off ? 'transparent' : (isDark(theme.bg) ? 'rgba(255,255,255,.14)' : theme.accent2);
      if (!off) {
        roundRect(ctx, ix, tagY, tagW, tagH, tagH / 2);
        ctx.fill();
      } else {
        ctx.strokeStyle = theme.line; ctx.lineWidth = 1.4;
        roundRect(ctx, ix, tagY, tagW, tagH, tagH / 2);
        ctx.stroke();
      }
      ctx.fillStyle = off ? theme.ink3 : theme.ink;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(t.text, ix + tagW / 2, tagY + tagH / 2 + fsTag * 0.04);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';

      // 标题
      const fsB = cell.big ? box.font.body * 1.02 : box.font.body * 0.70;
      ctx.font = fontOf(theme, 700, fsB);
      ctx.fillStyle = off ? theme.ink3 : theme.ink;
      const titleY = tagY + tagH + fsB * 1.25;
      const maxLines = cell.big ? 4 : 2;
      const lines = wrap(ctx, d.title || (off ? '—' : ''), iw, maxLines, 0);
      lines.forEach((ln, li) => {
        ctx.fillText(ln, ix, titleY + li * fsB * 1.32);
      });

      // 备注
      if (d.note && d.note !== t.text) {
        const fsN = cell.big ? box.font.body * 0.62 : box.font.body * 0.5;
        ctx.font = fontOf(theme, 500, fsN);
        ctx.fillStyle = theme.ink3;
        const ny = titleY + lines.length * fsB * 1.32 + fsN * 0.5;
        if (ny < cell.y + cell.h - pad * 0.4) {
          ctx.fillText(fit(ctx, d.note, iw, 0), ix, ny);
        }
      }
    });
  }

  /* ---------------------------------------------------------------- 极简 */

  function drawMinimal(ctx, week, theme, box, top, blockH) {
    const x = box.padX;
    const w = box.tableW;
    const rowH = box.rowH;
    const gap = box.rowGap;

    week.days.forEach((d, i) => {
      const y = top + i * (rowH + gap);
      const t = C.typeOf(d.type);
      const off = d.off;
      const cy = y + rowH / 2;

      // 分隔线
      if (i < 6) {
        ctx.strokeStyle = theme.line;
        ctx.lineWidth = Math.max(1.5, rowH * 0.05);
        ctx.beginPath();
        ctx.moveTo(x, y + rowH + gap / 2);
        ctx.lineTo(x + w, y + rowH + gap / 2);
        ctx.stroke();
      }

      // 星期
      const fsDow = box.font.day * rowScale(rowH);
      ctx.font = fontOf(theme, 800, fsDow);
      ctx.fillStyle = theme.ink3;
      ctx.textBaseline = 'middle';
      ctx.fillText(C.WEEKDAY[i], x, cy);

      // 时间
      const fsT = box.font.time * rowScale(rowH);
      const timeX = x + fsDow * 1.9;
      ctx.font = fontOf(theme, 800, fsT);
      ctx.fillStyle = off ? theme.ink3 : theme.ink;
      ctx.fillText(off ? '—' : (d.time || '--:--'), timeX, cy);
      const timeW = ctx.measureText(off ? '—' : (d.time || '--:--')).width;

      // 中间细线
      const barX = timeX + Math.max(timeW, fsT * 3.05) + rowH * 0.4;
      const fsB = box.font.body * rowScale(rowH);
      // 文本右对齐
      ctx.font = fontOf(theme, off ? 500 : 700, fsB);
      const txt = off ? '休息' : (d.title || t.text);
      const shown = fit(ctx, txt, w * 0.46, 0);
      const txtW = ctx.measureText(shown).width;
      const txtX = x + w - txtW;
      const barW = txtX - barX - rowH * 0.5;
      if (barW > 8 && !off) {
        ctx.fillStyle = theme.line;
        ctx.fillRect(barX, cy - Math.max(1.5, rowH * 0.016), barW, Math.max(3, rowH * 0.032));
      }
      ctx.fillStyle = off ? theme.ink3 : theme.ink;
      ctx.fillText(shown, txtX, cy);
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

    const padXIn = Math.round(Math.min(h * 0.16, box.contentW * 0.028));
    const padYIn = Math.round(Math.min(h * 0.11, box.contentW * 0.016));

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
    if (blk.title && blk.showTitle !== false) {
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

  /* ---------------------------------------------------------------- 主绘制 */

  /**
   * @param {HTMLCanvasElement} canvas 目标画布（尺寸已是导出尺寸）
   * @param {object} week
   * @param {object} options { scale: 超采样倍数 }
   */
  async function paint(canvas, week, options) {
    const opt = options || {};
    const sf = opt.scale || 1;
    const sizeId = opt.sizeId || canvas.dataset.sizeId || '16x9';

    // 老数据没有 blocks，先补齐再排版，否则 computeBox 会读到空
    C.ensureBlocks(week);
    const box = C.computeBox(sizeId, week);
    const theme = C.THEMES.find(t => t.id === week.theme) || C.THEMES[0];

    const W = box.W, H = box.H;
    canvas.width = Math.round(W * sf);
    canvas.height = Math.round(H * sf);

    const ctx = canvas.getContext('2d');
    ctx.setTransform(sf, 0, 0, sf, 0, 0);
    ctx.textBaseline = 'alphabetic';

    // 背景
    drawBackground(ctx, theme, W, H);

    // 头部
    drawHeader(ctx, week, theme, box, box.padY);

    const overflows = [];
    let tableTop = box.tableTop;

    // 立绘：横版靠右，占用右侧整块高度；竖版横置在头部下方。
    // 立绘不进区块栈——它是背景性装饰，不该跟正文抢排序。
    if (box.hasPortrait) {
      if (box.isPortrait) {
        const ph = box.portraitH;
        if (week.portraitDataUrl) {
          await drawImageFit(ctx, week.portraitDataUrl, box.padX, tableTop - ph - Math.round(box.padY * 0.6), box.contentW, ph);
        }
      } else {
        const px = box.padX + box.tableW + Math.round(box.contentW * 0.028);
        if (week.portraitDataUrl) {
          await drawImageFit(ctx, week.portraitDataUrl, px, box.tableTop, box.portraitW, box.tableH);
        }
      }
    }

    // 按用户排序逐个区块绘制
    box.layoutBlocks.forEach(item => {
      const top = tableTop + item.top;
      if (item.kind === 'days') {
        if (week.layout === 'card') {
          drawCardsGrid(ctx, week, theme, box, top,
            Math.round(theme.radius * (W / 1920)), week.accentTarget || 'time', item.h);
        } else if (week.layout === 'minimal') {
          drawMinimal(ctx, week, theme, box, top, item.h);
        } else {
          drawList(ctx, week, theme, box, top, item.h);
        }
      } else {
        const r = drawTextBlock(ctx, item.block, theme, box, { top, h: item.h });
        if (r && r.overflow) overflows.push(item.block);
      }
    });

    return { box, theme, overflows };
  }

  /** 等比放图，底部对齐（立绘通常脚在底部） */
  function drawImageFit(ctx, src, x, y, w, h) {
    return new Promise(res => {
      const img = new Image();
      img.onload = () => {
        const r = Math.min(w / img.width, h / img.height);
        const dw = img.width * r;
        const dh = img.height * r;
        ctx.drawImage(img, x + (w - dw) / 2, y + h - dh, dw, dh);
        res();
      };
      img.onerror = () => res();
      img.src = src;
    });
  }

  global.Painter = { paint, roundRect, fit, wrap, measure, fontOf, rgba, isDark, mix };
})(typeof globalThis !== 'undefined' ? globalThis : this);