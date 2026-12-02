/* doc-validate.js — 锁住「填了时间，界面还说你没填」这一类假报错
 *
 * 用法：node tools/doc-validate.js
 *
 * 用户报的原话是两句：
 *   「bug就是我明明写了时间，它和我说我没写时间」
 *   「但是收起来之后又不报错了。」
 *
 * 这两句合起来就是一个非常精确的定位：**数据对了，派生显示没跟上**。
 * 收起再展开之所以"好了"，是因为那条路径会全量重建 DOM；
 * 而打字走的是 touch()，它刻意不重建列表（要保住输入焦点），
 * 于是展开体里那些由数据算出来的东西（提示行文案、输入框红框）
 * 就停在旧状态。
 *
 * 所以这里不测"某个元素有没有红"，而是测三件事：
 *   1. 打字之后，画布/摘要/提示行/红框**四个出口是否同一个说法**
 *   2. 打字后的状态，与"收起再展开"之后的状态是否一致（这就是用户的自检法）
 *   3. 一天多场时，错误只标在真正有问题的那一场上
 *
 * 只测视觉截图看不出这些 —— 截图是静止的，而这个 bug 只在某个
 * 操作序列的中间态出现。
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9341;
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
  if (!ok) { console.error('CDP 超时（是不是有个 exe 已经开着？程序是单实例）'); proc.kill(); process.exit(1); }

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
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  /* ------------------------------------------------ 1. 构造一个"没填时间"的干净场景 */
  const setup = await evalJs(`(() => {
    const W = window.__wss;
    const C = W.core;

    // 从空白周表起手，避免示范数据里的既有内容干扰判断
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;

    // 第一天一场，时间和标题都空 —— 这就是"会被报错"的状态
    w.days[0].off = false;
    w.days[0].sessions = [C.emptySession('talk')];
    // 第二天给一个正常的时间，用来对照"好的行不该被牵连"
    w.days[1].off = false;
    w.days[1].sessions = [Object.assign(C.emptySession('talk'), { time: '20:00', title: '正常一行' })];
    // 第三天一天两场，第一场有时间、第二场没有，用来验"只标有错的那一场"
    w.days[2].off = false;
    w.days[2].sessions = [
      Object.assign(C.emptySession('talk'), { time: '14:00', title: '下午聊' }),
      Object.assign(C.emptySession('game'), { time: '', title: '晚上游戏' })
    ];

    W.setWeek(w);
    return { days: w.days.length, hasTime: C.docUsesTime(w) };
  })()`);

  check('构造场景成功（周表，含时间列）', setup && setup.hasTime === true, `共 ${setup && setup.days} 天`);

  /*
   * 展开第 1 天 —— 必须真的点一下头部，走用户那条路径。
   * 展开状态存在 ui.js 的模块内变量里（openDow），没法从外面直接设，
   * 而且"点开"本身也在要测的操作序列里，绕过去就不是用户看到的那个流程了。
   */
  await evalJs(`new Promise(res => {
    const head = document.querySelectorAll('#dayList .day .day-head')[0];
    if (head) head.click();
    setTimeout(() => res(true), 260);
  })`);

  /*
   * 读一个"行的说法"——把四个出口的结论一次性取回来。
   *
   * 为什么要把它们打包成一个对象：这个 bug 的本质就是"四个出口不一致"，
   * 所以断言必须围绕"它们是否同口径"，而不是逐个元素去点。
   */
  const readRow = dayIdx => evalJs(`(() => {
    const W = window.__wss;
    const C = W.core;
    const w = W.getWeek();
    const d = w.days[${dayIdx}];
    const node = document.querySelectorAll('#dayList .day')[${dayIdx}];
    if (!node) return { missing: true };

    const issues = C.rowIssues(w, d);
    const errs = issues.filter(x => x.level === 'error');

    const cards = Array.from(node.querySelectorAll('.entry-card'));

    /*
     * 提示行"应该"写什么 —— 由数据层推出来。
     * 这样断言就不必去猜"填了时间之后下一句该轮到哪条"，
     * 而是直接问：界面说的和体检结论是不是同一件事。
     * 这才是这个 bug 的不变量 —— 具体文案会随着内容推进而变，
     * 但"界面 == 数据"任何时候都必须成立。
     */
    const expectStatus = issues.length
      ? ((errs.length ? '✕ ' : '! ') + issues[0].msg)
      : '✓ 这一行没问题';

    return {
      // 出口 A：数据层体检结论（这是"真相"）
      truthHasTime: errs.some(x => x.field === 'time'),
      expectStatus,
      // 出口 B：底部提示行
      statusText: (node.querySelector('.day-status') || {}).textContent || '',
      statusBad: !!(node.querySelector('.day-status') || {}).classList
        && node.querySelector('.day-status').classList.contains('bad'),
      // 出口 C：各行时间框的红框
      timeErrs: cards.map(c => {
        const i = c.querySelector('[data-role="time"]');
        return i ? i.classList.contains('err') : null;
      }),
      // 出口 D：输入框里实际的字符串
      timeValues: cards.map(c => {
        const i = c.querySelector('[data-role="time"]');
        return i ? i.value : null;
      }),
      // 头部标记
      hasErr: node.classList.contains('has-err'),
      dayTimes: (d.sessions || []).map(s => s.time || '')
    };
  })()`);

  /* ------------------------------------------------ 2. 初始状态：该报错就报错 */
  let r0 = await readRow(0);
  check('初始：第 1 天确实缺时间（数据层）', r0.truthHasTime === true, `时间值=${JSON.stringify(r0.dayTimes)}`);
  check('初始：提示行说的是没填时间',
    /没填开播时间/.test(r0.statusText) && r0.statusBad === true, `"${r0.statusText}"`);
  check('初始：时间框是红的', r0.timeErrs[0] === true, JSON.stringify(r0.timeErrs));
  check('初始：头部有错误标记', r0.hasErr === true, String(r0.hasErr));

  /* ------------------------------------------------ 3. 关键动作：真的把时间打进去 */
  /*
   * 用真实键盘事件走一遍，而不是直接改数据。
   * 直接改数据的话，走的是"外部注入"路径，会调 renderDayList 全量重建，
   * 恰好绕过 touch() —— 那正好测不到这个 bug。
   */
  const typed = await evalJs(`(() => {
    const node = document.querySelectorAll('#dayList .day')[0];
    const inp = node.querySelector('[data-role="time"]');
    if (!inp) return { ok: false, why: 'no input' };
    inp.focus();
    inp.value = '20:00';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, value: inp.value, focused: document.activeElement === inp };
  })()`);

  check('输入 20:00 成功且焦点没被打断', typed && typed.ok && typed.value === '20:00' && typed.focused === true,
    JSON.stringify(typed));

  let r1 = await readRow(0);
  check('打完字：数据层不再有"没填时间"', r1.truthHasTime === false, `时间值=${JSON.stringify(r1.dayTimes)}`);
  /*
   * 提示行必须立刻改口。
   *
   * 注意不能断言"变成 ✓ 没问题" —— 这一天标题也还空着，所以正确的
   * 下一句话是「没填内容」。断言的是"界面说法 == 体检结论"，
   * 也就是提示行跟着数据往前走了，而不是卡在上一句。
   */
  check('打完字：提示行立刻跟上数据（不再停在"没填时间"）',
    r1.statusText === r1.expectStatus && !/没填开播时间/.test(r1.statusText),
    `"${r1.statusText}"（应为 "${r1.expectStatus}"）`);
  check('打完字：时间框的红框消失', r1.timeErrs[0] === false, JSON.stringify(r1.timeErrs));

  /* ------------------------------------------------ 4. 对照：收起再展开是否一致 */
  /*
   * 这是用户自己找到的判据：「收起来之后又不报错了」。
   * 既然展示一遍就正常，那"正常"就是标准答案 —— 打字后的状态必须和它一样。
   * 只要这里对不上，说明还没真正修好，只是碰巧某个时序对了。
   */
  const collapseExpand = await evalJs(`(() => {
    const node = document.querySelectorAll('#dayList .day')[0];
    const head = node.querySelector('.day-head');
    head.click();   // 收起
    return new Promise(res => setTimeout(() => {
      const n2 = document.querySelectorAll('#dayList .day')[0];
      n2.querySelector('.day-head').click();  // 再展开
      setTimeout(() => res(true), 220);
    }, 220));
  })()`);

  let r2 = await readRow(0);
  check('收起再展开：提示行与打字后一致',
    r2.statusText === r1.statusText, `"${r1.statusText}" vs "${r2.statusText}"`);
  check('收起再展开：红框状态与打字后一致',
    JSON.stringify(r2.timeErrs) === JSON.stringify(r1.timeErrs),
    `${JSON.stringify(r1.timeErrs)} vs ${JSON.stringify(r2.timeErrs)}`);

  /* ------------------------------------------------ 5. 反方向：把时间删掉也要立刻变红 */
  const cleared = await evalJs(`(() => {
    const node = document.querySelectorAll('#dayList .day')[0];
    const inp = node.querySelector('[data-role="time"]');
    inp.focus();
    inp.value = '';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    return { value: inp.value };
  })()`);

  let r3 = await readRow(0);
  check('删掉时间：数据层重新报缺时间', r3.truthHasTime === true, `时间值=${JSON.stringify(r3.dayTimes)}`);
  check('删掉时间：提示行立刻变回"没填开播时间"',
    /没填开播时间/.test(r3.statusText) && r3.statusBad === true, `"${r3.statusText}"`);
  check('删掉时间：红框立刻回来', r3.timeErrs[0] === true, JSON.stringify(r3.timeErrs));

  /*
   * 根不变量：不管处在哪个瞬间，界面说法都必须等于体检结论。
   *
   * 上面每条断言都是"某个具体操作之后应该是什么样"，
   * 这条不看操作，只看一致性 —— 只要哪天又有人在某条路径里
   * 漏刷了某一处，这里就会响。
   */
  const consistent = [r0, r1, r2, r3].every(r => r.statusText === r.expectStatus);
  check('任何时刻：提示行文案都等于体检结论（界面不撒谎）', consistent,
    [r0, r1, r2, r3].map(r => `"${r.statusText}"="${
      (r.statusText === r.expectStatus) ? '✓' : r.expectStatus}")`).join(' | '));

  /* ------------------------------------------------ 6. 一天两场：只标真正有错的那一场 */
  const r4 = await readRow(2);
  check('一天两场：第 1 场（14:00）不标红', r4.timeErrs[0] === false, JSON.stringify(r4.timeErrs));
  check('一天两场：第 2 场（空）标红', r4.timeErrs[1] === true, JSON.stringify(r4.timeErrs));
  check('一天两场：提示行点名是第 2 场',
    /第 2 场/.test(r4.statusText), `"${r4.statusText}"`);

  /* ------------------------------------------------ 7. 没有时间列的文档不该出现红框 */
  const noTime = await evalJs(`(() => {
    const W = window.__wss;
    const C = W.core;
    const w = C.createWeek(new Date(2026, 11, 1), 'notice');
    w.isDemo = false;
    w.days[0].off = false;
    w.days[0].sessions = [C.emptySession('talk')];
    W.setWeek(w);
    // 公告没有时间列，按同样的方式展开第 1 天看输入框数量
    const head = document.querySelectorAll('#dayList .day .day-head')[0];
    if (head) head.click();
    return {
      hasTime: C.docUsesTime(w),
      inputs: 0,
      errs: 0
    };
  })()`);

  /*
   * 展开是异步的（点完要等 renderDayList 跑完），所以这里再等一拍，
   * 然后重新数一遍输入框。上面那次 return 只是先把文档类型切过去。
   */
  await sleep(320);
  const noTime2 = await evalJs(`(() => ({
    hasTime: window.__wss.core.docUsesTime(window.__wss.getWeek()),
    inputs: document.querySelectorAll('#dayList [data-role="time"]').length,
    errs: document.querySelectorAll('#dayList .entry-card [data-role="time"].err').length
  }))()`);

  check('公告（无时间列）：根本不出现时间输入框',
    noTime2 && noTime2.hasTime === false && noTime2.inputs === 0,
    `hasTime=${noTime2 && noTime2.hasTime}, 输入框 ${noTime2 && noTime2.inputs} 个`);
  check('公告：不会凭空出现红框', noTime2 && noTime2.errs === 0, `${noTime2 && noTime2.errs} 个`);

  console.log(`\n=== ${pass} passed / ${fail} failed ===`);

  ws.close(); await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});