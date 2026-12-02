/* doc-ui.js — 检查文档类型选择器在左栏里的真实尺寸与切换行为
 *
 * 用法：node tools/doc-ui.js
 *
 * 为什么必须量而不是图示：左栏只有 320~412px，
 * 五个 docbtn 竖排要保证「标签不被截断」「副信息不被挤掉」
 * 「点了真能换」。这些光看图看不出来。
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9339;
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

  /* ---------------------------------------------- 1. 选择器本身的尺寸 */
  const geo = await evalJs(`(() => {
    const rect = el => { const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const editor = document.querySelector('aside.editor');
    const host = document.querySelector('#docPick');
    if (!host) return { missing: true };
    const btns = Array.from(host.querySelectorAll('.docbtn')).map(b => {
      const bolds = b.querySelector('.doc-txt b');
      const spans = b.querySelector('.doc-txt span');
      return {
        label: bolds ? bolds.textContent : '',
        sub: spans ? spans.textContent : '',
        ...rect(b),
        labelW: bolds ? Math.round(bolds.getBoundingClientRect().width) : 0,
        // 文字是否被省略号截断
        labelClip: bolds ? bolds.scrollWidth > bolds.clientWidth + 1 : false,
        subClip: spans ? spans.scrollWidth > spans.clientWidth + 1 : false,
        on: b.classList.contains('on')
      };
    });
    return {
      editorW: Math.round(editor.clientWidth),
      editorScroll: editor.scrollWidth,
      host: rect(host),
      btns
    };
  })()`);

  check('左栏存在文档类型选择器', !geo.missing && geo.btns.length === 5,
    `${geo.btns ? geo.btns.length : 0} 个按钮`);
  check('左栏无横向滚动条', geo.editorScroll <= geo.editorW + 1,
    `${geo.editorScroll} vs ${geo.editorW}`);
  check('五个按钮都在左栏内',
    geo.btns.every(b => b.x >= 0 && b.x + b.w <= geo.editorW + 2),
    geo.btns.map(b => `${b.label}:${b.x}+${b.w}`).join(' '));
  check('按钮标签没被截断', geo.btns.every(b => !b.labelClip),
    geo.btns.map(b => `${b.label}=${b.labelW}px`).join(' '));
  check('按钮副信息没被截断', geo.btns.every(b => !b.subClip),
    geo.btns.map(b => `${b.label}「${b.sub}」`).join(' '));
  check('按钮高度足够点按（>=34px）',
    geo.btns.every(b => b.h >= 34), geo.btns.map(b => b.h).join(','));
  check('当前类型有选中态', geo.btns.filter(b => b.on).length === 1,
    geo.btns.filter(b => b.on).map(b => b.label).join(','));

  /* ---------------------------------------------- 2. 点击切换：真的换了 */
  const clickRes = await evalJs(`(async () => {
    const C = window.Core;
    const out = [];
    const btns = Array.from(document.querySelectorAll('#docPick .docbtn'));
    for (let i = 0; i < btns.length; i++) {
      btns[i].click();
      await new Promise(r => setTimeout(r, 260));
      const w = window.__wss.getWeek();
      const doc = C.docOf(w.doc);
      const heading = document.querySelector('#rowsHeading');
      const evSect = document.querySelector('#eventSect');
      const dayRows = document.querySelectorAll('#dayList .day').length;
      const badges = Array.from(document.querySelectorAll('#dayList .day-badge'))
        .map(b => b.textContent.trim());
      out.push({
        key: doc.key, label: doc.label,
        rows: w.days.length, domRows: dayRows,
        heading: heading ? heading.textContent : '',
        eventVisible: evSect ? evSect.style.display !== 'none' : null,
        eventHeading: (document.querySelector('#eventHeading') || {}).textContent || '',
        badges,
        /*
         * 有没有时间输入框，按**数据字段**判，不按标签文字判。
         *
         * --- 这条断言原来是坏的，记下来 ---
         *
         * 它原来找"label 里含『时间』二字的那个"。但周表的时间字段标签
         * 实际写的是「开播 / 下播」（第一场）和「这场时间」，从来没含过
         * 「时间」二字 —— 所以这条断言**一直**是 false，只是以前靠
         * 别的文档类型碰巧为 false 才「看起来通过」，一旦周表那一侧的
         * 判定环境变一点就立刻翻红。
         *
         * 改法：判据换成 input[data-role=time] —— 那是绑在数据字段上的，
         * 改文案不会漂移。文案对不对另有一条检查（见下），两件事分开验。
         */
        hasTimeInput: !!document.querySelector('#dayList input[data-role="time"]'),
        timeLabelShown: !!document.querySelector('#dayList input[data-role="time"]'),
        // 顺带确认标签确实在（防止字段有、标题丢了）
        timeLabelText: (() => {
          const inp = document.querySelector('#dayList input[data-role="time"]');
          const f = inp ? inp.closest('.field') : null;
          const lb = f ? f.querySelector('label') : null;
          return lb ? lb.textContent.trim() : '';
        })()
      });
    }
    return out;
  })()`);

  clickRes.forEach(r => {
    check(`点「${r.label}」真的切过去了`, r.key !== undefined && r.key !== null,
      `doc=${r.key} rows=${r.rows} DOM=${r.domRows}`);
    check(`「${r.label}」左栏行数与数据一致`, r.rows === r.domRows,
      `${r.domRows} 行`);
  });

  const weekly = clickRes.find(r => r.key === 'weekly');
  const notice = clickRes.find(r => r.key === 'notice');
  const life = clickRes.find(r => r.key === 'life');

  check('周表显示「本周七天」', weekly.heading === '本周七天', weekly.heading);
  check('公告标题变成「公告条目」', notice.heading === '公告条目', notice.heading);
  check('周表显示活动区', weekly.eventVisible === true, String(weekly.eventVisible));
  // 活动不是周表专属：公告/宣传里「新作首发」同样是这期的旗帜。
  // 所以这里验的是"换措辞"，不是"藏起来"。
  check('公告也显示活动区（换措辞不隐藏）',
    notice.eventVisible === true && notice.eventHeading === '这期的活动',
    `${notice.eventVisible} / ${notice.eventHeading}`);
  check('周表活动区标题是「本周活动」', weekly.eventHeading === '本周活动', weekly.eventHeading);
  check('生活分享隐藏活动区（最轻的随笔不挂角标）',
    life.eventVisible === false, String(life.eventVisible));
  check('周表徽章是「一二三」',
    weekly.badges.slice(0, 3).join('') === '一二三', weekly.badges.join(''));
  check('公告徽章是「0102…」',
    notice.badges.slice(0, 2).join('') === '0102', notice.badges.join(''));
  check('生活分享徽章是一个点',
    life.badges.every(b => b === '·'), life.badges.join(''));
  check('周表有时间输入框', weekly.timeLabelShown === true, String(weekly.timeLabelShown));
  check('周表时间字段带标签', /播|时间/.test(weekly.timeLabelText || ''),
    `「${weekly.timeLabelText}」`);
  check('公告没有时间输入框', notice.timeLabelShown === false, String(notice.timeLabelShown));
  check('生活分享没有时间输入框', life.timeLabelShown === false, String(life.timeLabelShown));

  /* ---------------------------------------------- 3. 切回周表后界面复位 */
  const back = await evalJs(`(async () => {
    const btns = Array.from(document.querySelectorAll('#docPick .docbtn'));
    btns[0].click();
    await new Promise(r => setTimeout(r, 300));
    return {
      heading: (document.querySelector('#rowsHeading') || {}).textContent,
      eventVisible: (document.querySelector('#eventSect') || {}).style.display !== 'none',
      eventHeading: (document.querySelector('#eventHeading') || {}).textContent,
      rows: document.querySelectorAll('#dayList .day').length
    };
  })()`);
  check('切回周表后标题复位', back.heading === '本周七天', back.heading);
  check('切回周表后活动区措辞复位', back.eventHeading === '本周活动', back.eventHeading);
  check('切回周表后活动区回来', back.eventVisible === true, String(back.eventVisible));
  check('切回周表后行数复位为 7', back.rows === 7, `${back.rows} 行`);

  /* ---------------------------------------------- 4. 加一条 / 删末条 */
  const rowwork = await evalJs(`(async () => {
    const C = window.Core;
    const out = {};

    /*
     * 先回到干净状态。
     *
     * 这段测试会反复点「加一条」把公告堆到 12 条，而前面的测试也可能
     * 已经在某个类型里留下草稿。新机制是「回到去过的类型＝整份还原」，
     * 所以如果不先清干净，这里一进公告就会被还原成 12 条，
     * 后面所有"起手 4 条"的断言全部失准 —— 那是测试的状态污染，
     * 不是产品行为出错。
     *
     * 做法：切回周表（整份还原成 7 条），再把 stash 清空，
     * 这样下一次进公告一定是"第一次去"，走前缀迁移分支。
     */
    window.__wss.setWeek(Object.assign(window.__wss.getWeek(), { stash: {} }));

    // 先切到公告（4 条，可增删）
    document.querySelectorAll('#docPick .docbtn')[1].click();
    await new Promise(r => setTimeout(r, 300));

    const bar = document.querySelector('#rowBar');
    out.barVisibleWhenNotice = bar ? bar.style.display !== 'none' : null;
    out.addEnabled = !document.querySelector('#btnAddRow').disabled;
    out.delEnabled = !document.querySelector('#btnDelRow').disabled;
    out.startRows = window.__wss.getWeek().days.length;

    // 加两条
    document.querySelector('#btnAddRow').click();
    await new Promise(r => setTimeout(r, 200));
    document.querySelector('#btnAddRow').click();
    await new Promise(r => setTimeout(r, 250));
    const w1 = window.__wss.getWeek();
    out.afterAdd = { n: w1.days.length, dom: document.querySelectorAll('#dayList .day').length };

    // 删一条
    document.querySelector('#btnDelRow').click();
    await new Promise(r => setTimeout(r, 250));
    const w2 = window.__wss.getWeek();
    out.afterDel = { n: w2.days.length, dom: document.querySelectorAll('#dayList .day').length };

    // 一直删到底，验证不能删到 0
    for (let i = 0; i < 8; i++) {
      const b = document.querySelector('#btnDelRow');
      if (b.disabled) break;
      b.click();
      await new Promise(r => setTimeout(r, 120));
    }
    const w3 = window.__wss.getWeek();
    out.atFloor = { n: w3.days.length, delDisabled: document.querySelector('#btnDelRow').disabled };

    // 一直加到头，验证不能超过 12
    for (let i = 0; i < 16; i++) {
      const b = document.querySelector('#btnAddRow');
      if (b.disabled) break;
      b.click();
      await new Promise(r => setTimeout(r, 120));
    }
    const w4 = window.__wss.getWeek();
    out.atCeil = { n: w4.days.length, addDisabled: document.querySelector('#btnAddRow').disabled };

    // 切回周表：按钮应整排消失
    document.querySelectorAll('#docPick .docbtn')[0].click();
    await new Promise(r => setTimeout(r, 300));
    const bar2 = document.querySelector('#rowBar');
    out.barVisibleWhenWeekly = bar2 ? bar2.style.display !== 'none' : null;
    out.weeklyRows = window.__wss.getWeek().days.length;

    return out;
  })()`);

  check('公告显示加/删按钮', rowwork.barVisibleWhenNotice === true, String(rowwork.barVisibleWhenNotice));
  check('公告起手 4 条', rowwork.startRows === 4, `${rowwork.startRows} 条`);
  check('加两条后数据与 DOM 都变 6',
    rowwork.afterAdd.n === 6 && rowwork.afterAdd.dom === 6,
    `数据 ${rowwork.afterAdd.n} / DOM ${rowwork.afterAdd.dom}`);
  check('删一条后回到 5',
    rowwork.afterDel.n === 5 && rowwork.afterDel.dom === 5,
    `数据 ${rowwork.afterDel.n} / DOM ${rowwork.afterDel.dom}`);
  check('删到底不会少于 1 条',
    rowwork.atFloor.n === 1 && rowwork.atFloor.delDisabled === true,
    `${rowwork.atFloor.n} 条，按钮已禁=${rowwork.atFloor.delDisabled}`);
  check('加到头不会超过 12 条',
    rowwork.atCeil.n === 12 && rowwork.atCeil.addDisabled === true,
    `${rowwork.atCeil.n} 条，按钮已禁=${rowwork.atCeil.addDisabled}`);
  check('周表隐藏加/删按钮', rowwork.barVisibleWhenWeekly === false, String(rowwork.barVisibleWhenWeekly));
  check('周表行数仍为 7', rowwork.weeklyRows === 7, `${rowwork.weeklyRows} 条`);

  console.log(`\n=== ${pass} passed / ${fail} failed ===`);

  ws.close(); await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  // 异常退出也要收尸体，否则 exe 留在后台，用户下次还得自己找进程杀
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});
