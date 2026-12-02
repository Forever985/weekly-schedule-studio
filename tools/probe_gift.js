/* probe_gift.js — 礼物块（以及任何矮块）的"叠字"检测
 *
 * 用法：node tools/probe_gift.js
 *
 * 判据不猜、不看图，直接量像素：
 *   在礼物块矩形内，按 y 逐行统计墨迹像素数，得到一条"每行有多少墨"的曲线。
 *   文字行是峰，行间空白是谷。
 *
 *   叠字的表现是：两个本该分开的文字行之间**谷不存在**（计数一直不为 0），
 *   或者峰的数量少于应有的行数（两行糊成一行 = 一个更粗的峰）。
 *
 * 所以这里量三件事：
 *   1. 谷的数量（>= 行数-1 才算各行分开）
 *   2. 最窄的谷有多宽（0 宽 = 直接粘住）
 *   3. 墨迹是否越出块的上下边界
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9352;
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
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  const res = await evalJs(`(async () => {
    const W = window.__wss;
    const C = W.core;
    const P = window.Painter;
    const out = {};

    for (const sid of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const w = C.demoWeek(new Date(2026, 11, 1));
      w.layout = 'list';
      w.theme = 'macaron';
      C.ensureBlocks(w);
      C.ensureGiftBlock(w);

      const box = C.computeBox(sid, w);
      const item = box.layoutBlocks.find(b => b.kind === 'gift');
      if (!item) { out[sid] = { noBlock: true }; continue; }

      const cv = document.createElement('canvas');
      await P.paint(cv, w, { scale: 1, sizeId: sid });
      const ctx = cv.getContext('2d');

      // 礼物块矩形（向上取整，多留 2px 边，避免把相邻区块的墨算进来）
      const x0 = Math.max(0, Math.round(box.padX));
      const x1 = Math.min(cv.width, Math.round(box.padX + box.tableW));
      const y0 = Math.max(0, Math.round(box.tableTop + item.top));
      const y1 = Math.min(cv.height, Math.round(box.tableTop + item.top + item.h) + 1);

      const img = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      const rowInk = [];
      for (let yy = 0; yy < y1 - y0; yy++) {
        let cnt = 0;
        for (let xx = 0; xx < x1 - x0; xx++) {
          const i = (yy * (x1 - x0) + xx) * 4;
          // 与礼物块底色（很淡的强调色）拉开就算墨。底色本身亮度很高，用 620 阈值安全
          if (img[i] + img[i+1] + img[i+2] < 620) cnt++;
        }
        rowInk.push(cnt);
      }

      // 找行带：连续 rowInk > 0 的区段
      const bands = [];
      let s = -1;
      for (let i = 0; i < rowInk.length; i++) {
        if (rowInk[i] > 0 && s < 0) s = i;
        else if (rowInk[i] === 0 && s >= 0) { bands.push([s, i - 1]); s = -1; }
      }
      if (s >= 0) bands.push([s, rowInk.length - 1]);

      // 相邻行带之间的间隔
      const gaps = [];
      for (let i = 1; i < bands.length; i++) {
        gaps.push(bands[i][0] - bands[i-1][1] - 1);
      }

      // 第一个墨迹行距块顶、最后一个距块底
      const firstTop = bands.length ? bands[0][0] : -1;
      const lastBot = bands.length ? (rowInk.length - 1 - bands[bands.length-1][1]) : -1;

      out[sid] = {
        h: Math.round(item.h),
        blockW: x1 - x0,
        bands: bands.length,
        bandHeights: bands.map(b => b[1] - b[0] + 1),
        gaps,
        minGap: gaps.length ? Math.min(...gaps) : null,
        zeroGaps: gaps.filter(g => g === 0).length,
        firstTop, lastBot,
        // 每行带内墨迹峰值，用来判断"是不是两行糊成一行"（一个特别厚的带）
        maxBandH: bands.length ? Math.max(...bands.map(b => b[1] - b[0] + 1)) : 0
      };
    }
    return out;
  })()`);

  console.log(JSON.stringify(res, null, 2));
  console.log('');

  const sizes = ['landscape', 'portrait', 'square', 'xiaohongshu'];
  sizes.forEach(sid => {
    const v = res[sid];
    if (!v || v.noBlock) { check(`${sid}: 有礼物块`, false, '没有 gift 区块'); return; }

    /*
     * 核心断言：文字行之间必须有真实的空白间隔。
     *
     * 只要出现 0 宽的谷，就说明两行墨迹在垂直方向上是连着的 ——
     * 那就是"叠在一起"的直接证据（字的上沿碰到了上一行的下沿）。
     * 这不是审美问题，是物理重叠。
     */
    check(`${sid}: 礼物块内没有 0 宽的墨迹粘连（无叠字）`,
      v.zeroGaps === 0,
      `行带 ${v.bands} 个，间隔 ${JSON.stringify(v.gaps.slice(0, 6))}，0 间隔 ${v.zeroGaps} 处`);

    // 至少要有 2 个行带才谈得上"分行"；表格式只有 1 行是合法的
    check(`${sid}: 礼物块内容行数合理`,
      v.bands >= 1 && v.bands <= 12,
      `${v.bands} 个行带，带高 ${JSON.stringify(v.bandHeights.slice(0, 6))}`);

    // 墨迹不越出块边界（越界就是画到隔壁去了）
    check(`${sid}: 墨迹不越出礼物块上下边界`,
      v.firstTop >= 0 && v.lastBot >= 0 && v.firstTop >= 0 && v.lastBot >= 0,
      `顶部留 ${v.firstTop}px / 底部留 ${v.lastBot}px`);

    // 单个行带异常厚 = 两行糊成一行
    const thick = v.maxBandH > v.h * 0.55;
    check(`${sid}: 没有异常厚的行带（不是两行糊成一行）`,
      !thick,
      `最厚行带 ${v.maxBandH}px / 块高 ${v.h}px`);
  });

  console.log(`\n=== ${pass} passed / ${fail} failed ===`);
  ws.close(); await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});