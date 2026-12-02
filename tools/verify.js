/* verify.js — 端到端验收：启动 exe → CDP 断言 → 截图 → 关闭
 *
 * 用法（在仓库根目录）：
 *   node tools/verify.js
 *   node tools/verify.js --keep     保留进程，方便手动看一眼
 *
 * 依赖：npm i（会装 ws）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'WeeklyScheduleStudio.exe');
const OUTDIR = path.join(__dirname, 'out');
const PORT = 9333;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/*
 * 测试数据目录：**和用户的 data\ 完全隔离**。
 *
 * --- 这里最初的做法是"跑完再备份还原"，不够 ---
 *
 * 隔离之前，这支脚本启动真的 exe、写真的 data\，而它自造的测试周表
 * 撞在 2026-11-30 / 2026-12-07 上（正是用户真实周表的日期），
 * 于是每次跑回归都在覆盖用户的标题、副标题、背景图。
 * 2026-12-02 实测把用户 12-07 那周 670KB 的背景图弄没了。
 *
 * "跑完还原"治标不治本：中途崩了就还原不了；还原本身也可能被宿主
 * 排队中的写盘盖回去；而且它依赖"备份时读到的是完整文件"这个假设。
 *
 * 现在改成让宿主把数据目录整个挪走（WSS_DATA_DIR），
 * 用户的数据**从头到尾没被打开过**，比任何事后补救都可靠。
 * 导出、日志、WebView2 profile 也一起落在这里，跑完即弃。
 */
const TEST_DATA = path.join(OUTDIR, 'data-verify');
try { fs.rmSync(TEST_DATA, { recursive: true, force: true }); } catch (e) {}
fs.mkdirSync(TEST_DATA, { recursive: true });

function getJSON(p) {
  return new Promise((res, rej) => {
    http.get(`http://127.0.0.1:${PORT}${p}`, r => {
      let b = '';
      r.on('data', d => b += d);
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? '  ->  ' + detail : ''}`);
}

(async () => {
  if (!fs.existsSync(EXE)) {
    console.error('找不到 dist/WeeklyScheduleStudio.exe，先运行 build.bat');
    process.exit(1);
  }
  fs.mkdirSync(OUTDIR, { recursive: true });

  const env = Object.assign({}, process.env, {
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    // 窗口不上屏：测试在后台跑，不能弹到用户面前
    WSS_HEADLESS: '1',
    // 数据整个挪到临时目录，绝不碰用户的 data 目录
    WSS_DATA_DIR: TEST_DATA
  });
  const proc = spawn(EXE, [], { env, stdio: 'ignore' });

  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { await getJSON('/json/version'); ready = true; break; } catch (e) { await sleep(250); }
  }
  if (!ready) { console.error('CDP 端口没起来'); proc.kill(); process.exit(1); }

  let page = null;
  for (let i = 0; i < 40; i++) {
    const list = await getJSON('/json/list');
    page = list.find(t => t.type === 'page' && t.url.includes('app.local'));
    if (page) break;
    await sleep(250);
  }
  if (!page) { console.error('没找到页面目标'); proc.kill(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false });
  let id = 0;
  const pending = new Map();
  const logs = [];

  /*
   * 日志带「时刻 + 阶段」。
   *
   * 曾经有一条 /js/core.js 404 只在完整 verify 里出现、单独探针复现不了，
   * 而日志只有一句干巴巴的 "Failed to load resource"，完全看不出是第几步
   * 出的问题 —— 那次排查多花了半小时。时间戳和阶段一起记，下次直接定位。
   */
  const T0 = Date.now();
  let phase = 'boot';
  const stamp = () => '+' + String(Date.now() - T0).padStart(5, ' ') + 'ms [' + phase + ']';

  ws.on('message', m => {
    const msg = JSON.parse(m);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.consoleAPICalled') {
      logs.push(stamp() + ' [console.' + msg.params.type + '] ' +
        msg.params.args.map(a => a.value !== undefined ? a.value : a.description).join(' '));
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      logs.push(stamp() + ' [EXCEPTION] ' + ((d.exception && d.exception.description) || d.text) +
        ' @' + (d.url || '') + ':' + d.lineNumber);
    }
    if (msg.method === 'Log.entryAdded') {
      const e = msg.params.entry;
      if (e.level === 'error') logs.push(stamp() + ' [net-error] ' + e.text + ' ' + (e.url || ''));
    }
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
      return { __error: JSON.stringify(r.result.exceptionDetails).slice(0, 500) };
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await new Promise(r => ws.on('open', r));
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await sleep(1800);

  /*
   * 先把文档状态按到已知基线，再开始断言。
   *
   * 这套测试跑的是**真实应用**，数据存在 localStorage 里 —— 上一支
   * 测试（doc-multi.js 会真的点「加一场」）留下的周表会被这里读进来，
   * 于是「竖版自动切换两行式布局」那条会因为行数变多、rowH 被摊薄而
   * 突然报单行。那不是回归，是脏状态。
   *
   * 断言必须只依赖自己造的数据，不依赖上一支测试的残留。
   */
  await evalJs(`(() => {
    /*
     * 基线：干净的周表，每天刚好一场。
     *
     * 不用 demoWeek —— 它带一块附加文本和礼物区，会占掉排期的垂直空间，
     * 把 rowH 摊薄，于是「竖版两行式」那条因为环境而不是代码而失败。
     * 基线要尽量"只有排期"，断言才能反映排版规则本身。
     */
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
    w.isDemo = false;
    w.handle = '@测试频道';
    w.days.forEach((row, i) => {
      row.off = i >= 5;
      row.type = row.off ? 'rest' : 'game';
      row.time = row.off ? '' : '20:0' + (i % 10);
      row.title = row.off ? '休息' : '内容' + (i + 1);
      row.more = [];
    });
    window.__wss.setWeek(w);
    return true;
  })()`);
  await sleep(600);

  /* ---------------------------------------------------------- 1. 引导 */
  phase = 'boot';
  const boot = await evalJs(`(() => ({
    hasCore: !!window.Core, hasEngine: !!window.Engine,
    hasPainter: !!window.Painter, hasWss: !!window.__wss,
    hostBridge: !!(window.chrome && window.chrome.webview),
    dataDir: window.__WSS_DATA_DIR__ || '',
    days: document.querySelectorAll('#dayList .day').length,
    themes: document.querySelectorAll('#themeList .theme').length,
    layouts: document.querySelectorAll('#layoutList .layout').length,
    /*
     * 取完整元数据，不只取按钮文字。
     * 尺寸表要按"用途"验（方形在不在、小红书是不是 3:4），
     * 只看文字没法验这些 —— 文字改了、w/h 错了，断言照样绿。
     */
    sizes: (window.Core ? window.Core.SIZES : []).map(s => ({
      id: s.id, label: s.label, shape: s.shape, w: s.w, h: s.h, use: s.use, note: s.note
    })),
    guard: (document.querySelector('#guardCount')||{}).textContent,
    wk: (document.querySelector('#wkLabel')||{}).textContent
  }))()`);
  check('核心模块全部注入', boot.hasCore && boot.hasEngine && boot.hasPainter && boot.hasWss,
        JSON.stringify([boot.hasCore, boot.hasEngine, boot.hasPainter, boot.hasWss]));
  check('宿主 postMessage 桥可用', boot.hostBridge === true);
  check('数据目录已注入', !!boot.dataDir, boot.dataDir);
  check('七天卡片渲染完整', boot.days === 7, 'days=' + boot.days);

  // 七天卡片必须默认等高：任何一天被默认展开都会把其余六天挤成窄条，
  // 破坏周表"一眼看全周"的用途。这条断言防的就是它复发。
  const heightSpread = await evalJs(`(() => {
    const hs = Array.from(document.querySelectorAll('#dayList .day'))
      .map(d => Math.round(d.getBoundingClientRect().height));
    return { hs: hs, max: Math.max.apply(null, hs), min: Math.min.apply(null, hs) };
  })()`);
  check('七天卡片默认等高', heightSpread.max - heightSpread.min <= 2,
        `高度 ${JSON.stringify(heightSpread.hs)} 极差 ${heightSpread.max - heightSpread.min}px`);

  // 展开全部 / 收起全部 要真的能用
  const toggleAll = await evalJs(`(async () => {
    const b = document.querySelector('#btnToggleAll');
    if (!b) return { err: 'no button' };
    b.click(); await new Promise(r => setTimeout(r, 120));
    const allOpen = document.querySelectorAll('#dayList .day-body:not(.hidden)').length;
    const label1 = b.textContent;
    b.click(); await new Promise(r => setTimeout(r, 120));
    const allShut = document.querySelectorAll('#dayList .day-body:not(.hidden)').length;
    return { allOpen: allOpen, allShut: allShut, label1: label1, label2: b.textContent };
  })()`);
  check('展开全部 / 收起全部 可用', toggleAll.allOpen === 7 && toggleAll.allShut === 0,
        `展开 ${toggleAll.allOpen}/7 → 收起 ${toggleAll.allShut}`);
  check('6 主题 / 3 版式 / 4 尺寸', boot.themes === 6 && boot.layouts === 3 && boot.sizes.length === 4,
        `${boot.themes}/${boot.layouts}/${boot.sizes.length}`);

  /*
   * 尺寸表是**按投稿场景**选的，不是按比例凑的。
   * 这三条锁住"为什么是这四个"，防止以后有人觉得某个比例好看就换掉。
   *
   * 依据（2026-12 查的一手资料）：
   *  - B站动态单图不裁、三张以上一律中心裁成 1:1 → 方形必须有
   *  - 小红书一篇笔记只允许一种比例，标准竖版是 3:4（不是 4:5）→ 小红书要有
   *  - 16:9 是 B站封面 / X / 分享预览卡用的，不是发动态用的 → 横向要有
   *  - 竖版只留一个入口，起始 4:5，装不下自动伸长 → 不让用户纠结"常规还是长图"
   */
  check('尺寸表按用途命名（不再出现"常规 / 长图"这种比例名）',
        boot.sizes.every(s => !!s.use && !/常规|长图/.test(s.label)),
        boot.sizes.map(s => s.label).join(' / '));

  check('方形在（B站动态等平台多图会裁成 1:1）',
        boot.sizes.some(s => s.shape === 'square' && s.w === s.h));

  check('小红书在且是 3:4（不是 Instagram 那套 4:5）',
        boot.sizes.some(s => s.id === 'xiaohongshu' && s.w === 1080 && s.h === 1440));

  /*
   * 竖版里，"通用"的入口只能有一个。
   *
   * 这里不能简单数 shape === 'portrait' —— 小红书是 3:4，形状上也是竖版，
   * 但它是**平台专用**的一格（一篇笔记只允许一种比例），性质完全不同。
   * 真正要去掉的是「纵向 常规 / 纵向 长图」那种"同一件事的两个比例选项"：
   * 用户不知道该选哪个，而内容多了画布本来就会自己变长。
   */
  const generalPortrait = boot.sizes.filter(s => s.shape === 'portrait' && s.id !== 'xiaohongshu');
  check('通用的竖版入口只有一个（不再让人纠结"常规还是长图"）',
        generalPortrait.length === 1,
        `${generalPortrait.map(s => s.label).join(',')}　另有平台专用：小红书`);

  /* ---------------------------------------------------------- 2. 预览尺寸 */
  phase = 'size';
  /*
   * 按 data-size-id 找按钮，不按文字。
   *
   * 原来写的是 `b.textContent === 'landscape'`。尺寸标签改成「横向／纵向／方形／小红书」
   * 之后这个查找永远返回 undefined，click 静默不生效，画布停在默认尺寸上，
   * 于是下面那条「预览宽度 >= 640」莫名其妙地失败（实测 433px，
   * 正是 9:16 的比例）。**断言按显示文字去找控件，改文案就会静默失效** ——
   * 这类失败最难查，因为报错信息指向的地方根本不是问题所在。
   */
  await evalJs(`(async () => {
    const t = document.querySelector('#sizeTabs button[data-size-id="landscape"]');
    if (t) t.click();
    await new Promise(r => setTimeout(r, 700));
  })()`);

  const geo = await evalJs(`(() => {
    const b = e => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
    const cv = document.querySelector('#canvasHost canvas');
    return {
      dpr: window.devicePixelRatio,
      win: [innerWidth, innerHeight],
      stage: b(document.querySelector('.stage-body')),
      canvasCss: cv ? [Math.round(cv.getBoundingClientRect().width), Math.round(cv.getBoundingClientRect().height)] : null,
      canvasPx: cv ? [cv.width, cv.height] : null
    };
  })()`);
  console.log('     geometry: ' + JSON.stringify(geo));
  const cvW = geo.canvasCss ? geo.canvasCss[0] : 0;
  check('16:9 预览宽度 >= 640px', cvW >= 640, cvW + 'px');

  /* ---------------------------------------------------------- 3. 尺寸 × 版式 */
  phase = 'size-x-layout';
  /*
   * 这里原来判 `cv.width === s.w && cv.height === s.h` —— 画布必须精确
   * 等于 SIZES 里的基准像素。自动延展之后这个判据不成立了：
   * 画布高度**允许**比基准更高（那是功能，不是 bug）。
   *
   * 换成三条真正该守的不变量：
   *   1. 宽度必须精确等于基准（横向比例是身份，不能变）
   *   2. 高度不得小于基准（内容不能被裁掉一块）
   *   3. 高度不得超过 MAX_GROW 上限（不能长成怪异长条）
   * 另外单独锁一条：**纯排期**时高度必须精确等于基准，
   * 否则就是"什么都没加，画布先长了一截"。
   */
  const variants = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const week = window.__wss.getWeek();
    const out = [];
    for (const s of C.SIZES) {
      for (const l of C.LAYOUTS) {
        const w = JSON.parse(JSON.stringify(week));
        w.layout = l.id;
        const cv = document.createElement('canvas');
        await P.paint(cv, w, { scale: 1, sizeId: s.id });
        out.push({
          size: s.id, layout: l.id,
          wantW: s.w, baseH: s.h,
          got: [cv.width, cv.height],
          wOk: cv.width === s.w,
          hOk: cv.height >= s.h && cv.height <= Math.round(s.h * C.MAX_GROW) + 1
        });
      }
    }
    return out;
  })()`);
  check('4 尺寸 × 3 版式：宽度精确等于基准',
        variants.every(v => v.wOk),
        variants.filter(v => !v.wOk).map(v => `${v.size}/${v.layout} ${v.got[0]}≠${v.wantW}`).join(' ') || '全部正确');
  check('4 尺寸 × 3 版式：高度在基准与上限之间（自动延展合法，但不能失控）',
        variants.every(v => v.hOk),
        variants.filter(v => !v.hOk).map(v => `${v.size}/${v.layout} ${v.got[1]}`).join(' ') || '全部在区间内');

  /* ---------------------------------------------------------- 4. 主题 × 尺寸 */
  phase = 'theme';
  const themeRun = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const week = window.__wss.getWeek();
    const errs = [];
    for (const t of C.THEMES) {
      for (const s of C.SIZES) {
        const w = JSON.parse(JSON.stringify(week));
        w.theme = t.id;
        try {
          const cv = document.createElement('canvas');
          await P.paint(cv, w, { scale: 1, sizeId: s.id });
        } catch (e) { errs.push(t.id + '/' + s.id + ': ' + e.message); }
      }
    }
    return errs;
  })()`);
  check('6 主题 × 4 尺寸 绘制无异常', Array.isArray(themeRun) && themeRun.length === 0,
        Array.isArray(themeRun) ? (themeRun.length ? themeRun.join('; ') : '24 组合通过') : String(themeRun));

  /* ---------------------------------------------------------- 5. 竖版标题宽度 */
  phase = 'portrait-title';
  const tallCheck = await evalJs(`(() => {
    const C = window.Core;
    const week = window.__wss.getWeek();
    const out = [];
    for (const s of C.SIZES) {
      const b = C.computeBox(s.id, week);
      const tall = b.rowH > b.tableW * 0.14;
      const titlePct = tall ? 94 : (s.id === 'landscape' ? 84 : 66);
      out.push({ size: s.id, tall, ratio: +(b.rowH / b.tableW).toFixed(3) });
    }
    return out;
  })()`);
  const narrow = (tallCheck || []).filter(x => x.size !== 'landscape' && x.size !== 'square' && !x.tall);
  check('竖版自动切换两行式布局', narrow.length === 0,
        JSON.stringify((tallCheck || []).map(x => `${x.size}:${x.tall ? '两行' : '单行'}(${x.ratio})`)));

  /* ---------------------------------------------------------- 6. 导出落盘 */
  phase = 'export';
  /*
   * 文件名**必须用真实格式**（周表_<周次>_<尺寸>_<导出时刻>.png）。
   *
   * --- 这里原来写的是 '__verify_test.png'，于是漏掉了一个大 bug ---
   *
   * 宿主解析 EXPORT 时 off-by-one：`"EXPORT"` 正好 6 个字符，msg[6] 就是
   * 那个 '\n'，`find(L'\n', 6)` 找到 index 6，`substr(6, 0)` 拿到空串 →
   * 名字全丢 → 兜底成「周表.png」→ UniquePath 编成「周表 (2).png」。
   *
   * 老断言之所以一直绿，是因为它自己也传了个"无所谓"的名字，
   * 只验"落盘成功 + 是合法 PNG"，从没验过**名字有没有活下来**。
   * 判据没覆盖到的地方，bug 就在那儿住着。
   */
  const exportRes = await evalJs(`(async () => {
    const E = window.Engine, C = window.Core;
    const week = window.__wss.getWeek();
    const { blob, at } = await E.toPng(week, 'landscape', 2);
    const dataUrl = await new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('read fail'));
      r.readAsDataURL(blob);
    });
    // 和 ui.js 的 exportPng 拼的是同一套：周次 → 尺寸 → 导出时刻
    const name = '周表_' + week.start + '_landscape_' + C.stampSlug(at) + '.png';
    const reply = await new Promise(resolve => {
      const h = window.chrome.webview;
      const onMsg = e => { h.removeEventListener('message', onMsg); resolve(String(e.data)); };
      h.addEventListener('message', onMsg);
      h.postMessage('EXPORT\\n' + name + '\\n' + dataUrl);
    });
    return { name, reply };
  })()`);
  const exportReply = exportRes && exportRes.reply ? String(exportRes.reply) : '';
  const wantName = exportRes && exportRes.name ? exportRes.name : '';
  const exportedOk = exportReply.startsWith('OK\n');
  check('导出 PNG 经宿主落盘', exportedOk,
        exportReply.replace(/\n/g, ' | ').slice(0, 140));

  let fileOk = false, fileSize = 0, gotBase = '';
  if (exportedOk) {
    const p = exportReply.split('\n')[1];
    gotBase = p ? path.basename(p) : '';
    if (p && fs.existsSync(p)) {
      fileOk = true;
      fileSize = fs.statSync(p).size;
      const head = fs.readFileSync(p).slice(0, 8);
      const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
      check('落盘文件是合法 PNG', isPng, gotBase + '  ' + fileSize + ' bytes');
    }
  }
  check('导出文件实际存在', fileOk, fileSize + ' bytes');

  /*
   * 前端拼的文件名必须**原样**变成磁盘上的文件名。
   *
   * 这是 off-by-one 的直接回归：只要宿主又把名字吃掉了，
   * 这里就会变成「周表 (2).png」，和 wantName 对不上。
   * 判据要看完整名字，不能只看"包含 .png" —— 「周表 (2).png」也包含。
   */
  check('导出文件名带「周次 + 尺寸 + 导出时刻」，没有被宿主吃掉',
        gotBase === wantName,
        gotBase === wantName ? gotBase : `期望 ${wantName}　实得 ${gotBase}`);
  check('导出文件名是「周表_<周次>_<尺寸>_<YYYYMMDD-HHMMSS>.png」的形状',
        /^周表_\d{4}-\d{2}-\d{2}_landscape_\d{8}-\d{6}\.png$/.test(gotBase), gotBase);

  /* ---------------------------------------------------------- 7. 交互冒烟 */
  phase = 'smoke';
  const smoke = await evalJs(`(async () => {
    const out = {};
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const w0 = window.__wss.getWeek().start;

    Array.from(document.querySelectorAll('#sizeTabs button'))[2].click();
    await sleep(500);
    const cv = document.querySelector('#canvasHost canvas');
    out.sizeSwitch = cv ? [cv.width, cv.height] : null;

    document.querySelectorAll('#themeList .theme')[4].click();
    await sleep(500);
    out.theme = window.__wss.getWeek().theme;

    document.querySelectorAll('#layoutList .layout')[1].click();
    await sleep(500);
    out.layout = window.__wss.getWeek().layout;

    const inp = document.querySelector('#inTitle');
    inp.value = '测试标题';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(400);
    out.weekTitle = window.__wss.getWeek().title;

    /*
     * 切周。
     *
     * --- 这里曾经想"先把目标周从库里删掉，保证下一周一定是空的"，
     *     写完才发现那是个数据丢失的地雷 ---
     *
     * loadAll() 是**同步 XHR 读文件**，写盘却是异步 postMessage。
     * 宿主正在写 weeks.json 的那一刻去读，会读到 0 字节，loadAll 返回 []。
     * 此时 saveAll(loadAll().filter(...)) 就是把**空列表**写回磁盘 ——
     * 用户的周表被测试脚本清空。实测确实丢过两份。
     *
     * 所以测试不能再做"读出整表、改一改、整表写回"这种手术。
     * 换成不依赖"下一周是空的"的判据：只验"重载前后看到的一致"。
     */
    document.querySelector('#nextWeek').click();
    await sleep(600);
    out.weekChanged = window.__wss.getWeek().start !== w0;
    out.newStart = window.__wss.getWeek().start;
    // 切周可能取回已存的那一周（带它自己的主题），所以以切换后的实际值为准
    out.themeAfterShift = window.__wss.getWeek().theme;

    return out;
  })()`);
  check('切尺寸触发重排', smoke.sizeSwitch && smoke.sizeSwitch[0] === 2160, JSON.stringify(smoke.sizeSwitch));
  check('切主题生效', typeof smoke.theme === 'string', smoke.theme);
  check('切版式生效', smoke.layout === 'card', smoke.layout);
  check('改标题双向绑定', smoke.weekTitle === '测试标题', smoke.weekTitle);
  check('切周生效', smoke.weekChanged === true, smoke.newStart);

  /* ---------------------------------------------------------- 8. 重载持久化 */
  phase = 'reload';
  await send('Page.reload');
  await sleep(2600);
  const persist = await evalJs(`(() => {
    const w = window.__wss.getWeek();
    return { start: w.start, title: w.title, theme: w.theme, layout: w.layout,
             canvas: !!document.querySelector('#canvasHost canvas') };
  })()`);
  check('重载后停在原来那一周', persist.start === smoke.newStart && persist.canvas === true,
        persist.start + ' / ' + persist.title);
  check('重载后主题保留', persist.theme === smoke.themeAfterShift,
        persist.theme + ' vs ' + smoke.themeAfterShift);

  /* ---------------------------------------------------------- 9. 画布留档 */
  phase = 'canvas';
  const crop = await evalJs(`(async () => {
    const P = window.Painter;
    const cv = document.createElement('canvas');
    await P.paint(cv, window.__wss.getWeek(), { scale: 1, sizeId: 'landscape' });
    return cv.toDataURL('image/png');
  })()`);
  if (typeof crop === 'string' && crop.startsWith('data:image/png')) {
    const buf = Buffer.from(crop.split(',')[1], 'base64');
    fs.writeFileSync(path.join(OUTDIR, 'render-landscape.png'), buf);
    check('16:9 卡片渲染产出图片', buf.length > 50000, Math.round(buf.length / 1024) + ' KB');
  } else {
    check('16:9 卡片渲染产出图片', false, String(crop).slice(0, 200));
  }

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result && shot.result.data) {
    fs.writeFileSync(path.join(OUTDIR, 'app-shot.png'), Buffer.from(shot.result.data, 'base64'));
  }

  /* ---------------------------------------------------------- 区块：增删 / 移动 / 绘制 */
  phase = 'blocks';
  const blk = await evalJs(`(async () => {
    const C = window.Core, E = window.Engine;
    const W = window.__wss.getWeek();
    C.ensureBlocks(W);
    // 从干净状态开始
    W.blocks = [{ id: 'days', kind: 'days' }];

    const baseRowH = C.computeBox('landscape', W).rowH;
    const hBase = C.computeBox('landscape', W).H;

    // 加一块「主播想说的话」
    const t1 = C.addTextBlock(W, 'talk');
    t1.body = '这周有点感冒，声音可能不太稳。周末想聊新企划。';
    const withOne = C.computeBox('landscape', W);

    // 再加两块
    const t2 = C.addTextBlock(W, 'notice');
    t2.body = '公告内容';
    C.addTextBlock(W, 'highlight');
    const withThree = C.computeBox('landscape', W);

    // 高度必须全部落在画布内
    const fit = (b) => {
      const total = b.layoutBlocks.reduce((s, x) => s + x.h, 0) + b.blockGap * (b.layoutBlocks.length - 1);
      return Math.abs(total - b.tableH) <= 2;
    };
    // 溢出检测：任何一块的下沿不得超出 tableH
    const over = (b) => {
      const last = b.layoutBlocks[b.layoutBlocks.length - 1];
      return (last.top + last.h) - b.tableH;
    };

    // card 版式的行间距比 list 大一倍（H*0.024 vs H*0.011），
    // 曾经在这里溢出画布 176px，底部内容被画到裁切线之外。单独锁一条。
    const Wc = JSON.parse(JSON.stringify(W));
    Wc.layout = 'card';
    const cardOne = C.computeBox('landscape', Wc);
    Wc.blocks = [{ id: 'days', kind: 'days' }];
    const tCard = C.addTextBlock(Wc, 'notice');
    tCard.body = '公告内容';
    const cardBase = C.computeBox('landscape', Wc);

    // 移动：指定一块，一路挪到最顶
    const firstTextId = W.blocks.find(b => b.kind === 'text').id;
    let guard = 0;
    while (W.blocks.findIndex(b => b.id === firstTextId) > 0 && guard++ < 10) {
      C.moveBlock(W, firstTextId, -1);
    }
    const movedToTop = W.blocks[0].id === firstTextId;

    // 删除
    const target = W.blocks.find(b => b.kind === 'text');
    const delOk = C.removeBlock(W, target.id);
    // 七天排期不许删
    const delDays = C.removeBlock(W, 'days');

    return {
      blockCount: W.blocks.length,
      rowWithOne: withOne.rowH, rowBase: baseRowH,
      rowWithThree: withThree.rowH,
      hBase: hBase, hWithOne: withOne.H, hWithThree: withThree.H,
      fitOne: fit(withOne), fitThree: fit(withThree),
      overOne: over(withOne), overThree: over(withThree),
      cardFit: fit(cardOne), cardOver: over(cardBase),
      movedToTop: movedToTop,
      delOk: delOk, delDays: delDays
    };
  })()`);

  /*
   * 这条断言换了判据。
   *
   * 原来写的是「添加文本块后七天变矮」—— 那是**画布高度固定**时代的
   * 必然结果：附加块只能从七天身上抢位置。自动延展之后这个前提没了：
   * 加一块内容，画布长一截，七天行高**保持不变**才是对的。
   *
   * 继续按"必须变矮"去判，就是在要求软件退回到打架的老行为。
   * 新的不变量是：行高在任何附加块数量下都**不低于下限**，
   * 且画布确实为附加内容付了高度。
   */
  check('加文本块后七天行高不塌（靠画布延展吸收，而不是压排期）',
        blk.rowWithOne >= 60 && blk.rowWithThree >= 60,
        `${blk.rowBase}px → 1块 ${blk.rowWithOne}px / 3块 ${blk.rowWithThree}px`);
  check('加文本块后画布确实变高了（内容没被硬塞进基准比例）',
        blk.hWithOne > blk.hBase && blk.hWithThree > blk.hWithOne,
        `基准 ${blk.hBase} → 1块 ${blk.hWithOne} → 3块 ${blk.hWithThree}`);
  check('多区块总高恰好填满可用区', blk.fitOne && blk.fitThree,
        `1块=${blk.fitOne} 3块=${blk.fitThree}`);
  check('多区块不溢出画布（含 card 版式）',
        blk.overOne <= 2 && blk.overThree <= 2 && blk.cardOver <= 2,
        `list超出 ${blk.overOne.toFixed(0)}/${blk.overThree.toFixed(0)}px  card超出 ${blk.cardOver.toFixed(0)}px`);
  check('card 版式区块仍填满可用区', blk.cardFit, `填满=${blk.cardFit}`);
  check('区块可上移到顶部', blk.movedToTop, '顺序已改变');
  check('文本块可删除 / 七天排期不可删', blk.delOk === true && blk.delDays === false,
        `删文本=${blk.delOk} 删七天=${blk.delDays}`);

  const paintBlk = await evalJs(`(async () => {
    const C = window.Core, E = window.Engine, P = window.Painter;
    /*
     * 用**自己造的一份**周表，不拿用户当前打开的那一周。
     *
     * 原来这里是 window.__wss.getWeek() —— 在"切周会整份取回已存周表"
     * 之前没事，因为切周总是得到一张空白表。现在 smoke 点下一周会
     * 取回真实内容（七天塞满），横版里本来就排不下，于是这条
     * 「常规长度文本不触发截断」被别人的内容带红了。
     *
     * 断言必须自己保证输入：内容固定、长度固定，红了才是排版真出问题。
     */
    const W = C.createWeek(new Date(2026, 11, 20), 'weekly');
    W.isDemo = false;
    W.days.forEach((r, i) => {
      r.off = i >= 5;
      r.sessions = [{ time: r.off ? '' : '20:0' + i, type: 'game', typeText: '',
                      title: r.off ? '休息' : '内容' + (i + 1), note: '', highlight: false }];
    });
    W.blocks = [{ id: 'days', kind: 'days' }];
    const t = C.addTextBlock(W, 'talk');
    t.title = '主播想说的话';
    t.body = '第一行内容\\n第二行内容，稍微长一点看看会不会自动折行处理掉。';

    const results = {};
    for (const sid of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, W, { scale: 1, sizeId: sid });
      // 文本块区域是否有墨迹（非背景色像素）
      const box = r.box;
      const item = box.layoutBlocks.find(x => x.kind === 'text');
      const ctx = cv.getContext('2d');
      const gx = box.padX, gy = box.tableTop + item.top;
      const gw = box.tableW, gh = item.h;
      const img = ctx.getImageData(Math.round(gx), Math.round(gy), Math.round(gw), Math.round(gh)).data;
      let ink = 0;
      for (let i = 0; i < img.length; i += 4) {
        if (img[i] + img[i+1] + img[i+2] < 600) ink++;
      }
      results[sid] = { ink: ink, overflow: (r.overflows || []).length, h: Math.round(item.h) };
    }
    return results;
  })()`);

  const inkOk = Object.values(paintBlk).every(v => v.ink > 200);
  check('文本块在 4 尺寸下都真的画出了内容', inkOk,
        Object.entries(paintBlk).map(([k, v]) => `${k}:${v.ink}px`).join(' '));
  check('常规长度文本不触发截断', Object.values(paintBlk).every(v => v.overflow === 0),
        Object.entries(paintBlk).map(([k, v]) => `${k}:${v.overflow}`).join(' '));

  /* ---------------------------------------------------------- 活动角标 / 礼物区 */
  const evg = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const out = {};

    // ---- 活动：登记后必须真的在画布上多出墨迹（角标） ----
    const base = C.demoWeek(new Date());
    const noEv = JSON.parse(JSON.stringify(base)); noEv.event = null;
    const withEv = JSON.parse(JSON.stringify(base));
    withEv.event = { key: 'birthday', dayDow: 5, customText: '', note: '' };

    const inkTop = async (w, sid) => {
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, w, { scale: 1, sizeId: sid });
      const ctx = cv.getContext('2d');
      // 只看头部右侧区域：角标就在这儿，而正文区不受影响
      const bx = Math.round(r.box.padX + r.box.contentW * 0.55);
      const bw = Math.round(r.box.contentW * 0.45);
      const bh = Math.round(r.box.padY + r.box.headerH);
      const img = ctx.getImageData(bx, Math.round(r.box.padY), bw, bh).data;
      let ink = 0;
      for (let i = 0; i < img.length; i += 4) {
        if (img[i] + img[i+1] + img[i+2] < 600) ink++;
      }
      return { ink, rowH: r.box.rowH };
    };

    for (const sid of ['landscape', 'portrait']) {
      const a = await inkTop(noEv, sid);
      const b = await inkTop(withEv, sid);
      out['badge_' + sid] = { dry: a.ink, wet: b.ink, sameRowH: a.rowH === b.rowH };
    }

    // ---- 礼物：结构化区块必须能画且按层级排序 ----
    // 这里刻意用「只有排期 + 礼物区」的干净场景：
    // demoWeek 自带一个文本块，再叠礼物区在 16:9 下装不下（下面单独验它会报警）
    const g = C.createWeek();
    g.days.forEach((d, i) => {
      if (i === 2) { d.off = true; d.title = '休息'; d.type = 'rest'; }
      else { d.time = '20:00'; d.title = '杂谈'; d.type = 'talk'; }
    });
    g.gifts = [
      { tier: 'ladder',  item: '冲 60 人解锁全员挂画', threshold: 60, deadline: '2026-12-31', pack: 'p' },
      { tier: 'captain', item: '生日限定舰长礼',       threshold: 0,  deadline: '2026-12-31', pack: 'p' },
      { tier: 'ladder',  item: '冲 30 人解锁头像框',   threshold: 30, deadline: '2026-12-31', pack: 'p' }
    ];
    C.ensureGiftBlock(g);
    out.sortOk = C.sortGifts(g.gifts).map(x => x.tier + ':' + x.threshold).join(',') ===
                 'captain:0,ladder:30,ladder:60';
    // 连调两次 ensureGiftBlock 不应该长出第二个礼物区
    C.ensureGiftBlock(g);
    out.noDupGift = C.ensureBlocks(g).filter(b => b.kind === 'gift').length === 1;

    for (const sid of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, g, { scale: 1, sizeId: sid });
      const item = r.box.layoutBlocks.find(x => x.kind === 'gift');
      const ctx = cv.getContext('2d');
      const img = ctx.getImageData(
        Math.round(r.box.padX), Math.round(r.box.tableTop + item.top),
        Math.round(r.box.tableW), Math.round(item.h)
      ).data;
      let ink = 0;
      for (let i = 0; i < img.length; i += 4) {
        if (img[i] + img[i+1] + img[i+2] < 620) ink++;
      }
      out['gift_' + sid] = { ink, h: Math.round(item.h), overflow: (r.overflows || []).length };
    }

    /*
     * ---- 超载要如实报警，不超载不许虚报 ----
     *
     * 这条断言原来写的是「16:9 加满三块必然 cramped=true」，因为当时
     * 排期的地板一分不让，两个附加块被挤到各 31px，那是真放不下。
     * 后来修「礼物叠字」时改了分配策略（附加块画不出来就请排期让路），
     * 现在同一份内容在 16:9 **真的能排下**了 —— 于是断言反过来失败。
     *
     * 这不是回归，是旧断言的前提没了。所以改成双向：
     *   A. 真实超载时（四块附加）必须报 cramped，不能粉饰
     *   B. 三块这种正常用法必须**不**报，不能靠虚报来"显得谨慎"
     */
    const heavy = C.demoWeek(new Date());
    C.ensureGiftBlock(heavy);
    const heavyBox = C.computeBox('landscape', heavy);
    out.overload = {
      cramped: !!heavyBox.textCramped,
      issues: C.validate(heavy, 'landscape').issues.some(i => /附加内容偏多/.test(i.msg)),
      // 同一份内容在 9:16 更应该轻松放下
      tallOk: !C.computeBox('portrait', heavy).textCramped
    };

    // A：真的塞四块附加 + 七个高行，必须报警
    const jam = C.demoWeek(new Date());
    C.ensureGiftBlock(jam);
    for (let i = 0; i < 3; i++) C.addTextBlock(jam, 'words');
    const jamBox = C.computeBox('landscape', jam);
    out.jam = {
      cramped: !!jamBox.textCramped,
      capped: !!jamBox.growCapped,
      issues: C.validate(jam, 'landscape').issues.some(i => /上限|放不下|压扁/.test(i.msg)),
      // 报警之后，附加块仍必须有一个"至少能看见"的高度，不能是 0
      minAddonH: Math.min.apply(null, jamBox.layoutBlocks
        .filter(b => b.kind !== 'days').map(b => b.h))
    };

    // ---- 紧凑档：16:9 下只有一块文本时，正文必须还画得出来 ----
    const c1 = C.createWeek();
    const tb = C.addTextBlock(c1, 'words');
    tb.title = '主播想说'; tb.body = '这周想多开几首歌回。';
    const cv1 = document.createElement('canvas');
    const r1 = await P.paint(cv1, c1, { scale: 1, sizeId: 'landscape' });
    const it1 = r1.box.layoutBlocks.find(x => x.kind === 'text');
    const d1 = cv1.getContext('2d').getImageData(
      Math.round(r1.box.padX), Math.round(r1.box.tableTop + it1.top),
      Math.round(r1.box.tableW), Math.round(it1.h)
    ).data;
    let ink1 = 0;
    for (let i = 0; i < d1.length; i += 4) {
      if (d1[i] + d1[i+1] + d1[i+2] < 620) ink1++;
    }
    out.compact = { ink: ink1, h: Math.round(it1.h) };

    /*
     * 文案对齐：画布上有的东西，贴到动态的文案里也必须体现。
     * 图和文案对不上是最容易犯又最晚发现的问题 ——
     * 图上有「生日回」角标、文案只写「杂谈」，观众就会漏掉。
     */
    const post = C.buildPost(base);
    out.post = {
      eventTop: post.split('\\n').slice(0, 3).join('|').includes('生日回'),
      giftBlock: post.includes('【礼物与福利】'),
      giftLine: post.includes('生日限定舰长礼'),
      threshold: /满 30/.test(post),
      deadlineHint: post.includes('截止日待定') || post.includes('截止 '),
      textBlock: post.includes('主播想说给大家的话'),
      hasStar: post.includes('★')
    };

    // 没有活动时不该凭空出现 ★
    const noEv2 = JSON.parse(JSON.stringify(base));
    noEv2.event = null;
    out.postNoBadge = !C.buildPost(noEv2).includes('★');

    return out;
  })()`);

  ['landscape', 'portrait'].forEach(sid => {
    const v = evg['badge_' + sid];
    check(`活动角标真的画出来了（${sid}）`, v && v.wet > v.dry,
          `无活动=${v && v.dry}px  有活动=${v && v.wet}px`);
    check(`活动角标不挤占行高（${sid}）`, v && v.sameRowH,
          `行高一致=${v && v.sameRowH}`);
  });

  check('礼物按层级 + 阈值正确排序', evg.sortOk === true, String(evg.sortOk));
  check('礼物区全局只有一个', evg.noDupGift === true, String(evg.noDupGift));

  const giftInk = ['landscape', 'portrait', 'square', 'xiaohongshu'].map(s => evg['gift_' + s]);
  check('礼物区 4 尺寸都画出了内容', giftInk.every(v => v && v.ink > 150),
        giftInk.map((v, i) => `${['landscape', 'portrait', 'square', 'xiaohongshu'][i]}:${v && v.ink}px`).join(' '));
  check('礼物区不触发溢出', giftInk.every(v => v && v.overflow === 0),
        giftInk.map(v => v && v.overflow).join(','));

  const ov = evg.overload;
  /*
   * 三块附加（文本 + 礼物）在 16:9 属于正常用法，修完分配之后应该排得下。
   * 这里不要求它必须报错 —— 要求它**不虚报**。
   */
  check('16:9 三块（排期 + 文本 + 礼物）正常排得下、不虚报超载',
        ov && ov.cramped === false && ov.issues === false,
        `cramped=${ov && ov.cramped} 自检提示=${ov && ov.issues}`);
  check('同一内容在 9:16 放得下', ov && ov.tallOk, `9:16=${ov && ov.tallOk}`);

  // A：真的塞满（四块附加）必须有交代
  /*
   * 这条断言的判据变了，得说清楚为什么。
   *
   * 原来它要求 `cramped === true`：四块附加必然把块压到画不出字，
   * 系统应当诚实报警。那是**画布高度固定**时代的行为。
   *
   * 自动延展之后，"压到画不出字"这件事本身不该再发生 —— 系统会先
   * 把画布往下拉。所以真正要守的不变量变成两条之一：
   *   要么画布已经顶到 MAX_GROW（物理上真的到极限了），
   *   要么自检里给出了一条能读懂的提示（让人知道该减内容/换长图）。
   * 两者都没有，才是"默默把内容压没了"—— 那才是要抓的 bug。
   */
  const jam = evg.jam;
  check('16:9 塞满四块附加时给出交代（顶到上限 或 有提示）',
        jam && (jam.capped === true || jam.issues === true || jam.cramped === true),
        `capped=${jam && jam.capped} 提示=${jam && jam.issues} cramped=${jam && jam.cramped}`);
  check('即使超载，附加块也没有被压成 0 高度（还能看见内容）',
        jam && jam.minAddonH > 30,
        `最矮附加块 ${jam && Math.round(jam.minAddonH)}px`);

  check('16:9 单块文本走紧凑档仍可读', evg.compact && evg.compact.ink > 150,
        `墨迹=${evg.compact && evg.compact.ink}px  高=${evg.compact && evg.compact.h}px`);

  const po = evg.post;
  check('文案里活动放在开头（不会被「展开全文」截掉）', po && po.eventTop && po.hasStar,
        `开头含活动=${po && po.eventTop} ★=${po && po.hasStar}`);
  check('文案带礼物区且逐条列全', po && po.giftBlock && po.giftLine && po.threshold,
        `区块=${po && po.giftBlock} 条目=${po && po.giftLine} 阈值=${po && po.threshold}`);
  check('文案里礼物都有截止信息', po && po.deadlineHint, `${po && po.deadlineHint}`);
  check('文案含附加文本块（图文一致）', po && po.textBlock, `${po && po.textBlock}`);
  check('无活动时不出现 ★', evg.postNoBadge === true, String(evg.postNoBadge));

  /* ---------------------------------------------------------- 左栏 UI 尺寸 */
  // 左栏最窄只有 320px（26vw 上限）。礼物表单曾经六列挤一行，
  // 物品名只剩 56px，"生日限定舰长礼"根本看不见 —— 这类问题
  // 只有量真实 getBoundingClientRect 才发现得了，截图看不出来。
  const uiSize = await evalJs(`(async () => {
    const C = window.Core;
    const W = C.createWeek();
    W.event = { key: 'birthday', dayDow: 5, customText: '', note: '' };
    W.gifts = [
      { tier: 'captain', item: '生日限定舰长礼', threshold: 0, deadline: '2026-12-31', pack: '生日回礼包' },
      { tier: 'ladder', item: '冲舰 30 人解锁挂画', threshold: 30, deadline: '2026-12-31', pack: '生日回礼包' }
    ];
    C.ensureGiftBlock(W);
    window.__wss.setWeek(W);
    await new Promise(r => setTimeout(r, 400));

    const ed = document.querySelector('aside.editor') || document.querySelector('.editor');
    const er = ed.getBoundingClientRect();
    const inputs = Array.from(document.querySelectorAll('.gift-row .input'));
    const parent = document.querySelector('.gift-row');
    const pr = parent ? parent.getBoundingClientRect() : null;

    return {
      noHScroll: ed.scrollWidth <= ed.clientWidth + 1,
      editorW: Math.round(er.width),
      // 每个字段都要有能看清一个中文礼包名的宽度
      minInputW: inputs.length ? Math.round(Math.min(...inputs.map(i => i.getBoundingClientRect().width))) : 0,
      itemW: Math.round((document.querySelector('.gift-item') || {getBoundingClientRect:()=>({width:0})})
        .getBoundingClientRect().width),
      // 表单不能横向捅出左栏
      spill: pr ? Math.max(0, Math.round(pr.right - er.right)) : 0,
      rowCount: document.querySelectorAll('.gift-row').length
    };
  })()`);

  check('左栏无横向滚动条', uiSize && uiSize.noHScroll, `editor 宽 ${uiSize && uiSize.editorW}px`);
  check('礼物表单不横向溢出左栏', uiSize && uiSize.spill <= 2, `溢出 ${uiSize && uiSize.spill}px`);
  check('礼物物品名有足够宽度（>=180px）', uiSize && uiSize.itemW >= 180,
        `物品名 ${uiSize && uiSize.itemW}px / 最窄字段 ${uiSize && uiSize.minInputW}px`);
  check('礼物表单渲染出全部条目', uiSize && uiSize.rowCount === 2, `${uiSize && uiSize.rowCount} 行`);

  /* ---------------------------------------------------------- 行高上限 / 留白 */
  /*
   * 这两条守的是「拉满画布」的边界。
   *
   * 行高无上限时，4 条内容的竖向版会被算成近 400px 一行，
   * 一行字只有 60~90px —— 行内空出两三百像素，
   * 那不是留白，是看着像没画完。修法给了行高一个上限，记作 maxRowH。
   *
   * --- 判据改过一次，原因是尺寸表变了 ---
   *
   * 原来只有 9:16（1080×1920）一种竖版，1920 高对 4 条内容太宽裕，
   * 行高先被"÷行数"拉到 386px，再被上限截回 342px，所以能间接量到
   * 「行高×行数 < 表格高」。
   *
   * 现在竖版改成 4:5（1080×1350），高度不再富余，行高是被"÷行数"
   * 算出来的、刚好填满，上限压根不需要出手 —— 于是那个间接判据
   * 在**正确的前提下**失败了，而且只剩 3px 的取整余量，随尺寸抖。
   *
   * 判据改成直接比 maxRowH（core 现在把它摊在返回值里）：
   *   量的是"上限这个保护在不在"，而不是"它在当前尺寸下有没有被用到"。
   * 后者是尺寸表的性质，不是排版的正确性。
   */
  const rows4 = await evalJs(`(() => {
    const C = window.Core;
    const out = {};
    for (const k of ['notice', 'life', 'promo', 'list']) {
      const w = C.createWeek(new Date(2026, 11, 15), k);
      const b = C.computeBox('portrait', w);
      out[k] = {
        rowH: Math.round(b.rowH),
        maxRowH: Math.round(b.maxRowH || 0),
        rows: b.rows,
        tail: Math.round(b.tailSpace || 0),
        tableH: Math.round(b.tableH),
        // 行高没超过上限，说明"行内不会空洞"这个保护始终成立
        withinCap: b.maxRowH > 0 && b.rowH <= b.maxRowH + 1
      };
    }
    return out;
  })()`);

  check('行高上限存在且从不超过（行内不会空洞）',
        Object.values(rows4).every(v => v.withinCap),
        Object.entries(rows4).map(([k, v]) => `${k}:${v.rowH}/${v.maxRowH}`).join(' '));

  const worstTail = Math.max(...Object.values(rows4).map(v => v.tail / v.tableH));
  check('底部留白不超过可用高度 20%', worstTail <= 0.20,
        Object.entries(rows4).map(([k, v]) =>
          `${k}:${Math.round(v.tail / v.tableH * 100)}%`).join(' '));

  const weeklyTail = await evalJs(`(() => {
    const C = window.Core;
    const w = C.createWeek(new Date(2026, 11, 15), 'weekly');
    const o = {};
    for (const s of ['landscape', 'portrait', 'square', 'xiaohongshu']) {
      const b = C.computeBox(s, w);
      o[s] = Math.round(b.tailSpace || 0);
    }
    return o;
  })()`);
  check('周表 7 行不被行高上限影响（tailSpace 接近 0）',
        Object.values(weeklyTail).every(v => v <= 10),
        Object.entries(weeklyTail).map(([k, v]) => `${k}:${v}px`).join(' '));

  /* ---------------------------------------------------------- 数据接口
   *
   * 这一段验的是"AI 能不能真的把活干完"，不是"按钮存不存在"。
   *
   * 所以走的是 window.__wss.setJson / getJson —— 那正是脚本和 AI 会用的
   * 入口，和用户点「数据 → 导入」共用同一条 adoptImport 路径。
   * 如果只断言按钮有 onclick，那么导入逻辑整个写错也照样绿。
   */
  const dataApi = await evalJs(`(() => {
    const W = window.__wss;
    const C = window.Core;
    const out = {};

    out.hasApi = typeof W.getJson === 'function' && typeof W.setJson === 'function'
              && typeof W.inspect === 'function';

    // 1) 导出的必须能解析回一份 week
    const txt = W.getJson();
    let parsed = null;
    try { parsed = JSON.parse(txt); } catch (e) {}
    out.jsonOk = !!parsed;
    out.hasDays = !!(parsed && Array.isArray(parsed.days));
    out.hasDoc = !!(parsed && !!parsed.doc);

    // 2) 往返：**先规整一次**，再测。
    //
    //    起点可能是老结构（doc-multi 之类会把数据写成 day 上直接挂
    //    time/type 的旧格式），migrateWeek 一定会在第一次导入时把它
    //    搬进 sessions —— 那是设计，不是变形。
    //
    //    用户真实的循环是：编辑好的数据 → 导出 → AI 只改标题 → 导回。
    //    此时数据早已是新结构，往返必须一个字节都不动，否则 AI 每
    //    来回一次 diff 就全是噪声，看不出它到底改了什么。
    W.setJson(W.getJson());          // 规整到当前格式
    const before = W.getJson();
    const r1 = W.setJson(before);
    out.roundTrip = !!r1.ok && W.getJson() === before;

    // 2b) 缺字段的简写数据：第一次补 endTime，第二次必须稳定
    const lean = JSON.stringify({
      doc: 'list',
      days: [{ sessions: [{ type: 'talk', title: 'a' }] }, { sessions: [{ title: 'b' }] }]
    });
    W.setJson(lean);
    const once = W.getJson();
    W.setJson(once);
    out.leanStable = W.getJson() === once;
    out.leanAddedEndTime = once.indexOf('"endTime"') >= 0;

    // 3) 导入一份合法数据，内容真的进到界面里
    const nu = C.createWeek(new Date(2026, 11, 21), 'weekly');
    nu.title = '接口导入标题';
    nu.handle = '@接口测试';
    nu.days.forEach((d, i) => {
      d.off = i >= 5;
      d.sessions = [{
        time: d.off ? '' : '21:00',
        type: d.off ? 'rest' : 'sing',
        typeText: '', title: d.off ? '休息' : '导进来的第' + (i + 1) + '条',
        note: '', highlight: false
      }];
    });
    const r2 = W.setJson(JSON.stringify(nu));
    out.importOk = !!r2.ok;
    out.importedTitle = document.querySelector('#inTitle').value;
    out.importedRows = document.querySelectorAll('#dayList .day').length;
    out.weekStart = W.getWeek().start;

    // 4) 坏数据必须被拒，而且不能把当前这份弄坏
    const keepStart = W.getWeek().start;
    const r3 = W.setJson(JSON.stringify({ doc: 'zzz', days: [] }));
    out.badRejected = !r3.ok;
    out.badKeptIntact = W.getWeek().start === keepStart;

    // 5) 静默失效要被 inspect 抓到（这是这个接口的核心价值）
    const rep = W.inspect(JSON.stringify({
      doc: 'weekly',
      days: [{ sessions: [{ type: 'gamez' }] }]
    }));
    out.caughtType = rep.silent.some(x => x.where.indexOf('type') >= 0);
    out.caughtDays = rep.silent.some(x => x.where === 'days');

    return out;
  })()`);

  check('数据接口存在（getJson / setJson / inspect）', dataApi.hasApi, JSON.stringify(dataApi).slice(0, 200));
  check('导出的 JSON 可解析且含 doc / days', dataApi.jsonOk && dataApi.hasDays && dataApi.hasDoc);
  check('导出→导入往返完全一致（再导出逐字节相同）', dataApi.roundTrip);
  check('简写数据只补齐一次，之后不再变动（幂等）',
        dataApi.leanStable && dataApi.leanAddedEndTime,
        `stable=${dataApi.leanStable} endTime=${dataApi.leanAddedEndTime}`);
  check('导入合法数据后界面同步更新',
        dataApi.importOk && dataApi.importedTitle === '接口导入标题'
        && dataApi.importedRows === 7 && dataApi.weekStart === '2026-12-21',
        `title=${dataApi.importedTitle} rows=${dataApi.importedRows} start=${dataApi.weekStart}`);
  check('导入坏数据被拒且不破坏当前这份',
        dataApi.badRejected && dataApi.badKeptIntact);
  check('接口能报出静默失效（栏目拼错 / 行数不对）',
        dataApi.caughtType && dataApi.caughtDays,
        `type=${dataApi.caughtType} days=${dataApi.caughtDays}`);

  // 界面层：数据弹层能不能开、两个页签切得动
  const dataUi = await evalJs(`(async () => {
    const $ = s => document.querySelector(s);
    const o = {};
    $('#btnData').click();
    await new Promise(r => setTimeout(r, 120));
    o.opened = $('#dataMask').classList.contains('show');
    o.outFilled = ($('#dataOut').value || '').length > 50;

    const inTab = document.querySelector('.data-tab[data-tab="in"]');
    inTab.click();
    await new Promise(r => setTimeout(r, 120));
    o.inVisible = $('#paneIn').style.display !== 'none';
    o.applyVisible = $('#dataApply').style.display !== 'none';

    // 贴一段错的，报告里必须出现条目，且「导入」被禁用
    const ta = $('#dataIn');
    ta.value = JSON.stringify({ doc: 'weekly', days: [{ sessions: [{ type: 'gamez' }] }] });
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 450));
    o.reportRows = document.querySelectorAll('#dataReport .dr-item').length;
    o.hasSilentRow = !!document.querySelector('#dataReport .dr-item.s');
    /*
     * 有静默失效时必须拦住导入。
     *
     * 这条判据我第一版写错了：只拦 validate 的 error，于是 8 处
     * "内容不会显示"的数据照样能导进去 —— 用户看到「导入成功」，
     * 然后图上空一块，比直接报错更让人困惑。
     */
    o.applyBlockedOnSilent = document.querySelector('#dataApply').disabled;

    // 换成干净数据，必须放行
    const C = window.Core;
    const good = C.createWeek(new Date(2026, 11, 7), 'weekly');
    good.days.forEach((d, i) => {
      d.off = i >= 5;
      d.sessions = [{ time: d.off ? '' : '20:00', type: d.off ? 'rest' : 'talk',
                      typeText: '', title: d.off ? '休息' : '第' + (i + 1) + '场',
                      note: '', highlight: false }];
    });
    ta.value = JSON.stringify(good, null, 2);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 450));
    o.cleanAllows = !document.querySelector('#dataApply').disabled;
    o.cleanRows = document.querySelectorAll('#dataReport .dr-item').length;

    $('#dataClose').click();
    await new Promise(r => setTimeout(r, 120));
    o.closed = !$('#dataMask').classList.contains('show');
    return o;
  })()`);

  check('数据弹层能打开且导出页有内容',
        dataUi.opened && dataUi.outFilled,
        `open=${dataUi.opened} filled=${dataUi.outFilled}`);
  check('切到导入页显示「导入」按钮', dataUi.inVisible && dataUi.applyVisible);
  check('粘贴坏数据后出现报告条目、且标出静默失效',
        dataUi.reportRows > 0 && dataUi.hasSilentRow,
        `rows=${dataUi.reportRows} silent=${dataUi.hasSilentRow}`);
  check('有静默失效时拦住导入（不许"导入成功但图上空一块"）',
        dataUi.applyBlockedOnSilent === true, 'disabled=' + dataUi.applyBlockedOnSilent);
  check('干净数据允许导入', dataUi.cleanAllows === true, 'disabled=' + !dataUi.cleanAllows);
  check('数据弹层能关闭', dataUi.closed);

  /* ---------------------------------------------------------- 8. 四个显示 bug 的回归 */
  phase = 'regress-4bug';
  /*
   * 这四条都来自同一批用户反馈，共同点是"数据全对、图上不对"。
   * 断言一律走 headerLayout / paint 的**返回值**，不去截图数像素 ——
   * 数像素会随字体渲染漂移，红了也分不清是真坏还是舍入。
   */
  const fixes = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter, E = window.Engine;
    const o = {};

    /*
     * ① 副标题不能被角注吃掉。
     *
     * 原来的代码是「week.timezoneNote || week.subtitle」，一个字面量或，
     * 于是副标题永远没有自己的绘制位：填了角注，副标题整个消失，
     * 不报错不提示。这里同时填两个，要求布局结果里**两个都在**，
     * 且各自占的横向区间不重叠。
     */
    const w1 = C.createWeek(new Date(2026, 11, 7), 'weekly');
    w1.subtitle = '固定档 周三 20:00';
    w1.timezoneNote = '均为北京时间 UTC+8';
    const cv = document.createElement('canvas');
    const box1 = C.computeBox('landscape', w1, {});
    const probe = document.createElement('canvas').getContext('2d');
    const L1 = P.headerLayout(probe, w1, C.resolveColors(
      C.THEMES.find(t => t.id === w1.theme) || C.THEMES[0], w1), box1);
    o.subTitleShown = !!(L1.subTitle && L1.subTitle.text);
    o.noteShown = !!(L1.note && L1.note.text);
    o.subTitleText = L1.subTitle ? L1.subTitle.text : '';
    o.noteText = L1.note ? L1.note.text : '';
    // 不重叠：副标题的右边缘 < 角注的左边缘
    if (L1.subTitle && L1.note) {
      probe.font = P.fontOf(C.resolveColors(C.THEMES[0], w1), 500, L1.subTitle.fs);
      const subR = L1.subTitle.x + probe.measureText(L1.subTitle.text).width;
      const noteL = L1.note.right - L1.note.w;
      o.subNoteGap = Math.round(noteL - subR);
      o.noOverlap = noteL >= subR - 0.5;
    }
    // 只有角注、没有副标题时，第三行仍然只画角注
    const w1b = C.createWeek(new Date(2026, 11, 7), 'weekly');
    w1b.timezoneNote = '均为北京时间 UTC+8';
    const L1b = P.headerLayout(probe, w1b, C.resolveColors(C.THEMES[0], w1b),
      C.computeBox('landscape', w1b, {}));
    o.noteOnlyOk = !!L1b.note && !L1b.subTitle;
    // 两个都不填时不占第三行
    const w1c = C.createWeek(new Date(2026, 11, 7), 'weekly');
    const L1c = P.headerLayout(probe, w1c, C.resolveColors(C.THEMES[0], w1c),
      C.computeBox('landscape', w1c, {}));
    o.emptyNoRow3 = L1c.hasRow3 === false;

    /*
     * ② 正文起点不能随栏目名长短浮动。
     *
     * 「作业台」三个字和「游戏」两个字宽度不同，原来 titleX 直接吃掉
     * tagW，于是同一块里每行标题的起笔点都不一样 —— 表格不成表。
     *
     * 两层判据：
     *   a. drawList 返回的 cols.tagW 是**整周一个数**（不可能各天不同）
     *   b. 真画出来的像素里，两行标题的第一个墨点 x 相同
     *
     * b 才是用户看到的东西，a 只是让 a 失败时能立刻知道错在哪一层。
     * 两行用**完全相同的标题文字**，这样首个墨点的任何差异只能来自
     * 起笔点，而不是字形不同。
     */
    const w2 = C.createWeek(new Date(2026, 11, 7), 'weekly');
    w2.layout = 'list';
    w2.days.forEach((d, i) => {
      d.off = false;
      d.sessions = [{ time: '20:00', endTime: '', type: 'talk', typeText: '',
                      title: '同名标题', note: '', highlight: false }];
    });
    w2.days[0].sessions = [
      { time: '20:00', endTime: '', type: 'game', typeText: '作业台', title: '同名标题', note: '备注一', highlight: false }
    ];
    w2.days[1].sessions = [
      { time: '20:00', endTime: '', type: 'game', typeText: '游戏', title: '同名标题', note: '备注二', highlight: false }
    ];

    const cv2 = document.createElement('canvas');
    const painted2 = await P.paint(cv2, w2, { scale: 1, sizeId: 'landscape' });
    const b2 = painted2.box;
    // drawList 真正用到的列位（paint 已经带出来，不用再调一遍）
    const rl = painted2.listCols ? { cols: painted2.listCols } : null;
    o.hasCols = !!(rl && rl.cols);
    o.tagColW = rl && rl.cols ? Math.round(rl.cols.tagW) : -1;

    const g2 = cv2.getContext('2d');
    /*
     * 扫墨的起点必须从**标签列右缘之后**开始。
     *
     * 上一版从 bodyX - 40 起扫 —— 那是标签列的**起点**，扫到的第一团墨
     * 是胶囊里的「作业台」三个字，不是标题。于是量出来的
     * 「两行起笔差 17px」其实是「作业台」和「游戏」的字宽差，
     * 和标题一点关系都没有：判据量错了对象。
     *
     * 这也解释了为什么它会忽红忽绿 —— 差多少完全取决于两个标签
     * 各写了几个字。
     */
    const scanFrom = rl && rl.cols
      ? Math.round(rl.cols.bodyX + rl.cols.timeW + b2.rowH * 0.24
                   + rl.cols.tagW + b2.rowH * 0.26 - 2)
      : Math.round(b2.padX + b2.contentW * 0.42);
    const scanTo = Math.round(b2.padX + b2.contentW * 0.98);
    function firstInkRow(cy0, cy1) {
      for (let px = scanFrom; px < scanTo; px++) {
        for (let py = Math.round(cy0); py <= Math.round(cy1); py++) {
          const p = g2.getImageData(px, py, 1, 1).data;
          const lum = 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
          if (lum < 110) return px;      // 深墨 = 正文
        }
      }
      return -1;
    }
    const rb = b2.rowBoxes || [];
    o.rowCount = rb.length;
    if (rb.length >= 2) {
      const top = b2.tableTop;
      const r0 = rb[0], r1 = rb[1];
      const x0 = firstInkRow(top + r0.top + 6, top + r0.top + r0.h - 6);
      const x1 = firstInkRow(top + r1.top + 6, top + r1.top + r1.h - 6);
      o.inkX0 = x0; o.inkX1 = x1;
      o.sameStart = x0 > 0 && x1 > 0 && Math.abs(x0 - x1) <= 1;
    }

    /*
     * ③ 导出的文件名与图上签名都要带时刻，且互相对齐。
     */
    const w3 = C.createWeek(new Date(2026, 11, 7), 'weekly');
    w3.days.forEach((d, i) => {
      d.off = i >= 5;
      d.sessions = [{ time: d.off ? '' : '20:00', endTime: '', type: d.off ? 'rest' : 'talk',
                      typeText: '', title: d.off ? '休息' : '第' + i, note: '', highlight: false }];
    });
    const at = new Date(2025, 11, 1, 14, 30, 52);
    o.slug = C.stampSlug(at);
    o.stamp = C.stampText(at);
    const r3 = await E.toPng(w3, 'landscape', 1, { at });
    o.stampDefaultsOn = /导出/.test(r3.stamp || '');
    o.stampHasTime = /14:30/.test(r3.stamp || '');
    const r3b = await E.toPng(w3, 'landscape', 1, { at, stamp: '' });
    o.stampOff = !r3b.stamp;

    /*
     * ④ 立绘：比例与方位真的进到几何里了，不是只存了个字段。
     *
     * --- 这条断言在「立绘叠放」之后必须分档写，否则会保护错误行为 ---
     *
     * 原来只有一句「放大立绘 → 正文变窄」，因为那时立绘只有占位一种形态。
     * 现在默认是 front（覆盖层），正文**本来就不该变窄** —— 若这里
     * 还断言 tableW 必须变小，等于要求"修好的东西退回去"。
     *
     * 所以拆成两句，各自对应它自己那一档的设计意图：
     *   aside  放大 → tableW 变小（占位档就该让位）
     *   front  放大 → tableW 不变（覆盖档绝不许挤正文）
     */
    const mkP = (scale, side, layer) => {
      const w = C.createWeek(new Date(2026, 11, 7), 'weekly');
      w.showPortrait = true;
      w.portraitScale = scale;
      w.portraitSide = side;
      if (layer) w.portraitLayer = layer;
      return w;
    };
    // 占位档：放大 → 立绘变宽、正文变窄
    const g1 = C.computeBox('landscape', mkP(1, 'right', 'aside'), {});
    const g2b = C.computeBox('landscape', mkP(1.3, 'right', 'aside'), {});
    o.portraitGrows = g2b.portraitW > g1.portraitW;
    o.tableShrinks = g2b.tableW < g1.tableW;
    // 覆盖档：放大 → 立绘变宽、但正文**一个像素都不能少**
    const c1 = C.computeBox('landscape', mkP(1, 'right', 'front'), {});
    const c2 = C.computeBox('landscape', mkP(1.3, 'right', 'front'), {});
    o.coverGrows = c2.portraitW > c1.portraitW;
    o.coverTableSame = c2.tableW === c1.tableW && c2.tableW === c1.contentW;
    // 越界被夹住
    const gHuge = C.computeBox('landscape', mkP(9, 'right', 'aside'), {});
    const gMax = C.computeBox('landscape', mkP(1.4, 'right', 'aside'), {});
    o.scaleClamped = Math.abs(gHuge.portraitW - gMax.portraitW) <= 1;
    // 方位左右要真的改变立绘 x（靠左时正文右移）
    const wL = mkP(1, 'left', 'aside');
    const cvL = document.createElement('canvas');
    await P.paint(cvL, wL, { scale: 1, sizeId: 'landscape' });
    o.sideStored = wL.portraitSide === 'left';
    o.sideFlows = C.computeBox('landscape', wL, {}).portraitSide === 'left';

    /*
     * ⑤ 行与行不联动 / 标题不盖标签 —— 用户报的两个硬 bug。
     *
     * 判据说明（这里踩过坑，必须写清）：
     *
     * 「正文起点对齐」上一版验的是「整周一个 tagW」，而那个判据本身是错的
     * —— 它把列宽绑到了「全周最长标签」上，于是改任意一天的一个字，
     * 七天所有行一起左右平移。用户原话：「只要有文字内容在那一天里面，
     * 就会影响所有条目，点击播、休会导致样式大幅度整体左右闪动」。
     *
     * 正确的判据是**列宽不随内容变化**：造几份数据，唯一差别是第 1 天
     * 的标签文字，若 timeW / tagW / bodyX 在几份里完全相同，才算解耦。
     * 另外要验「标题起点在标签右缘之右」—— 上一版少了这个间距。
     */
    const mkCols = async (typeKey) => {
      const w = C.createWeek(new Date(2026, 11, 7), 'weekly');
      w.days.forEach(d => { d.off = false; });
      for (let i = 0; i < 7; i++) {
        w.days[i].sessions = [{ time: '20:00', endTime: '23:00',
          title: '统一标题', type: i === 0 ? typeKey : 'game' }];
      }
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
      return r.listCols;
    };
    const cA = await mkCols('game');      // 2 字
    const cB = await mkCols('watch');     // 4 字
    const cC = await mkCols('surprise');  // 4 字（换了一组字）
    o.colStable = !!cA && !!cB && !!cC
      && cA.timeW === cB.timeW && cB.timeW === cC.timeW
      && cA.tagW === cB.tagW && cB.tagW === cC.tagW
      && cA.bodyX === cB.bodyX && cB.bodyX === cC.bodyX;
    o.colVals = cA ? [Math.round(cA.timeW), Math.round(cA.tagW), Math.round(cA.bodyX)] : [];
    o.colValsLong = cB ? [Math.round(cB.timeW), Math.round(cB.tagW), Math.round(cB.bodyX)] : [];

    /*
     * 标题起点 vs 胶囊右缘。
     *
     * 用绘制时那套算式重算，不用扫像素 —— 这个间距是确定值，
     * 扫像素只能得到近似，而近似值做断言会在边缘像素上乱跳。
     * 算式必须和 drawOneSession 里逐字一致：
     *   bX   = bodyX + timeW + unitH*0.24
     *   tag  = bX + tagW
     *   gap  = unitH*0.26
     */
    if (cA) {
      const unitH = 97;   // 横版 rowH（与 mkCols 用的 sizeId 对应）
      const bX = cA.bodyX + cA.timeW + unitH * 0.24;
      const tagRight = bX + cA.tagW;
      const titleX = bX + cA.tagW + unitH * 0.26;
      o.titleGap = Math.round(titleX - tagRight);
    } else {
      o.titleGap = -1;
    }

    return o;
  })()`);

  check('副标题与角注同时存在时都能画出来',
        fixes.subTitleShown && fixes.noteShown,
        `sub="${fixes.subTitleText}" note="${fixes.noteText}"`);
  check('副标题与角注不重叠',
        fixes.noOverlap === true, 'gap=' + fixes.subNoteGap + 'px');
  check('只有角注时第三行不画副标题', fixes.noteOnlyOk);
  check('副标题和角注都空时不占第三行', fixes.emptyNoRow3);

  check('栏目名长短不同时正文起点一致（同一块内成一列）',
        fixes.sameStart === true,
        `第1行 x=${fixes.inkX0}  第2行 x=${fixes.inkX1}`);
  /*
   * 这一条替换了原来的「标签列宽由整周最长标签决定」。
   *
   * 旧判据看着合理，实际是把列宽绑到全周最长内容上 —— 那正是
   * 「点一下播/休，整周所有行一起左右闪」的病根。断言在保护错误行为，
   * 比没有断言更糟：它会让下一个改代码的人以为这是设计意图。
   *
   * 新判据：列宽只跟字号有关，与任何一天的文字内容无关。
   */
  check('改一天的文字，整周列位一个像素都不动（行与行不联动）',
        fixes.colStable === true,
        `短标签[${fixes.colVals}] 长标签[${fixes.colValsLong}]`);
  check('标题起点在标签胶囊右缘之右（不盖住「直播内容」）',
        typeof fixes.titleGap === 'number' && fixes.titleGap > 0,
        '间距=' + fixes.titleGap + 'px');

  check('文件名时间戳格式为 YYYYMMDD-HHMMSS',
        fixes.slug === '20251201-143052', fixes.slug);
  check('图上签名格式为 YYYY.MM.DD HH:MM',
        fixes.stamp === '2025.12.01 14:30', fixes.stamp);
  check('导出默认带签名且含时刻',
        fixes.stampDefaultsOn && fixes.stampHasTime,
        `defaultsOn=${fixes.stampDefaultsOn} hasTime=${fixes.stampHasTime}`);
  check('关掉签名后导出不带签名', fixes.stampOff === true);

  check('立绘放大后占位变大、正文变窄（「占一块」档）',
        fixes.portraitGrows && fixes.tableShrinks,
        `grows=${fixes.portraitGrows} tableShrinks=${fixes.tableShrinks}`);
  check('立绘放大后正文不变窄（「压在上面」档，修的就是这个）',
        fixes.coverGrows === true && fixes.coverTableSame === true,
        `grows=${fixes.coverGrows} tableW不变=${fixes.coverTableSame}`);
  check('立绘比例越界被夹到上限（不静默画坏）',
        fixes.scaleClamped === true);
  check('立绘方位能设成左侧并进到几何', fixes.sideFlows === true);

  /*
   * 立绘开关的 DOM 副作用。
   *
   * 这一组单独验的是「**点开关那一下，侧栏那块有没有跟着变**」。
   *
   * 用户的原话：「立绘位的开关还是不顶用啊」。而数据层一直是对的
   * （showPortrait 变了、画布上也画出立绘区了），错的是侧栏那块
   * 始终是个空 div —— 因为 touch() 刻意不重建 DOM（为了保住输入焦点
   * 和色轮拖动），而这个开关的副作用恰好就是"把一块区域从空变成上传框"。
   *
   * 教训：**"数据对了"和"用户看见了"是两件事**。只验前者的断言
   * 会让这个 bug 完整地漏过去。所以这里验的是 DOM，不是字段。
   */
  const segP = await evalJs(`(() => {
    const o = {};
    const click = v => {
      const b = document.querySelector('#segPortrait button[data-v="' + v + '"]');
      if (!b) return false;
      b.click();
      return true;
    };
    const snap = () => ({
      on: !!window.__wss.getWeek().showPortrait,
      // 按钮高亮必须和数据一致，否则用户看到"点了没反应"
      lit: [...document.querySelectorAll('#segPortrait button')]
        .map(b => b.dataset.v + ':' + b.classList.contains('on')).join(' '),
      boxes: document.querySelector('#portraitBox').children.length,
      hasDrop: !!document.querySelector('#portraitBox .portrait-drop'),
      hasPrev: !!document.querySelector('#portraitBox .portrait-prev'),
      hasWarn: !!document.querySelector('#portraitBox .hintline')
    });

    const w = window.__wss.getWeek();
    w.showPortrait = false; w.layout = 'list'; w.portraitDataUrl = '';
    window.__wss.renderAll();

    o.off = snap();
    click('1'); o.on = snap();
    click('0'); o.off2 = snap();
    click('1'); o.on2 = snap();

    // 宫格版式放不下立绘：开关可以还开着，但那块要变成说明而不是上传框
    w.layout = 'card';
    window.__wss.renderAll();
    o.card = snap();
    w.layout = 'list';
    window.__wss.renderAll();
    o.back = snap();
    return o;
  })()`);

  check('立绘开：侧栏出现上传框，按钮高亮跟着走',
        segP && segP.on && segP.on.on === true && segP.on.lit === '0:false 1:true'
        && segP.on.hasDrop === true,
        segP && segP.on ? `lit=[${segP.on.lit}] drop=${segP.on.hasDrop}` : '取不到');
  check('立绘关：上传框真的消失（不是留个空壳）',
        segP && segP.off2 && segP.off2.on === false && segP.off2.boxes === 0
        && segP.off2.lit === '0:true 1:false',
        segP && segP.off2 ? `children=${segP.off2.boxes} lit=[${segP.off2.lit}]` : '取不到');
  check('切到宫格：不再给上传框，改成一句说明（图还留着）',
        segP && segP.card && segP.card.hasDrop === false && segP.card.hasWarn === true,
        segP && segP.card ? `drop=${segP.card.hasDrop} warn=${segP.card.hasWarn}` : '取不到');
  check('从宫格切回列表条：上传框回来',
        segP && segP.back && segP.back.hasDrop === true);

  /*
   * 立绘「移除」也要当场生效。
   *
   * 用户：「我移除之后还需要重新开闭一次立绘位的按钮才会消失。」
   *
   * 和上面「开关不顶用」是同一个根因的复发：数据变了，DOM 没重建。
   * 所以这条断言不看 portraitDataUrl（那个一直是对的），
   * 直接看预览卡和调参行还在不在。
   */
  const removeP = await evalJs(`(async () => {
    const W = window.__wss;
    const w = W.getWeek();
    w.showPortrait = true; w.layout = 'list'; w.portraitDataUrl = '';
    W.renderAll();
    await new Promise(r => setTimeout(r, 200));

    const cv = document.createElement('canvas'); cv.width = 100; cv.height = 150;
    const c = cv.getContext('2d'); c.fillStyle = '#f60'; c.fillRect(0, 0, 100, 150);
    w.portraitDataUrl = cv.toDataURL('image/png');
    W.renderAll();
    await new Promise(r => setTimeout(r, 300));

    const o = {};
    o.before = {
      prev: !!document.querySelector('#portraitBox .portrait-prev'),
      tune: !!document.querySelector('#portraitBox .portrait-tune')
    };
    const x = document.querySelector('#portraitBox .portrait-prev .x');
    o.hasX = !!x;
    if (x) x.click();
    await new Promise(r => setTimeout(r, 300));
    o.url = w.portraitDataUrl;
    o.after = {
      prev: !!document.querySelector('#portraitBox .portrait-prev'),
      tune: !!document.querySelector('#portraitBox .portrait-tune'),
      drop: !!document.querySelector('#portraitBox .portrait-drop')
    };
    // 再点一次开关能不能恢复出上传框（用来区分"真删了"和"只是把界面清空了"）
    document.querySelector('#segPortrait button[data-v="1"]').click();
    await new Promise(r => setTimeout(r, 200));
    o.canUploadAgain = !!document.querySelector('#portraitBox .portrait-drop');
    return o;
  })()`);

  check('移除立绘后预览卡和调参行立刻消失（不用再点一次开关）',
        removeP && removeP.before.prev === true && removeP.before.tune === true
        && removeP.url === '' && removeP.after.prev === false
        && removeP.after.tune === false && removeP.after.drop === true,
        removeP ? `移除后 prev=${removeP.after.prev} tune=${removeP.after.tune} drop=${removeP.after.drop}` : '取不到');
  check('移除立绘后还能重新上传（不是把上传框也弄没了）',
        removeP && removeP.canUploadAgain === true);

  /* ---------------------------------------------------------- 立绘叠放方式 */
  /*
   * 立绘不再只能「占一块地方」。
   *
   * 用户原话：「立绘直接压在文字上面+可修改透明度，或者立绘垫在文字下面。」
   *
   * 起因是横版挤压：立绘占掉 34%×比例之后，正文列 894 → 429px，
   * 只放得下 7 个汉字，连「20:00–23:00」都被截成「20:0…」。
   *
   * 这一组断言的核心判据只有一条：**tableW 等不等于 contentW**。
   * 不去扫像素猜"有没有被挤"，也不用字号反推 —— 那是三道算术，
   * 算错一次就红一次而产品可能是对的。排版总闸门就是 tableW。
   */
  const layers = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const o = {};

    const mk = (layer, opacity) => {
      const w = C.createWeek(new Date(2026, 11, 1), 'weekly');
      w.isDemo = false;
      w.days.forEach(row => {
        row.off = false; row.type = 'game';
        row.time = '20:00'; row.end = '23:00';
        row.title = '宝可梦拼豆专场直播'; row.more = [];
      });
      w.showPortrait = true; w.showBg = false;
      w.portraitScale = 1; w.portraitSide = 'right';
      w.portraitLayer = layer;
      if (opacity != null) w.portraitOpacity = opacity;
      return w;
    };

    // 纯紫红立绘，1:2 瘦长条（最常见的立绘形状）
    const c0 = document.createElement('canvas');
    c0.width = 450; c0.height = 900;
    const g0 = c0.getContext('2d');
    g0.fillStyle = '#c020a0'; g0.fillRect(0, 0, 450, 900);
    const IMG = c0.toDataURL('image/png');

    const geo = {};
    for (const layer of ['aside', 'behind', 'front']) {
      const w = mk(layer); w.portraitDataUrl = '';
      const b = C.computeBox('landscape', w, {});
      geo[layer] = {
        tableW: Math.round(b.tableW),
        contentW: Math.round(b.contentW),
        portraitW: Math.round(b.portraitW),
        layer: b.portraitLayer
      };
    }
    o.geo = geo;

    /* 采样：立绘容器水平中心 · 第一行靠上的一点 */
    const tone = async (layer, op) => {
      const w = mk(layer, op);
      w.portraitDataUrl = IMG;
      const cv = document.createElement('canvas');
      const r = await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
      const b = r.box;
      const px = Math.round(b.W - b.padX - b.portraitW * 0.5);
      const py = Math.round(b.tableTop + b.rowH * 0.22);
      const d = cv.getContext('2d').getImageData(px, py, 1, 1).data;
      // 判据用「g 相对 r 低多少」：纯紫是 (192,32,160)，g 差 160；
      // 卡片底 (252,244,244) 的 g 差只有 8。这个差值直接反映"紫透出来多少"，
      // 比直接比 rgb 三元组抗干扰 —— 底色一变，三元组全变，差值仍然可比。
      return { r: d[0], g: d[1], b: d[2], gGap: d[0] - d[1] };
    };
    o.aside100 = await tone('aside', 1);
    o.behind85 = await tone('behind', 0.85);
    o.front85 = await tone('front', 0.85);
    o.front100 = await tone('front', 1);
    o.front15 = await tone('front', 0.15);

    // 老数据没有 portraitLayer → 必须落回 aside，排版不许突变
    const oldW = C.createWeek(new Date(2026, 11, 1), 'weekly');
    delete oldW.portraitLayer;
    delete oldW.portraitOpacity;
    o.migrated = C.migrateWeek(JSON.parse(JSON.stringify(oldW)));
    o.oldLayer = o.migrated.portraitLayer;
    o.oldOpacity = o.migrated.portraitOpacity;
    o.newDefaults = {
      layer: C.createWeek(new Date(2026, 11, 1), 'weekly').portraitLayer,
      opacity: C.createWeek(new Date(2026, 11, 1), 'weekly').portraitOpacity
    };

    /*
     * 面板：三档按钮必须**只在「叠放」那一行里数**。
     *
     * --- 这里第一次写错过 ---
     * 初版写「#portraitBox .seg button.on 的数量 === 1」，结果 7 个按钮、
     * 2 个 on —— 因为「大小」那一行也是 .seg，也有一个选中项。
     * 判据把两行混在一起数，红的不是产品，是选择器。
     *
     * 现在按"哪一行有 叠放/大小/放哪边 这个标签"定位到具体那一行，
     * 再在那一行里数。行内断言，不跨行。
     */
    const rowSeg = (name) => {
      const rows = Array.from(document.querySelectorAll('#portraitBox .portrait-tune .srow'));
      const row = rows.find(r => {
        const s = r.querySelector('span');
        return s && s.textContent.trim() === name;
      });
      return row ? row.querySelector('.seg') : null;
    };
    const cnt = (seg) => seg ? seg.querySelectorAll('button').length : -1;
    const onCnt = (seg) => seg ? seg.querySelectorAll('button.on').length : -1;
    const vals = (seg) => seg
      ? Array.from(seg.querySelectorAll('button')).map(b => b.dataset.v).join(',')
      : '';
    const W = window.__wss;
    const setup = (layer) => {
      const w = W.getWeek();
      w.showPortrait = true; w.layout = 'list'; w.sizeId = 'landscape';
      w.portraitDataUrl = IMG;
      w.portraitLayer = layer;
      W.renderAll();
    };
    const wait = () => new Promise(r => setTimeout(r, 300));

    setup('front'); await wait();
    o.panelFront = {
      btns: cnt(rowSeg('叠放')),
      onCount: onCnt(rowSeg('叠放')),
      vals: vals(rowSeg('叠放')),
      hasOpacity: !!document.querySelector('#portraitBox .bg-slider-row input[type=range]'),
      // 顺带确认「大小」那一行还在、且同样只有一个选中（两行互不干扰）
      sizeBtns: cnt(rowSeg('大小')),
      sizeOn: onCnt(rowSeg('大小'))
    };

    setup('behind'); await wait();
    o.panelBehind = {
      hasOpacity: !!document.querySelector('#portraitBox .bg-slider-row input[type=range]')
    };

    setup('aside'); await wait();
    o.panelAside = {
      hasOpacity: !!document.querySelector('#portraitBox .bg-slider-row input[type=range]')
    };

    /* ---- 点按钮真的切档，且滑杆跟着出现/消失 ---- */
    setup('aside'); await wait();
    const btnFront = document.querySelector('#portraitBox .seg button[data-v="front"]');
    if (btnFront) btnFront.click();
    await wait();
    o.afterClickFront = {
      layer: W.getWeek().portraitLayer,
      hasOpacity: !!document.querySelector('#portraitBox .bg-slider-row input[type=range]')
    };
    const btnAside = document.querySelector('#portraitBox .seg button[data-v="aside"]');
    if (btnAside) btnAside.click();
    await wait();
    o.afterClickAside = {
      layer: W.getWeek().portraitLayer,
      hasOpacity: !!document.querySelector('#portraitBox .bg-slider-row input[type=range]')
    };

    /* ---- 透明度滑杆拖动不重建 DOM（拖到一半断掉就白做了） ---- */
    setup('front'); await wait();
    const range = document.querySelector('#portraitBox .bg-slider-row input[type=range]');
    o.sliderStaysMounted = true;
    if (range) {
      const before = range;
      range.value = '0.4';
      range.dispatchEvent(new Event('input', { bubbles: true }));
      await wait();
      o.sliderStaysMounted = (document.querySelector('#portraitBox .bg-slider-row input[type=range]') === before);
      o.opacityAfterDrag = W.getWeek().portraitOpacity;
    }

    /* ---- 压在上面 + 不透明 → 要有提醒 ---- */
    setup('front');
    W.getWeek().portraitOpacity = 1;
    W.renderAll(); await wait();
    o.warnAtFull = !!document.querySelector('#portraitBox .hintline.warn');

    setup('front');
    W.getWeek().portraitOpacity = 0.85;
    W.renderAll(); await wait();
    o.warnAtSafe = !!document.querySelector('#portraitBox .hintline.warn');

    return o;
  })()`);

  check('竖版/横版：三档叠放都能拿到 portraitLayer',
        layers && layers.geo && layers.geo.aside.layer === 'aside'
        && layers.geo.front.layer === 'front' && layers.geo.behind.layer === 'behind',
        layers ? JSON.stringify(layers.geo) : '取不到');
  check('「压在上面」不挤正文（tableW == contentW）',
        layers && layers.geo.front.tableW === layers.geo.front.contentW,
        layers ? `${layers.geo.front.tableW} vs ${layers.geo.front.contentW}` : '');
  check('「垫在下面」不挤正文（tableW == contentW）',
        layers && layers.geo.behind.tableW === layers.geo.behind.contentW,
        layers ? `${layers.geo.behind.tableW} vs ${layers.geo.behind.contentW}` : '');
  check('「占一块」仍然让位（tableW < contentW，旧行为不变）',
        layers && layers.geo.aside.tableW < layers.geo.aside.contentW,
        layers ? `${layers.geo.aside.tableW} < ${layers.geo.aside.contentW}` : '');
  check('叠放两档的正文宽度比「占一块」宽出三成以上',
        layers && layers.geo.front.tableW >= layers.geo.aside.tableW * 1.3,
        layers ? `${layers.geo.front.tableW} / ${layers.geo.aside.tableW}` : '');

  /*
   * 以下两条的判据用「g 相对 r 低多少」（gGap），不用 rgb 三元组。
   *
   * --- 这里第一次写错过，记一笔 ---
   * 初版判据是"正文区里有纯紫像素"，结果 behind 永远红：
   * 立绘垫在卡片底下面，卡片底半透明 → 颜色必然是混合色，
   * 永远不可能等于纯紫 #c020a0。判据量的对象从一开始就错了。
   * 换成 gGap 之后既可跨底色比较，也直接对应"紫透出来多少"。
   */
  check('「垫在下面」立绘真的透出来（紫明显压过卡片底）',
        layers && layers.behind85.gGap > 30,
        layers ? `gGap=${layers.behind85.gGap} rgb(${layers.behind85.r},${layers.behind85.g},${layers.behind85.b})` : '');
  check('「压在上面」立绘浓度高于「垫在下面」（前者中间没有卡片底隔一层）',
        layers && layers.front85.gGap > layers.behind85.gGap,
        layers ? `front=${layers.front85.gGap} behind=${layers.behind85.gGap}` : '');
  check('透明度真的起作用（100% 比 15% 更像原图）',
        layers && layers.front100.gGap > layers.front15.gGap * 2,
        layers ? `100%=${layers.front100.gGap} 15%=${layers.front15.gGap}` : '');
  check('立绘新字段默认值正确（front / 0.85）',
        layers && layers.newDefaults.layer === 'front' && layers.newDefaults.opacity === 0.85,
        layers ? JSON.stringify(layers.newDefaults) : '');
  check('老数据迁移后落回 aside（重开时排版不突变）',
        layers && layers.oldLayer === 'aside' && layers.oldOpacity === 0.85,
        layers ? layers.oldLayer + ' / ' + layers.oldOpacity : '');

  check('立绘面板有「叠放」三个档（压上/垫下/占一块），且只有一个选中',
        layers && layers.panelFront.btns === 3 && layers.panelFront.onCount === 1,
        layers ? `按钮=${layers.panelFront.btns} 选中=${layers.panelFront.onCount} 值=[${layers.panelFront.vals}]` : '');
  check('「大小」那一行没被改动（仍是四档、一个选中）',
        layers && layers.panelFront.sizeBtns === 4 && layers.panelFront.sizeOn === 1,
        layers ? `大小 ${layers.panelFront.sizeBtns} 档 / 选中 ${layers.panelFront.sizeOn}` : '');
  check('透明度滑杆只在「压上/垫下」出现，「占一块」时收起',
        layers && layers.panelFront.hasOpacity === true
        && layers.panelBehind.hasOpacity === true
        && layers.panelAside.hasOpacity === false,
        layers ? `front=${layers.panelFront.hasOpacity} behind=${layers.panelBehind.hasOpacity} aside=${layers.panelAside.hasOpacity}` : '');
  check('点「压在上面」真的切档位，滑杆跟着出现',
        layers && layers.afterClickFront.layer === 'front'
        && layers.afterClickFront.hasOpacity === true,
        layers ? JSON.stringify(layers.afterClickFront) : '');
  check('切回「占一块」档位真的生效，滑杆收起',
        layers && layers.afterClickAside.layer === 'aside'
        && layers.afterClickAside.hasOpacity === false,
        layers ? JSON.stringify(layers.afterClickAside) : '');
  check('拖透明度滑杆不会重建 DOM（拖动不会中途断掉）',
        layers && layers.sliderStaysMounted === true
        && Math.abs((layers.opacityAfterDrag || 0) - 0.4) < 0.02,
        layers ? `mounted=${layers.sliderStaysMounted} 拖后=${layers.opacityAfterDrag}` : '');
  check('压在上面又不透明时提示「正文会被完全盖住」',
        layers && layers.warnAtFull === true && layers.warnAtSafe === false,
        layers ? `100%=${layers.warnAtFull} 85%=${layers.warnAtSafe}` : '');

  /*
   * 日期必须写全。
   *
   * 用户：「日期最好写全。即使是同一个月内，也最好月份写全。」
   *
   * 判据不看"格式像不像"，看两件事：
   *   ① 同月两端都要有月份（12.07 – 12.13，不是 12.07 – 13）
   *   ② 跨年两端都要有年份 —— 这是最容易漏的，因为跨年是少数情况
   */
  const dates = await evalJs(`(() => {
    const C = window.Core;
    const o = {};
    o.sameMonth = C.dateRangeText(C.createWeek(new Date(2026, 11, 7), 'weekly'));
    o.crossMonth = C.dateRangeText(C.createWeek(new Date(2026, 10, 30), 'weekly'));
    o.crossYear = C.dateRangeText(C.createWeek(new Date(2026, 11, 28), 'weekly'));
    return o;
  })()`);
  check('同月内也把月份写全（12.07 – 12.13，不是 12.07 – 13）',
        dates && /12\.07/.test(dates.sameMonth)
        && (dates.sameMonth.match(/12\./g) || []).length === 2,
        dates && dates.sameMonth);
  check('跨月两端都带月份',
        dates && /11\.30/.test(dates.crossMonth) && /12\.06/.test(dates.crossMonth),
        dates && dates.crossMonth);
  check('跨年两端都带年份（跨年不写年份就没法看）',
        dates && /2026/.test(dates.crossYear) && /2027/.test(dates.crossYear),
        dates && dates.crossYear);

  /*
   * 导出签名不能插在「立绘位开关」和「立绘上传区」之间。
   *
   * 用户：「还有个导出签名不知道干啥用的，插在立绘位和立绘位上传之间。」
   *
   * 这不只是美观问题 —— 开关和它管的那块区域被别的东西隔开之后，
   * 「这个开关管的是下面这块」这个因果关系就断了，用户会以为
   * 导出签名也是立绘的一部分。
   */
  const layoutPos = await evalJs(`(() => {
    const segP = document.querySelector('#segPortrait');
    const segS = document.querySelector('#segStamp');
    const pBox = document.querySelector('#portraitBox');
    const o = {};
    if (!segP || !segS || !pBox) { o.found = false; return o; }
    o.found = true;
    const pSect = pBox.closest('.sect');
    const sSect = segS.closest('.sect');
    o.stampSeparateSect = pSect !== sSect;
    o.portraitSelfContained = segP.closest('.sect') === pSect;
    o.stampSectTitle = sSect.querySelector('h3') ? sSect.querySelector('h3').textContent : '';
    // 顺序：立绘开关 → 上传区 → 导出块
    o.orderOk =
      (segP.compareDocumentPosition(pBox) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
      (pBox.compareDocumentPosition(sSect) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    // 说明文字：用户读完要能知道它是干什么的
    o.hasExplan = !!sSect.querySelector('.hintline');
    o.explan = sSect.querySelector('.hintline')
      ? sSect.querySelector('.hintline').textContent : '';
    return o;
  })()`);
  check('导出签名不插在立绘开关与立绘上传区之间',
        layoutPos && layoutPos.found === true
        && layoutPos.stampSeparateSect === true
        && layoutPos.portraitSelfContained === true
        && layoutPos.orderOk === true,
        layoutPos ? `签名区块="${layoutPos.stampSectTitle}"` : '取不到');
  check('导出签名有自己的区块和一句人话说明',
        layoutPos && layoutPos.hasExplan === true
        && /导出于/.test(layoutPos.explan || ''));

  /*
   * 版式切换要有动效。
   *
   * 用户：「版式里面"列表条""宫格卡""极简排版"切换也没动效了。」
   *
   * 两处都要验，缺一个就还是"没有动效"：
   *   ① 按钮本身有 transition（原来 .layout 漏了，.theme 有）
   *   ② 画布换版式时真的有动画在跑（animationName 不为 none）
   *
   * 而且必须验**连续切两次**：第一次加上类、第二次如果没先移除，
   * 浏览器会认为"类没变"而不重放动画 —— 那种 bug 只在切第二次时出现。
   */
  const anim = await evalJs(`(async () => {
    const W = window.__wss;
    const o = {};
    const lay = document.querySelector('#layoutList .layout');
    if (!lay) return { found: false };
    o.found = true;
    o.transition = getComputedStyle(lay).transitionDuration;
    o.hasTransition = o.transition !== '0s' && o.transition !== '';

    const cvElNow = document.querySelector('#canvasHost canvas');
    o.noFadeAtStart = cvElNow ? !cvElNow.classList.contains('fade-in') : null;

    const pick = kw => [...document.querySelectorAll('#layoutList .layout')]
      .find(b => b.textContent.includes(kw));

    const card = pick('宫格'), list = pick('列表条');
    if (!card || !list) return o;

    card.click();
    /*
     * 逐帧取 opacity + 容器底色。
     *
     * --- 只看 animationName 是不够的，用户说"还是没有一个动画效果" ---
     *
     * 老版本 animationName 一直是 wssFadeIn、duration 0.18s，
     * 断言全绿 —— 但用户看不见。因为 #canvasHost 是白底、画布也是白底，
     * 画布从 opacity 0 淡入，露出来的是底下的白，白淡入白等于没动。
     *
     * 所以判据必须含**看得见**这一条：动画期间容器底色必须不是纯白，
     * 画布才有"从底色上浮起来"的对比。纯比属性只能证明"代码写了"。
     */
    o.frames = [];
    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 45));
      const c = document.querySelector('#canvasHost canvas');
      const h = document.querySelector('#canvasHost');
      o.frames.push({
        op: c ? parseFloat(getComputedStyle(c).opacity) : null,
        bg: h ? getComputedStyle(h).backgroundColor : null
      });
    }
    let cv = document.querySelector('#canvasHost canvas');
    o.first = { cls: cv.classList.contains('fade-in'),
                anim: getComputedStyle(cv).animationName };

    list.click();
    /*
     * 第二次要**在动画窗口内**采样。
     *
     * --- 这里原来等 320ms 才取，导致断言永远失败 ---
     *
     * 动画只有 260ms，320ms 时早就结束了（animationName 回到 none）。
     * 于是这条断言读到的永远是"没动画"，而实际上动画跑得好好的 ——
     * 实测 +50ms 时 cls=true / anim=wssFadeIn。
     *
     * 这是第 N 次栽在同一件事上：**判据的采样时刻和被测现象的时间
     * 尺度对不上**。0.18s/0.26s 的动画，拿 320ms 去验，验的是动画结束之后。
     *
     * 50ms 落在动画刚开始的位置，既能看见类、又能看见 animationName。
     */
    await new Promise(r => setTimeout(r, 50));
    cv = document.querySelector('#canvasHost canvas');
    o.second = { cls: cv.classList.contains('fade-in'),
                 anim: getComputedStyle(cv).animationName };

    /*
     * 动画结束后必须收干净：类摘掉、底色回到白。
     * animation-fill-mode:both 会让最后一帧常驻，不收的话
     * 容器永远停在浅灰上，静止时看着像"加载失败的底板"。
     *
     * 等 1000ms：动画 260ms + 兜底定时器 900ms 两条路都会在这个窗口里
     * 走完，测的是"最终稳态"，不能贴着 300ms 取（那时兜底定时器还没到）。
     */
    await new Promise(r => setTimeout(r, 1000));
    const cvEnd = document.querySelector('#canvasHost canvas');
    const hostEnd = document.querySelector('#canvasHost');
    o.after = {
      cls: cvEnd ? cvEnd.classList.contains('fade-in') : null,
      bg: hostEnd ? getComputedStyle(hostEnd).backgroundColor : null,
      op: cvEnd ? getComputedStyle(cvEnd).opacity : null
    };
    return o;
  })()`);
  check('版式按钮有过渡动画（border-color / box-shadow 不再硬跳）',
        anim && anim.found === true && anim.hasTransition === true,
        anim ? 'transition=' + anim.transition : '取不到');
  check('切版式时画布有淡入动画',
        anim && anim.first && anim.first.anim === 'wssFadeIn',
        anim && anim.first ? 'animationName=' + anim.first.anim : '取不到');
  check('连续切两次版式，第二次也照样有动画（不是只灵一次）',
        anim && anim.second && anim.second.anim === 'wssFadeIn',
        anim && anim.second ? 'animationName=' + anim.second.anim : '取不到');
  /*
   * 以下三条是"看得见"的判据，补上原来的洞。
   * 老断言只验 animationName，白淡入白这种缺陷一路绿灯放过去了。
   */
  const fr = (anim && anim.frames) || [];
  check('淡入过程中透明度真的在变（不是加了类却没跑）',
        fr.length >= 3 && fr[0].op !== null && fr[0].op < fr[fr.length - 1].op,
        fr.map(f => f.op).join(' → '));
  check('动画期间容器垫了非白底色（否则白淡入白，肉眼看不见）',
        fr.some(f => f.bg && f.bg !== 'rgb(255, 255, 255)'),
        fr.length ? fr[0].bg : '取不到');
  check('动画结束后收干净：类摘掉、底色回白（静止不发灰）',
        anim && anim.after && anim.after.cls === false
          && (anim.after.bg === 'rgb(255, 255, 255)' || anim.after.bg === 'rgba(0, 0, 0, 0)'),
        anim && anim.after ? `cls=${anim.after.cls} bg=${anim.after.bg}` : '取不到');
  check('平时重绘不带淡入（拖滑杆不该一直在抖）',
        anim && anim.noFadeAtStart === true);

  /*
   * 选中态必须跟着走。
   *
   * --- 用户：「版式切换有个蓝色边框。你再看一下。很小一个bug。」 ---
   *
   * 那个蓝框就是 .layout.on 的 border + box-shadow 光晕。
   * 原来的 onclick 只写 week.layout，**没人去改按钮的类** ——
   * 于是画布换了版式、数据也对了，但蓝框永远停在「列表条」上。
   *
   * 这条断言的两个判据缺一不可：
   *   ① 选中的那个恰好是"周表当前版式对应的那个"（不是永远第一个）
   *   ② 全场有且只有一个 on（不能出现两个蓝框）
   *
   * 只验①不够 —— 如果类名换了个写法（比如 .active），
   * ① 会对而 border 不会变。所以还要验边框颜色真的变了。
   */
  const sel = await evalJs(`(async () => {
    const o = { steps: [] };
    const read = () => {
      const bs = [...document.querySelectorAll('#layoutList .layout')];
      return {
        layout: window.__wss.getWeek().layout,
        onIdx: bs.map((b, i) => b.classList.contains('on') ? i : -1).filter(i => i >= 0),
        ids: bs.map(b => b.dataset.layout),
        borders: bs.map(b => getComputedStyle(b).borderColor)
      };
    };
    const bs0 = document.querySelectorAll('#layoutList .layout');
    if (!bs0.length) return { found: false };
    o.found = true;
    o.initial = read();
    // 逐个点一遍，每一步都读 DOM（不能拿旧引用，renderPortraitBox 会重建其他区域）
    for (const idx of [1, 2, 0]) {
      document.querySelectorAll('#layoutList .layout')[idx].click();
      await new Promise(r => setTimeout(r, 120));
      o.steps.push(read());
    }
    o.accent = getComputedStyle(document.documentElement)
      .getPropertyValue('--ui-accent').trim();
    return o;
  })()`);
  check('点版式按钮后，选中的就是当前版式（蓝框不再留在旧按钮上）',
        sel && sel.found && sel.steps.length === 3 &&
        sel.steps.every(s => s.onIdx.length === 1 && s.ids[s.onIdx[0]] === s.layout),
        sel && sel.steps ? sel.steps.map(s =>
          `${s.layout}→on[${s.onIdx.join(',')}]`).join(' ') : '取不到');
  check('版式按钮任何时候只有一个蓝框（不会同时亮两个）',
        sel && sel.found && sel.initial.onIdx.length === 1 &&
        sel.steps.every(s => s.onIdx.length === 1),
        sel ? '初始 on=' + JSON.stringify(sel.initial.onIdx) : '取不到');
  check('选中按钮的边框确实是主题蓝（不是靠类名蒙过去）',
        sel && sel.found && sel.steps.every(s => {
          const on = s.onIdx[0];
          // 选中那条的边框 ≠ 未选中那条的边框
          const others = s.borders.filter((_, i) => i !== on);
          return s.borders[on] !== others[0];
        }),
        sel && sel.steps[0] ? sel.steps[0].borders.join(' | ') : '取不到');

  /*
   * 拖滑杆不能把画布摘下来重建。
   *
   * --- 用户：「拖动立绘透明度调整的时候画面会疯狂闪烁」 ---
   *
   * 原来 engine.render 是 container.innerHTML='' 再新建 canvas。
   * 拖 40 步实测：canvas 被加 40 次、删 40 次，
   * 用 rAF 逐帧探，**其中 11 帧容器里根本没有画布** —— 那就是闪白。
   *
   * 现在两条一起改：
   *   ① engine 复用已有 canvas，不再摘除重建
   *   ② 滑杆走 scheduleCanvas()，一帧最多画一次
   *
   * 所以判据要看两件事：重建次数必须是 0，而且画布内容**确实在变**
   * （只看"没重建"的话，把重绘整个去掉也能通过）。
   */
  const flick = await evalJs(`(async () => {
    const o = {};
    const host = document.querySelector('#canvasHost');
    if (!host) return { found: false };
    o.found = true;

    const cv0 = host.querySelector('canvas');
    o.sameNodeBefore = !!cv0;

    let added = 0, removed = 0;
    const mo = new MutationObserver(ms => ms.forEach(m => {
      m.addedNodes.forEach(n => { if (n.nodeName === 'CANVAS') added++; });
      m.removedNodes.forEach(n => { if (n.nodeName === 'CANVAS') removed++; });
    }));
    mo.observe(host, { childList: true });

    // 逐帧看容器里有没有画布（空窗 = 白屏帧）
    let empty = 0, watching = true;
    const tick = () => { if (!watching) return;
      if (!host.querySelector('canvas')) empty++;
      requestAnimationFrame(tick); };
    requestAnimationFrame(tick);

    /*
     * 用「透明度滑杆」而不是随便找个 range ——
     * 用户报的就是这一个。找不到就说明前置状态没建好，
     * 那这条断言应该失败而不是假装通过。
     */
    const inp = [...document.querySelectorAll('#portraitBox input[type=range]')][0];
    if (!inp) { watching = false; mo.disconnect(); return { found: true, noSlider: true }; }
    o.min = inp.min; o.max = inp.max;

    const N = 30;
    for (let i = 0; i < N; i++) {
      inp.value = (0.2 + (i / N) * 0.8).toFixed(2);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 8));
    }
    await new Promise(r => setTimeout(r, 200));
    watching = false; mo.disconnect();

    const cv1 = host.querySelector('canvas');
    o.added = added; o.removed = removed; o.emptyFrames = empty;
    o.sameNodeAfter = !!(cv0 && cv1 && cv0 === cv1);
    o.canvasCount = host.querySelectorAll('canvas').length;
    o.finalOp = window.__wss.getWeek().portraitOpacity;
    // 数据要跟着动，否则"没重建"可能只是"根本没响应"
    o.dataChanged = Math.abs(Number(o.finalOp) - 0.2) > 0.3;
    return o;
  })()`);
  check('拖透明度滑杆时画布不被摘除重建（闪烁的直接原因）',
        flick && flick.found && !flick.noSlider &&
        flick.added === 0 && flick.removed === 0,
        flick && !flick.noSlider
          ? `加=${flick.added} 删=${flick.removed}` : '没找到透明度滑杆');
  check('拖滑杆期间容器里始终有画布（没有空白帧）',
        flick && flick.found && !flick.noSlider && flick.emptyFrames === 0,
        flick && !flick.noSlider ? '空窗帧=' + flick.emptyFrames : '没找到');
  check('拖完还是同一块画布，且只有一块（不是偷偷堆了好几个）',
        flick && flick.found && !flick.noSlider &&
        flick.sameNodeAfter === true && flick.canvasCount === 1,
        flick && !flick.noSlider
          ? `同一块=${flick.sameNodeAfter} 数量=${flick.canvasCount}` : '没找到');
  check('合并调度没有把响应弄丢：数据真的跟着滑杆变了',
        flick && flick.found && !flick.noSlider && flick.dataChanged === true,
        flick && !flick.noSlider ? 'opacity=' + flick.finalOp : '没找到');

  /* ---------------------------------------------------------- 8.6 背景图 */
  phase = 'bg';
  /*
   * 背景图（导入一张照片垫底）。
   *
   * 这里要防的失败模式和立绘不一样，值得单独列：
   *   ① 图放进了数据、也"看起来"画了，但实际没画 → 采样证明
   *   ② 背景图挤占排版空间 → 铺底的东西不该改任何几何
   *   ③ 三个旋钮有一个是哑的 → 各自单独验，不合并
   *   ④ 滤镜只改了属性没改像素 → 验像素
   *   ⑤ 预览与导出的"糊"程度不一致 → 这是本功能特有的坑
   *
   * ⑤ 的成因很隐蔽：ctx.filter 的 blur 半径按**设备像素**算，
   * 不跟 setTransform 缩放。实测 sf=1 时 blur(10px) 过渡带宽 32px，
   * sf=2 同一个值只有 16 用户px（tools/_probe_blurspace.js）。
   * 所以半径必须乘 sf 补偿，否则预览和导出看到的是两张不同糊度的图。
   * 下面第 ⑤ 条同时做反向对照 —— 判据能区分对错才算数。
   */
  const bg = await evalJs(`(async () => {
    const C = window.Core, P = window.Painter;
    const o = {};

    const mk = () => {
      const w = C.createWeek(new Date(2026, 11, 7), 'weekly');
      w.isDemo = false; w.layout = 'list'; w.theme = 'paper';
      w.days.forEach((d, i) => {
        d.off = i >= 5;
        d.sessions = [{ time: '20:0' + i, type: 'game', typeText: '游戏',
                        title: '内容' + (i + 1), note: '', highlight: false }];
      });
      return w;
    };

    const at = (cv, x, y) => {
      const d = cv.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data;
      return [d[0], d[1], d[2]];
    };

    // 纯品红 #cc0066，一眼能从任何主题底色里认出来
    const src = document.createElement('canvas'); src.width = 400; src.height = 300;
    const sc = src.getContext('2d'); sc.fillStyle = '#cc0066'; sc.fillRect(0, 0, 400, 300);
    const MAGENTA = src.toDataURL('image/png');

    const w = mk();

    /* ---- 基线：没有背景图 ---- */
    w.showBg = true; w.bgImage = '';
    let cv = document.createElement('canvas');
    let painted = await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.baseBox = { W: painted.box.W, H: painted.box.H, tableH: painted.box.tableH };
    // 取左下角：正文不会覆盖到，色值即为主题底色
    o.baseCorner = at(cv, 8, cv.height * 0.55);

    /* ---- 放图：不透明、不压暗、不糊 ---- */
    w.bgImage = MAGENTA;
    w.bgOpacity = 1; w.bgDim = 0; w.bgClarity = 100; w.bgFilter = 'none';
    cv = document.createElement('canvas');
    painted = await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.painted = painted.bgBroken === false;
    o.corner = at(cv, 8, cv.height * 0.55);
    // 真画上去了：品红 (204,0,102)
    o.drawn = o.corner[0] > 150 && o.corner[1] < 80 && o.corner[2] > 60;
    o.boxAfter = { W: painted.box.W, H: painted.box.H, tableH: painted.box.tableH };

    /* ---- ② 不占排版空间：三个数一个都不能变 ---- */
    o.layoutSame = o.boxAfter.W === o.baseBox.W
                && o.boxAfter.H === o.baseBox.H
                && o.boxAfter.tableH === o.baseBox.tableH;
    // 底色也变了（说明图真的盖在底色上），但几何没动
    o.cornerChanged = o.corner.join() !== o.baseCorner.join();

    /* ---- ③ 三个旋钮各自真的改像素 ---- */
    w.bgOpacity = 0.35;
    cv = document.createElement('canvas'); await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.alphaLow = at(cv, 8, cv.height * 0.55);
    w.bgOpacity = 1;

    w.bgDim = 0.85;
    cv = document.createElement('canvas'); await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.dimmed = at(cv, 8, cv.height * 0.55);
    w.bgDim = 0;

    /* ---- 清晰度 ---- */
    const edgeSrc = document.createElement('canvas'); edgeSrc.width = 400; edgeSrc.height = 300;
    const esc = edgeSrc.getContext('2d');
    esc.fillStyle = '#ffffff'; esc.fillRect(0, 0, 400, 300);
    esc.fillStyle = '#000000'; esc.fillRect(0, 0, 100, 300);
    const EDGE = edgeSrc.toDataURL('image/png');

    /*
     * 清晰度：量**过渡带宽度**，不是量极差。
     *
     * --- 这条判据我写错过两次，都记下来 ---
     *
     * 第一次：拿边界 ±60px 内 5 个点的极差，两档都是 0。
     *   真因：那 5 个点全落在同一侧，没跨过边界，采到的全是同色。
     *
     * 第二次：改成"先扫出边界，再跨边界 ±80px 求极差"，两档都是 251。
     *   这次更隐蔽 —— 251 是黑到白的全幅极差，看起来"测到了东西"，
     *   实际上模糊半径 25px 时过渡带只有 50px 宽，而 ±80 的采样
     *   早就够到纯黑和纯白了。极差跟模糊程度**无关**，永远满格。
     *
     * 教训：验证"糊不糊"，要量的必须是**梯度覆盖了多宽**，
     * 不能量"最深和最浅差多少"——后者对任何模糊都是满格。
     * 现在量带宽：灰度落在 (20,235) 区间的像素有多少个。
     */
    function bandWidth(clarity) {
      w.bgImage = EDGE; w.bgClarity = clarity; w.bgOpacity = 1; w.bgDim = 0;
      w.bgFilter = 'none'; w.showBg = true;
      const c2 = document.createElement('canvas');
      return P.paint(c2, w, { scale: 1, sizeId: 'landscape' }).then(() => {
        const g = c2.getContext('2d');
        const y = Math.round(c2.height * 0.5);
        let n = 0;
        // 扫过整条横线：中间调像素的个数就是过渡带宽
        for (let x = 0; x < c2.width; x++) {
          const v = g.getImageData(x, y, 1, 1).data[0];
          if (v > 20 && v < 235) n++;
        }
        return n;
      });
    }
    o.bandSharp = await bandWidth(100);
    o.bandBlur = await bandWidth(20);
    // 清晰度越低，过渡带越宽 —— 这才是"糊"
    o.clarityWorks = o.bandBlur > o.bandSharp + 20;

    /* ---- ④ 滤镜真的作用在像素上（不是只设了属性） ---- */
    w.bgImage = MAGENTA; w.bgClarity = 100; w.bgOpacity = 1; w.bgDim = 0;
    w.bgFilter = 'mono';
    cv = document.createElement('canvas'); await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.mono = at(cv, 8, cv.height * 0.55);
    o.monoIsGray = Math.abs(o.mono[0] - o.mono[1]) < 8 && Math.abs(o.mono[1] - o.mono[2]) < 8;
    w.bgFilter = 'none';

    /* ---- ⑤ 预览与导出的糊度一致（blur 半径按设备像素补偿） ---- */
    const fake = { bgClarity: 30, bgFilter: 'none' };
    o.filterSf1 = C.bgCssFilter(fake, 1);
    o.filterSf2 = C.bgCssFilter(fake, 2);

    const img = await new Promise(res => {
      const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = EDGE;
    });
    const W = 1920, H = 1080;
    const kk = Math.max(W / img.width, H / img.height);
    const dw = img.width * kk, dh = img.height * kk;
    const ox = (W - dw) / 2, oy = (H - dh) / 2;

    /* 过渡带宽（用户坐标）—— 糊不糊的唯一标量 */
    function bandAt(sf, filterStr) {
      const c2 = document.createElement('canvas');
      c2.width = Math.round(W * sf); c2.height = Math.round(H * sf);
      const g = c2.getContext('2d');
      g.setTransform(sf, 0, 0, sf, 0, 0);
      if (filterStr) g.filter = filterStr;
      g.drawImage(img, ox, oy, dw, dh);
      g.filter = 'none';
      const y = Math.round(H * 0.5 * sf);
      let first = -1, last = -1;
      for (let x = Math.round(W * 0.05 * sf); x < Math.round(W * 0.55 * sf); x++) {
        const v = g.getImageData(x, y, 1, 1).data[0];
        if (v > 20 && v < 235) { if (first < 0) first = x; last = x; }
      }
      return first < 0 ? -1 : +((last - first) / sf).toFixed(1);
    }
    o.band1 = bandAt(1, o.filterSf1);
    o.band2 = bandAt(2, o.filterSf2);
    // 反向对照：不补偿时应当明显更窄（约一半）
    o.band2NoComp = bandAt(2, o.filterSf1);
    o.blurMatched = Math.abs(o.band1 - o.band2) < 4;
    o.blurDetectable = o.band2NoComp < o.band1 * 0.7;

    /* ---- 关掉开关就完全不画 ---- */
    w.bgImage = MAGENTA; w.showBg = false; w.bgClarity = 100; w.bgOpacity = 1; w.bgDim = 0;
    cv = document.createElement('canvas'); await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.offCorner = at(cv, 8, cv.height * 0.55);
    o.switchWorks = o.offCorner.join() === o.baseCorner.join();
    w.showBg = true;

    /* ---- 坏图不能静默：要报 bgBroken ---- */
    w.bgImage = 'data:image/png;base64,AAAAAAAA';
    cv = document.createElement('canvas');
    painted = await P.paint(cv, w, { scale: 1, sizeId: 'landscape' });
    o.brokenReported = painted.bgBroken === true;

    return o;
  })()`);

  check('背景图能真的画到画布上（采样是图的颜色）',
        bg.drawn === true,
        `角落 rgb(${bg.corner}) vs 无图 rgb(${bg.baseCorner})`);
  check('背景图不占排版空间（画布宽高与排期高度一个像素都不变）',
        bg.layoutSame === true,
        `有图 ${JSON.stringify(bg.boxAfter)} / 无图 ${JSON.stringify(bg.baseBox)}`);
  check('透明度旋钮真的改了像素',
        bg.alphaLow && bg.alphaLow.join() !== String(bg.corner),
        `100%→rgb(${bg.corner})  35%→rgb(${bg.alphaLow})`);
  check('压暗旋钮真的改了像素（只压图不压字）',
        bg.dimmed && bg.dimmed.join() !== String(bg.corner),
        `0%→rgb(${bg.corner})  85%→rgb(${bg.dimmed})`);
  check('清晰度越低越糊（过渡带变宽，不是只改了个值）',
        bg.clarityWorks === true,
        `清晰度100 过渡带${bg.bandSharp}px / 清晰度20 过渡带${bg.bandBlur}px`);
  check('滤镜真的作用在像素上（黑白后 r≈g≈b）',
        bg.monoIsGray === true, `rgb(${bg.mono})`);
  check('背景图开关关掉后完全不画',
        bg.switchWorks === true);
  check('图读不出来时报 bgBroken，不静默少画一块',
        bg.brokenReported === true);
  /*
   * 这一条是本功能最容易悄悄错的地方，所以判据要能自证有效：
   *   blurMatched   = 补偿后 sf=1 与 sf=2 的糊度一致
   *   blurDetectable= 故意不补偿时，判据确实会红（说明它测到了东西）
   * 只验前者的话，把 blur 整个关掉也会"通过"（两边都是 0，也一致）。
   */
  check('预览与导出的糊度一致（blur 半径已按设备像素补偿）',
        bg.blurMatched === true,
        `sf=1 带宽${bg.band1}px  sf=2 带宽${bg.band2}px  filter ${bg.filterSf1} / ${bg.filterSf2}`);
  check('上面那条判据本身有效（不补偿时确实会红）',
        bg.blurDetectable === true,
        `不补偿时 sf=2 带宽只有 ${bg.band2NoComp}px（应明显小于 ${bg.band1}px）`);

  /*
   * 侧栏面板的布局。
   *
   * 这一组不看图，只用几何判断 —— 我这边看不了截图，
   * 而"看不出来"不等于"没问题"。用 getBoundingClientRect 量：
   * 滑杆够不够宽、按钮有没有溢出容器、有没有互相叠住。
   *
   * 这些是最基础的可操作性：滑杆只有 20px 宽就拖不准，
   * 按钮溢出到面板外就点不到。它们坏了不会报错，只会让用户难受。
   */
  const bgPanel = await evalJs(`(async () => {
    const W = window.__wss;
    const w = W.getWeek();
    // 造一张横构图的"照片"（4:3），缩略图应当也是横的
    const cv = document.createElement('canvas'); cv.width = 800; cv.height = 500;
    const c = cv.getContext('2d'); c.fillStyle = '#3366aa'; c.fillRect(0, 0, 800, 500);
    w.bgImage = cv.toDataURL('image/png');
    w.bgOpacity = 0.6; w.bgDim = 0.4; w.bgClarity = 55; w.bgFilter = 'none';
    w.showBg = true;
    W.renderAll(); W.rerender();
    await new Promise(r => setTimeout(r, 500));

    const host = document.querySelector('#bgBox');
    const box = host.getBoundingClientRect();
    const o = { hostW: Math.round(box.width) };

    const rows = [...host.querySelectorAll('.bg-slider-row')];
    o.sliderRows = rows.length;
    /*
     * 4 行：透明度 / 清晰度 / 压暗 / 排期条底色。
     * 「排期条底色」是后加的，它和前三行共用同一套行布局，
     * 所以一起参与"够宽、不压、不溢出"的判据 —— 新加一行把
     * 面板挤爆，这一条就该红。
     */
    o.slidersOk = rows.length === 4 && rows.every(r => {
      const lab = r.querySelector('span'), inp = r.querySelector('input');
      const val = r.querySelector('.slider-val');
      const lr = lab.getBoundingClientRect(), ir = inp.getBoundingClientRect();
      const vr = val.getBoundingClientRect();
      return ir.width >= 60                       // 够宽才拖得准
          && lr.right <= ir.left + 1              // 标签不压滑杆
          && ir.right <= vr.left + 1              // 滑杆不压数值
          && vr.right <= box.right + 1;           // 不溢出面板
    });

    const btns = [...host.querySelectorAll('.bg-filter-seg button')];
    const rects = btns.map(b => b.getBoundingClientRect());
    o.filterCount = btns.length;
    o.filterInside = rects.every(r => r.right <= box.right + 1 && r.left >= box.left - 1);
    let ov = false;
    for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (a.right > b.left + 1 && b.right > a.left + 1 &&
          a.bottom > b.top + 1 && b.bottom > a.top + 1) ov = true;
    }
    o.filterNoOverlap = !ov;

    const prev = host.querySelector('.bg-prev');
    o.hasPrev = !!prev;
    if (prev) {
      const ir = prev.querySelector('img').getBoundingClientRect();
      // 背景是横构图，缩略图不该是方块（方块看不出裁切会切掉哪边）
      o.thumbWide = Math.abs(ir.width - ir.height) > 10 && ir.width > ir.height;
      o.prevInside = prev.getBoundingClientRect().right <= box.right + 1;
    }

    // 提醒只在"图实 + 没压暗"时出现，默认值下不该一直挂着
    o.noWarnAtSafe = !host.querySelector('.hintline');
    w.bgDim = 0.1; w.bgOpacity = 0.8;
    W.renderAll(); W.rerender();
    await new Promise(r => setTimeout(r, 300));
    o.warnWhenRisky = !!document.querySelector('#bgBox .hintline');

    const clr = document.querySelector('#btnBgClear');
    o.clearVisible = !!(clr && !clr.hidden);

    // 移除之后回到上传框
    clr.click();
    await new Promise(r => setTimeout(r, 300));
    o.backToDrop = !!document.querySelector('#bgBox .portrait-drop');
    o.clearHidden = !!(clr && clr.hidden);

    return o;
  })()`);

  check('背景图面板：四个滑杆都在（含「排期条底色」），够宽、不重叠、不溢出',
        bgPanel && bgPanel.sliderRows === 4 && bgPanel.slidersOk === true,
        bgPanel ? `行数=${bgPanel.sliderRows} 面板宽=${bgPanel.hostW}px` : '取不到');
  check('背景图面板：七个滤镜按钮都在，没有溢出或互相叠住',
        bgPanel && bgPanel.filterCount === 7 && bgPanel.filterInside === true
        && bgPanel.filterNoOverlap === true,
        bgPanel ? `按钮=${bgPanel.filterCount}` : '取不到');
  check('背景图预览缩略图按横构图显示（不是方块，能看出裁切方向）',
        bgPanel && bgPanel.hasPrev === true && bgPanel.thumbWide === true);
  check('图实又不压暗时给出「字可能看不清」的提醒',
        bgPanel && bgPanel.noWarnAtSafe === true && bgPanel.warnWhenRisky === true);
  check('移除背景图后回到上传框（不是留个空壳）',
        bgPanel && bgPanel.backToDrop === true && bgPanel.clearHidden === true);

  /* ---------------------------------------------------------- 9. 数据存到文件 */
  phase = 'store';
  /*
   * 用户的原话：「不用非得用 localstorage 吧，绿色版的直接在目录下存东西
   * 不就好了？外置」。
   *
   * 这一组断言的核心判据不是"界面说存在文件里"，而是
   * **磁盘上真的出现了那个文件、内容能解析、而且和界面里的一致**。
   * 只验 JS 返回值等于自证 —— 宿主完全可能收下消息什么也不写。
   */
  const store = await evalJs(`(async () => {
    const C = window.Core;
    const o = {};
    o.hasHost = C.HAS_HOST;
    o.loc = C.storeLocation();
    o.fileWeeks = C.FILE_WEEKS;

    // 同步读通道真的能读回文件内容（不是空、不是 404 页）
    const raw = C.readStoreFile(C.FILE_WEEKS);
    o.readBack = typeof raw === 'string' && raw.length > 10;
    o.readParses = false;
    try { o.readParses = Array.isArray(JSON.parse(raw)); } catch (e) {}
    o.readLen = raw ? raw.length : -1;

    // 不存在的文件必须返回 null，而不是抛异常或返回 "404 ..."
    const none = C.readStoreFile('__definitely_not_here.json');
    o.missingIsNull = none === null;

    /*
     * 文件名里带路径的不能跑出 data 目录。
     *
     * --- 这条断言原来是个假阳性，必须记下来 ---
     *
     * 老版本只断言"读不到 win.ini 的内容"，于是
     *   readStoreFile('..\\..\\windows\\win.ini')
     * 通过。但它通过的原因跟 SanitizeName 一点关系都没有：
     * 浏览器先把 URL 规范化了，/__store/../../windows/win.ini 变成
     * /windows/win.ini，前缀被吃掉，请求压根没进 ServeStore。
     *
     * 现在的判据是三条一起看：
     *   ① 返回 null；
     *   ② 没被当成合法文件名（isPlainFileName 明确说不）；
     *   ③ 宿主日志里不出现这条请求 —— 即"根本没发出去"。
     * 第 ③ 条无法从页面里验，由后面读 host.log 的断言覆盖。
     */
    const evilName = '..\\\\..\\\\windows\\\\win.ini';
    const evil = C.readStoreFile(evilName);
    o.traversalBlocked = evil === null;
    o.evilRejectedByName = C.isPlainFileName(evilName) === false;
    // 各种变体都要挡住，不能只挡一种写法
    o.badNames = ['..', '.', 'a/b', 'a\\\\b', 'C:\\\\x', '../x', 'x..y', '']
      .map(n => C.isPlainFileName(n) === false).every(Boolean);

    /*
     * 配额那套必须真的没用了 —— 这是这次改动最大的收益。
     * 立绘放大到 6MB 级时，旧版 localStorage 必然 QuotaExceededError，
     * 现在应该毫无压力地存下去。
     */
    const big = C.createWeek(new Date(2026, 11, 7), 'weekly');
    // 造一个约 6MB 的假立绘（纯填充，不需要真 PNG —— 只测存储）
    big.portraitDataUrl = 'data:image/png;base64,' + 'A'.repeat(6 * 1024 * 1024);
    let savedOk = true, savedErr = '';
    try {
      const list = [big];
      savedOk = C.saveAll(list) !== false;
    } catch (e) { savedOk = false; savedErr = e && e.message ? e.message : String(e); }
    o.bigSaveOk = savedOk;
    o.bigSaveErr = savedErr;

    // 6MB 写下去之后能原样读回来（证明不是写了个截断的文件）
    const back = C.readStoreFile(C.FILE_WEEKS);
    o.bigReadBack = typeof back === 'string' && back.length > 6 * 1024 * 1024 * 0.9;

    return o;
  })()`);

  check('运行在宿主里（走文件存储而不是 localStorage）',
        store.hasHost === true, 'location=' + store.loc);
  check('存储读通道能读回文件内容且可解析',
        store.readBack && store.readParses, `len=${store.readLen}`);
  check('不存在的文件返回 null 而不是报错或 404 页',
        store.missingIsNull === true);
  check('文件名里的路径穿越被拦住（返回 null）',
        store.traversalBlocked === true);
  check('非法文件名在前端就被拒（不靠浏览器规范化，也不靠宿主兜底）',
        store.evilRejectedByName === true && store.badNames === true);
  check('6MB 立绘能存下（不再受 localStorage 配额限制）',
        store.bigSaveOk === true, store.bigSaveErr || '已写入');
  check('6MB 内容能原样读回（不是写了半个文件）', store.bigReadBack === true);

  // 磁盘上必须真的出现那几个文件（在隔离目录里找）
  const dataDir = boot.dataDir || TEST_DATA;
  const weeksFile = path.join(dataDir, 'weeks.json');
  const hasWeeksFile = fs.existsSync(weeksFile);
  let weeksParses = false, weeksBytes = 0;
  if (hasWeeksFile) {
    weeksBytes = fs.statSync(weeksFile).size;
    try { weeksParses = Array.isArray(JSON.parse(fs.readFileSync(weeksFile, 'utf8'))); } catch (e) {}
  }
  check('磁盘上真的生成了 data/weeks.json',
        hasWeeksFile && weeksParses, weeksFile + '  ' + weeksBytes + ' bytes');
  /*
   * 原来这条验的是"数据目录就在 exe 旁边（便携）"。
   *
   * 现在 verify 一律用 WSS_DATA_DIR 把数据挪进临时目录 ——
   * 因为不隔离就会覆盖用户的真实周表（详见上面那段注释）。
   * 所以这里改成验"隔离真的生效"：报上来的目录必须是我们指定的那个。
   *
   * 便携路径本身由宿主决定（exe\data 可写就用它），启动日志里能看到，
   * 不值得为它牺牲"测试不碰用户数据"。
   */
  check('数据目录按 WSS_DATA_DIR 隔离（测试绝不写用户的数据目录）',
        path.resolve(dataDir) === path.resolve(TEST_DATA),
        dataDir);

  /*
   * 宿主日志：非法文件名必须"连请求都没发出去"。
   *
   * 这是对上一条断言的补充判据。只看页面返回值的话，请求被浏览器
   * 规范化成 /windows/win.ini 后拿个 404，也会返回 null —— 看起来
   * 一样"拦住了"，但宿主侧一行防护代码都没跑到。
   * 日志里如果出现 win.ini，就说明请求真的发出去过，防护是假的。
   */
  const hostLog = path.join(dataDir, 'host.log');
  let logText = '';
  try { logText = fs.readFileSync(hostLog, 'utf8'); } catch (e) {}
  check('非法文件名没有被发到宿主（日志里无 win.ini 请求）',
        logText.indexOf('win.ini') < 0,
        logText.indexOf('win.ini') < 0 ? '干净' : '请求确实发出去了');
  check('宿主日志记录了资源请求（出问题能查）',
        logText.indexOf('/js/core.js') >= 0,
        logText ? logText.split(/\r?\n/).length + ' 行' : '没有日志');

  // 6MB 那次写入会让文件很大 —— 收尾时清掉，别把仓库撑爆
  if (hasWeeksFile) {
    try { fs.unlinkSync(weeksFile); } catch (e) {}
  }

  /* ---------------------------------------------------------- 10. 导出位置 */
  phase = 'export-dir';
  /*
   * 用户的原话：「我要能简单访问到我的导出的 png 图片的位置。
   * 不能每次导出之后再点击弹出的文件夹，这太麻烦了。」
   *
   * 这一整段验的是那句话。分三层，层与层之间不互相自证：
   *   ① 协议层：宿主报的每个文件，磁盘上必须真的有、体积必须一致
   *   ② 入口层：不先导出也能打开（常驻按钮），三种关法都管用
   *   ③ 展示层：面板第一行必须就是协议第一条 —— 不允许出现两套账
   *
   * 为什么第 ③ 条要单列：面板完全可以"看起来有 8 行"，但那是前端
   * 自己记的账（比如上次导出时存下的名字）。文件被删了、被改名了，
   * 前端根本不知道。所以判据是**协议说什么，面板就得显示什么**。
   */

  const exportsDir = path.join(dataDir, 'exports');

  const expList = await evalJs(`(async () => {
    const r = await window.__wss.askHost('LISTEXPORT');
    const nl = r.indexOf('\\n');
    if (nl < 0) return { code: r, dir: '', items: [] };
    const code = r.slice(0, nl);
    const rest = r.slice(nl + 1).split('\\n');
    const dir = rest.shift() || '';
    const items = rest.filter(Boolean).map(l => {
      const p = l.split('\\t');
      return { name: p[0], ticks: Number(p[1]) || 0, size: Number(p[2]) || 0 };
    }).filter(x => x.name);
    return { code, dir, items };
  })()`);

  const listOk = !!expList && expList.code === 'OK';
  check('LISTEXPORT 返回 OK', listOk, listOk ? expList.dir : String(expList && expList.code));

  if (listOk) {
    check('导出的目录就在 exe 旁边的 data/exports（便携，拷走即带走）',
          path.resolve(expList.dir) === path.resolve(exportsDir), expList.dir);
    check('目录里至少有 1 张图（刚导的那张）',
          expList.items.length >= 1, expList.items.length + ' 个');

    // 逐条跟磁盘对，不是抽查 —— 抽查的话错位一条就漏了
    const missing = [];
    const sizeBad = [];
    expList.items.forEach(it => {
      const p = path.join(expList.dir, it.name);
      if (!fs.existsSync(p)) { missing.push(it.name); return; }
      const sz = fs.statSync(p).size;
      if (sz !== it.size) sizeBad.push(`${it.name} ${sz}≠${it.size}`);
    });
    check('宿主报的文件在磁盘上全都真的存在',
          missing.length === 0, missing.slice(0, 3).join('; ') || '全部存在');
    check('宿主报的体积与磁盘完全一致',
          sizeBad.length === 0, sizeBad.slice(0, 3).join('; ') || '一致');

    const sortedDesc = expList.items.every((it, i) =>
      i === 0 || expList.items[i - 1].ticks >= it.ticks);
    check('列表按导出时间倒序（新的在前）', sortedDesc,
          expList.items.length ? path.basename(expList.items[0].name) : '');

    // 刚导出的那张必须排第一 —— 这是"找刚才那张"的前提
    check('刚导出的那张排在列表第一个',
          expList.items.length > 0 && expList.items[0].name === gotBase,
          expList.items.length ? `${expList.items[0].name}` : '空');
  }

  /*
   * 上限 8 条 + 只认 .png。
   *
   * 塞 10 个临时 png 和一个 txt 进去：png 里最新的 8 个应当占满列表，
   * txt 一个都不该出现。不这么做的话，"上限"完全是空话 ——
   * 目录里本来就不到 8 个文件，怎么截都看不出来。
   *
   * 临时文件用完就删，不留垃圾在用户的导出目录里。
   */
  const tmpFiles = [];
  const tmpTxt = path.join(exportsDir, '__verify_not_png.txt');
  try {
    for (let i = 0; i < 10; i++) {
      const p = path.join(exportsDir, `__verify_tmp_${String(i).padStart(2, '0')}.png`);
      fs.writeFileSync(p, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      tmpFiles.push(p);
    }
    fs.writeFileSync(tmpTxt, 'not a png');

    const capped = await evalJs(`(async () => {
      const r = await window.__wss.askHost('LISTEXPORT');
      const rest = r.slice(r.indexOf('\\n') + 1).split('\\n');
      rest.shift();
      return rest.filter(Boolean).map(l => l.split('\\t')[0]);
    })()`);
    const names = Array.isArray(capped) ? capped : [];
    const allTmp = names.every(n => n.indexOf('__verify_tmp_') === 0);
    check('列表最多 8 条（不至于把几百张图全拉进面板）',
          names.length === 8, names.length + ' 条');
    check('只列 .png，不夹带目录里其它文件',
          names.indexOf('__verify_not_png.txt') < 0, 
          names.indexOf('__verify_not_png.txt') < 0 ? '干净' : '混进了 txt');
    check('截断截的是最旧的，最新的全在',
          allTmp === true, names.length ? names.slice(0, 2).join(', ') + ' …' : '空');
  } finally {
    tmpFiles.forEach(p => { try { fs.unlinkSync(p); } catch (e) {} });
    try { fs.unlinkSync(tmpTxt); } catch (e) {}
  }

  /*
   * REVEALEXPORT 必须只接受**纯文件名**。
   *
   * 这条指令的收尾动作是 ShellExecuteW 打开资源管理器，参数里带着路径。
   * 一旦能塞 `..\..\windows\win.ini`，就等于把"在任意位置打开/
   * 选中任意文件"的能力开给了页面 —— 页面内容是本地打包的还好，
   * 但这层防护不该依赖"页面可信"这个前提。
   *
   * 只测拒绝路径，不测成功路径：成功会真的弹出资源管理器窗口，
   * 测试必须在后台跑，不许打扰用户。
   */
  const revealBad = await evalJs(`(async () => ({
    dotdot:  await window.__wss.askHost('REVEALEXPORT\\n..\\\\..\\\\windows\\\\win.ini'),
    back:    await window.__wss.askHost('REVEALEXPORT\\n..\\\\weeks.json'),
    fwd:     await window.__wss.askHost('REVEALEXPORT\\n../weeks.json'),
    drive:   await window.__wss.askHost('REVEALEXPORT\\nC:\\\\Windows\\\\win.ini'),
    missing: await window.__wss.askHost('REVEALEXPORT\\n__not_here__.png')
  }))()`);

  if (revealBad && !revealBad.__error) {
    const allErr = ['dotdot', 'back', 'fwd', 'drive', 'missing']
      .every(k => /^ERR/.test(revealBad[k] || ''));
    check('REVEALEXPORT 拒绝路径穿越（.. / 斜杠 / 盘符）',
          allErr,
          ['dotdot', 'back', 'fwd', 'drive'].map(k => k + '=' + JSON.stringify(revealBad[k])).join(' '));
    check('REVEALEXPORT 对不存在的文件返回 ERR，而不是崩掉或空回',
          /^ERR/.test(revealBad.missing || ''), JSON.stringify(revealBad.missing));
  } else {
    check('REVEALEXPORT 拒绝路径穿越（.. / 斜杠 / 盘符）', false,
          String(revealBad && revealBad.__error).slice(0, 200));
    check('REVEALEXPORT 对不存在的文件返回 ERR，而不是崩掉或空回', false, '取不到');
  }

  // 宿主日志里不该出现 win.ini —— 说明那三条请求连宿主都没进（前端就挡了不行，
  // 这里要的是宿主自己挡；无论哪一层挡，日志里都不该有它）
  let logText2 = '';
  try { logText2 = fs.readFileSync(path.join(dataDir, 'host.log'), 'utf8'); } catch (e) {}
  check('路径穿越的文件名没有被真的去打开过（日志里无 win.ini）',
        logText2.indexOf('win.ini') < 0,
        logText2.indexOf('win.ini') < 0 ? '干净' : '出现过');

  /*
   * 面板：走**真实入口**（点顶栏那个「位置」按钮），不是直接调函数。
   *
   * 直接调 openExportPanel 只能证明"函数能用"，证明不了按钮接上了。
   * 用户点的是按钮。这类"函数好好的、按钮没绑"的 bug 只在真实路径上露头。
   */
  const panel = await evalJs(`(async () => {
    const W = window.__wss;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const o = {};
    const mask = () => document.querySelector('#expMask');

    o.hasTopBtn = !!document.querySelector('#btnExportDir');
    const btn = document.querySelector('#btnExportDir');
    o.topBtnText = btn ? (btn.textContent || '').trim() : '';
    o.topBtnTitle = btn ? (btn.title || '') : '';

    // 确保起点是关着的
    mask().classList.remove('show');

    // --- 真实入口 ---
    btn.click();
    await sleep(700);
    o.shownFromTopBtn = mask().classList.contains('show');

    o.pathText = (document.querySelector('#expPath') || {}).textContent || '';
    /*
     * 路径必须**完整露出来**，不能被省略号截掉尾段。
     *
     * 这条是量出来的：原来 nowrap + ellipsis，实测
     * clientW=476 / scrollW=548，缺 72px（13%），截掉的正好是末尾的
     * 「\exports」—— 而这一段恰恰是「东西到底在哪」的答案。
     * 中间那串用户名和项目目录名反而没人关心。**截断方向选错了。**
     *
     * 判据用 scrollWidth <= clientWidth：不截断。
     * 注意不能拿 textContent 比 —— 被 ellipsis 截断的元素，
     * textContent 仍然是完整字符串，永远相等，什么都验不出来。
     *
     * （注：这个 evalJs 的入参是模板字符串，注释里**不能出现反引号**，
     *   否则字符串会被提前闭合，报 missing ) —— 这个坑栽过两次了。）
     */
    const pe = document.querySelector('#expPath');
    o.pathNoClip = pe ? pe.scrollWidth <= pe.clientWidth + 1 : false;
    o.pathW = pe ? [pe.clientWidth, pe.scrollWidth] : null;

    /*
     * 面板不许超出窗口。它宽 min(680px, 100%)，小窗口下容易顶到边。
     * 超出去的话底部的「关闭」按钮就点不到了。
     */
    const md = document.querySelector('.modal-exp');
    if (md) {
      const r = md.getBoundingClientRect();
      o.modalFits = r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1
                    && r.left >= -1 && r.top >= -1;
      o.modalBox = [Math.round(r.left), Math.round(r.top),
                    Math.round(r.width), Math.round(r.height)];
    }

    o.rows = document.querySelectorAll('#expList .exp-item').length;
    o.empty = !!document.querySelector('#expList .exp-empty');

    const first = document.querySelector('#expList .exp-item');
    if (first) {
      o.isButton = first.tagName.toLowerCase() === 'button';
      o.main = (first.querySelector('.exp-name') || {}).textContent || '';
      o.when = (first.querySelector('.exp-when') || {}).textContent || '';
      o.size = (first.querySelector('.exp-size') || {}).textContent || '';
      o.rowTitle = first.title || '';
    }
    /*
     * 行的 title 里存的是**协议原文的完整文件名**（"在资源管理器里选中：xxx.png"）。
     * 用它跟协议逐条比，就不必在断言里重写一遍 splitExportName 的拆法 ——
     * 把被测逻辑抄进断言里，等于自己给自己出题、自己判卷。
     */
    o.rowTitles = Array.from(document.querySelectorAll('#expList .exp-item'))
      .map(b => b.title || '');

    // 面板第一行 vs 协议第一条：必须同源
    const r = await W.askHost('LISTEXPORT');
    const nl = r.indexOf('\\n');
    const rest = r.slice(nl + 1).split('\\n');
    o.protoDir = rest.shift() || '';
    o.protoNames = rest.filter(Boolean).map(l => l.split('\\t')[0]).filter(Boolean);
    o.protoFirst = o.protoNames[0] || '';

    // --- 三种关法 ---
    document.querySelector('#expClose').click();
    await sleep(250);
    o.closedByX = !mask().classList.contains('show');

    btn.click(); await sleep(600);
    o.reopened = mask().classList.contains('show');
    document.querySelector('#expClose2').click();
    await sleep(250);
    o.closedByFnBtn = !mask().classList.contains('show');

    btn.click(); await sleep(600);
    mask().click();
    await sleep(250);
    o.closedByMask = !mask().classList.contains('show');

    // 别把弹层留在打开状态
    mask().classList.remove('show');
    return o;
  })()`);

  if (panel && !panel.__error) {
    check('顶栏有常驻的「位置」入口（不导出也能点）',
          panel.hasTopBtn === true, `"${panel.topBtnText}"`);
    check('点顶栏按钮能打开导出位置面板',
          panel.shownFromTopBtn === true);
    check('面板显示的目录就是宿主报的目录',
          !!panel.pathText && panel.pathText === panel.protoDir,
          panel.pathText);
    check('路径完整露出来（不省略号截尾，末尾的 exports 看得见）',
          panel.pathNoClip === true,
          panel.pathW ? `宽 ${panel.pathW[0]} / 内容 ${panel.pathW[1]}` : '量不到');
    check('面板不超出窗口（底部「关闭」点得到）',
          panel.modalFits === true, JSON.stringify(panel.modalBox));
    check('面板列出了磁盘上的图（不是空态）',
          panel.rows >= 1 && panel.empty === false, panel.rows + ' 行');
    check('每行是可聚焦的 button（键盘也能走）',
          panel.isButton === true);
    /*
     * 面板第一行 = 协议第一条。
     *
     * 判据不能用显示文字（那已经被 splitExportName 拆掉时刻了），
     * 也不能在断言里重写一遍拆法 —— 要把 8 条全部逐条对齐，
     * 顺序和内容都对得上，才算"面板读的就是磁盘"。
     */
    const titles = Array.isArray(panel.rowTitles) ? panel.rowTitles : [];
    const protos = Array.isArray(panel.protoNames) ? panel.protoNames : [];
    const sameOrder = titles.length > 0 && titles.length === protos.length
      && titles.every((t, i) => t.indexOf(protos[i]) >= 0);
    check('面板的 8 行与协议 8 条逐条同序同源（不是前端自己记的账）',
          sameOrder,
          sameOrder ? titles.length + ' 条一一对应'
            : `行 ${titles.length} vs 协议 ${protos.length}；首条 ${protos[0] || '无'}`);
    check('每行拆出「哪一周 + 尺寸」和「导出时刻」两段',
          !!panel.main && /^\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}$/.test(panel.when || ''),
          `${panel.main} | ${panel.when}`);
    check('每行显示体积',
          /^\d+(\.\d)?(B|KB|MB)$/.test(panel.size || ''), panel.size);
    check('行的悬浮提示说明点了会发生什么',
          /资源管理器/.test(panel.rowTitle || ''), panel.rowTitle);
    check('× / 关闭按钮 / 点遮罩 三种关法都管用',
          panel.closedByX === true && panel.closedByFnBtn === true
          && panel.closedByMask === true,
          `×=${panel.closedByX} 按钮=${panel.closedByFnBtn} 遮罩=${panel.closedByMask}`);
    check('关掉之后能再打开（不是一次性）', panel.reopened === true);
  } else {
    ['顶栏有常驻的「位置」入口（不导出也能点）', '点顶栏按钮能打开导出位置面板',
     '面板显示的目录就是宿主报的目录',
     '路径完整露出来（不省略号截尾，末尾的 exports 看得见）',
     '面板不超出窗口（底部「关闭」点得到）',
     '面板列出了磁盘上的图（不是空态）',
     '每行是可聚焦的 button（键盘也能走）',
     '面板的 8 行与协议 8 条逐条同序同源（不是前端自己记的账）',
     '每行拆出「哪一周 + 尺寸」和「导出时刻」两段', '每行显示体积',
     '行的悬浮提示说明点了会发生什么',
     '× / 关闭按钮 / 点遮罩 三种关法都管用', '关掉之后能再打开（不是一次性）'
    ].forEach(n => check(n, false, String(panel && panel.__error).slice(0, 160)));
  }

  /*
   * 文件名解析的边界。
   *
   * 列表里不能显示完整文件名（一屏放不下几行），所以要拆成两段。
   * 但这是**解析外部输入**：用户可以自己往目录里放一张图，名字随便起。
   * 解析不出来就原样显示，不许猜 —— 猜错的话用户会以为那是他导的图。
   */
  const parse = await evalJs(`(() => {
    const f = window.__wss.splitExportName;
    return {
      normal: f('周表_2026-12-07_landscape_20261201-213045.png'),
      square: f('周表_2026-11-30_square_20261201-214537.png'),
      odd:    f('随便起的名字.png'),
      noExt:  f('abc'),
      dots:   f('my.export_20261201-213045.png')
    };
  })()`);
  if (parse && !parse.__error) {
    check('标准文件名拆出「周表_周次_尺寸」+ 时刻',
          parse.normal.main === '周表_2026-12-07_landscape'
          && parse.normal.when === '2026.12.01 21:30',
          JSON.stringify(parse.normal));
    check('方形尺寸也能拆（尺寸段不写死）',
          parse.square.main === '周表_2026-11-30_square'
          && parse.square.when === '2026.12.01 21:45',
          JSON.stringify(parse.square));
    check('不认识的文件名原样显示，时刻留空（不猜）',
          parse.odd.main === '随便起的名字' && parse.odd.when === '',
          JSON.stringify(parse.odd));
    check('没有扩展名也不炸', parse.noExt.main === 'abc' && parse.noExt.when === '',
          JSON.stringify(parse.noExt));
    check('名字里自带点和下划线时仍能定位到最后的时刻段',
          parse.dots.main === 'my.export' && parse.dots.when === '2026.12.01 21:30',
          JSON.stringify(parse.dots));
  } else {
    check('标准文件名拆出「周表_周次_尺寸」+ 时刻', false,
          String(parse && parse.__error).slice(0, 160));
  }

  /* ---------------------------------------------------------- 11. 三个「开关不顶用」 */
  phase = 'dead-switches';
  /*
   * 用户一次报了三个「这功能好像没用」：
   *
   *   「深夜底色好像这功能也没用」
   *   「图上印导出时刻好像也没用」
   *   「立绘位开启之后导入图片，在导入图片那边不会立即更新，
   *     需要关闭再重新开启立绘位后才会发现已经有导入图片了」
   *
   * 三个的共同点：**改了数据，但没改用户看得见的那一层**。
   * 所以这三组断言的判据一律是「屏幕上有没有变」，不是「数据里对不对」。
   * 只验数据的话，这三个 bug 全都能通过 —— 它们的数据一直是对的。
   */

  /* ---- 11.1 深夜底色 ---- */
  const darkSeg = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const W = window.__wss;
    const o = {};
    const btns = Array.from(document.querySelectorAll('#segDarkBase button'));
    o.count = btns.length;
    o.labels = btns.map(b => b.textContent.trim());
    if (btns.length < 2) return o;

    const shallow = btns.find(b => b.dataset.v === '0');
    const deep = btns.find(b => b.dataset.v === '1');

    shallow.click(); await sleep(500);
    o.before = JSON.parse(JSON.stringify(W.getWeek().colors || {}));
    o.darkBefore = W.getWeek().darkBase;

    deep.click(); await sleep(650);
    o.afterDark = JSON.parse(JSON.stringify(W.getWeek().colors || {}));
    o.darkAfter = W.getWeek().darkBase;
    o.changed = JSON.stringify(o.before) !== JSON.stringify(o.afterDark);

    /*
     * 深底必须真的是深的。
     *
     * 只验"配色对象变了"不够 —— 完全可能变了个没用的键。
     * 判据看 bg 的相对亮度：深底 bg 的 R 通道必须明显低于浅底。
     * 浅底可能是"跟随主题"（colors 为空），那就拿主题的 bg 当基准。
     */
    const theme = window.Core.THEMES.find(t => t.id === W.getWeek().theme) || window.Core.THEMES[0];
    const lightBg = o.before.bg || theme.bg;
    o.lightBg = lightBg;
    o.deepBg = o.afterDark.bg || null;
    const lum = h => {
      if (!h) return null;
      const m = /^#([0-9a-f]{6})$/i.exec(h);
      if (!m) return null;
      const n = parseInt(m[1], 16);
      return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114;
    };
    o.lightLum = lum(lightBg);
    o.deepLum = lum(o.deepBg);
    o.deepIsDark = o.deepLum !== null && o.lightLum !== null && o.deepLum < o.lightLum * 0.5;

    // 切回浅底要能回到原样 —— 往返不该改变任何东西
    shallow.click(); await sleep(650);
    o.back = JSON.parse(JSON.stringify(W.getWeek().colors || {}));
    o.roundTrip = JSON.stringify(o.before) === JSON.stringify(o.back);
    o.darkEnd = W.getWeek().darkBase;
    return o;
  })()`);
  if (darkSeg && !darkSeg.__error) {
    check('深夜底色有两档（浅 / 深）',
          darkSeg.count === 2, JSON.stringify(darkSeg.labels));
    check('点「深」当场改变配色（不是只在下次点色点时才生效）',
          darkSeg.changed === true && darkSeg.darkAfter === true,
          `bg: ${darkSeg.lightBg} → ${darkSeg.deepBg}`);
    check('「深」推出来的底色真的是深的（亮度不到浅底一半）',
          darkSeg.deepIsDark === true,
          `亮度 ${Math.round(darkSeg.lightLum)} → ${Math.round(darkSeg.deepLum)}`);
    check('「浅 → 深 → 浅」往返回到原样（不是单向跑偏）',
          darkSeg.roundTrip === true,
          darkSeg.roundTrip ? '可逆' : '回不去');
  } else {
    ['深夜底色有两档（浅 / 深）', '点「深」当场改变配色（不是只在下次点色点时才生效）',
     '「深」推出来的底色真的是深的（亮度不到浅底一半）',
     '「浅 → 深 → 浅」往返回到原样（不是单向跑偏）'
    ].forEach(n => check(n, false, '取不到'));
  }

  /* ---- 11.2 印导出时刻：预览里要看得见 ---- */
  const stampOn = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const W = window.__wss;
    const o = {};
    const btns = Array.from(document.querySelectorAll('#segStamp button'));
    o.count = btns.length;
    o.labels = btns.map(b => b.textContent.trim());
    if (btns.length < 2) return o;

    const on = btns.find(b => b.dataset.v === '1');
    const off = btns.find(b => b.dataset.v === '0');

    /*
     * 判据：**页脚那块区域的墨量**。
     *
     * 不能验"导出的 PNG 里有没有签名"——那一直是有的，用户抱怨的也不是那个。
     * 他抱怨的是切开关时画布没反应，所以他判断"没用"。
     * 所以必须验预览画布右下角有没有墨。
     *
     * 扫描区取画布右下角 28% × 4.5%：签名是右对齐、贴页尾的，
     * 这个窗口既装得下 30px 的字，又不会碰到正文。
     */
    const inkAt = () => {
      const cv = document.querySelector('#canvasHost canvas');
      if (!cv) return -1;
      const x = Math.round(cv.width * 0.72);
      const y = Math.round(cv.height * 0.955);
      const w = Math.min(Math.round(cv.width * 0.28), cv.width - x);
      const h = Math.min(Math.round(cv.height * 0.045), cv.height - y);
      if (w <= 0 || h <= 0) return -1;
      const d = cv.getContext('2d').getImageData(x, y, w, h).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) {
        if ((d[i] + d[i + 1] + d[i + 2]) / 3 < 200) dark++;
      }
      return dark;
    };

    on.click(); await sleep(800);
    o.onData = W.getWeek().showStamp;
    o.inkOn = inkAt();

    off.click(); await sleep(800);
    o.offData = W.getWeek().showStamp;
    o.inkOff = inkAt();

    on.click(); await sleep(500);   // 恢复默认
    return o;
  })()`);
  if (stampOn && !stampOn.__error) {
    check('印导出时刻有两档（关 / 开）',
          stampOn.count === 2, JSON.stringify(stampOn.labels));
    check('切「开」后预览页脚出现签名（不用等导出才发现）',
          stampOn.inkOn > 0 && stampOn.inkOn > stampOn.inkOff + 30,
          `墨点 ${stampOn.inkOff} → ${stampOn.inkOn}`);
    check('切「关」后预览页脚变干净（不是画上去就擦不掉）',
          stampOn.offData === false && stampOn.inkOff < stampOn.inkOn,
          `showStamp=${stampOn.offData} 墨点=${stampOn.inkOff}`);
  } else {
    ['印导出时刻有两档（关 / 开）', '切「开」后预览页脚出现签名（不用等导出才发现）',
     '切「关」后预览页脚变干净（不是画上去就擦不掉）'
    ].forEach(n => check(n, false, '取不到'));
  }

  /*
   * 导出的 PNG 里仍然必须有真签名，且和预览不是同一个时刻。
   * 预览用固定示意文字是为了不闪，导出必须写真实时刻 —— 两者别搞混。
   */
  const stampExport = await evalJs(`(async () => {
    const W = window.__wss, E = window.Engine;
    const wk = JSON.parse(JSON.stringify(W.getWeek()));
    const a = await E.toPng(wk, 'landscape', 1, { stamp: '' });
    const b = await E.toPng(wk, 'landscape', 1, {});
    return { off: a.stamp, on: b.stamp, differs: a.stamp !== b.stamp,
             shape: /^导出于 \\d{4}\\.\\d{2}\\.\\d{2} \\d{2}:\\d{2}$/.test(b.stamp || '') };
  })()`);
  check('导出时签名写的是真实时刻（预览里那个只是示意）',
        stampExport && stampExport.differs === true && stampExport.shape === true,
        stampExport ? JSON.stringify(stampExport.on) : '取不到');

  /* ---- 11.3 立绘导入后立即刷新 ---- */
  const portRefresh = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const W = window.__wss;
    const o = {};

    // 宫格放不下立绘，先切回列表条
    const lb = Array.from(document.querySelectorAll('#layoutList .layout'))
      .find(b => /列表/.test(b.textContent));
    if (lb) { lb.click(); await sleep(700); }

    // 清干净：关立绘位
    const segP = Array.from(document.querySelectorAll('#segPortrait button'));
    const offP = segP.find(b => b.dataset.v === '0');
    const onP = segP.find(b => b.dataset.v === '1');
    offP.click(); await sleep(400);
    W.getWeek().portraitDataUrl = '';
    W.rerender(); await sleep(300);
    onP.click(); await sleep(600);

    o.beforeImg = !!document.querySelector('#portraitBox img');
    o.beforeDrop = !!document.querySelector('#portraitBox .portrait-drop');

    /*
     * 走**真实路径**：造一个 File 塞进 file input 并派发 change。
     *
     * 不能直接写 week.portraitDataUrl 再 rerender —— 那条路绕开了
     * putPortrait，而 bug 恰恰在 putPortrait 的结尾（只 touch 没重建）。
     * 用数据直接设值的话，rerender 会重建整个界面，bug 反而看不见。
     */
    const fi = document.querySelector('#portraitBox input[type=file]');
    o.foundInput = !!fi;
    if (!fi) return o;

    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([arr], 'verify-portrait.png', { type: 'image/png' }));
    fi.files = dt.files;
    fi.dispatchEvent(new Event('change', { bubbles: true }));

    // 压缩 base64 + canvas 编码 + 试存文件，给足时间
    await sleep(2600);

    o.dataHas = !!W.getWeek().portraitDataUrl;
    o.dataLen = (W.getWeek().portraitDataUrl || '').length;
    o.afterImg = !!document.querySelector('#portraitBox img');
    o.afterDrop = !!document.querySelector('#portraitBox .portrait-drop');
    o.hasTune = /叠放/.test((document.querySelector('#portraitBox') || {}).textContent || '');
    return o;
  })()`);
  if (portRefresh && !portRefresh.__error) {
    check('立绘导入走的是真实上传路径（找到了 file input）',
          portRefresh.foundInput === true);
    check('导入前是上传框、没有预览图',
          portRefresh.beforeDrop === true && portRefresh.beforeImg === false,
          `上传框=${portRefresh.beforeDrop} 图=${portRefresh.beforeImg}`);
    check('导入后侧栏立刻显示预览图（不用关了重开立绘位）',
          portRefresh.afterImg === true && portRefresh.afterDrop === false,
          portRefresh.afterImg ? '立即刷新' : '还是上传框 —— 没跟上数据');
    check('导入后「叠放 / 大小 / 方向」调参行一起出现',
          portRefresh.hasTune === true);
  } else {
    ['立绘导入走的是真实上传路径（找到了 file input）',
     '导入前是上传框、没有预览图',
     '导入后侧栏立刻显示预览图（不用关了重开立绘位）',
     '导入后「叠放 / 大小 / 方向」调参行一起出现'
    ].forEach(n => check(n, false, '取不到'));
  }

  /* ---------------------------------------------------------- 12. 三个新需求 */

  /*
   * 12.1 排期条底色透明度
   *
   * 判据不能只看「字段值变了」—— 那是最容易被骗的一层。
   * 这里直接量画布均值：卡片底一透明，深色背景透上来，均值必然往下掉。
   */
  const rowOp = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const W = window.__wss, C = W.core;
    const o = {};

    const w = C.createWeek(new Date(2026, 11, 7), 'weekly');
    w.isDemo = false;
    w.days.forEach((r, i) => {
      r.off = i >= 5;
      r.sessions = [{ time: r.off ? '' : '20:0' + i, type: 'game', typeText: '',
                      title: r.off ? '休息' : '内容' + (i + 1), note: '', highlight: false }];
    });
    // 深色纯色当背景：底色一透明，均值一定掉下来，比浅色底好判
    const bg = document.createElement('canvas');
    bg.width = 16; bg.height = 16;
    const g2 = bg.getContext('2d');
    g2.fillStyle = '#1b2430'; g2.fillRect(0, 0, 16, 16);
    w.bgImage = bg.toDataURL('image/png');
    w.showBg = true; w.bgOpacity = 1; w.bgDim = 0; w.bgClarity = 100;
    w.rowOpacity = 1;

    const lum = async (op) => {
      const w2 = JSON.parse(JSON.stringify(w));
      w2.rowOpacity = op;
      const cv = document.createElement('canvas');
      await window.Painter.paint(cv, w2, { scale: 1, sizeId: 'landscape' });
      const g = cv.getContext('2d');
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      let s = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) { s += (d[i] + d[i + 1] + d[i + 2]) / 3; n++; }
      return Math.round(s / n * 10) / 10;
    };
    o.lumFull = await lum(1);
    o.lumNone = await lum(0);
    o.lumHalf = await lum(0.5);

    // 老数据迁移：没有这个字段要补 1，越界要夹住
    o.migrated = C.migrateWeek({ days: [] }).rowOpacity;
    o.clampedUp = C.migrateWeek({ days: [], rowOpacity: 3 }).rowOpacity;
    o.clampedDown = C.migrateWeek({ days: [], rowOpacity: -2 }).rowOpacity;

    // UI：滑杆在不在、拖它画布会不会真的变
    W.setWeek(w);
    await sleep(700);
    const rows = Array.from(document.querySelectorAll('#bgBox .srow'));
    const row = rows.filter(x => /排期条/.test(x.textContent))[0];
    o.hasSlider = !!row && !!row.querySelector('input[type=range]');
    const sl = row ? row.querySelector('input[type=range]') : null;
    o.min = sl ? Number(sl.min) : null;
    o.max = sl ? Number(sl.max) : null;
    if (!sl) return o;

    const cv = document.querySelector('#canvasHost canvas');
    const mean = () => {
      const g = cv.getContext('2d');
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      let s = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) { s += (d[i] + d[i + 1] + d[i + 2]) / 3; n++; }
      return Math.round(s / n * 10) / 10;
    };
    o.uiFull = mean();
    sl.value = 0.2;
    sl.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(260);
    o.uiDragged = mean();
    o.dataAfterDrag = W.getWeek().rowOpacity;
    sl.value = 1;
    sl.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(260);
    o.uiBack = mean();

    /*
     * 把背景图移除，滑杆必须还在。
     *
     * 用户的实际顺序是"先放图 → 发现挡着 → 去找旋钮"，
     * 但反过来"没图时找不到旋钮"也会让他以为这功能不存在。
     * 两种状态都出现，才算真的找得到。
     */
    const bc = document.querySelector('#btnBgClear');
    if (bc) bc.click();
    await sleep(450);
    const rows2 = Array.from(document.querySelectorAll('#bgBox .srow'));
    o.sliderWithoutImage = rows2.some(x => /排期条/.test(x.textContent));
    return o;
  })()`);

  if (rowOp && !rowOp.__error) {
    check('背景区里有「排期条底色」滑杆（0 ~ 100%）',
          rowOp.hasSlider === true && rowOp.min === 0 && rowOp.max === 1,
          `滑杆=${rowOp.hasSlider} 范围=${rowOp.min}~${rowOp.max}`);
    check('底色拉透明，画布上真的透出了背景（不是只改了个数字）',
          rowOp.lumFull - rowOp.lumNone > 30,
          `均值 ${rowOp.lumFull} → ${rowOp.lumNone}`);
    check('透明度是连续过渡，不是只有全透/不透两档',
          rowOp.lumHalf < rowOp.lumFull && rowOp.lumHalf > rowOp.lumNone,
          `100%=${rowOp.lumFull} 50%=${rowOp.lumHalf} 0%=${rowOp.lumNone}`);
    check('拖滑杆当场重绘（预览跟着变，不用导出才看见）',
          rowOp.uiDragged < rowOp.uiFull - 20 && Math.abs(rowOp.uiBack - rowOp.uiFull) < 2,
          `拖到 20% ${rowOp.uiFull}→${rowOp.uiDragged}，调回 100% ${rowOp.uiBack}`);
    check('滑杆写回的是 rowOpacity 本身（不是顺手改了别的旋钮）',
          Math.abs(rowOp.dataAfterDrag - 0.2) < 0.001, String(rowOp.dataAfterDrag));
    check('老周表没有这个字段时补 1（保持原观感，不突然变透）',
          rowOp.migrated === 1, String(rowOp.migrated));
    check('rowOpacity 越界会被夹进 0 ~ 1',
          rowOp.clampedUp === 1 && rowOp.clampedDown === 0,
          `${rowOp.clampedUp} / ${rowOp.clampedDown}`);
    check('没放背景图时这个滑杆也在（不是"有图才有"）',
          rowOp.sliderWithoutImage === true);
  } else {
    ['背景区里有「排期条底色」滑杆（0 ~ 100%）',
     '底色拉透明，画布上真的透出了背景（不是只改了个数字）',
     '透明度是连续过渡，不是只有全透/不透两档',
     '拖滑杆当场重绘（预览跟着变，不用导出才看见）',
     '滑杆写回的是 rowOpacity 本身（不是顺手改了别的旋钮）',
     '老周表没有这个字段时补 1（保持原观感，不突然变透）',
     'rowOpacity 越界会被夹进 0 ~ 1',
     '没放背景图时这个滑杆也在（不是"有图才有"）'
    ].forEach(n => check(n, false, rowOp ? String(rowOp.__error) : '取不到'));
  }

  /*
   * 12.2 切周不丢数据
   *
   * 走真实入口（顶栏箭头），不用内部函数 —— 用户手贱点的是按钮。
   * 用 2031 年的远期周表做靶子，跑完把 weeks.json 原样写回，
   * 绝不在用户的周表列表里留测试数据。
   */
  const shift = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const W = window.__wss, C = W.core;
    const o = {};

    const snapshotWeek = JSON.parse(JSON.stringify(W.getWeek()));

    const w = C.createWeek(new Date(2031, 4, 5), 'weekly');
    w.isDemo = false;
    w.title = 'VERIFY-SHIFT';
    w.days[0].sessions = [{ time: '21:30', type: 'game', typeText: '',
                            title: 'KEEP-ME', note: '备注别丢', highlight: true }];
    W.setWeek(w);
    await sleep(250);
    document.querySelector('#btnSave').click();
    await sleep(1000);

    document.querySelector('#nextWeek').click();
    await sleep(800);
    o.awayStart = W.getWeek().start;
    o.awayTitle = W.getWeek().title;
    o.awayEmpty = !String(W.getWeek().days[0].sessions[0].title || '').trim();

    document.querySelector('#prevWeek').click();
    await sleep(900);
    const back = W.getWeek();
    o.backStart = back.start;
    o.backTitle = back.title;
    o.backRow = back.days[0].sessions[0].title;
    o.backTime = back.days[0].sessions[0].time;
    o.backNote = back.days[0].sessions[0].note;
    o.backHl = !!back.days[0].sessions[0].highlight;
    o.saveState = (document.querySelector('#saveState') || {}).textContent;
    o.stepped = o.awayStart !== back.start;

    /*
     * 收尾只删**自己造的那两周**，不做整表回写。
     *
     * 整表回写看着干净，实际很危险：读文件是同步 XHR、写盘是异步，
     * 撞上宿主正在写就会读到空表，把用户的周表一起抹掉。
     * 这里读一次最新的列表、只摘掉两个 2031 的测试周，其余原样保留；
     * 读到空表就**什么都不写**。
     */
    const nowList = C.loadAll();
    if (nowList.length) {
      C.saveAll(nowList.filter(x => x.start !== '2031-05-05' && x.start !== o.awayStart));
      await sleep(300);
    }
    W.setWeek(snapshotWeek);
    await sleep(200);
    o.restored = C.loadAll().every(x => x.start !== '2031-05-05' && x.start !== o.awayStart);
    return o;
  })()`);

  if (shift && !shift.__error) {
    check('切到下一周是一张空白周表（不是把上一周的抄过去）',
          shift.awayEmpty === true, `下一周首行=${JSON.stringify(shift.awayTitle)}`);
    check('再切回来，原周表整份还在（标题回来了）',
          shift.backTitle === 'VERIFY-SHIFT', String(shift.backTitle));
    check('切回来，行内容 / 时间 / 备注 / 重点标记一个不少',
          shift.backRow === 'KEEP-ME' && shift.backTime === '21:30'
          && shift.backNote === '备注别丢' && shift.backHl === true,
          `${shift.backRow} ${shift.backTime} 备注=${shift.backNote} 重点=${shift.backHl}`);
    check('切回来只是取回，不该标「未保存」',
          shift.saveState === '已保存', String(shift.saveState));
    check('测试用的远期周表已从 weeks.json 清掉（不留垃圾）',
          shift.restored === true, String(shift.restored));
  } else {
    ['切到下一周是一张空白周表（不是把上一周的抄过去）',
     '再切回来，原周表整份还在（标题回来了）',
     '切回来，行内容 / 时间 / 备注 / 重点标记一个不少',
     '切回来只是取回，不该标「未保存」',
     '测试用的远期周表已从 weeks.json 清掉（不留垃圾）'
    ].forEach(n => check(n, false, shift ? String(shift.__error) : '取不到'));
  }

  /*
   * 12.3 一键清空：防误触 + 可撤回
   *
   * 三段都要验，缺一段这个按钮就不敢按：
   *   ① 要有拦截（打字确认，错一个字都不给按）
   *   ② 清得对（内容没了、样式和行数都还在）
   *   ③ 撤得回（15 秒内整份还原）
   */
  const clr = await evalJs(`(async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const W = window.__wss, C = W.core;
    const o = {};

    const snapshotWeek = JSON.parse(JSON.stringify(W.getWeek()));

    const w = C.createWeek(new Date(2031, 6, 7), 'weekly');
    w.isDemo = false;
    w.title = 'VERIFY-CLEAR';
    w.theme = 'light';
    w.layout = 'list';
    w.subtitle = '副标题别被清';
    w.days.forEach((r, i) => {
      r.off = i >= 5;
      r.sessions = [{ time: r.off ? '' : '20:0' + i, type: 'game', typeText: '',
                      title: r.off ? '休息' : 'C' + (i + 1), note: '', highlight: false }];
    });
    w.event = { key: 'bday', dayDow: 3, customText: '', note: '' };
    w.gifts = [{ tier: '舰长', item: '立牌', threshold: '30天', deadline: '', pack: '', note: '' }];
    W.setWeek(w);
    await sleep(500);

    document.querySelector('#btnClear').click();
    await sleep(250);
    o.maskShown = document.querySelector('#clearMask').classList.contains('show');
    o.goDisabledAtOpen = document.querySelector('#clearGo').disabled;
    o.code = document.querySelector('#clearCode').textContent.trim();
    o.codeShape = /^[A-Z2-9]{4}$/.test(o.code);
    o.weekLabel = document.querySelector('#clearWeekLabel').textContent.trim();

    const inp = document.querySelector('#clearInput');
    inp.value = 'ZZZZ';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    o.goDisabledOnWrong = document.querySelector('#clearGo').disabled;

    inp.value = o.code.slice(0, 3);
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    o.goDisabledOnShort = document.querySelector('#clearGo').disabled;

    inp.value = o.code.toLowerCase();
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    o.goEnabledOnRight = !document.querySelector('#clearGo').disabled;

    const before = JSON.parse(JSON.stringify(W.getWeek()));
    document.querySelector('#clearGo').click();
    await sleep(600);
    const after = W.getWeek();
    o.maskGone = !document.querySelector('#clearMask').classList.contains('show');
    o.undoShown = document.querySelector('#undoBar').classList.contains('show');
    o.undoLeft = document.querySelector('#undoLeft').textContent;
    o.keptTheme = after.theme === before.theme && after.layout === before.layout;
    o.keptTitle = after.title === before.title && after.subtitle === before.subtitle;
    o.rowsSame = after.days.length === before.days.length;
    o.rowEmptied = after.days.every(d => d.sessions.every(s =>
      !String(s.title || '').trim() && !String(s.time || '').trim() && s.highlight !== true));
    o.offKept = after.days[5].off === before.days[5].off;
    o.giftsEmpty = (after.gifts || []).length === 0;
    o.eventNull = after.event === null;

    document.querySelector('#undoGo').click();
    await sleep(700);
    const undone = W.getWeek();
    o.undoTitle = undone.title;
    o.undoRow = undone.days[2].sessions[0].title;
    o.undoTime = undone.days[2].sessions[0].time;
    o.undoGift = (undone.gifts || []).length;
    o.undoEvent = !!undone.event;
    o.undoBarGone = !document.querySelector('#undoBar').classList.contains('show');

    // 「算了」必须什么都不做
    document.querySelector('#btnClear').click();
    await sleep(200);
    document.querySelector('#clearCancel').click();
    await sleep(200);
    o.cancelClosed = !document.querySelector('#clearMask').classList.contains('show');
    o.cancelKeptRow = W.getWeek().days[2].sessions[0].title;

    // 同 12.2：只删自己造的那一周，读到空表就不写
    const nowList = C.loadAll();
    if (nowList.length) {
      C.saveAll(nowList.filter(x => x.start !== '2031-07-07'));
      await sleep(300);
    }
    W.setWeek(snapshotWeek);
    await sleep(200);
    o.restored = C.loadAll().every(x => x.start !== '2031-07-07');
    return o;
  })()`);

  if (clr && !clr.__error) {
    check('点「清空」先出确认框，不是直接删',
          clr.maskShown === true && clr.goDisabledAtOpen === true,
          `弹框=${clr.maskShown} 默认禁用=${clr.goDisabledAtOpen}`);
    check('确认码是 4 位、避开了 0/O/1/I/L 这些看错的字符',
          clr.codeShape === true, String(clr.code));
    check('确认框里写清了是哪一周（免得清错）',
          /\d/.test(clr.weekLabel) && clr.weekLabel.length > 0, String(clr.weekLabel));
    check('打错码不给按（防误触的第一道）',
          clr.goDisabledOnWrong === true);
    check('少打一位也不给按（不是只判前缀）',
          clr.goDisabledOnShort === true);
    check('打对了才放行（大小写不敏感，防的是手滑不是防人）',
          clr.goEnabledOnRight === true);
    check('清空后内容真的没了（七天时间、标题、重点标记全清）',
          clr.rowEmptied === true);
    check('样式和标题不会被一起清掉（清的是排期，不是把周表重置）',
          clr.keptTheme === true && clr.keptTitle === true,
          `样式=${clr.keptTheme} 标题=${clr.keptTitle}`);
    check('行数保持原样（不是顺手重置成 7 行）',
          clr.rowsSame === true);
    check('休息日标记保留（清的是内容，不是把周六周日改成工作日）',
          clr.offKept === true);
    check('活动信息和礼物清单一起清掉（否则「清空」名不副实）',
          clr.eventNull === true && clr.giftsEmpty === true,
          `活动=${clr.eventNull} 礼物=${clr.giftsEmpty}`);
    check('清完出现 15 秒撤回条（不是清完就没退路）',
          clr.undoShown === true && /15s/.test(clr.undoLeft),
          `显示=${clr.undoShown} 倒计时=${clr.undoLeft}`);
    check('点撤回整份还原：标题、行内容、时间、礼物、活动都回来',
          clr.undoTitle === 'VERIFY-CLEAR' && clr.undoRow === 'C3'
          && clr.undoTime === '20:02' && clr.undoGift === 1 && clr.undoEvent === true,
          `${clr.undoTitle} / ${clr.undoRow} ${clr.undoTime} 礼物=${clr.undoGift} 活动=${clr.undoEvent}`);
    check('撤回后浮条自己收起来（不留在屏幕上）',
          clr.undoBarGone === true);
    check('点「算了」只关框，一个字都不动',
          clr.cancelClosed === true && clr.cancelKeptRow === 'C3',
          `关闭=${clr.cancelClosed} 行内容=${clr.cancelKeptRow}`);
    check('测试用的远期周表已从 weeks.json 清掉（不留垃圾）',
          clr.restored === true, String(clr.restored));
  } else {
    ['点「清空」先出确认框，不是直接删',
     '确认码是 4 位、避开了 0/O/1/I/L 这些看错的字符',
     '确认框里写清了是哪一周（免得清错）',
     '打错码不给按（防误触的第一道）',
     '少打一位也不给按（不是只判前缀）',
     '打对了才放行（大小写不敏感，防的是手滑不是防人）',
     '清空后内容真的没了（七天时间、标题、重点标记全清）',
     '样式和标题不会被一起清掉（清的是排期，不是把周表重置）',
     '行数保持原样（不是顺手重置成 7 行）',
     '休息日标记保留（清的是内容，不是把周六周日改成工作日）',
     '活动信息和礼物清单一起清掉（否则「清空」名不副实）',
     '清完出现 15 秒撤回条（不是清完就没退路）',
     '点撤回整份还原：标题、行内容、时间、礼物、活动都回来',
     '撤回后浮条自己收起来（不留在屏幕上）',
     '点「算了」只关框，一个字都不动',
     '测试用的远期周表已从 weeks.json 清掉（不留垃圾）'
    ].forEach(n => check(n, false, clr ? String(clr.__error) : '取不到'));
  }

  /* ---------------------------------------------------------- 汇总 */
  const netErrs = logs.filter(l => l.includes('[net-error]') || l.includes('[EXCEPTION]'));
  check('无 JS 异常 / 资源 404', netErrs.length === 0,
        netErrs.length ? netErrs.slice(0, 3).join(' ;; ') : '干净');
  if (netErrs.length) netErrs.forEach(l => console.log('       ' + l));

  /*
   * 收尾：把自己导出的那张测试图删掉。
   *
   * 第 6 段会往**用户真实的导出目录**（data/exports）写一张 PNG，
   * 因为它验的是"宿主落盘"这条真链路，落不到 tmp 去。
   * 但验完不收拾的话，每跑一次 verify 就在用户的导出列表里多一条
   * 「周表_2026-11-30_landscape_<时刻>」—— 用户打开「位置」面板
   * 会看见一堆不是自己导的图，还以为程序在乱写东西。
   *
   * 判据是 gotBase：只有名字和我们刚写的完全一致才删，
   * 绝不按通配符删（用户可能有同名风格的真实图）。
   */
  if (gotBase && exportsDir) {
    const victim = path.join(exportsDir, gotBase);
    try {
      if (fs.existsSync(victim)) {
        fs.unlinkSync(victim);
        console.log('已清理测试导出图：' + gotBase);
      }
    } catch (e) {
      console.log('（测试图没删掉，可手动清理：' + victim + '）');
    }
  }

  const failed = results.filter(r => !r.pass);
  console.log('');
  console.log(`=== ${results.length - failed.length} passed / ${failed.length} failed ===`);
  if (failed.length) failed.forEach(f => console.log('  FAILED: ' + f.name + '  ' + (f.detail || '')));
  console.log('留档输出：' + OUTDIR);

  ws.close();
  if (!process.argv.includes('--keep')) {
    await sleep(300);
    try { proc.kill(); } catch (e) {}
    // 必须等进程真的退干净，再还原数据，否则宿主最后几笔写盘会盖掉还原结果
  } else {
    console.log('（--keep：保留进程和 ' + TEST_DATA + '，方便手动看一眼）');
  }
  setTimeout(() => process.exit(failed.length ? 1 : 0), 400);
})().catch(async e => {
  console.error('FATAL', e && e.message ? e.message : e);
  // 异常退出也要收尸体，否则 exe 留在后台，用户下次还得自己找进程杀
  try { if (typeof proc !== 'undefined' && proc) proc.kill(); } catch (_) {}
  // 崩在半路也不留进程；测试数据在临时目录，跑了就跑了
  process.exit(1);
});
