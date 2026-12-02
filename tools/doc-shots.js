/* doc-shots.js — 给每种文档类型出一张图，人工过一眼
 * 用法：node tools/doc-shots.js   → tools/out/docs/*.png
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const OUT = path.join(__dirname, 'out', 'docs');
const PORT = 9342;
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
  fs.mkdirSync(OUT, { recursive: true });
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
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  const res = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;

    // 每种类型写一份像样的示例，而不是占位符，才看得出真实观感
    const SAMPLES = {
      weekly: {
        title: '本周周表', subtitle: '固定档：周三 / 周六 20:00', handle: '@星野_Channel',
        rows: [
          ['20:00', 'talk', '上周回顾 + 下周规划', '', false, false],
          ['21:00', 'sing', '点歌开放', '弹幕点歌', false, false],
          ['', 'rest', '休息', '', true, false],
          ['20:00', 'game', '新作首发', '首发', false, true],
          ['22:00', 'collab', '双人联动', '嘉宾待定', false, false],
          ['20:00', 'talk', '生日回 · 一起过', '生日回', false, true],
          ['', 'rest', '休息', '', true, false]
        ]
      },
      notice: {
        title: '停播公告', subtitle: '下周恢复，请看下面的说明', handle: '@星野_Channel',
        rows: [
          ['', 'talk', '本周末两场直播暂停', '', false, true],
          ['', 'talk', '设备返修，已送厂', '预计 5 天', false, false],
          ['', 'talk', '录播会照常上传', '', false, false],
          ['', 'talk', '有变动第一时间在动态通知', '', false, false]
        ]
      },
      promo: {
        title: '新曲首发企划', subtitle: '12.20 20:00 首播', handle: '@星野_Channel',
        rows: [
          ['20:00', 'sing', '原创曲《夜行》首播', '', false, true],
          ['20:30', 'talk', '创作幕后聊一聊', '', false, false],
          ['21:00', 'collab', '连线合作歌手', '嘉宾：雨宫', false, false],
          ['21:40', 'sing', '现场翻唱三首', '', false, false]
        ]
      },
      life: {
        title: '最近', subtitle: '一些不太重要的日常', handle: '@星野_Channel',
        rows: [
          ['', 'talk', '搬家了，新房间有个大窗户', '', false, false],
          ['', 'talk', '养了一株薄荷，还活着', '', false, false],
          ['', 'talk', '在补《葬送的芙莉莲》', '', false, false],
          ['', 'talk', '嗓子好多了，谢谢关心', '', false, true]
        ]
      },
      list: {
        title: '本月歌单', subtitle: '循环最多的六首', handle: '@星野_Channel',
        rows: [
          ['', 'sing', '夜行', '原创', false, true],
          ['', 'sing', 'ハルジオン', '翻唱', false, false],
          ['', 'sing', '群青', '翻唱', false, false],
          ['', 'sing', 'Lemon', '翻唱', false, false],
          ['', 'sing', '打上花火', '双人版', false, false],
          ['', 'sing', '千本樱', '快版', false, false]
        ]
      }
    };

    const out = [];
    for (const d of C.DOC_TYPES) {
      const s = SAMPLES[d.key];
      const w = C.createWeek(new Date(2026, 11, 15), d.key);
      w.title = s.title; w.subtitle = s.subtitle; w.handle = s.handle;
      w.days = s.rows.map((r, i) => ({
        dow: i, time: r[0], type: r[1], title: r[2], note: r[3], off: r[4], highlight: r[5]
      }));
      // 每种都在 landscape 与 portrait 各出一张——横竖是两种排版逻辑
      for (const size of ['landscape', 'portrait']) {
        const cv = document.createElement('canvas');
        await P.paint(cv, w, { scale: 1, sizeId: size });
        out.push({
          file: d.key + '_' + size + '.png',
          data: cv.toDataURL('image/png')
        });
      }
    }
    return out;
  })()`);

  for (const c of res) {
    const buf = Buffer.from(c.data.split(',')[1], 'base64');
    fs.writeFileSync(path.join(OUT, c.file), buf);
    console.log(`${c.file.padEnd(24)} ${String(Math.round(buf.length / 1024)).padStart(5)} KB`);
  }

  ws.close(); await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  // 异常退出也要收尸体，否则 exe 留在后台，用户下次还得自己找进程杀
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});
