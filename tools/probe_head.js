/*
 * probe_head.js —— 头部四件套（标题 / 周次 / 副行 / 右侧角注 / 活动角标）
 *                  到底打架了没有，以及页面里"自动延展"到底生效没。
 *
 * 用法：node tools/probe_head.js
 *
 * --- 为什么要这个探针 ---
 *
 * 用户报「角注会干掉副标题」「本周活动会遮住副标题（或者和副标题打架）」。
 * 这两句话是同一类事：原来 drawHeader 里四样东西各自硬编码 y 坐标，
 * 谁也不知道别人占了多大地方。
 *
 * 我本来可以「看着像重叠，就往上挪一点了事」—— 那是猜。
 * 这里直接量四个元素在画布上的**真实外接矩形**，两两求相交面积：
 * 0 就是没打架，大于 0 就是打架。
 *
 * --- 这个探针的初版是错的，记一笔 ---
 *
 * 初版我在探针里**复刻**了一遍 painter 的坐标公式（因为 drawHeader 是
 * 纯绘制函数，什么都不返回）。跑得通，但它是"第二份实现"——
 * 我改 painter 时忘了同步探针，探针就会继续报绿而实际早打架了。
 * 这正是上一轮「假报错」踩过的坑：两处各算一遍，必然分叉。
 *
 * 所以现在 layout 抽成 headerLayout()，探针直接调它。
 * 探针量什么，就是 painter 画什么，没有第二份。
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9356;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function getJSON(p) {
  return new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${PORT}${p}`, r => {
      let b = ''; r.on('data', d => b += d);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

let pass = 0, fail = 0;
function check(name, ok, note) {
  if (ok) { pass++; console.log(`[PASS] ${name}${note ? '  ->  ' + note : ''}`); }
  else { fail++; console.log(`[FAIL] ${name}${note ? '  ->  ' + note : ''}`); }
}

(async () => {
  const env = Object.assign({}, process.env, {
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    WSS_HEADLESS: '1'
  });
  const proc = spawn(EXE, [], { env, stdio: 'ignore' });
  let ok = false;
  for (let i = 0; i < 60; i++) {
    try { await getJSON('/json/version'); ok = true; break; } catch (e) { await sleep(250); }
  }
  if (!ok) { console.error('CDP 超时'); proc.kill(); process.exit(1); }

  let page = null;
  for (let i = 0; i < 40; i++) {
    const list = await getJSON('/json/list');
    page = list.find(t => t.type === 'page' && t.url.includes('app.local'));
    if (page) break;
    await sleep(250);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0; const pending = new Map();
  ws.on('message', m => {
    const msg = JSON.parse(m);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  });
  const send = (method, params) => new Promise(res => {
    const mid = ++id; pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
  });
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 900));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  /* ---------------------------------------------------------------- 一、头部不相交 */

  const head = await evalJs(`(() => {
    const C = window.__wss.core;
    const P = window.Painter;
    const cv = document.createElement('canvas');
    const ctx = cv.getContext('2d');

    /* 按 headerLayout 返回的文字与基线，用同一把字体尺子量包围盒 */
    function boxesOf(L, box, theme) {
      const out = [];
      const push = (name, text, fs, xLeft, base, align) => {
        ctx.font = P.fontOf(theme, name === 'title' ? 800 : (name === 'wn' ? 700 : 500), fs);
        const w = ctx.measureText(text).width;
        const x1 = align === 'right' ? xLeft - w : xLeft;
        out.push({ name,
          x1: Math.round(x1), x2: Math.round(x1 + w),
          y1: Math.round(base - fs * 0.86), y2: Math.round(base + fs * 0.24) });
      };
      push('title', L.title.text, box.font.title, L.title.x, L.title.base, 'left');
      if (L.wn) push('wn', L.wn.text, L.wn.fs, L.wn.x, L.wn.base, 'left');
      if (L.sub) push('sub', L.sub.text, L.sub.fs, L.sub.x, L.sub.base, 'left');
      if (L.note) push('note', L.note.text, L.note.fs, L.note.right, L.note.base, 'right');
      if (L.badge) out.push({ name: 'badge',
        x1: Math.round(L.badge.x), x2: Math.round(L.badge.x + L.badge.w),
        y1: Math.round(L.badge.y), y2: Math.round(L.badge.y + L.badge.h) });
      return out;
    }
    function inter(a, b) {
      const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
      const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
      return (w > 0 && h > 0) ? w * h : 0;
    }

    const variants = [
      ['活动+长副标题', w => { w.event={key:'anniv',customText:'',dayDow:5}; w.subtitle='本周新增「午夜杂谈」固定档，欢迎来聊'; w.handle='@night_owl'; }],
      ['活动+超长角注', w => { w.event={key:'anniv',customText:'',dayDow:5}; w.timezoneNote='所有时间均为北京时间 UTC+8，海外观众请自行换算'; }],
      ['无活动+长角注', w => { w.event=null; w.timezoneNote='所有时间均为北京时间 UTC+8，海外观众请自行换算'; }],
      ['超长标题+长角标', w => { w.title='银河奶牛放置·本周直播排期总表'; w.event={key:'anniv',customText:'三周年纪念周',dayDow:5}; w.handle='@very_long_handle_name'; }],
      ['三件套齐上', w => { w.event={key:'anniv',customText:'',dayDow:5}; w.subtitle='本周新增「午夜杂谈」固定档，欢迎来聊'; w.timezoneNote='时间为 UTC+8'; w.handle='@night_owl'; }],
      ['裸头部', w => { w.event=null; w.subtitle=''; w.timezoneNote=''; w.handle=''; }]
    ];

    const rows = [];
    for (const [vkey, mut] of variants) {
      for (const sid of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
        const w = C.demoWeek(new Date(2026, 11, 7));
        /* demoWeek 自带 text+gift 块，会把画布撑长、改变 headerH 预算。
           这里只测头部，先清成"只有排期"。 */
        w.blocks = [{ id: 'days', kind: 'days' }];
        mut(w);
        const box = C.computeBox(sid, w);
        const theme = C.THEMES.find(t => t.id === w.theme) || C.THEMES[0];
        const L = P.headerLayout(ctx, w, theme, box);
        const bx = boxesOf(L, box, theme);

        const bad = [];
        for (let i = 0; i < bx.length; i++) {
          for (let j = i + 1; j < bx.length; j++) {
            const a = inter(bx[i], bx[j]);
            if (a > 0) bad.push(bx[i].name + '×' + bx[j].name + ' ' + Math.round(a) + 'px²');
          }
        }
        const right = box.padX + box.contentW;
        const headBottom = box.padY + box.headerH;
        const outside = bx.filter(b => b.x2 > right + 1).map(b => b.name + '右溢' + Math.round(b.x2 - right));
        const below = bx.filter(b => b.y2 > headBottom + 1).map(b => b.name + '越头' + Math.round(b.y2 - headBottom));
        rows.push({ vkey, sid, bad, outside, below });
      }
    }
    return rows;
  })()`);

  console.log('\n=== 头部四件套几何（两两求相交面积）===\n');
  for (const r of head) {
    const probs = [].concat(r.bad, r.outside, r.below);
    check(`${r.sid.padEnd(5)} ${r.vkey}`, probs.length === 0, probs.join('; ') || '');
  }

  /* ---------------------------------------------------------------- 二、自动延展 */

  console.log('\n=== 画布自动延展 ===\n');

  const grow = await evalJs(`(() => {
    const C = window.__wss.core;
    const P = window.Painter;
    const cv = document.createElement('canvas');
    /* 只留排期块 —— demoWeek 默认带 text+gift，不清掉就测不出"加一块"的增量 */
    const mk = () => {
      const w = C.demoWeek(new Date(2026, 11, 7));
      w.layout='list'; w.theme='macaron';
      w.blocks = [{ id: 'days', kind: 'days' }];
      w.gifts = [];
      return w;
    };

    const out = {};

    // 1) 只有排期：不该延展（基准比例下装得下）
    const w1 = mk();
    out.plain = { H: C.computeBox('landscape', w1).H, base: 1080 };

    // 2) 加一块文本：画布必须变高，且高度足够容纳
    const w2 = mk();
    const b2 = C.addTextBlock(w2); b2.title = '主播想说的话';
    b2.body = '这周想说的话：最近在准备新的排班表，可能会有一点点时间调整，具体会提前一天在动态里说。';
    const box2 = C.computeBox('landscape', w2);
    const it2 = box2.layoutBlocks.find(x => x.kind === 'text');
    out.oneText = { H: box2.H, base: 1080, textH: Math.round(it2 ? it2.h : 0) };

    // 3) 再加礼物：继续变高
    const w3 = w2;
    C.ensureGiftBlock(w3);
    w3.gifts = [{ tier: 'ladder', item: '舰长', threshold: 20, deadline: '2026-12-20' }];
    const box3 = C.computeBox('landscape', w3);
    out.textGift = { H: box3.H, base: 1080 };

    // 4) 一路加到顶：必须被 MAX_GROW 夹住并报 capped
    const w4 = mk();
    for (let i = 0; i < 8; i++) {
      const b = C.addTextBlock(w4); b.title = '附加栏目' + (i + 1);
      b.body = '这是一段用来占位的内容，故意写长一点，让画布一直往下长，验证上限真的挡住了。'.repeat(2);
    }
    const box4 = C.computeBox('landscape', w4);
    out.flooded = { H: box4.H, base: 1080, capped: !!box4.growCapped, maxH: Math.round(1080 * C.MAX_GROW) };

    // 5) 每种尺寸延展后都不能小于基准
    out.perSize = ['landscape', 'portrait', 'square', 'xiaohongshu'].map(sid => {
      const w = mk();
      const b = C.addTextBlock(w); b.title = '附加';
      b.body = '内容内容内容内容内容内容内容内容内容内容';
      const box = C.computeBox(sid, w);
      return { sid, base: box.baseH, H: box.H, grown: box.grown };
    });

    // 6) 页尾留白：最后一块内容的底不能贴到裁切线
    const w6 = mk();
    const b6 = C.addTextBlock(w6); b6.title = '最后一块';
    b6.body = '收尾的一句话。';
    const box6 = C.computeBox('landscape', w6);
    const last = box6.layoutBlocks[box6.layoutBlocks.length - 1];
    out.footer = {
      H: box6.H,
      bottom: Math.round(box6.tableTop + last.top + last.h),
      gap: Math.round(box6.H - (box6.tableTop + last.top + last.h)),
      footerGap: box6.footerGap,
      padY: box6.padY
    };

    // 7) 头部自动让位：超长标题时 headerH 要变大，而不是压进排期
    const w7a = mk();
    const w7b = mk();
    w7b.title = '银河奶牛放置·本周直播排期总表·第十二期';
    w7b.subtitle = '本周新增「午夜杂谈」固定档，欢迎来聊，时间可能有微调请以当天动态为准';
    const ha = C.computeBox('square', w7a).headerH;
    const hb = C.computeBox('square', w7b).headerH;
    out.headerGrow = { plain: ha, long: hb };

    return out;
  })()`);

  check('只有排期时不延展（保持基准高度）',
    grow.plain.H === grow.plain.base, `H=${grow.plain.H} base=${grow.plain.base}`);

  check('加一块文本 → 画布变高',
    grow.oneText.H > grow.oneText.base + 40,
    `${grow.oneText.base} → ${grow.oneText.H}（+${grow.oneText.H - grow.oneText.base}）`);

  check('加一块文本 → 文本块拿到可用的高度（不是被压成条）',
    grow.oneText.textH >= 90, `文本块高 ${grow.oneText.textH}px`);

  check('文本 + 礼物 → 继续变高',
    grow.textGift.H > grow.oneText.H, `${grow.oneText.H} → ${grow.textGift.H}`);

  check('八块文本 → 被 MAX_GROW 夹住并报 capped',
    grow.flooded.capped && grow.flooded.H <= grow.flooded.maxH + 1,
    `H=${grow.flooded.H} cap=${grow.flooded.maxH} capped=${grow.flooded.capped}`);

  const badSize = grow.perSize.filter(x => x.H < x.base);
  check('四种尺寸延展后都不小于基准高度', badSize.length === 0,
    grow.perSize.map(x => `${x.sid}:${x.base}→${x.H}`).join('  '));

  check('页尾留有缝隙（最后一块内容不贴裁切线）',
    grow.footer.gap > 8,
    `底部余 ${grow.footer.gap}px（footerGap=${grow.footer.gap} padY=${grow.footer.padY}）`);

  check('超长标题 → 头部自动变高，而不是压进排期',
    grow.headerGrow.long >= grow.headerGrow.plain,
    `plain=${grow.headerGrow.plain} long=${grow.headerGrow.long}`);

  /* ---------------------------------------------------------------- 三、尺寸叫法 */

  const naming = await evalJs(`(() => {
    const C = window.__wss.core;
    return C.SIZES.map(s => ({ id: s.id, label: s.label, short: s.short || '' }));
  })()`);
  const stillRatio = naming.filter(s => /16:9|4:5|9:16|1:1/.test(s.label) || /^\d+x\d+$/.test(s.short || ''));
  check('尺寸叫法里不再出现 16:9 这类比例', stillRatio.length === 0,
    naming.map(s => `${s.id}="${s.short}"`).join('  '));

  console.log('');
  console.log(`=== probe_head: ${pass} passed / ${fail} failed ===`);

  ws.close();
  proc.kill();
  process.exit(fail === 0 ? 0 : 1);
})();