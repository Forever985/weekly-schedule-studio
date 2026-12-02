/* render-suite.js — 批量渲染抽样，供 check_render.py 做像素断言
 *
 * 用法（在仓库根目录）：
 *   node tools/render-suite.js     → 输出到 tools/out/renders/ 与 tools/out/boxes.json
 *   python tools/check_render.py   → 逐张校验
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const OUTDIR = path.join(__dirname, 'out');
const RENDERDIR = path.join(OUTDIR, 'renders');
const PORT = 9337;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 覆盖：主要尺寸 × 三种版式 × 亮/暗主题
const CASES = [
  { size: 'landscape', layout: 'list',    theme: 'macaron' },
  { size: 'landscape', layout: 'list',    theme: 'ink' },
  { size: 'landscape', layout: 'card',    theme: 'mint' },
  { size: 'landscape', layout: 'minimal', theme: 'neon' },
  { size: 'portrait',  layout: 'list',    theme: 'mint' },
  { size: 'portrait',  layout: 'minimal', theme: 'paper' },
  { size: 'portrait', layout: 'list',    theme: 'ink' },
  { size: 'portrait', layout: 'card',    theme: 'macaron' },
  { size: 'square',  layout: 'list',    theme: 'mint' },
  { size: 'square',  layout: 'minimal', theme: 'ink' },
];

function getJSON(p) {
  return new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${PORT}${p}`, r => {
      let b = '';
      r.on('data', d => b += d);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

(async () => {
  if (!fs.existsSync(EXE)) {
    console.error('找不到 dist/WeeklyScheduleStudio.exe，先运行 build.bat');
    process.exit(1);
  }
  fs.mkdirSync(RENDERDIR, { recursive: true });

  const env = Object.assign({}, process.env, {
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    // 窗口不上屏：测试在后台跑，不能弹到用户面前
    WSS_HEADLESS: '1'
  });
  const proc = spawn(EXE, [], { env, stdio: 'ignore' });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { await getJSON('/json/version'); ready = true; break; } catch (e) { await sleep(250); }
  }
  if (!ready) { console.error('CDP 超时'); proc.kill(); process.exit(1); }

  let page = null;
  for (let i = 0; i < 40; i++) {
    const list = await getJSON('/json/list');
    page = list.find(t => t.type === 'page' && t.url.includes('app.local'));
    if (page) break;
    await sleep(250);
  }
  if (!page) { console.error('页面目标缺失'); proc.kill(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map();
  ws.on('message', m => {
    const msg = JSON.parse(m);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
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
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  const spec = JSON.stringify(CASES);
  const res = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    // 用固定示范数据，而不是编辑器当前状态——
    // 后者可能是「模板新建」的空标题周，测不出文字排版的真实表现
    const base = C.demoWeek(new Date());
    const cases = ${spec};
    const out = [];
    for (const c of cases) {
      const w = JSON.parse(JSON.stringify(base));
      w.layout = c.layout;
      w.theme = c.theme;
      const box = C.computeBox(c.size, w);
      const cv = document.createElement('canvas');
      await P.paint(cv, w, { scale: 1, sizeId: c.size });
      const theme = C.THEMES.find(t => t.id === c.theme);
      out.push({
        size: c.size, layout: c.layout, theme: c.theme, themeBg: theme.bg,
        file: 'renders/' + c.size + '_' + c.layout + '_' + c.theme + '.png',
        data: cv.toDataURL('image/png'),
        box: {
          W: box.W, H: box.H, padX: box.padX, padY: box.padY,
          contentW: box.contentW, contentH: box.contentH,
          headerH: box.headerH,
          tableTop: box.tableTop || (box.padY + box.headerH),
          tableH: box.tableH, rowH: box.rowH, rowGap: box.rowGap
        }
      });
    }
    return out;
  })()`);

  const manifest = [];
  for (const c of res) {
    const buf = Buffer.from(c.data.split(',')[1], 'base64');
    fs.writeFileSync(path.join(OUTDIR, c.file), buf);
    manifest.push({
      file: c.file, size: c.size, layout: c.layout, theme: c.theme, themeBg: c.themeBg,
      box: c.box
    });
    console.log(`${c.file.padEnd(42)} ${String(Math.round(buf.length / 1024)).padStart(5)} KB`);
  }
  fs.writeFileSync(path.join(OUTDIR, 'boxes.json'), JSON.stringify(manifest, null, 1));

  console.log(`\n${manifest.length} renders written, boxes.json updated`);
  console.log('下一步：python tools/check_render.py');

  ws.close();
  await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  // 异常退出也要收尸体，否则 exe 留在后台，用户下次还得自己找进程杀
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});
