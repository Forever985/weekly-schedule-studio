/* doc-time.js — 时间区间 / 时长 / 播休切换 / 复制 / 模版
 *
 * 用法：node tools/doc-time.js
 *
 * 这一组全是"用户真会点"的操作，所以尽量走真实的 DOM 事件，
 * 而不是直接改数据 —— 直接改数据会绕过 touch() 那条路径，
 * 而这一轮修的 bug 恰好都出在那条路径上。
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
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
  if (!ok) { console.error('CDP 超时（有 exe 已开着？程序是单实例）'); proc.kill(); process.exit(1); }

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
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  /* ============================================ 1. 数据层的时间工具 */
  const calc = await evalJs(`(() => {
    const C = window.__wss.core;
    return {
      d1: C.durationMin({ time: '20:00', endTime: '23:00' }),
      d2: C.durationMin({ time: '23:00', endTime: '01:00' }),   // 跨零点
      d3: C.durationMin({ time: '20:00', endTime: '' }),        // 只有开播
      t1: C.timeRangeText({ time: '20:00', endTime: '23:00' }),
      t2: C.timeRangeText({ time: '23:00', endTime: '01:00' }),
      t3: C.timeRangeText({ time: '20:00' }),
      add1: C.addDuration('22:00', 180),
      add2: C.addDuration('23:30', 120),
      txt1: C.durationText(150),
      txt2: C.durationText(180)
    };
  })()`);

  check('时长计算：20:00→23:00 是 180 分钟', calc.d1 === 180, String(calc.d1));
  check('时长计算：23:00→01:00 按跨零点算 120 分钟', calc.d2 === 120, String(calc.d2));
  check('只有开播时间时时长返回 null（不瞎算）', calc.d3 === null, String(calc.d3));
  check('区间文字：20:00–23:00', calc.t1 === '20:00–23:00', calc.t1);
  check('区间文字：跨零点带 ⁺¹ 标记', calc.t2 === '23:00–01:00⁺¹', calc.t2);
  check('区间文字：没下播就只写开播', calc.t3 === '20:00', calc.t3);
  check('加时长：22:00 + 3h = 01:00（跨零点）', calc.add1 === '01:00', calc.add1);
  check('加时长：23:30 + 2h = 01:30', calc.add2 === '01:30', calc.add2);
  check('时长文案：150 分 → 2 小时 30 分', calc.txt1 === '2 小时 30 分', calc.txt1);
  check('时长文案：180 分 → 3 小时（不写多余的 0 分）', calc.txt2 === '3 小时', calc.txt2);

  /* ============================================ 2. 时间输入框真的在 */
  await evalJs(`(() => {
    const W = window.__wss, C = W.core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.days[0].off = false;
    w.days[0].sessions = [C.emptySession('talk')];
    W.setWeek(w);
    return true;
  })()`);
  await sleep(300);
  // 展开第一天
  await evalJs(`new Promise(r => {
    const h = document.querySelectorAll('#dayList .day .day-head')[0];
    if (h) h.click();
    setTimeout(() => r(1), 260);
  })`);

  const fields = await evalJs(`(() => {
    const card = document.querySelector('#dayList .entry-card');
    if (!card) return { missing: true };
    return {
      start: !!card.querySelector('[data-role="time"]'),
      end: !!card.querySelector('[data-role="endTime"]'),
      quick: card.querySelectorAll('.timefield-quick .durbtn').length
    };
  })()`);
  check('有开播时间输入框', fields && fields.start === true, String(fields && fields.start));
  check('有下播时间输入框', fields && fields.end === true, String(fields && fields.end));
  check('有快捷时长按钮（含管理按钮）', fields && fields.quick >= 3, `${fields && fields.quick} 个`);

  /* ============================================ 3. 快捷时长按钮真的算出下播 */
  const quickRes = await evalJs(`(() => {
    const card = document.querySelector('#dayList .entry-card');
    const iS = card.querySelector('[data-role="time"]');
    iS.focus();
    iS.value = '20:00';
    iS.dispatchEvent(new Event('input', { bubbles: true }));

    // 点第一个快捷时长（默认 1 小时）
    const btns = card.querySelectorAll('.timefield-quick .durbtn');
    let clicked = '';
    for (const b of btns) {
      if (b.classList.contains('is-more')) continue;
      clicked = b.textContent;
      b.click();
      break;
    }
    const iE = card.querySelector('[data-role="endTime"]');
    const tag = card.querySelector('.timefield-dur');
    const w = window.__wss.getWeek();
    return {
      clicked,
      startVal: iS.value,
      endVal: iE.value,
      durText: tag ? tag.textContent : '',
      data: w.days[0].sessions[0]
    };
  })()`);
  check('快捷时长按钮算出下播时间（20:00 +1h = 21:00）',
    quickRes && quickRes.endVal === '21:00' && quickRes.data.endTime === '21:00',
    `点了「${quickRes && quickRes.clicked}」，下播=${quickRes && quickRes.endVal}`);
  check('数据层同步写入了下播时间',
    quickRes && quickRes.data.endTime === '21:00', JSON.stringify(quickRes && quickRes.data));
  check('时长徽章显示出「1 小时」',
    quickRes && /1 小时/.test(quickRes.durText), `"${quickRes && quickRes.durText}"`);

  /* ============================================ 4. 画布上真的画出了区间 */
  const painted = await evalJs(`(async () => {
    const W = window.__wss, C = W.core, P = window.Painter;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.layout = 'list';
    w.days[0].off = false;
    w.days[0].sessions = [Object.assign(C.emptySession('game'),
      { time: '20:00', endTime: '23:00', title: '区间测试' })];
    C.ensureBlocks(w);

    const cv = document.createElement('canvas');
    await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });

    // 用 fillText 的调用记录判断画了什么，比抠像素可靠
    const seen = [];
    const old = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (t) {
      seen.push(String(t));
      return old.apply(this, arguments);
    };
    await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    CanvasRenderingContext2D.prototype.fillText = old;

    return {
      hasRange: seen.some(t => t.indexOf('20:00') >= 0 && t.indexOf('23:00') >= 0),
      hasSingle: seen.some(t => t === '20:00'),
      samples: seen.filter(t => /\\d\\d:\\d\\d/.test(t)).slice(0, 6)
    };
  })()`);

  check('画布上画的是时间区间（20:00–23:00）',
    painted && painted.hasRange === true,
    `看到的：${JSON.stringify(painted && painted.samples)}`);

  /* ============================================ 5. 播/休 切换的高亮 */
  const switchRes = await evalJs(`new Promise(async res => {
    const W = window.__wss, C = W.core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.days[0].off = false;
    W.setWeek(w);
    await new Promise(r => setTimeout(r, 200));

    const read = () => {
      const node = document.querySelectorAll('#dayList .day')[0];
      const bs = node.querySelectorAll('.day-switch button');
      return {
        live: bs[0] ? bs[0].classList.contains('on') : null,
        off: bs[1] ? bs[1].classList.contains('on') : null,
        dayOff: W.getWeek().days[0].off
      };
    };
    const before = read();

    // 点「休」
    const node = document.querySelectorAll('#dayList .day')[0];
    const btnOff = node.querySelectorAll('.day-switch button')[1];
    btnOff.click();
    await new Promise(r => setTimeout(r, 220));
    const afterOff = read();

    // 再点回「播」
    const node2 = document.querySelectorAll('#dayList .day')[0];
    const btnLive = node2.querySelectorAll('.day-switch button')[0];
    btnLive.click();
    await new Promise(r => setTimeout(r, 220));
    const afterLive = read();

    res({ before, afterOff, afterLive });
  })`);

  check('初始：「播」高亮、「休」不亮',
    switchRes.before.live === true && switchRes.before.off === false,
    `播=${switchRes.before.live} 休=${switchRes.before.off}`);
  check('点「休」之后：高亮立刻换到「休」（不用收起展开）',
    switchRes.afterOff.off === true && switchRes.afterOff.live === false,
    `播=${switchRes.afterOff.live} 休=${switchRes.afterOff.off}，数据 off=${switchRes.afterOff.dayOff}`);
  check('点回「播」之后：高亮又换回来',
    switchRes.afterLive.live === true && switchRes.afterLive.off === false,
    `播=${switchRes.afterLive.live} 休=${switchRes.afterLive.off}，数据 off=${switchRes.afterLive.dayOff}`);

  /* ============================================ 6. 复制到其他天 */
  const copyRes = await evalJs(`new Promise(async res => {
    const W = window.__wss, C = W.core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.days.forEach((d, i) => {
      d.off = false;
      d.sessions = [Object.assign(C.emptySession('game'),
        { time: '20:00', title: '第' + (i + 1) + '天' })];
    });
    // 第一天放两场，验证多场也能整份复制
    w.days[0].sessions = [
      Object.assign(C.emptySession('game'), { time: '14:00', title: '下午场' }),
      Object.assign(C.emptySession('sing'), { time: '20:00', endTime: '23:00', title: '晚间歌回' })
    ];
    W.setWeek(w);
    await new Promise(r => setTimeout(r, 220));

    // 展开第一天
    const h = document.querySelectorAll('#dayList .day .day-head')[0];
    h.click();
    await new Promise(r => setTimeout(r, 260));

    // 找「复制到其他天」按钮并点开
    const cpBtn = document.querySelector('#dayList .entry-copy');
    if (!cpBtn) { res({ noBtn: true }); return; }
    cpBtn.click();
    await new Promise(r => setTimeout(r, 250));

    const pop = document.querySelector('.copypop');
    if (!pop) { res({ noPop: true }); return; }

    // 勾选第 2、3 天（列表里排除自己之后的第 1、2 项）
    const boxes = Array.from(pop.querySelectorAll('.copypop-row input'));
    boxes[0].checked = true; boxes[0].dispatchEvent(new Event('change'));
    boxes[1].checked = true; boxes[1].dispatchEvent(new Event('change'));

    const go = pop.querySelector('.copypop-acts .primary');
    go.click();
    await new Promise(r => setTimeout(r, 300));

    const w2 = W.getWeek();
    res({
      ok: true,
      d1: w2.days[1].sessions.map(s => s.time + '/' + s.title),
      d2: w2.days[2].sessions.map(s => s.time + '/' + s.title),
      d3: w2.days[3].sessions.map(s => s.time + '/' + s.title),
      // 深拷贝检查：改新天不该影响原天
      shared: (() => {
        w2.days[1].sessions[0].title = '改过的';
        return w2.days[0].sessions[0].title;
      })()
    });
  })`);

  check('「复制到其他天」按钮存在且能打开', copyRes && copyRes.ok === true,
    JSON.stringify(copyRes && { noBtn: copyRes.noBtn, noPop: copyRes.noPop }));
  check('复制后目标日是两场（多场也整份复制）',
    copyRes.ok && copyRes.d1.length === 2,
    copyRes.ok ? JSON.stringify(copyRes.d1) : '');
  check('复制保留时间与下播时间',
    copyRes.ok && copyRes.d1.some(x => x.indexOf('20:00') === 0),
    copyRes.ok ? JSON.stringify(copyRes.d1) : '');
  check('没勾选的那天不受影响',
    copyRes.ok && copyRes.d3[0].indexOf('第4天') > 0,
    copyRes.ok ? JSON.stringify(copyRes.d3) : '');
  check('复制是深拷贝（改目标天不影响原天）',
    copyRes.ok && copyRes.shared === '下午场',
    copyRes.ok ? `原天标题变成「${copyRes.shared}」` : '');

  /* ============================================ 7. 模版 */
  const tplRes = await evalJs(`new Promise(async res => {
    const W = window.__wss, C = W.core;
    // 清空模版，从干净状态开始
    C.saveTemplates([]);

    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.title = '模版源';
    w.days[0].off = false;
    w.days[0].sessions = [Object.assign(C.emptySession('game'),
      { time: '20:00', endTime: '23:00', title: '固定档' })];
    W.setWeek(w);
    await new Promise(r => setTimeout(r, 220));

    const btn = document.querySelector('#btnTpl');
    if (!btn) { res({ noBtn: true }); return; }
    btn.click();
    await new Promise(r => setTimeout(r, 250));

    const pop = document.querySelector('.tplpop');
    if (!pop) { res({ noPop: true }); return; }

    const inp = pop.querySelector('.tpl-save .input');
    inp.value = '我的常用周';
    pop.querySelector('.tpl-save .primary').click();
    await new Promise(r => setTimeout(r, 250));

    const saved = C.loadTemplates();

    // 改掉当前周，再套用模版，看能不能还原
    const w2 = W.getWeek();
    w2.days[0].sessions[0].title = '被改坏了';
    w2.days[0].sessions[0].time = '08:00';
    W.setWeek(w2);
    await new Promise(r => setTimeout(r, 200));

    const tpl = C.loadTemplates()[0];
    const applied = C.applyTemplate(tpl, W.getWeek());

    res({
      ok: true,
      count: saved.length,
      name: saved[0] && saved[0].name,
      // 模板里不该带日期
      noDate: saved[0] ? (saved[0].week.start === undefined) : null,
      // 模板里不该带立绘
      noPortrait: saved[0] ? (saved[0].week.portraitDataUrl === undefined) : null,
      appliedTitle: applied && applied.days[0].sessions[0].title,
      appliedTime: applied && applied.days[0].sessions[0].time,
      appliedStart: applied && applied.start,
      keepDate: applied && applied.start === '2026-11-30'
    });
  })`);

  check('模版按钮存在且能打开面板', tplRes && tplRes.ok === true,
    JSON.stringify(tplRes && { noBtn: tplRes.noBtn, noPop: tplRes.noPop }));
  check('存模版成功（列表里有 1 个）', tplRes.ok && tplRes.count === 1,
    `${tplRes && tplRes.count} 个，名字「${tplRes && tplRes.name}」`);
  check('模版不带日期（换周也能用）', tplRes.ok && tplRes.noDate === true,
    String(tplRes && tplRes.noDate));
  check('模版不带立绘（体积与个人化）', tplRes.ok && tplRes.noPortrait === true,
    String(tplRes && tplRes.noPortrait));
  check('套用模版还原了内容',
    tplRes.ok && tplRes.appliedTitle === '固定档' && tplRes.appliedTime === '20:00',
    `${tplRes && tplRes.appliedTime} / ${tplRes && tplRes.appliedTitle}`);
  check('套用模版保留当前周日期（不跳周）',
    tplRes.ok && tplRes.keepDate === true,
    `start=${tplRes && tplRes.appliedStart}`);

  /* ============================================ 8. 常用时长增删 */
  const durRes = await evalJs(`(() => {
    const C = window.__wss.core;
    const before = C.loadDurations();
    const saved = C.saveDurations([60, 90, 90, 240, -5, 99999]);
    const after = C.loadDurations();
    C.saveDurations(before);   // 还原，别把用户数据搞乱
    return { before, saved, after };
  })()`);

  check('常用时长：负数和超范围值被丢掉',
    durRes && durRes.after.every(v => v > 0 && v <= 1440),
    JSON.stringify(durRes && durRes.after));
  check('常用时长：重复值被合并',
    durRes && durRes.after.filter(v => v === 90).length === 1,
    JSON.stringify(durRes && durRes.after));
  check('常用时长：按长短排序',
    durRes && JSON.stringify(durRes.after) === JSON.stringify([...durRes.after].sort((a, b) => a - b)),
    JSON.stringify(durRes && durRes.after));

  console.log(`\n=== ${pass} passed / ${fail} failed ===`);

  ws.close(); await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});