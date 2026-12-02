/* ui-probe.js — 用 CDP 检查左栏 UI 的真实布局尺寸
 * 用途：程序化验证新加的活动面板 / 礼物表单有没有溢出、重叠、被压扁。
 * 用法：node tools/ui-probe.js
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9338;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function getJSON(p) {
  return new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${PORT}${p}`, r => {
      let b = ''; r.on('data', d => b += d);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

(async () => {
  const env = Object.assign({}, process.env, {
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    // 窗口不上屏：测试在后台跑，不能弹到用户面前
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
  if (!page) { console.error('页面缺失'); proc.kill(); process.exit(1); }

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
    const r = await send('Runtime.evaluate', {
      expression: expr, returnByValue: true, awaitPromise: true
    });
    if (r.result && r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  const res = await evalJs(`(async () => {
    const C = window.Core;
    const W = window.__wss.getWeek();
    // 造一份带活动 + 礼物 + 文本块的数据，把所有新面板都撑开
    W.event = { key: 'birthday', dayDow: 5, customText: '', note: '' };
    W.gifts = [
      { tier: 'captain', item: '生日限定舰长礼', threshold: 0, deadline: '2026-12-31', pack: '生日回礼包' },
      { tier: 'admiral', item: '提督礼', threshold: 0, deadline: '2026-12-31', pack: '生日回礼包' },
      { tier: 'ladder', item: '冲舰 30 人解锁挂画', threshold: 30, deadline: '2026-12-31', pack: '生日回礼包' }
    ];
    C.ensureGiftBlock(W);
    window.__wss.setWeek(W);
    await new Promise(r => setTimeout(r, 350));

    const rect = el => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const out = {};

    // 左栏容器
    const side = document.querySelector('aside.side');
    out.side = rect(side);

    // 活动面板
    const ep = document.querySelector('#eventPanel');
    out.eventPanel = rect(ep);
    const evSel = ep && ep.querySelector('select');
    out.eventSelect = rect(evSel);
    out.eventDays = Array.from(ep ? ep.querySelectorAll('.ev-days button') : [])
      .map(b => ({ t: b.textContent, ...rect(b) }));

    // 礼物表单：六列 grid 是否都落在行内
    const rows = Array.from(document.querySelectorAll('.gift-row'));
    out.giftRows = rows.map(r => {
      const kids = Array.from(r.children).map(k => rect(k));
      const rr = rect(r);
      const overflowRight = kids.some(k => k && k.x + k.w > rr.x + rr.w + 1);
      const overlap = kids.some((k, i) =>
        i > 0 && k && kids[i-1] && k.x < kids[i-1].x + kids[i-1].w - 1);
      const minW = Math.min(...kids.filter(Boolean).map(k => k.w));
      return { row: rr, cols: kids.length, overflowRight, overlap, minW };
    });

    // 区块列表
    out.blocks = Array.from(document.querySelectorAll('#blockList .blk')).map(b => {
      const head = b.querySelector('.blk-head');
      return {
        tag: (b.querySelector('.blk-tag') || {}).textContent,
        name: (b.querySelector('.blk-name') || {}).textContent,
        ...rect(b),
        headH: head ? rect(head).h : 0
      };
    });

    // 是否有元素横向溢出左栏
    if (side) {
      const sr = side.getBoundingClientRect();
      out.hOverflow = Array.from(side.querySelectorAll('*'))
        .filter(el => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.right > sr.right + 2 || r.left < sr.left - 2);
        })
        .slice(0, 8)
        .map(el => ({ cls: el.className || el.tagName, ...rect(el) }));
    }

    return out;
  })()`);

  console.log(JSON.stringify(res, null, 1));

  ws.close(); await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  // 异常退出也要收尸体，否则 exe 留在后台，用户下次还得自己找进程杀
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});
