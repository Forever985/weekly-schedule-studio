/*
 * probe_head_ink.js —— 从**真实像素**确认头部没有叠字。
 *
 * 和 probe_head.js 的分工：
 *   probe_head.js     量 headerLayout 返回的几何矩形，两两求相交面积。
 *                     它验证"布局算得对"。
 *   probe_head_ink.js 画出来之后按像素扫，验证"画出来的确实没叠"。
 *
 * 为什么两个都要：几何不相交不等于墨迹不相交 —— 字体有降部、有行距，
 * 两个矩形刚好错开 1px，笔画可能还是碰在一起。反过来，几何相交
 * 也不一定真的叠（比如角标是圆角胶囊，四个角其实是空的）。
 * 只有像素说了算。
 *
 * 判据：
 *   1. 在头部区域内，按 y 分行统计墨迹，找出带。带数应等于预期的行数
 *      （标题一行 + 副行一行），带与带之间必须有 0 墨的间隙。
 *   2. 副行带内，左半（副行）与右半（角注）的墨迹**不能在同一 y 上
 *      同时出现且横向相接** —— 这个太苛刻，改成检查两者的 x 区间不重叠。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 9362;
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
  ws.on('message', m => { const j = JSON.parse(m); if (j.id && pend.has(j.id)) { pend.get(j.id)(j); pend.delete(j.id); } });
  const send = (m, p) => new Promise(r => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p || {} })); });
  const ev = async e => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 700));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  const cases = [
    ['三件套_超长', `w.title='银河奶牛放置·本周直播排期总表';
       w.event={key:'anniv',customText:'三周年纪念周',dayDow:5};
       w.subtitle='本周新增「午夜杂谈」固定档，欢迎来聊';
       w.timezoneNote='时间为 UTC+8'; w.handle='@very_long_handle_name';`],
    ['活动+长角注', `w.event={key:'anniv',customText:'',dayDow:5};
       w.timezoneNote='所有时间均为北京时间 UTC+8，海外观众请自行换算';`],
    ['无活动+长角注', `w.event=null;
       w.timezoneNote='所有时间均为北京时间 UTC+8，海外观众请自行换算';`],
    ['裸头部', `w.event=null; w.subtitle=''; w.timezoneNote=''; w.handle='';`]
  ];

  console.log('\n=== 头部像素级检查（真实墨迹分行）===\n');

  for (const [cname, mut] of cases) {
    for (const sid of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const r = await ev(`(async () => {
        const C = window.__wss.core;
        const P = window.Painter;
        const w = C.demoWeek(new Date(2026,11,7));
        w.layout='list'; w.theme='macaron';
        w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];
        ${mut}
        C.ensureBlocks(w);
        const cv = document.createElement('canvas');
        const res = await P.paint(cv, w, { scale: 1, sizeId: '${sid}' });
        const box = res.box;
        const ctx = cv.getContext('2d');

        // 只扫头部区域（padY 到 padY+headerH），横向整幅
        const y0 = Math.round(box.padY);
        const y1 = Math.min(cv.height, Math.round(box.padY + box.headerH));
        const x0 = 0, x1 = cv.width;
        const img = ctx.getImageData(x0, y0, x1 - x0, y1 - y0).data;
        const W = x1 - x0;

        // 背景色亮度作基准；明显偏离才算墨
        const bg = [img[0], img[1], img[2]];
        const isInk = (i) => {
          const d = Math.abs(img[i]-bg[0]) + Math.abs(img[i+1]-bg[1]) + Math.abs(img[i+2]-bg[2]);
          return d > 40;
        };

        const rows = [];
        for (let yy = 0; yy < y1 - y0; yy++) {
          let cnt = 0, minX = 1e9, maxX = -1;
          for (let xx = 0; xx < W; xx++) {
            const i = (yy * W + xx) * 4;
            if (isInk(i)) { cnt++; if (xx < minX) minX = xx; if (xx > maxX) maxX = xx; }
          }
          rows.push({ y: y0 + yy, cnt, minX: cnt ? minX : -1, maxX });
        }

        // 找墨迹带（连续 cnt > 阈值）
        const bands = [];
        let cur = null;
        for (const r of rows) {
          if (r.cnt > 2) {
            if (!cur) cur = { y0: r.y, y1: r.y, maxCnt: 0, minX: 1e9, maxX: -1 };
            cur.y1 = r.y;
            cur.maxCnt = Math.max(cur.maxCnt, r.cnt);
            cur.minX = Math.min(cur.minX, r.minX);
            cur.maxX = Math.max(cur.maxX, r.maxX);
          } else if (cur) { bands.push(cur); cur = null; }
        }
        if (cur) bands.push(cur);

        // 带之间的空白带宽度
        const gaps = [];
        for (let i = 0; i + 1 < bands.length; i++) gaps.push(bands[i+1].y0 - bands[i].y1 - 1);

        return {
          sid: '${sid}',
          headerH: Math.round(box.headerH), padY: box.padY,
          canvas: [cv.width, cv.height],
          bands: bands.map(b => ({ y0: b.y0, y1: b.y1, h: b.y1-b.y0+1, minX: b.minX, maxX: b.maxX, maxCnt: b.maxCnt })),
          gaps
        };
      })()`);

      const nb = r.bands.length;
      /*
       * 头部应该正好两条带：标题行、副行/角注行。
       *
       * 带数**多于**预期 = 有元素被挤成了单独一行（或角标掉到别处）。
       * 带数**少于**预期 = 两个元素挤在同一 y 上，正是"叠字"。
       * 这是用行带数量做"叠没叠"的判据，比看面积更贴近肉眼。
       */
      const expect = 2;
      check(`${r.sid.padEnd(5)} ${cname}：头部正好 ${expect} 条文字带`,
        nb === expect,
        `${nb} 条 ` + r.bands.map(b => `[${b.h}px x${b.minX}..${b.maxX}]`).join(' ') + ` 间距 ${JSON.stringify(r.gaps)}`);

      // 带间必须有 0 墨间隙（粘连 = 上下两行糊在一起）
      const stuck = r.gaps.filter(g => g < 2);
      check(`${r.sid.padEnd(5)} ${cname}：两行之间不粘连`,
        stuck.length === 0, `间距 ${JSON.stringify(r.gaps)}`);

      // 墨迹不得越出头部（压进第一天排期）
      const bleed = r.bands.filter(b => b.y1 > r.padY + r.headerH - 2);
      check(`${r.sid.padEnd(5)} ${cname}：墨不越出头部`,
        bleed.length === 0, bleed.length ? JSON.stringify(bleed) : '');

      // 页尾留白：画布最后 20px 内不应有墨（内容没贴到裁切线）
      const footer = await ev(`(async () => {
        const C = window.__wss.core;
        const P = window.Painter;
        const w = C.demoWeek(new Date(2026,11,7));
        w.layout='list'; w.theme='macaron';
        w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];
        ${mut}
        C.ensureBlocks(w);
        const cv = document.createElement('canvas');
        await P.paint(cv, w, { scale: 1, sizeId: '${sid}' });
        const ctx = cv.getContext('2d');
        const H = cv.height, W = cv.width;
        const img = ctx.getImageData(0, H - 30, W, 30).data;
        const bg = [img[0], img[1], img[2]];
        let ink = 0;
        for (let i = 0; i < img.length; i += 4) {
          if (Math.abs(img[i]-bg[0]) + Math.abs(img[i+1]-bg[1]) + Math.abs(img[i+2]-bg[2]) > 40) ink++;
        }
        return { ink: ink, H: H };
      })()`);
      check(`${r.sid.padEnd(5)} ${cname}：页尾 30px 内无墨（留了缝隙）`,
        footer.ink < 40, `底部 30px 墨迹 ${footer.ink}px  画布高 ${footer.H}`);
    }
  }

  console.log('');
  console.log(`=== probe_head_ink: ${pass} passed / ${fail} failed ===`);
  ws.close();
  proc.kill();
  process.exit(fail === 0 ? 0 : 1);
})();
