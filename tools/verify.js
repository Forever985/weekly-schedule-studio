/* verify.js — 端到端验收：启动 exe → CDP 断言 → 截图 → 关闭
 *
 * 用法（在仓库根目录）：
 *   node tools/verify.js
 *   node tools/verify.js --keep     保留进程，方便手动看一眼
 *
 * 依赖：npm i（会装 ws）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const OUTDIR = path.join(__dirname, 'out');
const PORT = 9333;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function getJSON(p) {
  return new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${PORT}${p}`, r => {
      let b = '';
      r.on('data', d => b += d);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? '  ->  ' + detail : ''}`);
}

(async () => {
  if (!fs.existsSync(EXE)) {
    console.error('找不到 dist/WeeklyScheduleStudio.exe，先运行 build.bat');
    process.exit(1);
  }
  fs.mkdirSync(OUTDIR, { recursive: true });

  const env = Object.assign({}, process.env, {
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`
  });
  const proc = spawn(EXE, [], { env, stdio: 'ignore' });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { await getJSON('/json/version'); ready = true; break; } catch (e) { await sleep(250); }
  }
  if (!ready) { console.error('CDP 端口没起来'); proc.kill(); process.exit(1); }

  let page = null;
  for (let i = 0; i < 40; i++) {
    const list = await getJSON('/json/list');
    page = list.find(t => t.type === 'page' && t.url.includes('app.local'));
    if (page) break;
    await sleep(250);
  }
  if (!page) { console.error('没找到页面目标'); proc.kill(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map();
  const logs = [];

  ws.on('message', m => {
    const msg = JSON.parse(m);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.consoleAPICalled') {
      logs.push('[console.' + msg.params.type + '] ' +
        msg.params.args.map(a => a.value !== undefined ? a.value : a.description).join(' '));
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      logs.push('[EXCEPTION] ' + ((d.exception && d.exception.description) || d.text) +
        ' @' + (d.url || '') + ':' + d.lineNumber);
    }
    if (msg.method === 'Log.entryAdded') {
      const e = msg.params.entry;
      if (e.level === 'error') logs.push('[net-error] ' + e.text + ' ' + (e.url || ''));
    }
  });

  const send = (method, params) => new Promise(res => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
  });

  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true
    });
    if (r.result && r.result.exceptionDetails) {
      return { __error: JSON.stringify(r.result.exceptionDetails).slice(0, 500) };
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await sleep(1800);

  /* ---------------------------------------------------------- 1. 引导 */
  const boot = await evalJs(`(() => ({
    hasCore: !!window.Core, hasEngine: !!window.Engine,
    hasPainter: !!window.Painter, hasWss: !!window.__wss,
    hostBridge: !!(window.chrome && window.chrome.webview),
    dataDir: window.__WSS_DATA_DIR__ || '',
    days: document.querySelectorAll('#dayList .day').length,
    themes: document.querySelectorAll('#themeList .theme').length,
    layouts: document.querySelectorAll('#layoutList .layout').length,
    sizes: Array.from(document.querySelectorAll('#sizeTabs button')).map(b => b.textContent),
    guard: (document.querySelector('#guardCount')||{}).textContent,
    wk: (document.querySelector('#wkLabel')||{}).textContent
  }))()`);
  check('核心模块全部注入', boot.hasCore && boot.hasEngine && boot.hasPainter && boot.hasWss,
        JSON.stringify([boot.hasCore, boot.hasEngine, boot.hasPainter, boot.hasWss]));
  check('宿主 postMessage 桥可用', boot.hostBridge === true);
  check('数据目录已注入', !!boot.dataDir, boot.dataDir);
  check('七天卡片渲染完整', boot.days === 7, 'days=' + boot.days);

  // 七天卡片必须默认等高：任何一天被默认展开都会把其余六天挤成窄条，
  // 破坏周表"一眼看全周"的用途。这条断言防的就是它复发。
  const heightSpread = await evalJs(`(() => {
    const hs = Array.from(document.querySelectorAll('#dayList .day'))
      .map(d => Math.round(d.getBoundingClientRect().height));
    return { hs: hs, max: Math.max.apply(null, hs), min: Math.min.apply(null, hs) };
  })()`);
  check('七天卡片默认等高', heightSpread.max - heightSpread.min <= 2,
        `高度 ${JSON.stringify(heightSpread.hs)} 极差 ${heightSpread.max - heightSpread.min}px`);

  // 展开全部 / 收起全部 要真的能用
  const toggleAll = await evalJs(`(async () => {
    const b = document.querySelector('#btnToggleAll');
    if (!b) return { err: 'no button' };
    b.click(); await new Promise(r => setTimeout(r, 120));
    const allOpen = document.querySelectorAll('#dayList .day-body:not(.hidden)').length;
    const label1 = b.textContent;
    b.click(); await new Promise(r => setTimeout(r, 120));
    const allShut = document.querySelectorAll('#dayList .day-body:not(.hidden)').length;
    return { allOpen: allOpen, allShut: allShut, label1: label1, label2: b.textContent };
  })()`);
  check('展开全部 / 收起全部 可用', toggleAll.allOpen === 7 && toggleAll.allShut === 0,
        `展开 ${toggleAll.allOpen}/7 → 收起 ${toggleAll.allShut}`);
  check('6 主题 / 3 版式 / 4 尺寸', boot.themes === 6 && boot.layouts === 3 && boot.sizes.length === 4,
        `${boot.themes}/${boot.layouts}/${boot.sizes.length}`);

  /* ---------------------------------------------------------- 2. 预览尺寸 */
  await evalJs(`(async () => {
    const tabs = Array.from(document.querySelectorAll('#sizeTabs button'));
    const t = tabs.find(b => b.textContent === '16x9');
    if (t) t.click();
    await new Promise(r => setTimeout(r, 700));
  })()`);

  const geo = await evalJs(`(() => {
    const b = e => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
    const cv = document.querySelector('#canvasHost canvas');
    return {
      dpr: window.devicePixelRatio,
      win: [innerWidth, innerHeight],
      stage: b(document.querySelector('.stage-body')),
      canvasCss: cv ? [Math.round(cv.getBoundingClientRect().width), Math.round(cv.getBoundingClientRect().height)] : null,
      canvasPx: cv ? [cv.width, cv.height] : null
    };
  })()`);
  console.log('     geometry: ' + JSON.stringify(geo));
  const cvW = geo.canvasCss ? geo.canvasCss[0] : 0;
  check('16:9 预览宽度 >= 640px', cvW >= 640, cvW + 'px');

  /* ---------------------------------------------------------- 3. 尺寸 × 版式 */
  const variants = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const week = window.__wss.getWeek();
    const out = [];
    for (const s of C.SIZES) {
      for (const l of C.LAYOUTS) {
        const w = JSON.parse(JSON.stringify(week));
        w.layout = l.id;
        const cv = document.createElement('canvas');
        await P.paint(cv, w, { scale: 1, sizeId: s.id });
        out.push({ size: s.id, layout: l.id, want: [s.w, s.h], got: [cv.width, cv.height],
                   exact: cv.width === s.w && cv.height === s.h });
      }
    }
    return out;
  })()`);
  const badSize = variants.filter(v => !v.exact);
  check('4 尺寸 × 3 版式 全部按目标像素绘制', badSize.length === 0,
        badSize.length ? JSON.stringify(badSize.slice(0, 3)) : variants.length + ' 组合');

  /* ---------------------------------------------------------- 4. 主题 × 尺寸 */
  const themeRun = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const week = window.__wss.getWeek();
    const errs = [];
    for (const t of C.THEMES) {
      for (const s of C.SIZES) {
        const w = JSON.parse(JSON.stringify(week));
        w.theme = t.id;
        try {
          const cv = document.createElement('canvas');
          await P.paint(cv, w, { scale: 1, sizeId: s.id });
        } catch (e) { errs.push(t.id + '/' + s.id + ': ' + e.message); }
      }
    }
    return errs;
  })()`);
  check('6 主题 × 4 尺寸 绘制无异常', Array.isArray(themeRun) && themeRun.length === 0,
        Array.isArray(themeRun) ? (themeRun.length ? themeRun.join('; ') : '24 组合通过') : String(themeRun));

  /* ---------------------------------------------------------- 5. 竖版标题宽度 */
  const tallCheck = await evalJs(`(() => {
    const C = window.Core;
    const week = window.__wss.getWeek();
    const out = [];
    for (const s of C.SIZES) {
      const b = C.computeBox(s.id, week);
      const tall = b.rowH > b.tableW * 0.14;
      const titlePct = tall ? 94 : (s.id === '16x9' ? 84 : 66);
      out.push({ size: s.id, tall, ratio: +(b.rowH / b.tableW).toFixed(3) });
    }
    return out;
  })()`);
  const narrow = (tallCheck || []).filter(x => x.size !== '16x9' && x.size !== '1x1' && !x.tall);
  check('竖版自动切换两行式布局', narrow.length === 0,
        JSON.stringify((tallCheck || []).map(x => `${x.size}:${x.tall ? '两行' : '单行'}`)));

  /* ---------------------------------------------------------- 6. 导出落盘 */
  const exportRes = await evalJs(`(async () => {
    const E = window.Engine;
    const week = window.__wss.getWeek();
    const { blob } = await E.toPng(week, '16x9', 2);
    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('read fail'));
      r.readAsDataURL(blob);
    });
    return await new Promise(resolve => {
      const h = window.chrome.webview;
      const onMsg = e => { h.removeEventListener('message', onMsg); resolve(String(e.data)); };
      h.addEventListener('message', onMsg);
      h.postMessage('EXPORT\\n__verify_test.png\\n' + dataUrl);
    });
  })()`);
  const exportedOk = typeof exportRes === 'string' && exportRes.startsWith('OK\n');
  check('导出 PNG 经宿主落盘', exportedOk, String(exportRes).replace(/\n/g, ' | ').slice(0, 140));

  let fileOk = false, fileSize = 0;
  if (exportedOk) {
    const p = exportRes.split('\n')[1];
    if (p && fs.existsSync(p)) {
      fileOk = true;
      fileSize = fs.statSync(p).size;
      const head = fs.readFileSync(p).slice(0, 8);
      const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
      check('落盘文件是合法 PNG', isPng, path.basename(p) + '  ' + fileSize + ' bytes');
    }
  }
  check('导出文件实际存在', fileOk, fileSize + ' bytes');

  /* ---------------------------------------------------------- 7. 交互冒烟 */
  const smoke = await evalJs(`(async () => {
    const out = {};
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const w0 = window.__wss.getWeek().start;

    Array.from(document.querySelectorAll('#sizeTabs button'))[2].click();
    await sleep(500);
    const cv = document.querySelector('#canvasHost canvas');
    out.sizeSwitch = cv ? [cv.width, cv.height] : null;

    document.querySelectorAll('#themeList .theme')[4].click();
    await sleep(500);
    out.theme = window.__wss.getWeek().theme;

    document.querySelectorAll('#layoutList .layout')[1].click();
    await sleep(500);
    out.layout = window.__wss.getWeek().layout;

    const inp = document.querySelector('#inTitle');
    inp.value = '测试标题';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(400);
    out.weekTitle = window.__wss.getWeek().title;

    document.querySelector('#nextWeek').click();
    await sleep(600);
    out.weekChanged = window.__wss.getWeek().start !== w0;
    out.newStart = window.__wss.getWeek().start;

    return out;
  })()`);
  check('切尺寸触发重排', smoke.sizeSwitch && smoke.sizeSwitch[0] === 2160, JSON.stringify(smoke.sizeSwitch));
  check('切主题生效', typeof smoke.theme === 'string', smoke.theme);
  check('切版式生效', smoke.layout === 'card', smoke.layout);
  check('改标题双向绑定', smoke.weekTitle === '测试标题', smoke.weekTitle);
  check('切周生效', smoke.weekChanged === true, smoke.newStart);

  /* ---------------------------------------------------------- 8. 重载持久化 */
  await send('Page.reload');
  await sleep(2600);
  const persist = await evalJs(`(() => {
    const w = window.__wss.getWeek();
    return { start: w.start, title: w.title, theme: w.theme, layout: w.layout,
             canvas: !!document.querySelector('#canvasHost canvas') };
  })()`);
  check('重载后停在原来那一周', persist.start === smoke.newStart && persist.canvas === true,
        persist.start + ' / ' + persist.title);
  check('重载后主题保留', persist.theme === smoke.theme, persist.theme);

  /* ---------------------------------------------------------- 9. 画布留档 */
  const crop = await evalJs(`(async () => {
    const P = window.Painter;
    const cv = document.createElement('canvas');
    await P.paint(cv, window.__wss.getWeek(), { scale: 1, sizeId: '16x9' });
    return cv.toDataURL('image/png');
  })()`);
  if (typeof crop === 'string' && crop.startsWith('data:image/png')) {
    const buf = Buffer.from(crop.split(',')[1], 'base64');
    fs.writeFileSync(path.join(OUTDIR, 'render-16x9.png'), buf);
    check('16:9 卡片渲染产出图片', buf.length > 50000, Math.round(buf.length / 1024) + ' KB');
  } else {
    check('16:9 卡片渲染产出图片', false, String(crop).slice(0, 200));
  }

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) {
    fs.writeFileSync(path.join(OUTDIR, 'app-shot.png'), Buffer.from(shot.result.data, 'base64'));
  }

  /* ---------------------------------------------------------- 区块：增删 / 移动 / 绘制 */
  const blk = await evalJs(`(async () => {
    const C = window.Core, E = window.Engine;
    const W = window.__wss.getWeek();
    C.ensureBlocks(W);
    // 从干净状态开始
    W.blocks = [{ id: 'days', kind: 'days' }];

    const baseRowH = C.computeBox('16x9', W).rowH;

    // 加一块「主播想说的话」
    const t1 = C.addTextBlock(W, 'talk');
    t1.body = '这周有点感冒，声音可能不太稳。周末想聊新企划。';
    const withOne = C.computeBox('16x9', W);

    // 再加两块
    const t2 = C.addTextBlock(W, 'notice');
    t2.body = '公告内容';
    C.addTextBlock(W, 'highlight');
    const withThree = C.computeBox('16x9', W);

    // 高度必须全部落在画布内
    const fit = (b) => {
      const total = b.layoutBlocks.reduce((s, x) => s + x.h, 0) + b.blockGap * (b.layoutBlocks.length - 1);
      return Math.abs(total - b.tableH) <= 2;
    };

    // 移动：指定一块，一路挪到最顶
    const firstTextId = W.blocks.find(b => b.kind === 'text').id;
    let guard = 0;
    while (W.blocks.findIndex(b => b.id === firstTextId) > 0 && guard++ < 10) {
      C.moveBlock(W, firstTextId, -1);
    }
    const movedToTop = W.blocks[0].id === firstTextId;

    // 删除
    const target = W.blocks.find(b => b.kind === 'text');
    const delOk = C.removeBlock(W, target.id);
    // 七天排期不许删
    const delDays = C.removeBlock(W, 'days');

    return {
      blockCount: W.blocks.length,
      rowWithOne: withOne.rowH, rowBase: baseRowH,
      rowWithThree: withThree.rowH,
      fitOne: fit(withOne), fitThree: fit(withThree),
      movedToTop: movedToTop,
      delOk: delOk, delDays: delDays
    };
  })()`);

  check('添加文本块后七天变矮但仍等高', blk.rowWithOne < blk.rowBase && blk.rowWithOne > 40,
        `${blk.rowBase}px → ${blk.rowWithOne}px`);
  check('多区块总高恰好填满可用区', blk.fitOne && blk.fitThree,
        `1块=${blk.fitOne} 3块=${blk.fitThree}`);
  check('区块可上移到顶部', blk.movedToTop, '顺序已改变');
  check('文本块可删除 / 七天排期不可删', blk.delOk === true && blk.delDays === false,
        `删文本=${blk.delOk} 删七天=${blk.delDays}`);

  const paintBlk = await evalJs(`(async () => {
    const C = window.Core, E = window.Engine, P = window.Painter;
    const W = window.__wss.getWeek();
    W.blocks = [{ id: 'days', kind: 'days' }];
    const t = C.addTextBlock(W, 'talk');
    t.title = '主播想说的话';
    t.body = '第一行内容\\n第二行内容，稍微长一点看看会不会自动折行处理掉。';

    const results = {};
    for (const sid of ['16x9','4x5','9x16','1x1']) {
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, W, { scale: 1, sizeId: sid });
      // 文本块区域是否有墨迹（非背景色像素）
      const box = r.box;
      const item = box.layoutBlocks.find(x => x.kind === 'text');
      const ctx = cv.getContext('2d');
      const gx = box.padX, gy = box.tableTop + item.top;
      const gw = box.tableW, gh = item.h;
      const img = ctx.getImageData(Math.round(gx), Math.round(gy), Math.round(gw), Math.round(gh)).data;
      let ink = 0;
      for (let i = 0; i < img.length; i += 4) {
        if (img[i] + img[i+1] + img[i+2] < 600) ink++;
      }
      results[sid] = { ink: ink, overflow: (r.overflows || []).length, h: Math.round(item.h) };
    }
    return results;
  })()`);

  const inkOk = Object.values(paintBlk).every(v => v.ink > 200);
  check('文本块在 4 尺寸下都真的画出了内容', inkOk,
        Object.entries(paintBlk).map(([k, v]) => `${k}:${v.ink}px`).join(' '));
  check('常规长度文本不触发截断', Object.values(paintBlk).every(v => v.overflow === 0),
        Object.entries(paintBlk).map(([k, v]) => `${k}:${v.overflow}`).join(' '));

  /* ---------------------------------------------------------- 汇总 */
  const netErrs = logs.filter(l => l.startsWith('[net-error]') || l.startsWith('[EXCEPTION]'));
  check('无 JS 异常 / 资源 404', netErrs.length === 0,
        netErrs.length ? netErrs.slice(0, 3).join(' ;; ') : '干净');
  if (netErrs.length) netErrs.forEach(l => console.log('       ' + l));

  const failed = results.filter(r => !r.pass);
  console.log('');
  console.log(`=== ${results.length - failed.length} passed / ${failed.length} failed ===`);
  if (failed.length) failed.forEach(f => console.log('  FAILED: ' + f.name + '  ' + (f.detail || '')));
  console.log('留档输出：' + OUTDIR);

  ws.close();
  if (!process.argv.includes('--keep')) {
    await sleep(300);
    try { proc.kill(); } catch (e) {}
  }
  setTimeout(() => process.exit(failed.length ? 1 : 0), 400);
})().catch(e => { console.error('FATAL', e); process.exit(1); });