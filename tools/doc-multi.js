/* doc-multi.js — 验证「一天可以有多场」这条改动是真的通了
 *
 * 用法（在仓库根目录，先 build.bat）：
 *   node tools/doc-multi.js
 *
 * 这个改动有五个地方会真出错，逐个验：
 *   1. 数据：sessions[] 增删、上限、老数据兼容（v3 的 day 直接挂字段 / v4 的 more[]）
 *   2. 排版：行高按单位加权，多场的那一行真的变高、总高仍然贴满可用区
 *   3. 不重叠：卡片内分格后，主条目和后续场次的文字不在同一像素行上
 *   4. 切类型：sessions 跟着走，回到原类型还能整份还回来
 *   5. 体检与文案：空场次报警、时间倒序提示、文案用「└」续行
 *   6. 界面：加一场按钮真的多一张卡，删一场真的少一张
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const PORT = 9343;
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

  /* ---------------------------------------------- 1. 数据层 */
  const data = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    const d0 = w.days[0];

    const baseCount = C.entryCount(d0);
    const baseEntries = C.rowEntries(d0).length;

    // 加满（sessions 已有 1 场，再补 MAX-1 场）
    const added = [];
    for (let i = 0; i < C.MAX_SESSIONS - 1; i++) added.push(!!C.addSession(d0));
    const over = C.addSession(d0);           // 应该被拒
    const full = C.entryCount(d0);
    const fullRows = C.rowEntries(d0);

    // 删掉一场
    const removed = C.removeSession(d0, 0);
    const afterRemove = C.entryCount(d0);

    // 老数据 v1~v3：字段直接挂在 day 上，载入时必须迁成 sessions
    const legacyRaw = { days: [{ dow: 0, time: '20:00', type: 'game', title: '老数据', note: '', off: false, highlight: false }] };
    C.migrateWeek(legacyRaw);
    const legacyEntries = C.rowEntries(legacyRaw.days[0]).length;
    const legacyTitle = (legacyRaw.days[0].sessions[0] || {}).title;
    const legacyNoTopLevel = legacyRaw.days[0].title === undefined;

    // 老数据 v4：主条目 + more[]，迁移后应该原顺序拼成 sessions
    const v4Raw = { days: [{ dow: 0, time: '20:00', type: 'game', title: '第一场', note: '', off: false, highlight: false,
      more: [{ time: '22:00', type: 'sing', title: '第二场', note: '' },
             { time: '23:30', type: 'talk', title: '第三场', note: '' }] }] };
    C.migrateWeek(v4Raw);
    const v4Titles = v4Raw.days[0].sessions.map(s => s.title).join('|');

    // 空行必须有 sessions 数组
    const fresh = C.createWeek(new Date(2026, 11, 1), 'weekly').days[0];

    return {
      maxSessions: C.MAX_SESSIONS,
      baseCount, baseEntries,
      addedAll: added.every(Boolean),
      overRejected: over === null,
      full, fullRows: fullRows.length,
      removedOk: !!removed,
      afterRemove,
      legacyEntries, legacyTitle, legacyNoTopLevel,
      v4Titles,
      freshHasSessions: Array.isArray(fresh.sessions),
      // 平级之后不该再有 main 标记
      noMainFlag: fullRows.every(e => e.main === undefined),
      idxSeq: fullRows.map(e => e.idx).join(',')
    };
  })()`);

  check('新建的一行默认 1 场', data.baseCount === 1 && data.baseEntries === 1,
    `${data.baseCount} 场 / ${data.baseEntries} 条`);
  check('能连着加满', data.addedAll, `上限 ${data.maxSessions} 场`);
  check('超过上限会被拒绝（返回 null）', data.overRejected, '');
  check('加满后共 4 场', data.full === 4 && data.fullRows === 4, `${data.full} 场`);
  check('删一场后回到 3 场', data.removedOk && data.afterRemove === 3, `${data.afterRemove} 场`);
  check('v3 老数据迁移成 1 场且文字不丢',
    data.legacyEntries === 1 && data.legacyTitle === '老数据' && data.legacyNoTopLevel,
    `${data.legacyEntries} 场 / 「${data.legacyTitle}」`);
  check('v4 老数据（主 + more）按原顺序拼成 sessions',
    data.v4Titles === '第一场|第二场|第三场', data.v4Titles);
  check('新建行带 sessions 数组', data.freshHasSessions, '');
  check('平级模型里没有 main 标记', data.noMainFlag, '');
  check('rowEntries 的 idx 从 0 递增', data.idxSeq === '0,1,2,3', data.idxSeq);

  /* ---------------------------------------------- 2. 行高按场次加权 */
  const geom = await evalJs(`(() => {
    const C = window.Core;

    function mk(multiDow, extras) {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false;
      w.days.forEach((row, i) => {
        row.off = false;
        row.sessions[0].time = '20:0' + (i % 10);
        row.sessions[0].title = '内容' + (i + 1);
      });
      if (multiDow != null) {
        for (let k = 0; k < extras; k++) C.addSession(w.days[multiDow]);
      }
      return w;
    }

    const single = mk(null, 0);
    const multi = mk(0, 2);      // 周一 3 场

    const bS = C.computeBox('landscape', single);
    const bM = C.computeBox('landscape', multi);

    // 单位权重
    const uS = bS.rowUnits, uM = bM.rowUnits;

    // 单场时各单位应该都是 1
    const allOne = uS.every(u => u === 1);
    // 多场那行 = 1 + 2*1 = 3 单位
    //
    // 这里曾经是 1 + 2*0.62 = 2.24：额外场次只分到 0.62 个单位，
    // 字号也跟着缩到 0.76，还得靠裁剪切掉越界笔画。用户看了直说
    // "花里胡哨""不用搞什么压缩大小优美排版"。现在每场都占满
    // 一个单位 —— 有几场就多高，每场一样大，规则一句话说完。
    const expectUnit = 1 + 2 * 1;
    const unitOk = Math.abs(uM[0] - expectUnit) < 1e-6;
    // 其它行仍是 1
    const othersOne = uM.slice(1).every(u => u === 1);

    // 单位基准行高在多场时必须变小或相等（不能被撑爆）
    // 总"单位数"增加，所以基准高度要相应下降
    return {
      allOne,
      unit0: uM[0], expectUnit, unitOk, othersOne,
      rowH_S: bS.rowH, rowH_M: bM.rowH,
      units_S: bS.totalUnits, units_M: bM.totalUnits,
      tail_S: bS.tailSpace, tail_M: bM.tailSpace
    };
  })()`);

  check('没有多场时每行单位都是 1', geom.allOne, '');
  check('一场多排两场 → 该行 3 个单位（每场各占一个）',
    geom.unitOk && geom.othersOne, `实际 ${geom.unit0}, 期望 ${geom.expectUnit}`);
  check('多场后总单位数变大', geom.units_M > geom.units_S,
    `${geom.units_S} → ${geom.units_M}`);
  check('多场后单位基准行高下降（不是把整块撑高）',
    geom.rowH_M < geom.rowH_S, `${geom.rowH_S} → ${geom.rowH_M}`);

  /* ---------------------------------------------- 3. 绘制：不越界、不重叠 */
  const draw = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const sizes = ['landscape', 'portrait', 'square', 'xiaohongshu'];
    const layouts = ['list', 'card', 'minimal'];
    const out = [];

    for (const size of sizes) {
      for (const layout of layouts) {
        const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
        w.isDemo = false;
        w.layout = layout;
        w.handle = '@测试';
        w.days.forEach((row, i) => {
          row.off = i >= 5;
          row.sessions[0].time = row.off ? '' : '20:0' + (i % 10);
          row.sessions[0].title = row.off ? '休息' : '内容' + (i + 1);
          row.sessions[0].type = row.off ? 'rest' : 'game';
        });
        // 周一 2 场、周三 4 场 —— 空行和多场混在一起，最容易排崩
        C.addSession(w.days[0]);
        w.days[0].sessions[1].time = '22:00';
        w.days[0].sessions[1].title = '第二场内容';
        for (let k = 0; k < 3; k++) {
          C.addSession(w.days[2]);
          const cur = w.days[2].sessions[k + 1];
          cur.time = '2' + (k + 1) + ':00';
          cur.title = '第' + (k + 2) + '场';
        }

        const cv = document.createElement('canvas');
        const r = await P.paint(cv, w, { scale: 1, sizeId: size });
        const box = r.box;
        const ctx = cv.getContext('2d');

        // 画布四边查墨迹。背景是浅色渐变（四边实测 247~253），
        // 所以判据用亮度阈值而不是"跟某个像素比色差" —— 渐变本身
        // 色差就有 6~8，用色差比会把整条边都算成有内容。
        // 只有深色像素（三通道和 < 600）才算真的把字画到边上了。
        const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
        const dark = p => (img[p] + img[p + 1] + img[p + 2]) < 600;
        let edgeInk = 0;
        for (let x = 0; x < cv.width; x++) {
          if (dark((0 * cv.width + x) * 4)) edgeInk++;
          if (dark(((cv.height - 1) * cv.width + x) * 4)) edgeInk++;
        }
        for (let y = 0; y < cv.height; y++) {
          if (dark((y * cv.width + 0) * 4)) edgeInk++;
          if (dark((y * cv.width + cv.width - 1) * 4)) edgeInk++;
        }

        // 正文区高度不能越出画布
        const inBounds = box.daysBottom == null
          ? true
          : box.daysBottom <= box.H - 1;

        out.push({ size, layout, edgeInk, inBounds,
          rowH: Math.round(box.rowH * 100) / 100,
          tail: Math.round(box.tailSpace || 0) });
      }
    }
    return out;
  })()`);

  const badEdge = draw.filter(d => d.edgeInk > 0);
  check('12 种尺寸×版式组合都没有内容贴边被裁',
    badEdge.length === 0,
    badEdge.length ? badEdge.map(d => `${d.size}/${d.layout}:${d.edgeInk}px`).join(' ') : '全干净');
  const badBound = draw.filter(d => !d.inBounds);
  check('正文区不越出画布', badBound.length === 0,
    badBound.map(d => `${d.size}/${d.layout}`).join(' ') || '全部在里面');

  /* ---------------------------------------------- 3b. 多场分格的几何自洽 */
  const slot = await evalJs(`(() => {
    const C = window.Core;
    const out = [];
    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false;
      w.days.forEach((row, i) => {
        row.off = i >= 5; row.sessions[0].time = row.off ? '' : '20:0' + (i % 10);
        row.sessions[0].title = row.off ? '休息' : '内容' + (i + 1);
      });
      for (let k = 0; k < 3; k++) C.addSession(w.days[2]);   // 周三 4 场

      const b = C.computeBox(size, w);
      const rb = b.rowBoxes;

      // 1) 每行高度 = rowH × 单位，slot = 高度 / 单位（每场一格）
      const hOk = rb.every((o, i) => Math.abs(o.h - b.rowH * b.rowUnits[i]) < 1e-6);
      // 2) 4 场那行 = 1 + 3*1 = 4 个单位，slot 应等于 rowH（每场一格等高）
      const wed = rb[2];
      const slotOk = Math.abs(wed.slot - b.rowH) < 1e-6;
      // 3) 各行区间不交叠（top 单调递增且 h>0）
      let sepOk = true;
      for (let i = 1; i < rb.length; i++) {
        if (!(rb[i].top >= rb[i - 1].top + rb[i - 1].h)) sepOk = false;
      }
      /*
       * 4) 最后一行下沿不越出 days 块 —— **仅当排得下时**才要求这件事。
       *
       * 行高有下限（unitFloorH），所以"周三排 4 场"这种 10 个单位的排布
       * 在某些尺寸上确实放不下。这时候正确的行为不是硬挤进去，
       * 而是保持行高可读、如实报警（见 core.validate 里的「放不下」）。
       * 把"越界"当成失败会让这条断言逼着代码去压行高，
       * 等于把做减法又改回压缩。
       */
      const daysBlk = b.layoutBlocks.find(x => x.kind === 'days');
      const lastBot = rb[rb.length - 1].top + rb[rb.length - 1].h;
      const needH = b.rowH * b.totalUnits + b.rowGap * (w.days.length - 1);
      const fits = needH <= daysBlk.h + 1;
      const bottomOk = fits ? (lastBot <= daysBlk.h + 1) : true;
      // 放不下时必须报警，不能让用户以为少了一天
      const warned = fits ? true
        : C.validate(w, size).issues.some(x => x.msg.includes('放不下'));

      // 5) 单场行的 slot 必须等于 rowH 本身（不缩水）
      const singleOk = Math.abs(rb[0].slot - b.rowH) < 1e-6;

      out.push({ size, hOk, slotOk, sepOk, bottomOk, singleOk, fits, warned,
        wedUnit: Math.round(wed.unit * 1000) / 1000,
        wedSlot: Math.round(wed.slot * 10) / 10, rowH: Math.round(b.rowH * 10) / 10,
        lastBot: Math.round(lastBot), blkH: Math.round(daysBlk.h) });
    }
    return out;
  })()`);

  check('每行高度 = 单位基准高 × 该行单位数',
    slot.every(s => s.hOk), slot.map(s => s.size).join(' '));
  check('4 场那行的每场格子高度仍等于单位基准高',
    slot.every(s => s.slotOk), slot.map(s => `${s.size}:${s.wedSlot}/${s.rowH}`).join(' '));
  check('各行纵向区间互不交叠', slot.every(s => s.sepOk), '');
  check('排得下时，最后一行下沿不越出 days 块',
    slot.every(s => s.bottomOk),
    slot.map(s => `${s.size}:${s.lastBot}/${s.blkH}${s.fits ? '' : '(放不下)'}`).join(' '));
  check('排不下时必须如实报警（不许静默少画一天）',
    slot.every(s => s.warned),
    slot.filter(s => !s.fits).map(s => s.size).join(' ') || '全部排得下');
  check('单场行的格子高度不缩水', slot.every(s => s.singleOk), '');

  /* ---------------------------------------------- 3c. 卡内分格装得下字 */
  /*
   * 这一条锁的是「多场之后字会不会被压到一起」。
   *
   * 用几何而不是数像素：像素里两段文字只要挨得近就算一条墨迹带，
   * 判不出"是两行靠得近"还是"真的叠在一起"。而字形高度和槽高
   * 都是算得出来的，直接比这两个数最干净。
   *
   * 后续场次的字号在 painter 里和主条目**完全一致**（做减法时去掉了
   * 原来的 0.74 / 0.76 缩小系数）：
   *   时间 fsTime = font.time * rowScale(baseH)
   *   标题 fsBody = font.body * rowScale(baseH)
   * 一行文字连同行距约 1.35 个字号，槽高必须大于它。
   */
  const fit = await evalJs(`(() => {
    const C = window.Core;
    const out = [];
    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false;
      w.days.forEach((row, i) => {
        row.off = i >= 5; row.sessions[0].time = row.off ? '' : '20:0' + (i % 10);
        row.sessions[0].title = row.off ? '休息' : '内容' + (i + 1);
      });
      for (let k = 0; k < 3; k++) C.addSession(w.days[2]);   // 周三 4 场，最挤的情况

      const b = C.computeBox(size, w);
      const rowScale = h => Math.max(0.70, Math.min(1.9, h / 101));

      // 后续场次的字号（与 painter 里 drawExtras 的系数保持一致：不缩）
      const rs = rowScale(b.rowH);
      const fsTime = b.font.time * rs;
      const fsBody = b.font.body * rs;
      const need = Math.max(fsTime, fsBody) * 1.35;   // 一行字 + 行距

      // 最挤的那一行：4 场，每格 slot
      const wed = b.rowBoxes[2];
      const slack = wed.slot - need;

      out.push({ size,
        slot: Math.round(wed.slot * 10) / 10,
        need: Math.round(need * 10) / 10,
        slack: Math.round(slack * 10) / 10,
        ok: slack > 0 });
    }
    return out;
  })()`);

  check('一天 4 场时每格仍装得下一行字',
    fit.every(f => f.ok),
    fit.map(f => `${f.size}: 槽${f.slot} vs 字${f.need}（余 ${f.slack}）`).join(' | '));

  /* ---------------------------------------------- 3d. 每个场次槽真的画了东西 */
  /*
   * 分格排完之后最容易出的错是「算出来了但没画」——
   * 槽位算得漂亮，某一格却是空的，光看几何根本发现不了。
   *
   * 这里逐槽数暗像素：
   *   1. 三条都有内容时，三个槽都必须有墨迹
   *   2. 把第二场清空后，第二个槽必须变干净
   *
   * 第 2 步是关键 —— 它证明"槽里有墨迹"确实是这一场画的，
   * 而不是从隔壁槽漏过来的。
   */
  const slotInk = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.layout = 'list'; w.theme = 'macaron';
    w.days.forEach((row, i) => {
      row.off = i >= 5; row.sessions[0].time = row.off ? '' : '20:0' + (i % 10);
      row.sessions[0].title = row.off ? '休息' : '内容' + (i + 1);
    });
    C.addSession(w.days[0]);
    C.addSession(w.days[0]);
    w.days[0].sessions[1].time = '22:00'; w.days[0].sessions[1].title = '第二场内容';
    w.days[0].sessions[2].time = '23:30'; w.days[0].sessions[2].title = '第三场内容';

    async function inkBySlot(week) {
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, week, { scale: 1, sizeId: 'landscape' });
      const box = r.box;
      const daysBlk = box.layoutBlocks.find(x => x.kind === 'days');
      const daysTop = box.tableTop + daysBlk.top;
      const o = box.rowBoxes[0];
      const ctx = cv.getContext('2d');
      const img = ctx.getImageData(0, 0, cv.width, cv.height).data;

      /*
       * 分界不是把整行三等分。
       *
       * 主条目单独占 baseH = rowH × 1，额外场次从 rowH 之后开始、
       * 在剩下的高度里等分。按三等分切会把主条目的时间文字算进
       * 第一个额外槽里，量出来的数就不对了。
       */
      const baseH = box.rowH;
      const extraH = o.h - baseH;
      const slotEach = extraH / 2;

      const regions = [
        { name: '主条目', y0: daysTop + o.top, y1: daysTop + o.top + baseH },
        { name: '第2场', y0: daysTop + o.top + baseH, y1: daysTop + o.top + baseH + slotEach },
        { name: '第3场', y0: daysTop + o.top + baseH + slotEach, y1: daysTop + o.top + o.h }
      ];

      /*
       * 只量**内容列**，不量左栏。
       *
       * 星期徽章现在独立占左栏、按整行高居中 —— 一天三场时
       * 它会落在第 2 场的纵向区间里。如果从 padX 量起，
       * 「清空第二场」之后那个区域的墨迹里还留着「一」，
       * 掉幅永远到不了两成，看起来像"清空没生效"。
       * 尺子必须跟着版式走：横向起点用 listGutter().bodyX。
       */
      const gut = P.listGutter(box, week);
      const inkX0 = Math.round(gut.bodyX);
      const inkX1 = Math.round(gut.bodyRight);

      const out = [];
      for (const rg of regions) {
        // 上沿多缩 6px：分隔线就画在分界线上，lineWidth 有 1~2px，
        // 加上抗锯齿会蔓延两三行。缩太少会把分隔线本身数成内容。
        const y0 = Math.round(rg.y0) + 6;
        const y1 = Math.round(rg.y1) - 3;
        let ink = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = inkX0; x < inkX1; x++) {
            const p = (y * cv.width + x) * 4;
            if (img[p] + img[p + 1] + img[p + 2] < 620) ink++;
          }
        }
        out.push(ink);
      }
      return out;
    }

    const all = await inkBySlot(w);
    // 把第二场清空（时间和标题都抹掉）
    w.days[0].sessions[1].time = '';
    w.days[0].sessions[1].title = '';
    const cleared = await inkBySlot(w);

    /*
     * 第三条基准：从一开头就没有第二场内容。
     *
     * 光比「清空前后」会失真 —— 场次槽位上永远留着栏目标签胶囊
     * （现在胶囊里还有一枚图标），那部分墨迹不会因为清空而消失。
     * 剩下的 20% 里有一部分是它，而不是"没清干净"。
     *
     * 所以再排一次"本来就没有第二场内容"的版式作基准：
     * 清空后的量应该和它**基本相等**（差的是分隔线与抗锯齿）。
     * 这才是"内容真的没了"的准确判据，而且不依赖字号/主题的绝对值。
     */
    const w2 = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w2.isDemo = false; w2.layout = 'list'; w2.theme = 'macaron';
    w2.days.forEach((row, i) => {
      row.off = i >= 5; row.sessions[0].time = row.off ? '' : '20:0' + (i % 10);
      row.sessions[0].title = row.off ? '休息' : '内容' + (i + 1);
    });
    C.addSession(w2.days[0]);
    C.addSession(w2.days[0]);
    // 第二场空白，第三场有内容 —— 和清空后的 w 完全同构
    w2.days[0].sessions[1].time = ''; w2.days[0].sessions[1].title = '';
    w2.days[0].sessions[2].time = '23:30'; w2.days[0].sessions[2].title = '第三场内容';
    const emptyBase = await inkBySlot(w2);

    return { all, cleared, emptyBase };
  })()`);

  check('三条都有内容时，三个区域都有墨迹',
    slotInk.all.every(v => v > 100),
    slotInk.all.map((v, i) => `${['主条目', '第2场', '第3场'][i]}:${v}px`).join(' '));

  /*
   * 清空第二场后，第二场区域里的"内容墨迹"必须消失。
   *
   * 不能直接要求"掉到两成以下"：场次槽位上永远留着栏目标签胶囊
   * （现在胶囊里还有一枚图标），这部分墨迹跟有没有标题无关。
   * 所以判据分两步：
   *   1. 清空后必须**明显**少于清空前（证明标题/时间真的没了）
   *   2. 清空后必须和"本来就没写第二场"的基准版式基本相等
   *      （证明剩下的全是标签这类固定装饰，一点内容都没漏）
   * 两条都过才算干净，比单看百分比可靠。
   */
  const dropPct = slotInk.all[1] ? slotInk.cleared[1] / slotInk.all[1] : 0;
  const baseDiff = slotInk.emptyBase[1]
    ? Math.abs(slotInk.cleared[1] - slotInk.emptyBase[1]) / slotInk.emptyBase[1]
    : 1;

  check('清空第二场后，第二场区域的内容墨迹确实消失',
    dropPct < 0.45
    && baseDiff < 0.25
    && slotInk.cleared[0] > 100 && slotInk.cleared[2] > 100,
    `第2场 ${slotInk.all[1]} → ${slotInk.cleared[1]}px（剩 ${(dropPct * 100).toFixed(0)}%）；`
    + `同构空白基准 ${slotInk.emptyBase[1]}px（差 ${(baseDiff * 100).toFixed(0)}%）；`
    + `主条目 ${slotInk.cleared[0]}px / 第3场 ${slotInk.cleared[2]}px 未受影响`);

  /* ---------------------------------------------- 4. 切类型不丢场次 */
  const stash = await evalJs(`(() => {
    const C = window.Core;
    let w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.days.forEach((row, i) => {
      row.off = false; row.sessions[0].time = '20:0' + (i % 10);
      row.sessions[0].title = '周表第' + (i + 1) + '天';
    });
    // 周二加两场，写清楚内容
    C.addSession(w.days[1]);
    C.addSession(w.days[1]);
    w.days[1].sessions[1].time = '22:00';
    w.days[1].sessions[1].title = '周二第二场';
    w.days[1].sessions[2].time = '23:30';
    w.days[1].sessions[2].title = '周二第三场';

    const before = C.entryCount(w.days[1]);

    // 切到公告
    const r1 = C.switchDoc(w, 'notice');
    w = r1.week;
    const inNotice = C.entryCount(w.days[1]);
    const noticeTitle = w.days[1].sessions.length > 1 ? w.days[1].sessions[1].title : '';

    // 切回周表
    const r2 = C.switchDoc(w, 'promo');
    w = r2.week;
    const r3 = C.switchDoc(w, 'weekly');
    w = r3.week;
    const back = C.entryCount(w.days[1]);
    const backTitles = w.days[1].sessions.map(m => m.title).join('|');
    const backTimes = w.days[1].sessions.map(m => m.time).join('|');
    const mainTitle = w.days[1].sessions[0].title;

    // 深拷贝检查：改草稿副本不能污染另一份
    const r4 = C.switchDoc(w, 'notice');
    const w2 = r4.week;
    w2.days[1].sessions[1].title = '被改过了';
    const r5 = C.switchDoc(w2, 'weekly');
    const backAgain = r5.week.days[1].sessions[1].title;

    return { before, inNotice, noticeTitle, back, backTitles, backTimes, mainTitle, backAgain };
  })()`);

  check('切到公告后场次数保留', stash.inNotice === stash.before,
    `周表 ${stash.before} → 公告 ${stash.inNotice}`);
  check('切到公告后额外场次内容还在', stash.noticeTitle === '周二第二场', stash.noticeTitle);
  check('切回周表整份还原场次数', stash.back === stash.before, `${stash.back} 场`);
  // 平级之后 sessions 全部条目一起比，没有"额外场次"这一小撮了
  check('切回周表所有场次标题完整',
    stash.backTitles === '周表第2天|周二第二场|周二第三场', stash.backTitles);
  check('切回周表所有场次时间完整',
    stash.backTimes === '20:01|22:00|23:30', stash.backTimes);
  check('切回周表第一场标题没被串改', stash.mainTitle === '周表第2天', stash.mainTitle);
  check('stash 存的是深拷贝（改副本不污染存档）',
    stash.backAgain === '周二第二场', stash.backAgain);

  /* ---------------------------------------------- 5. 体检 */
  const vd = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.days.forEach((row, i) => {
      row.off = false; row.sessions[0].time = '20:0' + (i % 10); row.sessions[0].title = '内容' + (i + 1);
    });

    // 完全空着的额外场次
    C.addSession(w.days[0]);
    const emptyExtra = C.rowIssues(w, w.days[0]).map(x => x.msg).join(' / ');

    // 时间格式错
    const w2 = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w2.isDemo = false;
    w2.days.forEach((row, i) => {
      row.off = false; row.sessions[0].time = '20:0' + (i % 10); row.sessions[0].title = '内容' + (i + 1);
    });
    C.addSession(w2.days[0]);
    w2.days[0].sessions[1].time = '25:99';
    w2.days[0].sessions[1].title = '坏时间';
    const badTime = C.rowIssues(w2, w2.days[0]);

    // 时间倒序
    const w3 = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w3.isDemo = false;
    w3.days.forEach((row, i) => {
      row.off = false; row.sessions[0].time = '20:0' + (i % 10); row.sessions[0].title = '内容' + (i + 1);
    });
    w3.days[0].sessions[0].time = '23:00';
    C.addSession(w3.days[0]);
    w3.days[0].sessions[1].time = '19:00';
    w3.days[0].sessions[1].title = '比上一场早';
    const reversed = C.rowIssues(w3, w3.days[0]);

    // 正常多场不该有任何意见
    const w4 = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w4.isDemo = false;
    w4.days.forEach((row, i) => {
      row.off = false; row.sessions[0].time = '20:0' + (i % 10); row.sessions[0].title = '内容' + (i + 1);
    });
    C.addSession(w4.days[0]);
    w4.days[0].sessions[1].time = '22:00';
    w4.days[0].sessions[1].title = '晚场';
    const clean = C.rowIssues(w4, w4.days[0]);

    return {
      emptyExtra,
      badTimeErr: badTime.filter(x => x.level === 'error' && x.field === 'time').length,
      reversedWarn: reversed.filter(x => x.field === 'time' && /比上一场早/.test(x.msg)).length,
      cleanCount: clean.length,
      cleanMsgs: clean.map(x => x.msg).join(' / ')
    };
  })()`);

  /*
   * 平级之后，空场次的措辞从「第 2 场还空着」变成和第 1 场同一套
   * 「第 N 场：没填开播时间 / 没填内容」—— 因为这本来就是同一件事。
   * 断言要惩罚的是"**没说**"，不是"措辞变了"。
   */
  check('空着的场次会提示（点名第几场）',
    /第 2 场：没填/.test(vd.emptyExtra), vd.emptyExtra.slice(0, 80));
  check('场次时间格式错会报错', vd.badTimeErr > 0, `${vd.badTimeErr} 条`);
  check('场次时间倒序会提示', vd.reversedWarn > 0, `${vd.reversedWarn} 条`);
  check('正常多场不产生任何警告', vd.cleanCount === 0, vd.cleanMsgs || '干净');

  /* ---------------------------------------------- 6. 文案 */
  const post = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.days.forEach((row, i) => {
      row.off = i >= 5;
      row.sessions[0].time = row.off ? '' : '20:0' + (i % 10);
      row.sessions[0].title = row.off ? '休息' : '内容' + (i + 1);
      row.sessions[0].type = row.off ? 'rest' : 'game';
    });
    C.addSession(w.days[0]);
    w.days[0].sessions[1].time = '22:00';
    w.days[0].sessions[1].title = '深夜场';
    C.addSession(w.days[0]);
    w.days[0].sessions[2].time = '23:30';
    w.days[0].sessions[2].title = '收尾';

    const t = C.buildPost(w);
    const lines = t.split('\\n');
    const ext = lines.filter(l => l.indexOf('└') === 0);
    const day1 = lines.find(l => l.indexOf('周一') === 0) || '';
    return {
      extCount: ext.length,
      extLines: ext.slice(0, 2).join(' ⏎ '),
      hasTimes: ext.some(l => l.indexOf('22:00') > 0) && ext.some(l => l.indexOf('23:30') > 0),
      hasTitles: ext.some(l => l.indexOf('深夜场') > 0) && ext.some(l => l.indexOf('收尾') > 0),
      full: t.slice(0, 400)
    };
  })()`);

  check('文案里额外场次各占一行', post.extCount === 2, `${post.extCount} 行`);
  check('额外场次用 └ 续行标记', post.extLines.indexOf('└') === 0, post.extLines);
  check('文案带全部场次时间', post.hasTimes, '');
  check('文案带全部场次标题', post.hasTitles, '');

  /* ---------------------------------------------- 7. 界面 */
  const ui = await evalJs(`(async () => {
    const W = window.__wss;
    W.setWeek(Object.assign(window.Core.demoWeek(new Date(2026, 11, 1)), { stash: {} }));
    await new Promise(r => setTimeout(r, 120));
    // 展开周一
    document.querySelectorAll('#dayList .day-head')[0].click();
    await new Promise(r => setTimeout(r, 80));

    const day0 = () => document.querySelectorAll('#dayList .day')[0];
    const cards0 = day0().querySelectorAll('.entry-card').length;
    const add0 = !!day0().querySelector('.entry-add');

    // 点「加一场」
    day0().querySelector('.entry-add').click();
    await new Promise(r => setTimeout(r, 80));
    const cards1 = day0().querySelectorAll('.entry-card').length;
    const dataAfterAdd = W.getWeek().days[0].sessions.length;
    const head1 = !!day0().querySelector('.entry-head');

    // 再点两次，到 4 场
    day0().querySelector('.entry-add').click();
    await new Promise(r => setTimeout(r, 80));
    day0().querySelector('.entry-add').click();
    await new Promise(r => setTimeout(r, 80));
    const cards4 = day0().querySelectorAll('.entry-card').length;
    // 第 4 场之后按钮应该消失（到上限）
    const addGone = !day0().querySelector('.entry-add');
    const capHint = /最多 4 场/.test(day0().textContent);

    // 删一场
    const del = day0().querySelector('.entry-del');
    del.click();
    await new Promise(r => setTimeout(r, 80));
    const cards3 = day0().querySelectorAll('.entry-card').length;
    const dataAfterDel = W.getWeek().days[0].sessions.length;

    // 摘要上的「共 N 场」标记
    const mark = day0().querySelector('.day-summary .multi-mark');
    const markTxt = mark ? mark.textContent : '';

    return { cards0, add0, cards1, dataAfterAdd, head1, cards4, addGone, capHint,
             cards3, dataAfterDel, markTxt };
  })()`);

  check('展开一天默认只有一张场次卡', ui.cards0 === 1, `${ui.cards0} 张`);
  check('有「加一场」按钮', ui.add0, '');
  // sessions 是平级数组，加一场 = 长度 1 → 2（旧模型里 more.length 是 0 → 1）
  check('加一场后 DOM 多一张卡、数据多一场',
    ui.cards1 === 2 && ui.dataAfterAdd === 2, `DOM ${ui.cards1} / 数据 ${ui.dataAfterAdd}`);
  check('第二场起带「第 N 场」抬头', ui.head1, '');
  check('加满 4 场后共 4 张卡', ui.cards4 === 4, `${ui.cards4} 张`);
  check('到上限后按钮消失并给出说明', ui.addGone && ui.capHint, '');
  check('删一场后 DOM 与数据都少一场',
    ui.cards3 === 3 && ui.dataAfterDel === 3, `DOM ${ui.cards3} / 数据 ${ui.dataAfterDel}`);
  check('摘要上标出这天共几场', /共 3 场/.test(ui.markTxt), ui.markTxt || '(没有)');

  /* ---------------------------------------------- 7b. 场次卡不撑破左栏 */
  /*
   * 一天多场是"往左栏里塞更多控件"，最容易出的事是横向溢出 ——
   * 左栏固定宽度，多一层带左边线的卡片 + 删除按钮，行的可用宽度就少了。
   * 溢出不会报错，只会让右边被裁掉，用户点不到。
   */
  const spill = await evalJs(`(async () => {
    const W = window.__wss;
    const out = [];
    for (const docKey of ['weekly', 'notice', 'promo', 'life', 'list']) {
      const w = window.Core.createWeek(new Date(2026, 11, 1), docKey);
      w.isDemo = false;
      w.days.forEach((row, i) => {
        row.sessions[0].time = '20:0' + (i % 10);
        row.sessions[0].title = '内容' + (i + 1);
        row.sessions[0].type = 'game';
      });
      // 每天都塞满额外场次，最挤的情况
      w.days.forEach(row => {
        for (let k = 0; k < window.Core.MAX_SESSIONS; k++) window.Core.addSession(row);
      });
      W.setWeek(w);
      await new Promise(r => setTimeout(r, 150));
      // 全部展开
      const btn = document.querySelector('#btnToggleAll');
      if (btn && btn.textContent.indexOf('展开') === 0) { btn.click(); }
      await new Promise(r => setTimeout(r, 200));

      const list = document.querySelector('#dayList');
      let worst = 0;
      document.querySelectorAll('#dayList .entry-card').forEach(c => {
        const r = c.getBoundingClientRect();
        const lr = list.getBoundingClientRect();
        worst = Math.max(worst, Math.round(r.right - lr.right));
      });
      out.push({ docKey, cards: document.querySelectorAll('#dayList .entry-card').length,
        spill: worst, scrollW: list.scrollWidth, clientW: list.clientWidth });
    }
    // 还原，别把脏数据留给下一支测试
    window.__wss.setWeek(window.Core.demoWeek(new Date(2026, 11, 1)));
    return out;
  })()`);

  check('五种文档类型下，场次卡都不横向溢出左栏',
    spill.every(s => s.spill <= 2),
    spill.map(s => `${s.docKey}:${s.cards}卡/${s.spill}px`).join(' '));
  check('左栏不出现横向滚动条',
    spill.every(s => s.scrollW <= s.clientW + 2),
    spill.map(s => `${s.docKey}:${s.scrollW}/${s.clientW}`).join(' '));

  /* ---------------------------------------------- 8. 老数据迁移 */
  const mig = await evalJs(`(() => {
    const C = window.Core;
    // 模拟 v3 时代存下的周表：字段直接挂在 day 上，没有 sessions
    const legacy = {
      version: 3, doc: 'weekly', start: '2026-11-30', end: '2026-12-06',
      title: '老周表', theme: 'paper', layout: 'card',
      days: [
        { dow: 0, time: '20:00', type: 'game', title: '老内容A', note: '', off: false, highlight: false },
        { dow: 1, time: '21:00', type: 'talk', title: '老内容B', note: '', off: false, highlight: false }
      ],
      blocks: [{ id: 'days', kind: 'days' }]
    };
    const m = C.migrateWeek(JSON.parse(JSON.stringify(legacy)));
    const allHaveSessions = m.days.every(d => Array.isArray(d.sessions) && d.sessions.length === 1);
    const contentKept = m.days[0].sessions[0].title === '老内容A'
      && m.days[1].sessions[0].time === '21:00';
    // 老字段必须清干净 —— 留着两份数据迟早打架
    const topCleared = ['time', 'title', 'type', 'note', 'highlight', 'more']
      .every(k => m.days[0][k] === undefined);
    const stashFixed = !!m.stash;

    // 迁移之后再"加一场"必须能正常工作（这是老数据会崩的那一步）
    const added = C.addSession(m.days[0]);
    added.title = '迁移后新增';
    const afterCount = C.entryCount(m.days[0]);
    const roundTrip = C.rowEntries(m.days[0])[1].title;

    // 已经有 more 的不能被重置
    const withData = C.createWeek(new Date(2026, 11, 1), 'weekly');
    C.addSession(withData.days[0]);
    withData.days[0].sessions[1].title = '已有的第二场';
    const m2 = C.migrateWeek(withData);
    const kept = m2.days[0].sessions[1].title;

    return { allHaveSessions, contentKept, topCleared, stashFixed, afterCount, roundTrip, kept };
  })()`);

  check('老数据迁移后每天都有 1 个 session', mig.allHaveSessions, '');
  check('迁移不改动已有内容', mig.contentKept, '');
  check('迁移清掉 day 上的旧字段', mig.topCleared, '');
  check('迁移补上 stash 字段', mig.stashFixed, '');
  check('迁移后能正常加一场', mig.afterCount === 2 && mig.roundTrip === '迁移后新增',
    `${mig.afterCount} 场 / ${mig.roundTrip}`);
  check('已有 sessions 的数据不被重置', mig.kept === '已有的第二场', mig.kept);

  /* ---------------------------------------------- 9. 示范数据带 sessions */
  const demo = await evalJs(`(() => {
    const C = window.Core;
    const w = C.demoWeek(new Date(2026, 11, 1));
    // 示范数据每天只排一场，但 sessions 必须是数组
    const allArrays = w.days.every(d => Array.isArray(d.sessions) && d.sessions.length >= 1);
    const allSingle = w.days.every(d => C.entryCount(d) === 1);
    // 试着加一场，验证示范数据也能正常扩
    const ok = !!C.addSession(w.days[0]);
    return { allArrays, allSingle, ok };
  })()`);

  check('示范数据每天都带 sessions 数组', demo.allArrays, '');
  check('示范数据默认一天一场', demo.allSingle, '');
  check('示范数据也能正常加一场', demo.ok, '');

  /* ---------------------------------------------- 10. 星期栏与内容栏分离 */
  /*
   * 这一条锁的是用户明确提过的观感问题：
   *   「周几周几这件事，你不能和直播内容混在一起。要让人一眼看得出来
   *     哪边是代表周几礼拜几，然后这个周几礼拜几的边上是当天的内容。」
   *   「这里面就显得 08:00 和 19:00 有一些不是同级的。」
   *
   * 病根是徽章被当成行内第一个元素、和时间/标题排进同一条水平流。
   * 修法是把星期挪到左侧独立一栏。这里验证四件事：
   *   1. 内容列的起点确实在星期栏右侧（横向分开）
   *   2. 星期徽章整体落在内容列左边（不侵入内容区）
   *   3. 同一天两场的时间 x 完全一致（这才是"同级"）
   *   4. 星期徽章在整行的垂直中线上（一天几场都不影响它的位置）
   */
  const gutter = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const out = [];
    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false; w.layout = 'list'; w.handle = '@测试';
      w.days.forEach((d, i) => {
        d.off = false;
        d.sessions = [{ time: '20:0' + (i % 10), type: 'game', typeText: '',
                        title: '内容' + (i + 1), note: '', highlight: false }];
      });
      // 周一两场，时间必须严丝合缝对齐
      w.days[0].sessions = [
        { time: '08:00', type: 'game', typeText: '作业台', title: '早读', note: '', highlight: false },
        { time: '19:00', type: 'game', typeText: '', title: '晚间场', note: '', highlight: false }
      ];

      const cv = document.createElement('canvas');
      const origGet = cv.getContext.bind(cv);
      let texts = null;
      cv.getContext = function (t, a) {
        const c = origGet(t, a);
        if (texts) return c;
        texts = [];
        const of = c.fillText.bind(c);
        c.fillText = function (t2, x, y, mw) { texts.push({ t: String(t2), x, y }); return of(t2, x, y, mw); };
        return c;
      };
      const r = await P.paint(cv, w, { scale: 1, sizeId: size });
      const box = r.box;
      const G = P.listGutter(box, w);

      const t1 = texts.find(t => t.t === '08:00');
      const t2 = texts.find(t => t.t === '19:00');
      const badge = texts.find(t => t.t === '一');

      // 徽章方块的右边 = badgeX + badgeSz；内容列起点 = bodyX
      const badgeRight = G.badgeX + G.badgeSz;

      out.push({
        size,
        bodyX: Math.round(G.bodyX),
        badgeRight: Math.round(badgeRight),
        // 1) 内容列在徽章右边，且中间隔着分隔线
        separated: G.bodyX > badgeRight,
        // 2) 两场时间横向完全对齐
        timeAligned: !!t1 && !!t2 && Math.abs(t1.x - t2.x) < 0.01,
        timeX: t1 && t2 ? [Math.round(t1.x * 10) / 10, Math.round(t2.x * 10) / 10] : null,
        // 3) 时间都在内容列里（没被推到左栏去）
        timeInBody: !!t1 && t1.x >= G.bodyX - 1,
        /*
         * 4) 徽章按整行高居中。
         *
         * 徽章文字用 textBaseline='middle' 画在方块中心，
         * 所以它的 y 应该等于「行顶 + 行高/2」，换算到画布坐标
         * 就是 daysTop + o.top + o.h/2。这里留 2px 容差。
         */
        badgeY: badge ? Math.round(badge.y * 10) / 10 : null,
        rowCenterY: Math.round((box.tableTop
          + ((box.layoutBlocks || []).find(b => b.kind === 'days') || { top: 0 }).top
          + box.rowBoxes[0].top + box.rowBoxes[0].h / 2) * 10) / 10
      });
    }
    return out;
  })()`);

  check('内容列起点在星期栏右边（两栏横向分开）',
    gutter.every(g => g.separated),
    gutter.map(g => `${g.size}:内容${g.bodyX}>徽章右${g.badgeRight}`).join(' '));

  check('同一天两场的起始时间横向严格对齐（08:00 与 19:00 同级）',
    gutter.every(g => g.timeAligned),
    gutter.map(g => `${g.size}:${g.timeX ? g.timeX.join('=') : '?'}`).join(' '));

  check('时间落在内容列内，没有被推进星期栏',
    gutter.every(g => g.timeInBody),
    gutter.map(g => `${g.size}:${g.timeInBody}`).join(' '));

  check('星期徽章在整行垂直中线上（一天排几场都不影响它的位置）',
    gutter.every(g => g.badgeY != null && Math.abs(g.badgeY - g.rowCenterY) <= 2),
    gutter.map(g => `${g.size}:徽章y=${g.badgeY}/行中=${g.rowCenterY}`).join(' '));

  /*
   * 收尾：把工作区还原成一份干净的示范周表。
   *
   * 这一支会真的点「加一场」，而应用会把它存进 localStorage。
   * 留着这笔脏数据，下一支跑 verify.js 时读到的就是"9 个单位"的周表，
   * 行高被摊薄，「竖版两行式」那条会误报。测试之间不能互相下毒。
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
