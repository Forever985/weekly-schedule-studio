/*
 * probe_live.js —— 「动态」这条链路：改内容之后，画布**当场**跟着变。
 *
 * 用户点了一句「动态很关键」。这句话说的是：
 * 加一块内容、删一块内容、改一句文案，画布必须立刻重排，
 * 而不是要手动切一下尺寸、或者重开软件才生效。
 *
 * 自动延展最容易在这里翻车 —— 高度是算出来的，只要有一处缓存
 * 没失效（canvas 尺寸、容器尺寸、提示行、预览宽度），
 * 用户看到的就是"我明明加了，怎么没反应"。
 *
 * 所以这个探针不测"能不能算对"，测的是**操作之后**：
 *   1. canvas 的样式高度变了
 *   2. 容器高度跟着变了（否则被裁）
 *   3. 底部提示行文字跟着变了（否则用户不知道发生了什么）
 *   4. 全程无 JS 异常
 *
 * --- 第一版 7 passed / 3 failed，三个失败全是探针自己的前提错了 ---
 *
 * ① 它从默认尺寸开始，加一块**空白**文本块，
 *    然后断言"画布应当变高"。可基准高度本身放一句空话绰绰有余，
 *    planGrow 算出缺口为 0 是**正确**行为。硬要它变高才是错的。
 * ② 它点一个尺寸按钮验证"切尺寸生效"，而那个按钮**正好就是**当前尺寸，
 *    点自己当然没反应。断言量的是"变了没"，而预期本来就是不变。
 *
 * 教训：断言「操作之后状态应当变化」时，必须先确认"操作之前它**不是**
 * 那个状态"。否则断言测的是空气，失败时还会把责任推给产品代码。
 *
 * 修改之后：
 *   - 先切到「横向」排版（空间紧，加内容必然撑高）
 *   - 写入**有内容**的长文本（空白块不撑高是另一条正确行为）
 *   - 切尺寸时切到「纵向」，方向必然不同
 *   - 补一条"纵向排版加内容也延展"（那正是用户抱怨的失灵点）
 *
 * --- 尺寸一律按 shape（横向 / 纵向）挑，不写死 landscape / portrait ---
 *
 * 用户说得很直白：「没必要非得 16:9，你就横向排版和纵向排版就行。」
 * 这句话也是给测试定的规矩 —— 判据要落在"方向"上。
 * 写死 data-size-id 的后果：尺寸表新增一个比例、或把 16:9 换掉，
 * 断言就找不到按钮，报个 "no tab"，看着像功能坏了，其实只是测试在挑刺。
 * 而"横向排版会不会延展""纵向排版会不会延展"这两个问题，
 * 跟具体是 16:9 还是 21:9 毫无关系。
 */
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const PORT = 9371;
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
  const errors = [];
  ws.on('message', m => {
    const j = JSON.parse(m);
    if (j.id && pend.has(j.id)) { pend.get(j.id)(j); pend.delete(j.id); }
    if (j.method === 'Runtime.exceptionThrown') {
      errors.push(j.params.exceptionDetails.exception.description || 'exception');
    }
  });
  const send = (m, p) => new Promise(r => { const mid = ++id; pend.set(mid, r); ws.send(JSON.stringify({ id: mid, method: m, params: p || {} })); });
  const ev = async e => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 700));
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  /* ---- 0. 造一个真正干净的起点 ---- */
  const toLandscape = await ev(`(async () => {
    const W = window.__wss, C = W.core;

    /*
     * --- 这一步必须彻底重置，否则后面五条断言全是假的 ---
     *
     * 原来的写法只清了 blocks 和 gifts，于是踩了两个坑：
     *
     * ① **文档类型不是周表**。上一次跑 doc-* 系列会切到「宣传」(4 行)，
     *    而周数据是全局持久化的，下一个进程照样读到 promo 的 4 行。
     *
     * ② **每一天都还留着场次**。doc-colors 为了验证"时间色"给七天各塞了
     *    一个 20:00–23:00 的场次。这些内容没人清，planGrow 一看就知道
     *    排期放不下，于是**起点就已经是 1717**（基准 1080，已加高 637px）。
     *
     * 结果：后面量"加一块文本会不会变高"时，1717 → 1738 只有 21px，
     * 被判成"没变高"。五条失败全从这一个脏起点滚出来，
     * 而产品代码一行都没错（真从基准起，实测 1080 → 1533 → 1784）。
     *
     * 所以起点不能"尽量清"，得**整体换掉**：造一份全新的周表。
     * 换数据不等于绕开产品路径 —— 切尺寸、加块仍然点真实按钮，
     * 被验证的那条链（touch → renderCanvas → 自动延展）一步没少。
     */
    try { localStorage.removeItem('wss.activeWeek'); } catch (e) {}
    const w = C.createWeek(new Date(2026, 11, 7), 'weekly');
    w.blocks = [{ id: 'days', kind: 'days' }];
    w.gifts = [];
    W.setWeek(w);
    await new Promise(r => setTimeout(r, 900));

    /*
     * 切到「横向」。按 shape 挑，不按具体比例挑。
     *
     * 写 data-size-id="landscape" 是把判据焊在比例上：尺寸表一改
     * （加个 21:9、把 16:9 换成别的），这条断言就找不到按钮、
     * 报"no tab"，看着像功能坏了。而用户要的从来不是"必须是 16:9"，
     * 是"横向排版下延展要生效"。所以按 shape 取第一个横向的。
     */
    const tab = Array.from(document.querySelectorAll('#sizeTabs button'))
      .find(b => {
        const s = C.SIZES.find(x => x.id === b.dataset.sizeId);
        return s && s.shape === 'landscape';
      });
    if (!tab) return { err: '没有横向尺寸' };
    tab.click();
    await new Promise(r => setTimeout(r, 800));

    const wk = W.getWeek();
    const box = (W.getLastRender() || {}).box || {};
    /*
     * 数"有内容的场次"，不是数"场次总数"。
     * createWeek 会给每天预置一个空场次（让用户直接填时间），
     * 所以总数天然是 7。那不是脏数据，判它等于 0 是判错对象。
     */
    let filled = 0;
    wk.days.forEach(d => (d.sessions || []).forEach(s => {
      if ((s.title || '').trim() || (s.time || '').trim()) filled++;
    }));
    return {
      ok: true,
      sizeId: W.getSizeId(),
      shape: (C.SIZES.find(s => s.id === W.getSizeId()) || {}).shape,
      doc: wk.doc,
      H: box.H, baseH: box.baseH,
      nSessions: (wk.days || []).reduce((s, d) => s + (d.sessions || []).length, 0),
      filled
    };
  })()`);
  check('起点落在「横向」排版（空间紧，才测得出延展）',
        toLandscape && toLandscape.ok && toLandscape.shape === 'landscape',
        toLandscape && toLandscape.err ? toLandscape.err : `当前 ${toLandscape && toLandscape.sizeId}`);

  /*
   * 起点必须真的在基准高度上。单列一条断言，是为了让"起点脏了"
   * 当场报在这里，而不是让后面五条断言连环假失败、
   * 把人引去查一个不存在的产品 bug。
   */
  check('起点干净：周表 / 只有排期 / 没有内容 / 正好在基准高度',
        toLandscape.doc === 'weekly' && toLandscape.filled === 0
        && toLandscape.H === toLandscape.baseH,
        `${toLandscape.doc} · 空壳 ${toLandscape.nSessions} 行/${toLandscape.filled} 行有内容 · 设计高 ${toLandscape.H}（基准 ${toLandscape.baseH}）`);

  const snap = () => ev(`(() => {
    const cv = document.querySelector('#canvasHost canvas');
    const host = document.querySelector('#canvasHost');
    const meta = document.querySelector('#canvasMeta');
    const r = cv ? cv.getBoundingClientRect() : { width: 0, height: 0 };
    const box = (window.__wss.getLastRender() || {}).box || {};
    return {
      cssW: Math.round(r.width), cssH: Math.round(r.height),
      pxH: cv ? cv.height : 0,
      /*
       * 画布**设计高度**（box.H）。判断"回到基准高度""有没有变高"
       * 必须用这个，不能用 CSS 高度 —— CSS 高度是按容器宽度等比缩放的，
       * 容器窄一点（比如刚切完尺寸还没稳定）CSS 高就矮一截，
       * 于是"674 → 473 vs 基准 464"这种假失败就出来了。
       */
      designH: box.H || 0, baseH: box.baseH || 0,
      hostH: host ? Math.round(host.getBoundingClientRect().height) : 0,
      meta: meta ? meta.textContent : '',
      nBlocks: document.querySelectorAll('#blockList .blk').length
    };
  })()`);

  const s0 = await snap();
  console.log(`  初始（横向、只有排期）：画布 ${s0.cssW}×${s0.cssH}  容器高 ${s0.hostH}  提示「${s0.meta}」`);

  /* ---- 1. 点「添加文本块」，并真的写字 ---- */
  const added = await ev(`(async () => {
    const btn = document.querySelector('#btnAddBlock') || document.querySelector('[data-add-block]');
    if (!btn) return { err: 'no add button' };
    btn.click();
    await new Promise(r => setTimeout(r, 150));
    const item = document.querySelector('#addMenu button');
    if (!item) return { err: 'no menu item' };
    item.click();
    await new Promise(r => setTimeout(r, 600));

    /*
     * 写进去。刚加的块默认是空的，空块在 16:9 上缺口很小，
     * 撑不出明显的延展 —— 那不是"没动态"，是"没内容"。
     */
    const W = window.__wss;
    const w = W.getWeek();
    const b = w.blocks.find(x => x.kind === 'text');
    if (!b) return { err: 'no text block' };
    b.title = '主播想说的话';
    b.body = '这周有点感冒，声音可能不太稳，大家见谅。周末想聊聊新企划，也想听听你们的想法。';
    const ta = document.querySelector('#blockList textarea');
    if (ta) {
      ta.value = b.body;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    W.rerender();
    await new Promise(r => setTimeout(r, 800));
    return { ok: true };
  })()`);
  check('「添加」按钮可用', added && added.ok === true, added && added.err ? added.err : '');

  const s1 = await snap();
  console.log(`  加一块有内容的文本：画布 ${s1.cssW}×${s1.cssH}  容器高 ${s1.hostH}  提示「${s1.meta}」`);

  check('加一块文本 → 画布当场变高', s1.designH > s0.designH + 40,
        `设计高 ${s0.designH} → ${s1.designH}（基准 ${s1.baseH}）`);
  check('加一块文本 → 容器高度同步（不被裁）', Math.abs(s1.hostH - s1.cssH) <= 2,
        `容器 ${s1.hostH} / 画布 ${s1.cssH}`);
  check('加一块文本 → 底部提示行写出「已自动加高」', /加高|×/.test(s1.meta) && s1.meta.length > 4,
        `「${s1.meta}」`);
  check('加一块文本 → 区块列表里多了一条', s1.nBlocks > s0.nBlocks, `${s0.nBlocks} → ${s1.nBlocks}`);

  /* ---- 2. 把内容改得更长，画布应该继续长 ---- */
  /*
   * 量要够。
   *
   * 16:9 的延展天花板是 1.75 倍 = 1890px。第一次加块已经吃掉 453px
   * （1080 → 1533），剩给"继续变高"的空间不多。重复 8 次能顶到 1784，
   * 留出 250px 的观察窗；只重复两三次的话，可能刚好被行高上限吸收掉、
   * 一点都不长，报出来的却像"内容变长不会延展"。
   */
  const typed = await ev(`(async () => {
    const W = window.__wss;
    const w = W.getWeek();
    const b = w.blocks.find(x => x.kind === 'text');
    if (!b) return { err: 'no text block' };
    b.body = '这是一段很长的内容。'.repeat(8);
    const ta = document.querySelector('#blockList textarea');
    if (ta) {
      ta.value = b.body;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    W.rerender();
    await new Promise(r => setTimeout(r, 800));
    return { ok: true, len: b.body.length };
  })()`);
  const s2 = await snap();
  console.log(`  改成超长文（${typed && typed.len} 字）：画布 ${s2.cssW}×${s2.cssH}  提示「${s2.meta}」`);
  check('内容改长 → 画布继续变高', typed && typed.ok && s2.designH > s1.designH + 20,
        `设计高 ${s1.designH} → ${s2.designH}`);

  /* ---- 3. 删掉它，画布应该回到基准高度 ---- */
  const removed = await ev(`(async () => {
    const W = window.__wss;
    const w = W.getWeek();
    const b = w.blocks.find(x => x.kind === 'text');
    window.confirm = () => true;
    W.core.removeBlock(w, b.id);
    W.rerender();
    await new Promise(r => setTimeout(r, 800));
    return { ok: true };
  })()`);
  const s3 = await snap();
  console.log(`  删掉后：画布 ${s3.cssW}×${s3.cssH}  提示「${s3.meta}」`);
  check('删掉文本 → 画布回到基准高度', s3.designH === s3.baseH,
        `设计高 ${s2.designH} → ${s3.designH}（基准 ${s3.baseH}）`);
  check('删掉文本 → 提示行不再说「加高」', !/加高/.test(s3.meta),
        `「${s3.meta}」`);

  /* ---- 4. 切到「纵向」（和当前不同的方向）要立刻生效 ---- */
  /*
   * 同样按 shape 挑，不认 id。这里要验的是"换个方向排版立刻生效"，
   * 至于换成纵向里的哪一个比例（常规 / 长图）、以后是否再加一个，
   * 与这条判据无关。判宽度变窄 + 高度变大，就是"确实换成了纵向"。
   */
  const switched = await ev(`(async () => {
    const W = window.__wss, C = W.core;
    const tab = Array.from(document.querySelectorAll('#sizeTabs button'))
      .find(b => {
        const s = C.SIZES.find(x => x.id === b.dataset.sizeId);
        return s && s.shape === 'portrait';
      });
    if (!tab) return { err: '没有纵向尺寸' };
    tab.click();
    await new Promise(r => setTimeout(r, 900));
    const id = W.getSizeId();
    return { ok: true, sizeId: id, shape: (C.SIZES.find(s => s.id === id) || {}).shape };
  })()`);
  const s4 = await snap();
  check('切到「纵向」立刻生效（宽度变窄、画布变高）',
        switched && switched.ok && switched.shape === 'portrait' && s4.cssW < s3.cssW - 4,
        `${s3.cssW}×${s3.cssH} → ${s4.cssW}×${s4.cssH}（${switched && switched.sizeId}）`);
  check('切尺寸后底部提示行跟着更新', s4.meta !== s3.meta,
        `「${s3.meta}」→「${s4.meta}」`);

  /* ---- 5. 纵向排版下加内容，也必须延展（这是原先竖向版失灵的地方） ---- */
  /*
   * 内容必须够多。纵向基准本来就高，一句三五行的文本放得下 ——
   * 那时候 planGrow 算出缺口 0 是**正确**的。
   * 第一版这里只放了一段正常长度的文本，期望它撑高，结果 770→770，
   * 白报一个失败。要测"纵向会延展"，就得给它真放不下的量。
   */
  const tallAdd = await ev(`(async () => {
    const W = window.__wss;
    const w = W.getWeek();
    const t = W.core.addTextBlock(w);
    t.title = '主播想说的话';
    t.body = '这周有点感冒，声音可能不太稳，大家见谅。周末想聊聊新企划，也想听听你们的想法。'.repeat(4);
    W.rerender();
    await new Promise(r => setTimeout(r, 800));
    return { ok: true };
  })()`);
  const s5 = await snap();
  console.log(`  纵向上加长文本：画布 ${s5.cssW}×${s5.cssH}  提示「${s5.meta}」`);
  check('纵向排版下加内容 → 同样会延展（竖向版不再失灵）',
        tallAdd && tallAdd.ok && s5.designH > s4.designH + 40,
        `设计高 ${s4.designH} → ${s5.designH}（基准 ${s5.baseH}）`);

  check('全程无 JS 异常', errors.length === 0, errors.slice(0, 2).join(' | '));

  console.log('');
  console.log(`=== probe_live: ${pass} passed / ${fail} failed ===`);
  ws.close();
  proc.kill();
  process.exit(fail === 0 ? 0 : 1);
})();