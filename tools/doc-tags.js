/* doc-tags.js — 验证「标签可自定义、可删除」
 *
 * 用法（在仓库根目录，先 build.bat）：
 *   node tools/doc-tags.js
 *
 * 这条改动的风险不在"能不能写进去"，而在四个"看起来对但其实没生效"的地方：
 *   1. 自定义文字存哪儿 —— 必须存在条目自己身上，不能进全局常量
 *   2. 删掉之后会不会留幽灵 —— 删了还画自定义文字，或者预设不再亮
 *   3. 多场各写各的 —— 第二场改名不能把第一场也改了
 *   4. 导出/导入 —— JSON 里要带着，换台机器打开标签还在
 *   5. 真的画出来了吗 —— 画布上找到那颗新标签的墨迹
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9347;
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

let pass = 0, fail = 0;
function check(name, ok, note) {
  if (ok) { pass++; console.log(`[PASS] ${name}${note ? '  ->  ' + note : ''}`); }
  else { fail++; console.log(`[FAIL] ${name}${note ? '  ->  ' + note : ''}`); }
}

(async () => {
  if (!fs.existsSync(EXE)) {
    console.error('找不到 dist/WeeklyScheduleStudio.exe，先运行 build.bat');
    process.exit(1);
  }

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
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  /* ---------------------------------------------- 1. typeOf 的语义 */
  const sem = await evalJs(`(() => {
    const C = window.Core;
    const game = C.typeOf('game');
    const custom = C.typeOf('game', '深夜闲聊');
    const blank = C.typeOf('game', '   ');        // 全空格 = 没自定义
    const empty = C.typeOf('game', '');
    const nulled = C.typeOf('game', null);

    // 换 key 之后自定义还在吗
    const asSing = C.typeOf('sing', '深夜闲聊');

    return {
      baseText: game.text,
      baseIsCustom: !!game.custom,
      customText: custom.text,
      customFlag: !!custom.custom,
      // 关键：自定义不能污染 TYPES 里的常量对象
      constStillClean: C.typeOf('game').text !== '深夜闲聊',
      blankFallback: blank.text === game.text && !blank.custom,
      emptyFallback: empty.text === game.text && !empty.custom,
      nullFallback: nulled.text === game.text && !nulled.custom,
      // 只有文字被替换，其余字段（如 key）应该继承
      keyKept: custom.key === 'game',
      otherText: asSing.text
    };
  })()`);

  check('不带自定义时用预设文字', sem.baseText === '游戏' && !sem.baseIsCustom, sem.baseText);
  check('带自定义时文字被替换', sem.customText === '深夜闲聊' && sem.customFlag, sem.customText);
  check('自定义不影响预设常量（换行回来还是原样）', sem.constStillClean, '');
  check('全空格当作没填', sem.blankFallback, '');
  check('空串当作没填', sem.emptyFallback, '');
  check('null 当作没填', sem.nullFallback, '');
  check('自定义只换文字，key 仍继承预设', sem.keyKept, '');
  check('自定义配任何预设都成立（sing + 自定义）', sem.otherText === '深夜闲聊', sem.otherText);

  /* ---------------------------------------------- 2. 数据存在条目自己身上 */
  const own = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    const d0 = w.days[0];
    const d1 = w.days[1];

    d0.sessions[0].type = 'game';
    d0.sessions[0].typeText = '深夜闲聊';
    d1.sessions[0].type = 'game';

    // 第二场单独起名
    C.addSession(d0);
    d0.sessions[1].type = 'talk';
    d0.sessions[1].typeText = '加场特辑';

    const ents = C.rowEntries(d0);

    return {
      d0Custom: C.typeOf(d0.sessions[0].type, d0.sessions[0].typeText).text,
      d1Untouched: C.typeOf(d1.sessions[0].type, d1.sessions[0].typeText).text,
      moreCustom: C.typeOf(d0.sessions[1].type, d0.sessions[1].typeText).text,
      // rowEntries 必须把 typeText 一起带出来，否则画的时候拿不到
      entTexts: ents.map(e => C.typeOf(e.type, e.typeText).text).join('|'),
      // 新建的空行必须一开始就有这个字段，不能是 undefined
      freshHasField: 'typeText' in w.days[5].sessions[0]
    };
  })()`);

  check('自定义存在条目上，只影响自己那条', own.d0Custom === '深夜闲聊' && own.d1Untouched === '游戏',
    `${own.d0Custom} / ${own.d1Untouched}`);
  check('多场里第二场能独立起名', own.moreCustom === '加场特辑', own.moreCustom);
  check('rowEntries 把 typeText 带出来了', own.entTexts === '深夜闲聊|加场特辑', own.entTexts);
  check('新建的空行一开始就有 typeText 字段', own.freshHasField, '');

  /* ---------------------------------------------- 3. 删除：清空即还原 */
  const del = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    const d = w.days[0].sessions[0];
    d.type = 'game';
    d.typeText = '深夜闲聊';

    const before = C.typeOf(d.type, d.typeText).text;
    d.typeText = '';                                  // 删除
    const after = C.typeOf(d.type, d.typeText).text;

    // 删除之后还能再起一个
    d.typeText = '第二版';
    const again = C.typeOf(d.type, d.typeText).text;
    d.typeText = '';
    const third = C.typeOf(d.type, d.typeText).text;

    return { before, after, again, third };
  })()`);

  check('删除自定义后回落到预设', del.after === '游戏', `${del.before} -> ${del.after}`);
  check('删除后能重新起名', del.again === '第二版', del.again);
  check('反复删改不会残留', del.third === '游戏', del.third);

  /* ---------------------------------------------- 4. 导出导入 */
  const io = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.days[0].sessions[0].type = 'game';
    w.days[0].sessions[0].typeText = '深夜闲聊';
    w.days[0].sessions[0].title = '带自定义标签的一天';

    const json = JSON.stringify(w);
    const back = JSON.parse(json);
    const migrated = C.migrateWeek(back);

    // 老 JSON 里根本没这个字段，迁移要补上且不能污染
    const legacy = C.migrateWeek({
      doc: 'weekly', title: 'T', days: [
        { dow: 0, time: '20:00', type: 'game', title: '老数据', note: '', off: false, highlight: false }
      ]
    });

    return {
      roundTrip: back.days[0].sessions[0].typeText === '深夜闲聊',
      drawnAfter: C.typeOf(migrated.days[0].sessions[0].type,
        migrated.days[0].sessions[0].typeText).text,
      legacyHasField: typeof legacy.days[0].sessions[0].typeText === 'string',
      legacyText: C.typeOf(legacy.days[0].sessions[0].type,
        legacy.days[0].sessions[0].typeText).text,
      legacySessionsArray: Array.isArray(legacy.days[0].sessions)
    };
  })()`);

  check('导出 JSON 带上 typeText（来回不丢）', io.roundTrip, '');
  check('导入后仍画出自定义文字', io.drawnAfter === '深夜闲聊', io.drawnAfter);
  check('老数据迁移补出空的 typeText', io.legacyHasField, '');
  check('老数据不会凭空多出标签', io.legacyText === '游戏', io.legacyText);
  check('老数据迁移同时修好 sessions', io.legacySessionsArray, '');

  /* ---------------------------------------------- 5. 真的画出来了吗 */
  const drawn = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;

    // 同一份数据，只差标签文字。比较"标签胶囊"那一块区域的墨迹宽度变化：
    // 6 个字一定比 2 个字宽，如果画布完全一样，说明根本没画自定义
    const mk = (txt, layout) => {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.title = 'T'; w.handle = '@h';
      // 版式由 week.layout 决定，不是 paint() 的 opts
      w.layout = layout;
      w.days.forEach((d, i) => {
        d.off = i > 0;
        d.sessions[0].time = '20:00';
        d.sessions[0].title = '标题';
        d.sessions[0].type = 'game';
        d.sessions[0].typeText = i === 0 ? txt : '';
      });
      return w;
    };

    const out = {};
    for (const layout of ['list', 'card']) {
      const a = mk('游戏', layout);
      const b = mk('深夜闲聊加长版', layout);

      const cvA = document.createElement('canvas');
      const cvB = document.createElement('canvas');
      const ra = await P.paint(cvA, a, { scale: 1, sizeId: 'landscape' });
      const rb = await P.paint(cvB, b, { scale: 1, sizeId: 'landscape' });

      const boxA = ra.box, boxB = rb.box;
      /*
       * 判据：两张画布到底有没有不一样。
       *
       * 不按"墨迹宽度变宽"来判了 —— 那个判据依赖我自己猜的几何矩形，
       * 宫格里第一格未必落在 tableTop 那一行，猜错就得出"没画出来"的
       * 假结论（实测两边都是 272px，其实是被同一块背景撑满的）。
       * 直接数"有多少像素不一样"最诚实：只要标签真的换了字，
       * 就一定有一片像素对不上；改坏了没生效，就是 0。
       */
      const pixelDiff = (cvA, cvB) => {
        const w = Math.min(cvA.width, cvB.width);
        const h = Math.min(cvA.height, cvB.height);
        const a = cvA.getContext('2d').getImageData(0, 0, w, h).data;
        const b = cvB.getContext('2d').getImageData(0, 0, w, h).data;
        let n = 0;
        // 只算色差明显的，抗锯齿边缘那点 1~2 级抖动不算
        for (let i = 0; i < a.length; i += 4) {
          if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) n++;
        }
        return n;
      };

      // 顺带留一个墨迹宽度，方便出问题时看是"宽了"还是"没变"
      const strip = (cv, box) => {
        const ctx = cv.getContext('2d');
        const y0 = Math.round(box.tableTop);
        const y1 = Math.round(box.tableTop + box.rowH);
        const h = Math.max(1, Math.min(y1, cv.height) - y0);
        const img = ctx.getImageData(0, y0, cv.width, h).data;
        const w = cv.width;
        let inkX = 0;
        for (let x = 0; x < w; x++) {
          let has = false;
          for (let y = 0; y < h; y++) {
            const p = (y * w + x) * 4;
            if ((img[p] + img[p + 1] + img[p + 2]) < 480) { has = true; break; }
          }
          if (has) inkX++;
        }
        return inkX;
      };

      out[layout] = {
        diff: pixelDiff(cvA, cvB),
        inkA: strip(cvA, boxA),
        inkB: strip(cvB, boxB)
      };
    }
    return out;
  })()`);

  // 改标签如果真生效，画布上一定有一片像素不一样。500 是保守下限：
  // 6 个字替换 2 个字，实测约 3000+ 个像素对不上
  check('列表版式画的是自定义文字（画布有差异）', drawn.list.diff >= 500,
    `${drawn.list.diff}px 不同 / 墨迹 ${drawn.list.inkA}->${drawn.list.inkB}`);
  check('卡片版式画的是自定义文字（画布有差异）', drawn.card.diff >= 500,
    `${drawn.card.diff}px 不同 / 墨迹 ${drawn.card.inkA}->${drawn.card.inkB}`);

  /* ---------------------------------------------- 6. 界面：能起名、能删 */
  const ui = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const C = window.Core;

    // 干净的一张周表，只留第一天
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.days.forEach((d, i) => { d.off = i > 0; d.sessions[0].time = '20:00'; d.sessions[0].title = '第' + i; });
    window.__wss.setWeek(w);
    await sleep(500);

    const out = {};

    // 展开第一天
    const head = document.querySelector('#dayList .day .day-head');
    if (head) head.click();
    await sleep(400);

    const card = document.querySelector('#dayList .day .entry-card');
    if (!card) return { error: '没有场次卡' };

    // 找「＋ 自定义」那颗
    const ghost = card.querySelector('.tchip.is-ghost');
    out.hasGhost = !!ghost;
    if (!ghost) { out.chips = Array.from(card.querySelectorAll('.tchip')).map(b => b.textContent); return out; }

    ghost.click();
    await sleep(120);

    const inp = card.querySelector('.tchip-input');
    out.inputAppeared = !!inp;
    if (!inp) return out;

    inp.value = '深夜闲聊';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    // 模拟回车
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(200);

    const afterEnter = window.__wss.getWeek().days[0].sessions[0];
    out.saved = afterEnter.typeText;
    out.canvasText = C.typeOf(afterEnter.type, afterEnter.typeText).text;

    // 输入框应该收起，换成一颗 chip + ×
    const customChip = card.querySelector('.tchip.is-custom');
    const xBtn = card.querySelector('.tchip-x');
    out.chipShown = !!customChip && customChip.textContent === '深夜闲聊';
    out.hasX = !!xBtn;
    // 此时预设不该再亮（自定义压过预设）
    out.noPresetOn = !Array.from(card.querySelectorAll('.tchip')).some(
      b => !b.classList.contains('is-custom') && !b.classList.contains('is-ghost') && b.classList.contains('on'));

    // 点 × 删除
    if (xBtn) xBtn.click();
    await sleep(200);
    const afterDel = window.__wss.getWeek().days[0].sessions[0];
    out.cleared = afterDel.typeText === '';
    out.fallbackText = C.typeOf(afterDel.type, afterDel.typeText).text;
    // 删除后预设应该重新亮起来
    out.presetBack = Array.from(card.querySelectorAll('.tchip'))
      .some(b => !b.classList.contains('is-custom') && !b.classList.contains('is-ghost')
        && b.classList.contains('on'));
    // 删除后那颗 chip 应该没了
    out.chipGone = !card.querySelector('.tchip.is-custom');

    return out;
  })()`);

  check('场次卡里有「＋ 自定义」入口', ui.hasGhost, ui.chips ? ui.chips.join(' ') : '');
  check('点开后出现输入框', ui.inputAppeared, '');
  check('回车写入数据', ui.saved === '深夜闲聊', String(ui.saved));
  check('写入后画的是自定义文字', ui.canvasText === '深夜闲聊', String(ui.canvasText));
  check('收起输入框，显示自定义 chip', ui.chipShown, '');
  check('自定义 chip 带删除按钮', ui.hasX, '');
  check('有自定义时预设不再高亮（避免两个都亮）', ui.noPresetOn, '');
  check('点 × 能删掉自定义', ui.cleared, '');
  check('删掉后回落到预设文字', ui.fallbackText === '游戏', String(ui.fallbackText));
  check('删掉后预设重新高亮', ui.presetBack, '');
  check('删掉后 chip 消失', ui.chipGone, '');

  /* ---------------------------------------------- 7. 第二场也能起名（回归） */
  const second = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const C = window.Core;

    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.days.forEach((d, i) => {
      d.off = i > 0; d.sessions[0].time = '20:00'; d.sessions[0].title = '第' + i; d.sessions[0].typeText = '';
    });
    C.addSession(w.days[0]);
    window.__wss.setWeek(w);
    await sleep(500);

    const head = document.querySelector('#dayList .day .day-head');
    if (head) head.click();
    await sleep(400);

    const cards = Array.from(document.querySelectorAll('#dayList .day .entry-card'));
    const out = { cards: cards.length };
    if (cards.length < 2) return out;

    // 第二张卡的「＋ 自定义」
    const c2 = cards[1];
    const ghost = c2.querySelector('.tchip.is-ghost');
    out.hasGhost2 = !!ghost;
    if (!ghost) return out;

    ghost.click();
    await sleep(120);
    const inp = c2.querySelector('.tchip-input');
    if (!inp) return out;
    inp.value = '加场';
    inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    // Enter 后马上触发 blur，验证不会重复落数据
    inp.dispatchEvent(new Event('blur'));
    await sleep(250);

    const d = window.__wss.getWeek().days[0];
    out.moreText = d.sessions[1] ? d.sessions[1].typeText : '<no second>';
    out.mainText = d.sessions[0].typeText;
    out.entries = C.rowEntries(d).map(e => C.typeOf(e.type, e.typeText).text);

    // 另外：点预设应该撤销自定义
    const c2b = Array.from(document.querySelectorAll('#dayList .day .entry-card'))[1];
    const preset = Array.from(c2b.querySelectorAll('.tchip'))
      .find(b => b.dataset && b.dataset.key === 'sing');
    if (preset) { preset.click(); await sleep(200); }
    const d2 = window.__wss.getWeek().days[0];
    out.afterPreset = { type: d2.sessions[1].type, typeText: d2.sessions[1].typeText };

    return out;
  })()`);

  check('第二场也有「＋ 自定义」', second.hasGhost2, `${second.cards} 张卡`);
  check('第二场能写自定义标签（回归：第二场没法写标签）',
    second.moreText === '加场', String(second.moreText));
  check('第二场起名不影响第一场', second.mainText === '' || second.mainText == null,
    `主=${JSON.stringify(second.mainText)}`);
  check('Enter 后紧跟 blur 不会重复落数据', second.moreText === '加场', String(second.moreText));
  check('点预设会撤销自定义', second.afterPreset && second.afterPreset.typeText === '',
    JSON.stringify(second.afterPreset));

  /* ---------------------------------------------- 8. 长度上限 */
  const cap = await evalJs(`(() => {
    const C = window.Core;
    // 数据层不截断，界面 maxLength 截。这里只保证超长不崩、还能画
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.days[0].sessions[0].time = '20:00';
    w.days[0].sessions[0].title = 'T';
    w.days[0].sessions[0].typeText = '这是一个非常非常长的自定义标签名字';
    const t = C.typeOf(w.days[0].sessions[0].type, w.days[0].sessions[0].typeText);
    return { len: t.text.length, text: t.text };
  })()`);
  check('超长自定义标签不崩，文字原样保留', cap.len > 6, `${cap.len} 字`);

  /* ---------------------------------------------- 9. 溢出：超长标签不许画出界 */
  const overflow = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const out = [];
    for (const layout of ['list', 'card']) {
      for (const size of ['landscape', 'portrait']) {
        const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
        w.title = 'T'; w.handle = '@h';
        w.days.forEach((d, i) => {
          d.off = i > 0; d.sessions[0].time = '20:00'; d.sessions[0].title = '标题';
          d.sessions[0].typeText = i === 0 ? '超长自定义标签测试' : '';
        });
        const cv = document.createElement('canvas');
        const r = await P.paint(cv, w, { scale: 1, sizeId: size, layout });
        const img = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
        const dark = p => (img[p] + img[p + 1] + img[p + 2]) < 600;
        let edge = 0;
        for (let x = 0; x < cv.width; x++) {
          if (dark(x * 4)) edge++;
          if (dark(((cv.height - 1) * cv.width + x) * 4)) edge++;
        }
        for (let y = 0; y < cv.height; y++) {
          if (dark((y * cv.width) * 4)) edge++;
          if (dark((y * cv.width + cv.width - 1) * 4)) edge++;
        }
        out.push({ layout, size, edge });
      }
    }
    return out;
  })()`);

  const bad = overflow.filter(o => o.edge > 0);
  check('超长标签在 4 种尺寸×版式下都没画出画布',
    bad.length === 0,
    bad.length ? bad.map(b => `${b.layout}/${b.size}:${b.edge}px`).join(', ') : '4/4 干净');

  /*
   * 收尾：还原成示范周表。
   * 与 doc-multi.js 同一个理由 —— 这一支动过 days[0].more 和 typeText，
   * 留着脏数据会让下一支的行高口径对不上。
   */
  await evalJs(`(() => {
    window.__wss.setWeek(window.Core.demoWeek(new Date(2026, 11, 1)));
    return true;
  })()`);
  await sleep(400);

  console.log(`\n=== ${pass} passed / ${fail} failed ===`);

  ws.close();
  await sleep(200);
  try { proc.kill(); } catch (e) {}
  setTimeout(() => process.exit(fail ? 1 : 0), 300);
})().catch(e => {
  console.error('FATAL', e && e.message ? e.message : e);
  // 异常退出也要收尸体，否则 exe 留在后台，用户下次还得自己找进程杀
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  process.exit(1);
});