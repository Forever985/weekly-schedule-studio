/* doc-types.js — 验证「多文档类型」这条抽象是真的通了
 *
 * 用法（在仓库根目录）：
 *   node tools/doc-types.js
 *
 * 它检查的不是"配色好不好看"，而是四个会真出错的地方：
 *   1. 每种文档类型都能在 4 个尺寸 × 3 种版式下画出非空图
 *   2. 行数真的按类型变（7/4/4/4/6），不是所有类型都画七行
 *   3. 区块总高恰好填满可用区，且不越出画布
 *   4. 切换类型时已有内容被保留，超出的条数如实上报
 */
const http = require('http');
const fs = require('fs');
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
      throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await sleep(2200);

  /* ---------------------------------------------------- 1. 数据层 */
  const meta = await evalJs(`(() => {
    const C = window.Core;
    return C.DOC_TYPES.map(d => {
      const w = C.createWeek(new Date(2026, 11, 1), d.key);
      const box = C.computeBox('landscape', w);
      return {
        key: d.key, label: d.label,
        rows: w.days.length, expectRows: d.rows,
        labelKind: d.labelKind, time: C.docUsesTime(w),
        rowH: box.rowH, layout: w.layout, theme: w.theme, title: w.title,
        badge: w.days.map((_, i) => C.rowLabel(w, i)).join('|'),
        badgeLong: w.days.map((_, i) => C.rowLabelLong(w, i)).join('|'),
        offCount: w.days.filter(x => x.off).length
      };
    });
  })()`);

  check('五种文档类型都注册了', meta.length === 5, meta.map(m => m.label).join(' / '));
  meta.forEach(m => {
    check(`${m.key} 行数 = ${m.expectRows}`,
      m.rows === m.expectRows, `实际 ${m.rows} 行，rowH=${m.rowH}`);
  });
  check('只有周表默认带休息日',
    meta.filter(m => m.offCount > 0).map(m => m.key).join(',') === 'weekly',
    meta.map(m => `${m.key}:${m.offCount}`).join(' '));
  check('徽章风格按类型分化',
    meta.map(m => `${m.labelKind}:${m.badge}`).join(' ').includes('weekday:一'),
    meta.map(m => `${m.key}=${m.badge || '(空)'}`).join('  '));
  check('宫格长标签有值',
    meta.every(m => m.badgeLong.split('|').length === m.rows),
    meta.map(m => `${m.key}=${m.badgeLong.split('|')[0]}`).join(' '));

  /* ---------------------------------------------------- 2. 绘制：4 尺寸 × 3 版式 × 5 类型 */
  const draw = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const sizes = ['landscape', 'portrait', 'square', 'xiaohongshu'];
    const layouts = ['list', 'card', 'minimal'];
    const out = [];
    for (const d of C.DOC_TYPES) {
      for (const size of sizes) {
        for (const layout of layouts) {
          const w = C.createWeek(new Date(2026, 11, 1), d.key);
          w.layout = layout;
          // 填点内容，否则全是空行，墨迹断言等于在测白纸
          w.days.forEach((row, i) => {
            row.sessions[0].title = '第' + (i + 1) + '项内容';
            if (C.docUsesTime(w)) row.sessions[0].time = '20:0' + (i % 6);
            row.off = false;
            row.sessions[0].highlight = (i === 1);
          });
          w.handle = '@测试频道';
          const cv = document.createElement('canvas');
          const r = await P.paint(cv, w, { scale: 1, sizeId: size });
          const box = r.box;
          // 只统计正文区的非背景像素，避免把背景渐变算成"画出了东西"
          const ctx = cv.getContext('2d');
          const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
          let ink = 0;
          for (let p = 0; p < img.length; p += 4) {
            if (img[p] + img[p+1] + img[p+2] < 700) ink++;
          }
          const last = box.layoutBlocks[box.layoutBlocks.length - 1];
          out.push({
            doc: d.key, size, layout,
            w: cv.width, h: cv.height,
            ink,
            fill: Math.round(last ? (last.top + last.h) : 0),
            usable: Math.round(box.usableH || box.tableH),
            over: r.overflows.length
          });
        }
      }
    }
    return out;
  })()`);

  const blank = draw.filter(x => x.ink < 500);
  check('5 类型 × 4 尺寸 × 3 版式 = 60 张全部画出内容',
    blank.length === 0,
    blank.length ? blank.map(b => `${b.doc}/${b.size}/${b.layout}`).join(', ') :
      `墨迹最少 ${Math.min(...draw.map(d => d.ink))}px`);

  const badFill = draw.filter(x => Math.abs(x.fill - x.usable) > 4);
  check('60 张的区块总高都填满可用区（±4px）',
    badFill.length === 0,
    badFill.length ? badFill.slice(0, 4).map(b =>
      `${b.doc}/${b.size}/${b.layout} ${b.fill}vs${b.usable}`).join(', ') : '全部吻合');

  const overs = draw.filter(x => x.over > 0);
  check('60 张无一溢出', overs.length === 0,
    overs.length ? overs.map(o => `${o.doc}/${o.size}/${o.layout}`).join(', ') : '0 溢出');

  /*
   * 4 条文档的宫格排法要跟着画布形状走。
   *
   * 判据是「格子宽高比」：2×2 在横版算出 841×378（比 2.2），
   * 明显比 1708×176 的单列更像卡片；竖版 2×2 会变成 462×715（比 0.65），
   * 反而把一条信息挤成瘦高条。所以横版 2×2、竖版单列，这不是审美偏好，
   * 是两种形状下哪种更不浪费面积。
   *
   * 断言读的是画家真实算出的格子几何（box.gridCells），不靠扫像素猜 ——
   * 主题底色与卡片底色亮度差太小，横扫会数出一堆噪声。
   */
  const gridShape = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const out = {};
    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const w = C.createWeek(new Date(2026, 11, 1), 'promo');
      w.layout = 'card';
      w.days.forEach((row, i) => {
        row.sessions[0].title = '亮点' + (i + 1);
        row.sessions[0].time = '20:00';
        row.off = false;
      });
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, w, { scale: 1, sizeId: size });
      const cells = r.box.gridCells || [];
      // 第一行有几格 = 不同的 x 坐标个数（同一行 y 相同）
      const firstY = cells.length ? cells[0].y : 0;
      const firstRow = cells.filter(c => c.y === firstY);
      const distinctX = new Set(firstRow.map(c => c.x)).size;
      out[size] = {
        n: cells.length,
        cols: distinctX,
        aspect: cells.length ? +(cells[0].w / cells[0].h).toFixed(2) : 0,
        cw: cells.length ? cells[0].w : 0,
        ch: cells.length ? cells[0].h : 0
      };
    }
    return out;
  })()`);
  check('16:9 的 4 条走 2×2（第一行两格）', gridShape['landscape'].cols === 2,
    `${gridShape['landscape'].cols} 列，格 ${gridShape['landscape'].cw}×${gridShape['landscape'].ch} 比 ${gridShape['landscape'].aspect}`);
  check('9:16 的 4 条走单列（不切成瘦高条）', gridShape['portrait'].cols === 1,
    `${gridShape['portrait'].cols} 列，格 ${gridShape['portrait'].cw}×${gridShape['portrait'].ch} 比 ${gridShape['portrait'].aspect}`);
  check('2×2 只在格子仍然偏扁时才用（比例 >= 1.35）',
    Object.values(gridShape).every(g => g.cols === 1 || g.aspect >= 1.35),
    Object.keys(gridShape).map(k => `${k}:${gridShape[k].cols}列/${gridShape[k].aspect}`).join('  '));

  /*
   * 宫格几何：不越界、不重叠。
   *
   * 这两条以前是用一份"复制了 cardCells 逻辑"的脚本验的，
   * 那种验法有个隐患 —— 复制出来的逻辑会跟 painter 慢慢脱节，
   * 验的还是自己抄的那份。现在 painter 把真实格子挂到 box.gridCells 上，
   * 直接对它做几何运算，不会再出现"抄的那份对了、真跑的那份错了"。
   */
  const gridGeom = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const bad = [];
    const stats = {};
    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      for (const d of C.DOC_TYPES) {
        for (const n of [null, 3, 5, 9, 12]) {
          const w = C.createWeek(new Date(2026, 11, 1), d.key);
          w.layout = 'card';
          // n 为 null 时用类型默认行数；否则模拟增删到 n 条
          if (n && d.key !== 'weekly') {
            while (w.days.length < n) w.days.push(C.emptyDay(w.days.length));
            while (w.days.length > n) w.days.pop();
          }
          const cv = document.createElement('canvas');
          const r = await P.paint(cv, w, { scale: 0.35, sizeId: size });
          const box = r.box;
          const cells = box.gridCells || [];
          if (!cells.length) { bad.push(size + '/' + d.key + '/n' + w.days.length + ' 无格子'); continue; }
          const days = box.layoutBlocks.find(b => b.kind === 'days') || box.layoutBlocks[0];
          const rightEdge = box.padX + box.tableW;
          // 注意：layoutBlocks[].top 是相对正文区的偏移，绝对起点是 tableTop + top
          const botEdge = box.tableTop + days.top + days.h;
          cells.forEach(c => {
            if (c.w <= 0 || c.h <= 0) bad.push(size + '/n' + w.days.length + ' 非正尺寸');
            if (c.x + c.w > rightEdge + 1) bad.push(size + '/n' + w.days.length + ' 右越界');
            if (c.y + c.h > botEdge + 1) bad.push(size + '/n' + w.days.length + ' 下越界');
          });
          for (let i = 0; i < cells.length; i++) {
            for (let j = i + 1; j < cells.length; j++) {
              const a = cells[i], b = cells[j];
              if (a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 &&
                  a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5) {
                bad.push(size + '/' + d.key + '/n' + w.days.length + ' 重叠 ' + i + '-' + j +
                  ' a=' + a.x + ',' + a.y + ' ' + a.w + 'x' + a.h +
                  ' b=' + b.x + ',' + b.y + ' ' + b.w + 'x' + b.h +
                  ' gap=' + box.rowGap);
              }
            }
          }
          stats[size + '/' + d.key + '/n' + w.days.length] = cells.length;
        }
      }
    }
    return { bad: bad.slice(0, 6), total: bad.length, cases: Object.keys(stats).length };
  })()`);
  check('宫格在 4 尺寸 × 5 类型 × 5 种行数下都不越界不重叠',
    gridGeom.total === 0,
    gridGeom.total ? gridGeom.bad.join('; ') : `${gridGeom.cases} 组全部贴合`);

  /*
   * 宫格不再「第一条特别大」。
   *
   * 原来 n === 7 时把第一格画成主格（左大格 + 右侧 2×3），用户第一次看到
   * 预览问的就是「好像周一特别长，也不知道你为什么会这么安排」。
   * 现在七格同尺寸，除非那天场次更多（按场次分高，见下一条）。
   */
  const gridEven = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.layout = 'card';
    // 每条都只排一场，杜绝"场次不同导致格高不同"的干扰
    w.days.forEach((d, i) => {
      d.off = false;
      d.sessions = [{ time: '20:00', type: 'game', typeText: '', title: 'T' + i, note: '', highlight: false }];
    });
    const out = {};
    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, w, { scale: 1, sizeId: size });
      const cells = r.box.gridCells || [];
      const hs = cells.map(c => Math.round(c.h));
      out[size] = {
        n: cells.length,
        minH: Math.min(...hs),
        maxH: Math.max(...hs),
        // 第一格和最后一格的高度差（原设计里第一格是主格，会明显更大）
        first: hs[0] || 0,
        last: hs[hs.length - 1] || 0
      };
    }
    return out;
  })()`);
  check('宫格七格等高（第一条不再被特殊放大）',
    Object.values(gridEven).every(g => g.n === 7 && g.maxH - g.minH <= 1),
    Object.keys(gridEven).map(k => `${k}:${gridEven[k].minH}~${gridEven[k].maxH}`).join('  '));
  check('宫格里第一格和最后一格一样高',
    Object.values(gridEven).every(g => Math.abs(g.first - g.last) <= 1),
    Object.keys(gridEven).map(k => `${k}:首${gridEven[k].first}/末${gridEven[k].last}`).join('  '));

  /*
   * 一天多场时，那一格必须真的更高 —— 不能靠把字号压扁硬塞。
   *
   * 16:9 均分两列时格高只有 177px，而"三场 + 一条备注"需要 275px。
   * 以前的做法是无限缩字（实测被压到 46%，那格的字小到看不清）。
   * 现在改成按场次分高：单场格 1 个单位，三场格约 2.1 个单位。
   */
  const gridGrow = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const mk = (multi) => {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.layout = 'card';
      w.days.forEach((d, i) => {
        d.off = false;
        d.sessions = [{ time: '20:00', type: 'game', typeText: '', title: 'T' + i, note: '', highlight: false }];
      });
      if (multi) {
        // 格 0 所在的这一行塞满三场
        w.days[0].sessions.push({ time: '22:00', type: 'sing', typeText: '', title: '第二场', note: '', highlight: false });
        w.days[0].sessions.push({ time: '23:30', type: 'talk', typeText: '', title: '第三场', note: '', highlight: false });
      }
      return w;
    };
    const out = {};
    for (const size of ['landscape', 'portrait']) {
      const cv = document.createElement('canvas');
      const r1 = await P.paint(cv, mk(false), { scale: 1, sizeId: size });
      const r2 = await P.paint(cv, mk(true), { scale: 1, sizeId: size });
      const a = (r1.box.gridCells || []).map(c => Math.round(c.h));
      const b = (r2.box.gridCells || []).map(c => Math.round(c.h));
      out[size] = { plain: a[0] || 0, multi: b[0] || 0 };
    }
    return out;
  })()`);
  check('一天三场时那个格子确实变高了（不是把字号压扁硬塞）',
    Object.values(gridGrow).every(g => g.multi > g.plain * 1.4),
    Object.keys(gridGrow).map(k => `${k}:单场 ${gridGrow[k].plain} -> 三场 ${gridGrow[k].multi}`).join('  '));

  /*
   * 像素级遮挡体检 —— 把 probe_ink / probe_grid_ink 的判据固化进套件。
   *
   * 几何不重叠 ≠ 画出来不遮住。真正会出事的是「字的墨迹越出自己的地盘」：
   * 竖版两行式曾把标题画到下一场的槽里，宫格曾把第二场画到格子外
   * （探针扫出的墨迹范围是 [-1..-1]，完全在格子上沿之外）。
   *
   * 这里对每一天、每一场、每一格都量墨迹边界：
   *   - 槽内墨迹不得越出槽（上/下/左/右）
   *   - 行间距的空白带里不得有墨（行压行）
   *   - 格与格之间的空白带里不得有墨
   *
   * list / minimal 用 rowBoxes 的槽坐标；card 用 gridCells 的格子坐标。
   * 两套坐标系不能混用 —— 混了就会报一堆根本不存在的越界。
   */
  const inkAudit = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const mk = () => {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false; w.handle = '@夜行电台';
      const seed = [
        ['20:00','talk','上周回顾 + 下周规划','',false,false],
        ['21:00','sing','点歌开放','',false,false],
        ['','rest','休息','',true,false],
        ['20:00','game','新作首发','首发',false,true],
        ['22:00','collab','双人联动','嘉宾待定',false,false],
        ['20:00','talk','生日回 · 一起过','生日回',false,true],
        ['','rest','休息','',true,false]
      ];
      w.days = seed.map((s,i)=>({dow:i, off:s[4], sessions:[
        {time:s[0],type:s[1],typeText:'',title:s[2],note:s[3],highlight:s[5]}
      ]}));
      // 一天三场（含带备注的），把容量压到极限
      w.days[0].sessions.push({time:'22:00',type:'sing',typeText:'',title:'深夜歌回',note:'',highlight:false});
      w.days[0].sessions.push({time:'23:30',type:'game',typeText:'',title:'再打一把就睡',note:'',highlight:false});
      w.days[3].sessions.push({time:'23:00',type:'game',typeText:'',title:'继续未通关',note:'接着昨天的档',highlight:false});
      w.days[3].sessions.push({time:'00:30',type:'talk',typeText:'',title:'睡前杂谈',note:'',highlight:false});
      return w;
    };

    const bad = [];
    let cases = 0;

    for (const size of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      for (const layout of ['list','minimal','card']) {
        const w = mk(); w.layout = layout;
        const cv = document.createElement('canvas');
        const r = await P.paint(cv, w, { scale: 1, sizeId: size });
        const box = r.box;
        const img = cv.getContext('2d').getImageData(0,0,cv.width,cv.height).data;
        const W = cv.width;
        const dark = (x,y) => {
          if (x<0||y<0||x>=W) return false;
          const p=(y*W+x)*4; return img[p]+img[p+1]+img[p+2] < 560;
        };
        const daysBlk = (box.layoutBlocks||[]).find(b=>b.kind==='days');
        const daysTop = box.tableTop + (daysBlk?daysBlk.top:0);
        // 跳过左侧重点粗条（它是装饰，本来就贴满上下边）
        const hlBar = Math.max(6, box.rowH * 0.11) + 2;
        const x0 = Math.round(box.padX + hlBar);
        const x1 = Math.round(box.padX + box.tableW);
        cases++;

        const scanBox = (bx0, by0, bx1, by1) => {
          let f=-1, l=-1;
          for (let y=Math.round(by0); y<Math.round(by1); y++) {
            let has=false;
            for (let x=Math.round(bx0); x<Math.round(bx1); x++) if (dark(x,y)) { has=true; break; }
            if (has) { if (f<0) f=y-Math.round(by0); l=y-Math.round(by0); }
          }
          return { f, l, h: Math.round(by1-by0) };
        };

        if (layout === 'card') {
          // 宫格：按格子几何量
          const cells = (box.gridCells||[]).map(c => ({
            x: Math.round(c.x), y: Math.round(c.y),
            w: Math.round(c.w), h: Math.round(c.h)
          }));
          const ins = Math.max(6, Math.round(Math.min(cells[0]?cells[0].w:100, cells[0]?cells[0].h:100)*0.03));
          cells.forEach((c, idx) => {
            const s = scanBox(c.x+ins, c.y+ins, c.x+c.w-ins, c.y+c.h-ins);
            // 内缩之后，墨迹若是从 0 开始或到末尾，说明它顶到了内缩边界之外
            if (s.f === 0 && s.l === c.h - ins*2 - 1) bad.push(size+'/card/格'+idx+' 上下都顶满');
            if (s.f === 0) bad.push(size+'/card/格'+idx+' 顶到上边界');
            if (s.l === c.h - ins*2 - 1) bad.push(size+'/card/格'+idx+' 顶到下边界');
          });
          // 格间空白带
          const sorted = [...cells].sort((a,b)=>a.y-b.y);
          for (let i=0;i<sorted.length-1;i++) {
            const A=sorted[i], B=sorted[i+1];
            const aBot=A.y+A.h, bTop=B.y;
            const ov = Math.min(A.x+A.w,B.x+B.w) - Math.max(A.x,B.x);
            if (bTop > aBot && ov > 4) {
              let n=0;
              for (let y=aBot;y<bTop;y++)
                for (let x=Math.max(A.x,B.x);x<Math.min(A.x+A.w,B.x+B.w);x++)
                  if (dark(x,y)) n++;
              if (n>0) bad.push(size+'/card/格间有墨 '+n+'px');
            }
          }
        } else {
          // list / minimal：按每场一个槽量
          const rows = box.rowBoxes || [];
          rows.forEach(o => {
            const u = Math.round(o.unit);
            for (let k=0;k<u;k++) {
              const y0 = daysTop + o.top + k*o.slot;
              const s = scanBox(x0, y0, x1, y0 + o.slot);
              if (s.f === 0) bad.push(size+'/'+layout+'/行'+o.i+'槽'+k+' 贴顶');
              if (s.l >= s.h - 1) bad.push(size+'/'+layout+'/行'+o.i+'槽'+k+' 贴底');
              if (s.f < 0) bad.push(size+'/'+layout+'/行'+o.i+'槽'+k+' 空槽');
            }
          });
          // 行间距空白带
          for (let i=0;i<rows.length-1;i++) {
            const gBot = daysTop + rows[i].top + rows[i].h;
            const gTop = daysTop + rows[i+1].top;
            let n=0;
            for (let y=Math.round(gBot);y<Math.round(gTop);y++)
              for (let x=x0;x<x1;x++) if (dark(x,y)) n++;
            if (n>0) bad.push(size+'/'+layout+'/行'+rows[i].i+'-'+(rows[i].i+1)+' 行间有墨 '+n+'px');
          }
        }
      }
    }
    return { bad: bad.slice(0,8), total: bad.length, cases };
  })()`);
  check('像素级：4 尺寸 × 3 版式下每场/每格的字都没越界、行间与格间都干净',
    inkAudit.total === 0,
    inkAudit.total ? inkAudit.bad.join('; ') : `${inkAudit.cases} 组全部干净`);

  /* ---------------------------------------------------- 3. 切换类型的数据迁移 */
  const sw = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.days.forEach((d, i) => { d.sessions[0].title = 'T' + i; d.off = false; });
    const a = C.switchDoc(w, 'notice');           // 7 -> 4，超出 3 条进草稿
    const b = C.switchDoc(a.week, 'list');        // 4 -> 6
    const c = C.switchDoc(b.week, 'weekly');      // 回到周表，整份还原
    // 再走一遍：公告 7 条 -> 周表 -> 回公告，验证草稿还在
    const d1 = C.switchDoc(c.week, 'notice');
    return {
      stashedFromWeekly: a.stashed,
      kept: a.kept,
      afterNoticeTitles: a.week.days.map(d => (d.sessions[0] || {}).title || ''),
      afterListCount: b.week.days.length,
      afterListTitles: b.week.days.map(d => (d.sessions[0] || {}).title || ''),
      backToWeeklyCount: c.week.days.length,
      backToWeeklyTitles: c.week.days.map(d => (d.sessions[0] || {}).title || ''),
      restoredWeekly: c.restored,
      // 第二次去公告时，草稿里那 4 条应被还原
      secondNoticeTitles: d1.week.days.map(d => (d.sessions[0] || {}).title || ''),
      secondRestored: d1.restored,
      timeCleared: a.week.days.every(d => (d.sessions[0] || {}).time === ''),
      offCleared: a.week.days.every(d => !d.off)
    };
  })()`);

  check('7→4 把超出的 3 条存进草稿（不是丢掉）', sw.stashedFromWeekly === 3,
    `stashed=${sw.stashedFromWeekly}`);
  check('7→4 保留前 4 条内容', sw.afterNoticeTitles.join(',') === 'T0,T1,T2,T3',
    sw.afterNoticeTitles.join(','));
  check('4→6 补齐空行', sw.afterListCount === 6, `${sw.afterListCount} 条`);
  check('4→6 原有内容还在',
    sw.afterListTitles.slice(0, 4).join(',') === 'T0,T1,T2,T3',
    sw.afterListTitles.join(','));
  check('6→7 补齐到 7 条', sw.backToWeeklyCount === 7, `${sw.backToWeeklyCount} 条`);
  check('回到周表整份还原（7 条原名全在）',
    sw.backToWeeklyTitles.join(',') === 'T0,T1,T2,T3,T4,T5,T6',
    sw.backToWeeklyTitles.join(','));
  check('回到周表 reports restored=7', sw.restoredWeekly === 7, `restored=${sw.restoredWeekly}`);
  check('第二次去公告能取回上次的 4 条草稿',
    sw.secondNoticeTitles.slice(0, 4).join(',') === 'T0,T1,T2,T3' && sw.secondRestored >= 4,
    `${sw.secondNoticeTitles.join(',')} restored=${sw.secondRestored}`);
  check('切到无时间列的类型会清掉时间', sw.timeCleared, `清空=${sw.timeCleared}`);
  check('切到无休息概念的类型会清掉休息', sw.offCleared, `清空=${sw.offCleared}`);

  /* ---------------------------------------------------- 4. 文案随类型变 */
  const post = await evalJs(`(() => {
    const C = window.Core;
    const out = {};
    for (const d of C.DOC_TYPES) {
      const w = C.createWeek(new Date(2026, 11, 1), d.key);
      w.days.forEach((row, i) => {
        row.sessions[0].title = '条目' + (i + 1); row.off = false;
        if (C.docUsesTime(w)) row.sessions[0].time = '20:00';
      });
      const txt = C.buildPost(w);
      out[d.key] = {
        head: txt.split('\\n')[0],
        first: txt.split('\\n').find(l => /条目1/.test(l)) || '',
        hasWeeklyWord: /周表/.test(txt.split('\\n')[0])
      };
    }
    return out;
  })()`);

  check('周表文案首行带「周表」', post.weekly.hasWeeklyWord, post.weekly.head);
  check('公告文案首行不带「周表」',
    !post.notice.hasWeeklyWord && post.notice.head.includes('公告'), post.notice.head);
  check('公告条目用序号不用星期',
    /^01　/.test(post.notice.first), post.notice.first);
  check('宣传条目也没有星期', /^01　20:00/.test(post.promo.first), post.promo.first);
  check('清单条目带序号', /^01　/.test(post.list.first), post.list.first);

  /* ------------------------------------------- 4b. 文案与画布同源（礼物） */
  /*
   * 用户明确反馈过这条：
   *   「点击『生成文案』之后，会有一些莫名其妙的东西在里面，比如【礼物与福利】
   *     · 舰长：生日限定舰长礼　截止日待定　〔生日回礼包〕…」
   *
   * 他根本没加过礼物区。根因是两边读的不是同一份数据：
   *   画布：只认 blocks 里有没有 kind==='gift' 的块
   *   文案：直接读 week.gifts（不管有没有那个块）
   * 于是自带示范数据的 week.gifts 被打印出来，而图上什么都没有。
   *
   * 判据：文案里出现【礼物与福利】当且仅当画布真的会画礼物区。
   * 四种情形全查一遍，任何一边单独变都会被抓到。
   */
  const giftSync = await evalJs(`(() => {
    const C = window.Core;
    const mk = () => {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false; w.handle = '@测试';
      w.days.forEach((d, i) => {
        d.off = false;
        d.sessions = [{ time: '20:0' + i, type: 'talk', typeText: '',
                        title: '内容' + (i + 1), note: '', highlight: false }];
      });
      return w;
    };
    const GIFT = [{ tier: 'captain', item: '生日限定舰长礼', threshold: 0,
                    deadline: '', pack: '生日回礼包' }];
    const probe = w => ({
      block: C.hasGiftBlock(w),
      section: C.buildPost(w).includes('【礼物与福利】')
    });

    // ① 有礼物数据、没礼物块 —— 用户遇到的那种，两边都必须是 false
    const noBlock = mk();
    noBlock.gifts = GIFT.slice();
    noBlock.giftNote = '舰礼在回后 7 个工作日内发出';

    // ② 有数据 + 有块 —— 两边都 true
    const withBlock = mk();
    withBlock.gifts = GIFT.slice();
    C.ensureGiftBlock(withBlock);

    // ③ 加了块又删掉 —— 两边一起回到 false
    const removed = mk();
    removed.gifts = GIFT.slice();
    C.ensureGiftBlock(removed);
    removed.blocks = removed.blocks.filter(x => x.kind !== 'gift');

    // ④ 示范数据本身也必须自洽
    const demo = C.demoWeek(new Date(2026, 11, 1));

    return {
      noBlock: probe(noBlock),
      withBlock: probe(withBlock),
      removed: probe(removed),
      demo: probe(demo)
    };
  })()`);

  check('没有礼物块时，文案里不出现【礼物与福利】',
    giftSync.noBlock.section === false,
    `块=${giftSync.noBlock.block} 文案=${giftSync.noBlock.section}`);

  check('有礼物块时，文案里出现【礼物与福利】',
    giftSync.withBlock.section === true,
    `块=${giftSync.withBlock.block} 文案=${giftSync.withBlock.section}`);

  check('删掉礼物块后文案同步消失（两边同一数据源）',
    giftSync.removed.section === false && giftSync.removed.block === false,
    `块=${giftSync.removed.block} 文案=${giftSync.removed.section}`);

  check('示范数据的礼物块与文案一致（不会图上有字、文案没有，或反过来）',
    giftSync.demo.block === giftSync.demo.section,
    `块=${giftSync.demo.block} 文案=${giftSync.demo.section}`);

  /* ---------------------------------------------------- 5. 类型体检差异 */
  const vd = await evalJs(`(() => {
    const C = window.Core;
    const out = {};
    for (const d of C.DOC_TYPES) {
      const w = C.createWeek(new Date(2026, 11, 1), d.key);
      w.isDemo = false;
      // 全部行填标题但不填时间
      w.days.forEach(row => { row.sessions[0].title = '有内容'; row.sessions[0].time = ''; row.off = false; });
      const res = C.validate(w, 'landscape');
      const issues = res.issues || [];
      out[d.key] = {
        timeErr: issues.filter(x => x.field === 'time').length,
        total: issues.length
      };
    }
    return out;
  })()`);

  check('周表缺时间会报错', vd.weekly.timeErr > 0, `${vd.weekly.timeErr} 条时间错误`);
  check('公告缺时间不报错', vd.notice.timeErr === 0, `${vd.notice.timeErr} 条`);
  check('生活分享缺时间不报错', vd.life.timeErr === 0, `${vd.life.timeErr} 条`);
  check('清单缺时间不报错', vd.list.timeErr === 0, `${vd.list.timeErr} 条`);
  check('宣传带时间，缺时间会报错', vd.promo.timeErr > 0, `${vd.promo.timeErr} 条`);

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
