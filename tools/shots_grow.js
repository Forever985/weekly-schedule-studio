/*
 * shots_grow.js —— 出图：自动延展 + 头部避让的视觉验收。
 *
 * 断言告诉我"数字对了"，图告诉我"看着对不对"。这两件事不能互相替代：
 * 断言能保证矩形不相交，但看不出"是不是难看得不能要"。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 9361;
const OUT = path.join(__dirname, 'out', 'grow');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJSON = p => new Promise((res, rej) => {
  http.get(`http://127.0.0.1:${PORT}${p}`, r => {
    let b = ''; r.on('data', d => b += d);
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true });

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
    {
      name: 'a_plain_横向_只有排期',
      build: `const w = C.demoWeek(new Date(2026,11,7)); w.layout='list'; w.theme='macaron';
              w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];`,
      sizes: ['landscape']
    },
    {
      name: 'b_加一块文本',
      build: `const w = C.demoWeek(new Date(2026,11,7)); w.layout='list'; w.theme='macaron';
              w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];
              const t=C.addTextBlock(w); t.title='主播想说的话';
              t.body='这周有点感冒，声音可能不太稳，大家见谅。周末想聊聊新企划，也想听听你们的想法。';`,
      sizes: ['landscape']
    },
    {
      name: 'c_文本加礼物',
      build: `const w = C.demoWeek(new Date(2026,11,7)); w.layout='list'; w.theme='macaron';
              w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];
              const t=C.addTextBlock(w); t.title='主播想说的话';
              t.body='这周有点感冒，声音可能不太稳，大家见谅。周末想聊聊新企划。';
              C.ensureGiftBlock(w);
              w.gifts=[{tier:'captain',item:'生日限定舰长礼',threshold:0,deadline:'2026-12-20'},
                       {tier:'ladder',item:'冲舰 30 人解锁全员挂画',threshold:30,deadline:'2026-12-20'}];`,
      sizes: ['landscape', 'portrait']
    },
    {
      name: 'd_三块附加',
      build: `const w = C.demoWeek(new Date(2026,11,7)); w.layout='list'; w.theme='macaron';
              w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];
              const t=C.addTextBlock(w); t.title='主播想说的话';
              t.body='这周有点感冒，声音可能不太稳。';
              const t2=C.addTextBlock(w); t2.title='本周提醒'; t2.body='周四的联动改到周五同一时间，别记错啦。';
              C.ensureGiftBlock(w);
              w.gifts=[{tier:'captain',item:'生日限定舰长礼',threshold:0,deadline:'2026-12-20'}];`,
      sizes: ['landscape']
    },
    {
      name: 'e_头部三件套_超长',
      build: `const w = C.demoWeek(new Date(2026,11,7)); w.layout='list'; w.theme='macaron';
              w.blocks=[{id:'days',kind:'days'}]; w.gifts=[];
              w.title='银河奶牛放置·本周直播排期总表';
              w.event={key:'anniv',customText:'三周年纪念周',dayDow:5};
              w.subtitle='本周新增「午夜杂谈」固定档，欢迎来聊';
              w.timezoneNote='时间为 UTC+8';
              w.handle='@very_long_handle_name';`,
      sizes: ['landscape', 'portrait', 'square']
    },
    {
      name: 'f_一天三场_挤',
      build: `const w = C.createWeek(new Date(2026,11,7)); w.layout='list'; w.theme='ink';
              w.blocks=[{id:'days',kind:'days'}]; w.gifts=[]; w.title='多场测试'; w.handle='@test';
              w.days = w.days.map((d,i)=>{
                const n = (i===0||i===3) ? 3 : 1;
                d.sessions = [];
                for(let k=0;k<n;k++) d.sessions.push({time:(18+k)+':00', endTime:'', type:['game','talk','sing'][k%3], typeText:'', title:'第'+(k+1)+'场内容', note:'', highlight:false});
                return d;
              });`,
      sizes: ['landscape']
    }
  ];

  for (const c of cases) {
    for (const sid of c.sizes) {
      const dataUrl = await ev(`(async () => {
        const C = window.__wss.core;
        const P = window.Painter;
        ${c.build}
        C.ensureBlocks(w);
        const cv = document.createElement('canvas');
        const r = await P.paint(cv, w, { scale: 1, sizeId: '${sid}' });
        cv.__meta = { W: r.box.W, H: r.box.H, grown: r.box.grown };
        return { url: cv.toDataURL('image/png'), box: { W: r.box.W, H: r.box.H, grown: r.box.grown, base: r.box.baseH, capped: !!r.box.growCapped } };
      })()`);
      const file = path.join(OUT, `${c.name}_${sid}.png`);
      fs.writeFileSync(file, Buffer.from(dataUrl.url.split(',')[1], 'base64'));
      console.log(`-> ${path.basename(file)}  ${dataUrl.box.W}×${dataUrl.box.H}  grown=${dataUrl.box.grown}${dataUrl.box.capped ? ' (capped)' : ''}`);
    }
  }

  ws.close();
  proc.kill();
  console.log('\n输出目录：' + OUT);
})();
