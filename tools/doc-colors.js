/*
 * doc-colors.js —— 自定义颜色的验收。
 *
 * --- 这一套测什么 ---
 *
 * 「能调到颜色」是 UI 的事，「调了颜色真的画出来」是另一件事。
 * 两者的距离就是这个功能最大的坑：面板上改了、数据里也存了，
 * 但画布上那一处颜色没变 —— 用户看到的就是"调了没反应"。
 *
 * 所以三层都要测：
 *   1. 颜色层本身（resolveColors）：唯一答案对不对
 *   2. 真画出来的像素：改时间色 → 画布上那块真的变色
 *   3. 不串台：改时间色不该把标题也染了（这是"随便乱染"的典型翻车）
 *
 * 第 2、3 条是核心。第 1 条只是地基。
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 9382;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJSON = p => new Promise((res, rej) => {
  http.get(`http://127.0.0.1:${PORT}${p}`, r => {
    let b = ''; r.on('data', d => b += d);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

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
  const proc = spawn(path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe'), [], { env, stdio: 'ignore' });
  let ok = false;
  for (let i = 0; i < 60; i++) {
    try { await getJSON('/json/version'); ok = true; break; } catch (e) { await sleep(250); }
  }
  if (!ok) { console.error('CDP 超时'); proc.kill(); process.exit(1); }

  let page = null;
  for (let i = 0; i < 40; i++) {
    const l = await getJSON('/json/list');
    page = l.find(t => t.type === 'page' && t.url.includes('app.local'));
    if (page) break;
    await sleep(250);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0; const pend = new Map();
  const errors = [];
  ws.on('message', m => {
    const j = JSON.parse(m);
    if (j.id && pend.has(j.id)) { pend.get(j.id)(j); pend.delete(j.id); }
    if (j.method === 'Runtime.exceptionThrown') {
      errors.push((j.params.exceptionDetails.exception || {}).description || 'exception');
    }
  });
  const send = (m, p) => new Promise(r => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p || {} })); });
  const ev = async e => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 800));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2400);

  /* ============================================================ 1. 颜色层 */

  const layer = await ev(`(() => {
    const C = window.__wss.core;
    const th = C.THEMES.find(t => t.id === 'macaron');
    const w = C.createWeek(new Date(2026, 11, 7));

    // ① 什么都没设 → 等同主题
    const t0 = C.resolveColors(th, w);
    const same = Object.keys(th).every(k => t0[k] === th[k]);
    /*
     * 「退回主题值」的基准必须拿 t0（解析后的结果），不能拿 th（主题原始对象）。
     * 主题里根本没有 time / day / title 三个键 —— 它们靠 DEFAULT_OF 派生，
     * 所以 th.time 是 undefined。拿它当基准，任何"退回默认"的断言都是
     * 拿色值跟 undefined 比，永远 false，而且报错信息还看不出问题在哪。
     */
    const baseTime = t0.time;

    // ② 设一项 → 只改那一项
    C.setColor(w, 'time', '#ff8800');
    const t1 = C.resolveColors(th, w);

    // ③ 非法值 → 当没设，退回主题值
    C.setColor(w, 'time', 'not-a-color');
    const t2 = C.resolveColors(th, w);

    // ④ 三字节缩写要认
    C.setColor(w, 'time', '#F80');
    const t3 = C.resolveColors(th, w);

    // ⑤ 不存在的键不该被接受（否则改了没反应）
    C.setColor(w, 'nonsense', '#ff0000');
    const t4 = C.resolveColors(th, w);
    const leaked = t4.nonsense !== undefined;

    // ⑥ clearColors 之后回到主题
    C.clearColors(w);
    const t5 = C.resolveColors(th, w);

    return {
      sameDefaults: same,
      onlyTimeChanged: t1.time === '#ff8800' && t1.ink === th.ink && t1.accent === th.accent,
      badIgnored: t2.time === baseTime,
      shortHex: t3.time === '#ff8800',
      unknownRejected: !leaked,
      cleared: t5.time === baseTime,
      baseTime,
      slotCount: C.COLOR_SLOTS.length,
      slotKeys: C.COLOR_SLOTS.map(s => s.key)
    };
  })()`);

  check('没设颜色时完全等同主题默认', layer.sameDefaults === true);
  check('设一项只改那一项（不串台）', layer.onlyTimeChanged === true);
  check('非法色值当作没设（退回主题值）', layer.badIgnored === true, layer.baseTime || '(无基准)');
  check('#F80 三字节缩写能正确展开', layer.shortHex === true);
  check('不存在的键被拒绝（避免"改了没反应"）', layer.unknownRejected === true);
  check('clearColors 能全清回主题', layer.cleared === true, layer.baseTime || '(无基准)');
  check('色位数量与声明一致', layer.slotCount === layer.slotKeys.length,
    `${layer.slotCount} 个：${layer.slotKeys.join(',')}`);

  /* ============================================ 2. 对比度自检（防调成看不清） */

  const contrast = await ev(`(() => {
    const C = window.__wss.core;
    const th = C.THEMES.find(t => t.id === 'macaron');
    const w = C.createWeek(new Date(2026, 11, 7));

    // 把正文调成和背景几乎一样 —— 必须能识别出来
    C.setColor(w, 'ink', th.bg);
    const bad = C.lowContrastKeys(th, w);

    C.clearColors(w);
    const good = C.lowContrastKeys(th, w);

    // 白底白字 / 黑底黑字的对比度应该是 1
    const r1 = C.contrastRatio('#ffffff', '#ffffff');
    const r2 = C.contrastRatio('#000000', '#ffffff');
    const r3 = C.contrastRatio('#777777', '#ffffff');

    return { bad, good, r1: Math.round(r1 * 100) / 100, r2: Math.round(r2 * 100) / 100, r3: Math.round(r3 * 100) / 100 };
  })()`);

  check('正文调成背景色 → 被识别为低对比', contrast.bad.indexOf('ink') >= 0, contrast.bad.join(','));
  check('默认配色没有低对比项', contrast.good.length === 0, contrast.good.join(','));
  check('同色对比度为 1', Math.abs(contrast.r1 - 1) < 0.01, String(contrast.r1));
  check('黑白对比度 21（公式正确）', Math.abs(contrast.r2 - 21) < 0.1, String(contrast.r2));
  check('中灰对白约 4.5（WCAG 基准点）', Math.abs(contrast.r3 - 4.48) < 0.2, String(contrast.r3));

  /* 自检要说人话：用户看不出「#fdf6f4 对比度 1.02」是什么意思 */
  const warnMsg = await ev(`(() => {
    const C = window.__wss.core;
    const th = C.THEMES.find(t => t.id === 'macaron');
    const w = C.demoWeek(new Date(2026, 11, 7));
    C.setColor(w, 'ink', th.bg);
    const issues = C.validate(w, 'landscape').issues;
    const hit = issues.find(i => /看不清/.test(i.msg));
    C.clearColors(w);
    return hit ? hit.msg : '';
  })()`);
  check('自检给出人能读懂的低对比提示', /正文|太接近/.test(warnMsg), warnMsg || '(无提示)');

  /* ============================================ 3. 一键配色生成 */

  const palette = await ev(`(() => {
    const C = window.__wss.core;
    const models = [
      { name: '橙', hex: '#e8722c' },
      { name: '蓝', hex: '#2f6fe8' },
      { name: '紫', hex: '#8b5cf6' }
    ];
    const out = models.map(m => {
      const light = C.paletteFrom(m.hex, false);
      const dark = C.paletteFrom(m.hex, true);
      return {
        name: m.name,
        lightKeys: Object.keys(light).sort().join(','),
        darkKeys: Object.keys(dark).sort().join(','),
        lightCount: Object.keys(light).length,
        slotCount: C.COLOR_SLOTS.length,
        lightValid: Object.values(light).every(v => !!C.normHex(v)),
        darkValid: Object.values(dark).every(v => !!C.normHex(v)),
        lightKeepsBase: light.accent === m.hex,
        darkKeepsBase: dark.accent === m.hex,
        // 浅底必须真的浅、深底必须真的深
        lightIsLight: C.hexToHsl(light.bg).l > 90,
        darkIsDark: C.hexToHsl(dark.bg).l < 16,
        // 深底上的字必须亮、浅底上的字必须暗（搞反就不可读）
        darkInkBright: C.hexToHsl(dark.ink).l > 85,
        lightInkDark: C.hexToHsl(light.ink).l < 30
      };
    });
    return out;
  })()`);

  palette.forEach(p => {
    check(`一键配色「${p.name}」生成的全是合法色值`, p.lightValid && p.darkValid,
      `${p.lightCount} 个键`);
    check(`一键配色「${p.name}」浅/深两套键一致`,
      p.lightKeys === p.darkKeys && p.lightCount === p.slotCount,
      `${p.lightCount} / ${p.slotCount}`);
    check(`一键配色「${p.name}」保留种子色作强调色`,
      p.lightKeepsBase && p.darkKeepsBase);
    check(`一键配色「${p.name}」明暗方向正确（浅底够浅、深底够深、字色反着来）`,
      p.lightIsLight && p.darkIsDark && p.darkInkBright && p.lightInkDark);
  });

  /* ====================================== 4. 改了颜色，画布上真的变了（像素级） */

  /*
   * 这是全套里最重要的一条。
   *
   * 判据：把时间改成某个极端色（纯绿 #00ff00），然后扫画布上
   * 该区域有没有出现这个色。不看"theme 对象对不对"，看**像素**——
   * 因为"数据对了但没画出来"正是这个功能最容易出的 bug。
   */
  const painted = await ev(`(async () => {
    const C = window.__wss.core;
    const P = window.Painter;

    const mk = () => {
      const w = C.createWeek(new Date(2026, 11, 7), 'weekly');
      w.layout = 'list';
      w.theme = 'macaron';
      w.blocks = [{ id: 'days', kind: 'days' }];
      w.gifts = [];
      // 每行都给时间，否则没地方体现时间色
      w.days.forEach((d, i) => {
        d.off = false;
        d.sessions = [{ time: '20:00', endTime: '23:00', type: 'talk', typeText: '', title: '测试内容', note: '', highlight: false }];
      });
      return w;
    };

    // 数一张图里有多少像素接近目标色
    const countColor = (cv, hex, tol) => {
      const g = cv.getContext('2d');
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      const r = parseInt(hex.slice(1, 3), 16);
      const gg = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (Math.abs(d[i] - r) <= tol && Math.abs(d[i + 1] - gg) <= tol && Math.abs(d[i + 2] - b) <= tol) n++;
      }
      return n;
    };

    const render = async (w) => {
      const cv = document.createElement('canvas');
      await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
      return cv;
    };

    // 基准：不改颜色，纯绿应该一个像素都没有
    const w0 = mk();
    const cv0 = await render(w0);
    const baseGreen = countColor(cv0, '#00ff00', 18);
    /*
     * 背景色的基准也要量，不能拿"占画布三成"当判据。
     * 画布不是满铺 —— 四周有留白，海报本体只占一部分，
     * 所以"背景铺满"的天花板本来就只有 27% 左右，卡 30% 永远过不了。
     * 判据改成：这个色从"基本不存在"变成"占画布 20% 以上"。
     */
    const baseAlice = countColor(cv0, '#f0f8ff', 6);

    // 把时间改成纯绿
    const w1 = mk();
    C.setColor(w1, 'time', '#00ff00');
    const cv1 = await render(w1);
    const timeGreen = countColor(cv1, '#00ff00', 18);

    // 只改时间：标题不该跟着变绿（不串台）
    const w2 = mk();
    C.setColor(w2, 'title', '#00ffff');
    const cv2 = await render(w2);
    const titleCyan = countColor(cv2, '#00ffff', 18);
    const timeCyan = countColor(cv2, '#00ff00', 18);

    // 改背景
    const w3 = mk();
    C.setColor(w3, 'bg', '#f0f8ff');
    const cv3 = await render(w3);
    const bgAlice = countColor(cv3, '#f0f8ff', 6);

    return {
      baseGreen, timeGreen,
      titleCyan, timeCyan,
      baseAlice, bgAlice,
      totalPx: cv0.width * cv0.height
    };
  })()`);

  check('不改颜色时画布上没有那个极端色（判据本身成立）',
    painted.baseGreen === 0, `${painted.baseGreen} 像素`);
  check('把时间改成纯绿 → 画布上真的出现绿色像素',
    painted.timeGreen > 200, `${painted.timeGreen} 像素 / 共 ${painted.totalPx}`);

  /* 标题色：文字是抗锯齿画出来的，不会全是纯色，所以判"有相当数量"而不是"全中" */
  check('把标题改成青色 → 画布上真的出现青色像素',
    painted.titleCyan > 200, `${painted.titleCyan} 像素`);
  check('改标题色不会把时间也染绿（不串台）',
    painted.timeCyan === 0, `${painted.timeCyan} 像素`);

  /*
   * 画布有留白，海报本体不满铺，所以判"从几乎没有 → 占到两成以上"，
   * 而不是判"占到三成"。3 万像素的基线（抗锯齿噪声）不算"几乎没有"。
   */
  check('改背景色 → 整片背景跟着变',
    painted.baseAlice < painted.totalPx * 0.02 && painted.bgAlice > painted.totalPx * 0.2,
    `${painted.baseAlice} → ${painted.bgAlice} / ${painted.totalPx} 像素`);

  /* ====================================== 5. 界面：面板存在、能点、能恢复 */

  const ui = await ev(`(async () => {
    const W = window.__wss;
    const w = W.getWeek();
    w.blocks = [{ id: 'days', kind: 'days' }];
    w.gifts = [];
    w.colors = {};
    W.renderAll();
    await new Promise(r => setTimeout(r, 600));

    const rows = Array.from(document.querySelectorAll('#colorList .cw'));
    const picks = rows.map(r => r.querySelector('input[type=color]'));
    const hexx = rows.map(r => r.querySelector('.cw-hex'));
    const rst = rows.map(r => r.querySelector('.cw-rst'));

    return {
      rowCount: rows.length,
      pickCount: picks.filter(Boolean).length,
      hexCount: hexx.filter(Boolean).length,
      rstCount: rst.filter(Boolean).length,
      pickValues: picks.filter(Boolean).map(p => p.value),
      hexValues: hexx.filter(Boolean).map(h => h.value),
      quickDots: document.querySelectorAll('#quickPal .qp-dot').length,
      hasResetBtn: !!document.querySelector('#btnColorsReset'),
      hasDarkSeg: !!document.querySelector('#segDarkBase'),
      slotCount: W.core.COLOR_SLOTS.length
    };
  })()`);

  /*
   * 行数按 COLOR_SLOTS 的实际长度判，不写死。
   * 写死 9 的后果：加一个色位就报四条假失败，看着像功能坏了。
   */
  check('颜色面板每个色位都有一行',
    ui.rowCount === ui.slotCount, `${ui.rowCount} / ${ui.slotCount}`);
  check('每行都有取色器', ui.pickCount === ui.slotCount, `${ui.pickCount} / ${ui.slotCount}`);
  check('每行都有十六进制输入框', ui.hexCount === ui.slotCount, `${ui.hexCount} / ${ui.slotCount}`);
  check('每行都有单项复位按钮', ui.rstCount === ui.slotCount, `${ui.rstCount} / ${ui.slotCount}`);
  check('取色器初值都是合法色值',
    ui.pickValues.every(v => /^#[0-9a-f]{6}$/.test(v)), ui.pickValues.join(' '));
  check('十六进制框初值是 6 位（不带 #，方便粘贴）',
    ui.hexValues.every(v => /^[0-9A-F]{6}$/.test(v)), ui.hexValues.join(' '));
  check('提供 5 个一键配色点', ui.quickDots === 5, String(ui.quickDots));
  check('提供「恢复默认」按钮', ui.hasResetBtn === true);
  check('提供「深夜底色」开关', ui.hasDarkSeg === true);

  /* --- 点色点 → 整套换掉 --- */
  const applied = await ev(`(async () => {
    const W = window.__wss;
    const before = JSON.stringify(W.getWeek().colors || {});
    const dot = document.querySelectorAll('#quickPal .qp-dot')[2];
    dot.click();
    await new Promise(r => setTimeout(r, 600));
    const after = W.getWeek().colors || {};
    return {
      before,
      count: Object.keys(after).length,
      allHex: Object.values(after).every(v => /^#[0-9a-f]{6}$/.test(v)),
      slotCount: W.core.COLOR_SLOTS.length,
      rowsNow: document.querySelectorAll('#colorList .cw.custom').length
    };
  })()`);

  check('点一键配色前是空的', applied.before === '{}', applied.before);
  check('点一键配色后整套颜色都写进去了',
    applied.count === applied.slotCount && applied.allHex,
    `${applied.count} / ${applied.slotCount} 项`);
  check('一键配色后每行都标成「已自定义」',
    applied.rowsNow === applied.slotCount, `${applied.rowsNow} / ${applied.slotCount}`);

  /* --- 恢复默认 --- */
  const reset = await ev(`(async () => {
    const W = window.__wss;
    document.querySelector('#btnColorsReset').click();
    await new Promise(r => setTimeout(r, 600));
    const colors = W.getWeek().colors || {};
    return {
      count: Object.keys(colors).length,
      customRows: document.querySelectorAll('#colorList .cw.custom').length
    };
  })()`);

  check('「恢复默认」把颜色全清了', reset.count === 0, `${reset.count} 项`);
  check('「恢复默认」后面板不再标「已自定义」', reset.customRows === 0, String(reset.customRows));

  /* --- 十六进制输入框真的能改数据 --- */
  const typed = await ev(`(async () => {
    const W = window.__wss;
    /*
     * 按 data-key 找，不按"第 3 行"找。
     * 按行号的写法在色位顺序一变就静默错位：输入打到「星期」上，
     * 断言却在看 time，于是报"没改到数据"，人和程序一起去查一个不存在的 bug。
     */
    const hex = document.querySelector('#colorList .cw[data-key="time"] .cw-hex');
    hex.value = 'FF3366';
    hex.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise(r => setTimeout(r, 500));
    return { time: (W.getWeek().colors || {}).time || '' };
  })()`);
  check('在十六进制框里输入能改到数据（自动补 #）',
    typed.time === '#ff3366', typed.time || '(空)');

  /* --- 颜色能存进 localStorage 并跟着换周保留 --- */
  const persist = await ev(`(() => {
    const raw = JSON.parse(localStorage.getItem('wss.lastStyle') || 'null');
    return { colors: raw ? raw.colors : null };
  })()`);
  check('配色写进了样式记忆（换周不丢）',
    persist.colors && persist.colors.time === '#ff3366',
    JSON.stringify(persist.colors || null));

  check('全程无 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '));

  console.log('');
  console.log(`=== doc-colors: ${pass} passed / ${fail} failed ===`);
  ws.close();
  proc.kill();
  process.exit(fail === 0 ? 0 : 1);
})();