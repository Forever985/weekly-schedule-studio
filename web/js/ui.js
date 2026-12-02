/* ============================================================================
 * ui.js — 交互层
 * 负责：表单 ↔ 数据 双向绑定、渲染调度、保存、导出、文案弹层
 * ==========================================================================*/
(function () {
  'use strict';

  const C = window.Core;
  const E = window.Engine;
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));

  /* ---------------------------------------------------------------- 状态 */

  let week = null;          // 当前编辑的周
  let sizeId = 'landscape';  // 当前预览尺寸（id 见 core 的 SIZES）
  let zoom = 1.0;
  let openDow = -1;         // 展开的星期；-1 = 全收起，-2 = 全展开，其余为某天索引
  let dirty = false;
  let saveTimer = null;
  let lastRender = null;

  /** 某一天的面板是否展开 */
  function isOpen(i) {
    return openDow === -2 || openDow === i;
  }

  /*
   * 先把老版本留在 localStorage 里的数据搬进 data\，**再**读设置。
   *
   * 顺序反了会怎样：升级后第一次启动，settings.json 还是空的，
   * 于是读出一份默认设置 —— 用户上次选的尺寸、主题全"自己变回默认"了。
   * 数据没丢，但"设置自己回退"和"数据丢了"给人的感受是一样的。
   *
   * 这个函数在没宿主的环境里直接返回 false，什么也不做。
   */
  const settings = (function () {
    try { C.migrateFromLocalStorage(); } catch (e) { /* 迁移失败也要能启动 */ }
    return C.loadSettings();
  })();

  /* ---------------------------------------------------------------- Toast */

  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms || 1700);
  }

  /* ---------------------------------------------------------------- 日期工具 */

  function shiftWeek(dir) {
    const cur = new Date(week.start + 'T00:00:00');
    const nu = new Date(cur);
    nu.setDate(nu.getDate() + dir * 7);
    // 换周前先把当前这份存掉，否则改动会跟着 week 一起被丢弃
    if (dirty) save(true);

    const targetStart = C.isoDate(nu);

    /*
     * 切周时，先看这一周有没有存过东西。
     *
     * --- 用户：「希望在切换周数的时候不要丢弃周表，因为偶尔会手贱
     *             换了一周，又换回来，发现老周表没有了。」 ---
     *
     * 根因不是"保存没做"—— save() 一直按 start 存进 weeks.json，
     * 数据其实都还在盘上。是 shiftWeek 从来不**读回来**：
     * 它直接 C.createWeek(nu) 造一张空白表覆盖掉 week。
     *
     * 于是：
     *   ① 手贱点一下 → 空白表
     *   ② 点回来     → 又被造了一张空白表（上一份明明还在文件里）
     *   ③ 一旦在空白表上存了盘，那一周的文件就被空白覆盖了 → 真丢
     *
     * 所以修法不是"多存一次"，而是**先查后造**：
     * 目标周有数据就原样取回，没有才新建。
     * 这也顺带让 Ctrl+← / Ctrl+→ 变成"在已有周表之间来回翻"，
     * 符合用户对"上一周/下一周"的直觉。
     */
    const all = C.loadAll();
    const hit = all.find(w => w.start === targetStart);

    if (hit) {
      /*
       * 命中：整份取回来，**包括样式**。
       *
       * 注意这里不能再用下面的 lastStyle 覆盖 —— 那一周存的时候
       * 是什么主题、什么配色，就该是什么。用当前周的样式盖上去，
       * 等于"我一翻回去，上周调了半小时的配色被这周的覆盖了"，
       * 是另一种形式的数据丢失。
       *
       * 深拷贝：loadAll 每次都重新解析 JSON，本来就互不影响，
       * 但 week 之后会被就地改，万一 loadAll 哪天改成带缓存的实现，
       * 浅引用就会把文件里的对象一起改脏。宁可多拷一次。
       */
      week = JSON.parse(JSON.stringify(hit));
      openDow = -1;
      renderAll();
      /*
       * 不 markDirty —— 什么都没改，不该标"未保存"，
       * 也不该触发一次多余的写盘。
       */
      toast(`已取回 ${week.start} 那一周的周表`);
      return;
    }

    const prev = JSON.parse(localStorage.getItem('wss.lastStyle') || 'null');
    week = C.createWeek(nu);
    // 保留样式设定，换周不该把主题重置掉
    /*
     * 保留样式设定。**包括用户调的自定义颜色** ——
     * 调了半小时的配色，翻到下一周就没了，那是灾难。
     */
    if (prev) {
      week.theme = prev.theme;
      week.layout = prev.layout;
      week.accentTarget = prev.accentTarget;
      week.darkBase = !!prev.darkBase;
      if (prev.colors && typeof prev.colors === 'object') week.colors = Object.assign({}, prev.colors);
    }
    openDow = -1;
    renderAll();
    markDirty();
  }

  function rememberStyle() {
    localStorage.setItem('wss.lastStyle', JSON.stringify({
      theme: week.theme, layout: week.layout, accentTarget: week.accentTarget,
      darkBase: !!week.darkBase,
      colors: week.colors || {}
    }));
  }

  /* ---------------------------------------------------------------- 渲染 */

  function currentSize() {
    return C.SIZES.find(s => s.id === sizeId) || C.SIZES[0];
  }

/**
   * 算出预览宽度：先按可用区域撑满，再乘用户缩放。
   *
   * 比例尺用的是**基准比例**（SIZES 里的 w/h），不是延展后的实际高度。
   *
   * 这一点我想反了两次，记下来：
   *
   *   第一次改：用实际画布比例（1920×1417）去算，想让整张图刚好可见。
   *   结果加一块内容，画布变高，宽度就跟着缩窄 —— 从 700px 掉到 433px。
   *   用户在编辑，字突然变小一圈，而且每加一块就再小一圈。
   *
   *   正确做法：**宽度锚死，延展只发生在纵向**。
   *   于是"加内容"这件事的表现是画布往下长、下面多出一截要滚动，
   *   而上面的字一个像素都没变小。这才叫自动延展，不是自动缩小。
   *
   * 超长的那部分交给 .stage 的纵向滚动（见 style.css 里的 align-content）。
   */
  function previewWidth() {
    const stage = $('.stage-body');
    const size = currentSize();

    // 减掉 stage-body 自身的内边距，避免把 padding 又算进可用空间
    const cs = getComputedStyle(stage);
    const padX = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
    const padY = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);

    // clientWidth/Height 已排除滚动条
    const availW = stage.clientWidth - padX;
    const availH = stage.clientHeight - padY;

    // 按基准比例算「整张基准图刚好可见」的宽度，延展后**保持不变**
    const fitW = Math.min(availW, availH * (size.w / size.h));
    // 滑块 100 = 刚好撑满可用区域
    return Math.max(220, Math.round(fitW * zoom));
  }

  function renderAll() {
    C.ensureBlocks(week);
    renderDocPick();
    renderWeekLabel();
    renderEvent();
    renderDayList();
    renderBlocks();
    renderSizeTabs();
    renderLayouts();
    renderThemes();
    renderColors();
    renderSegs();
    renderBgBox();
    renderPortraitBox();
    renderGuard();
    renderCanvas();
    renderTopFields();
    renderDocChrome();
  }

  /**
   * 跟着文档类型一起变的界面外壳：区块标题、活动区。
   *
   * 活动（生日回之类）不是周表专属 —— 「新作首发」「联动预告」
   * 在公告和宣传里同样是这期的旗帜。所以不再对非周表直接隐藏，
   * 而是按类型换措辞：周表说「本周活动」，别的说「这期的活动」。
   *
   * 有一处必须藏：生活分享。它是最轻的随笔，挂着「10 万粉纪念」
   * 角标反而怪。藏的是界面，数据仍然留着 —— 切回别的类型立刻回来。
   */
  function renderDocChrome() {
    const doc = C.docOf(week.doc);
    const isWeekly = doc.key === 'weekly';
    const isLife = doc.key === 'life';

    const h = $('#rowsHeading');
    if (h) h.textContent = isWeekly ? '本周七天' : doc.blockLabel;

    const es = $('#eventSect');
    if (es) es.style.display = isLife ? 'none' : '';
    const eh = $('#eventHeading');
    if (eh) eh.textContent = isWeekly ? '本周活动' : '这期的活动';
    const em = $('#eventMini');
    if (em) {
      // 生活分享没有活动区，这句提示也就没意义
      em.textContent = isLife ? '' : '整期维度，最多一个';
      em.style.display = isLife ? 'none' : '';
    }

    const ta = $('#btnToggleAll');
    if (ta) ta.title = `一次展开/收起全部 ${week.days.length} 条`;

    /*
     * 增删行只在非周表文档出现。
     *
     * 周表跟星期一一对应，7 行是它的定义，不是默认值；
     * 多一行没有「周八」可以写，少一行就没有周日。
     * 所以那排按钮直接藏掉，而不是留着让用户点了发现没反应。
     */
    const bar = $('#rowBar');
    if (bar) bar.style.display = isWeekly ? 'none' : '';

    const addBtn = $('#btnAddRow');
    const delBtn = $('#btnDelRow');
    const hint = $('#rowHint');
    if (addBtn) addBtn.disabled = !C.canAddRow(week);
    if (delBtn) delBtn.disabled = !C.canRemoveRow(week);
    if (hint) {
      const n = week.days.length;
      hint.textContent = n >= C.MAX_ROWS ? `已到上限 ${C.MAX_ROWS} 条`
        : (n <= C.MIN_ROWS ? '至少留 1 条' : `共 ${n} 条`);
    }
  }

  let renderSeq = 0;

  /*
   * 版式切换的淡入动效。
   *
   * --- 为什么会有这个 ---
   * 用户：「版式里面"列表条""宫格卡""极简排版"切换也没动效了。」
   *
   * 原来版式按钮的 .layout 连 transition 都没写（主题按钮有，
   * 版式按钮漏了），所以点下去边框和高亮是"啪"地跳过去。
   * 而画布那边更彻底 —— renderCanvas 每次 innerHTML='' 重建 canvas，
   * 新旧之间没有任何过渡，看起来就是闪一下。
   *
   * 这里做两件事：
   *   ① 画布换了内容就淡入（0.18s，够察觉但不拖慢连续拖滑杆）
   *   ② 版式/主题按钮的边框、阴影在 CSS 里补上 transition
   *
   * 注意**不能**给 .canvas 常驻 animation，否则每次拖滑杆重绘都会闪 ——
   * 那是几十毫秒一次的频率，淡入会变成"抖"。所以只在 layout 变了的时候触发。
   */
  let lastPaintedLayout = '';

  /*
   * 淡入动画的轮次令牌。
   *
   * 快速连切版式时，上一轮挂的兜底定时器还活着，一到点会把这一轮
   * 刚加上的 fade-in 类摘掉 —— 表现就是"第二次切没动画"。
   * 每启动一轮就 +1，回调执行前对号码，不是最新的就放弃。
   */
  let fadeToken = 0;

  /*
   * 切「深」之前的配色快照，给「浅」还原用。
   *
   * 放在模块作用域而不是 week 上：week 会被序列化进 weeks.json，
   * 这是个纯 UI 临时量，不能污染用户数据文件。
   *
   * 带上 snapshotFor（那一周的 start）一起存，取用前先核对：
   * 换周表的地方有十来处（新建、切周、导入、撤销…），
   * 与其在每一处都记得清空（必漏），不如让快照自己认出"这已经不是
   * 同一周了"。判据用周次，不用对象引用 —— 撤销/重做会换对象但周次没变，
   * 那种情况下快照仍然有效。
   */
  let colorsBeforeDark = null;
  let colorsBeforeDarkFor = '';

  /*
   * 重绘的"合并调度"。
   *
   * --- 用户：「没必要每拖一次就瞬间渲染一下，感觉是渲染频率过高了。
   *             可以轻度调低，只要人眼感觉不出来就行。」 ---
   *
   * 拖滑杆时 input 事件的节奏由人手决定，实测 40 步/840ms ≈ 每 21ms 一次，
   * 而重绘一次只要 1ms。也就是说有大量重绘是白做的 —— 两次重绘之间
   * 只差了一个像素的透明度，肉眼根本分辨不出来。
   *
   * 这里改成"每帧最多画一次"：同一帧内来多少个请求都只记一个待办，
   * 下一个 rAF 里画最新的那一版。
   *
   * 为什么用 rAF 而不是 setTimeout(…, 32)：
   *   rAF 天然对齐屏幕刷新，画完正好赶上这一帧合成，
   *   不会出现"画完了但要等半帧才上屏"的错位感。
   *   而固定 ms 延迟在不同刷新率（60/120/165Hz）下手感不一致。
   *
   * 为什么合并是安全的：renderCanvas 每次都从 week 的**当前**状态
   * 全量重绘，不依赖上一次的结果。所以中间的版本跳过去，结局一模一样。
   * 只有"淡入动画"那次切换不能合并 —— 但那个是点击，一次就一次。
   */
  let rafPaint = 0;

  function scheduleCanvas() {
    if (rafPaint) return;              // 已有待办，最后一版自然会画到
    rafPaint = requestAnimationFrame(() => {
      rafPaint = 0;
      renderCanvas();
    });
  }

  async function renderCanvas() {
    /*
     * 合并：拖滑杆这类高频场景走这里，一帧最多画一次。
     *
     * 例外 —— 版式切换要立刻画，因为紧接着要加淡入类：
     * 如果推迟到下一帧，"类加上去"和"画布换内容"就不同步了，
     * 会出现"新内容已经淡入完了、旧内容才被替换"的错位。
     */
    const host = $('#canvasHost');
    const w = previewWidth();
    const seq = ++renderSeq;
    const res = await E.render(host, week, sizeId, w);
    // 快速连续改动时，丢弃过期结果，避免闪烁与错序
    if (seq !== renderSeq) return;
    lastRender = res;

    /*
     * 只在**版式真的换了**的时候淡入。
     *
     * 判据用 layout 而不是"每次都放"：拖滑杆、改文字、调颜色都会走
     * renderCanvas，那些场景下用户要的是"跟着我的手实时变"，
     * 一旦有淡入就成了延迟感。而换版式是一次性动作，值得一个过渡。
     *
     * --- 用户说"还是没有一个动画效果"，实测却在跑 ---
     *
     * 老版本 opacity 0.2 → 1 是真的发生了，但容器和画布都是白底，
     * 白淡入白 —— 只剩下几行细字在动，0.18s 根本察觉不到。
     * 现在 CSS 里让容器在动画期间垫一层浅灰（见 wssFadeIn 那段），
     * 画布从灰底浮上来，对比度才够。
     *
     * 代价是灰底必须跟着类名走，所以动画一结束就把类摘掉 ——
     * 不摘的话 animation-fill-mode:both 会让最后一帧常驻，
     * 容器永远停在浅灰上，静止时看着像"加载失败的底板"。
     */
    const cv = host.querySelector('canvas');
    if (cv) {
      if (lastPaintedLayout && lastPaintedLayout !== week.layout) {
        cv.classList.remove('fade-in');
        // 强制回流，否则连续切两次版式时第二次不会重新触发动画
        void cv.offsetWidth;
        cv.classList.add('fade-in');

        /*
         * 用递增令牌管住"谁有权摘类"。
         *
         * --- 这里踩了个自己挖的坑 ---
         *
         * 兜底定时器、animationend 都挂在这块 canvas 上。快速连切两次时，
         * 上一次抛出去的定时器还活着，它一到点就把**这一次**刚加上的类
         * 摘掉了 —— 表现就是"第二次没动画"。实测 animationName=none。
         *
         * 令牌的作用：谁启动的这一轮，就记下号码；回调执行时先对照，
         * 号码不是最新的就直接放弃。这样旧轮次的定时器变成空操作。
         */
        const myToken = ++fadeToken;
        const drop = () => {
          if (myToken !== fadeToken) return;
          cv.classList.remove('fade-in');
        };
        cv.addEventListener('animationend', drop, { once: true });
        /*
         * 兜底 900ms。
         *
         * 这个定时器是给"animationend 根本没来"准备的（比如系统开了
         * 减少动态效果，CSS 里 animation:none，事件永远不会触发）。
         * 之所以不贴着 260ms 设：正常情况下的定时器会和 animationend
         * 抢着执行，而下一轮切换如果落在这个窗口里，新类会被上一轮摘掉。
         * 900ms 远大于动画时长，中间足够用户再点一次而不撞上。
         */
        setTimeout(drop, 900);
      }
      lastPaintedLayout = week.layout;
    }

    renderCanvasMeta();
  }

  function renderWeekLabel() {
    const s = new Date(week.start + 'T00:00:00');
    const e = new Date(week.end + 'T00:00:00');
    $('#wkLabel').textContent =
      `${s.getFullYear()}.${C.dateRangeText(week)}　${C.weekNumber(week)}`;
  }

  function renderTopFields() {
    $('#inTitle').value = week.title || '';
    $('#inHandle').value = week.handle || '';
    $('#inSubtitle').value = week.subtitle || '';
    $('#inTz').value = week.timezoneNote || '';
  }

  /* ---------------------------------------------------------------- 七天列表 */

  /**
   * 摘要尾巴上的「共 N 场」标记。
   *
   * 列表收起时只看一行摘要，不给这个标记的话，用户会以为
   * 那天只排了一场 —— 而后面的场次在图里是画出来的，两边对不上。
   */
  function multiMark(d) {
    const n = C.entryCount(d);
    if (!(n > 1) || d.off) return '';
    return `<span class="multi-mark">共 ${n} 场</span>`;
  }

  /** 摘要正文：第一场的时间 + 标题，多场时补一句"还有几场" */
  function summaryOf(d) {
    const list = C.rowEntries(d);
    if (!list.length) return '还没排';
    const first = list[0];
    const t = C.typeOf(first.type, first.typeText);
    return String(first.title || '').trim() || t.text;
  }

  /**
   * 时间输入框该不该标红。
   *
   * 抽成函数而不是两处各写一遍，是因为这个判断必须**只有一个答案**：
   *   - renderDayList 首次渲染时用它
   *   - touch() 之后 refreshDaySummaries 用它
   * 两处各写一套的话，早晚会出现"首屏是对的、改一下就错了"这种
   * 只在特定操作序列下才复现的 bug —— 用户报的就是这一类。
   *
   * 判据也只有一条：**这一场自己有没有一个能过关的时间**。
   *   - 文档没有时间列（公告/生活分享/清单）→ 永远不红
   *   - 这一天标了「休」→ 不红（休息本来就没有开播时间）
   *   - 这一场是纯文字（用户自己把时间框删了，只留一行字）→ 不红，
   *     因为时间写在文字里了，不该拿输入框去指责它
   *   - 其余情况，时间为空或不是 HH:MM → 红
   *
   * 注意这里读的是**数据**（entry.time），不是输入框里的字符串。
   * 读 DOM 的话，一天两场时就分不清哪张卡对应哪一场了。
   */
  function timeNeedsErr(week, d, entry) {
    if (!C.docUsesTime(week)) return false;
    if (d.off) return false;
    const raw = String((entry && entry.type) || '');
    if (raw === 'text') return false;
    return !/^([01]\d|2[0-3]):[0-5]\d$/.test(String((entry && entry.time) || ''));
  }

  /**
   * 把「这一行有什么问题」同步到展开体里的每一处显示。
   *
   * 之前这是散在两处的：底部提示行在 renderDayList 里写死一次，
   * 输入框红框在渲染时判一次。于是 touch()（只重绘、不重建列表）
   * 之后这两样都停在旧状态 —— 用户填了 20:00，画布更新了、
   * 顶部摘要也更新了，可底下还写着「✕ 没填开播时间」，框还红着。
   * 一收一展就好了，因为那是全量重建。
   *
   * 现在收成这一个函数，两条渲染路径都调它，就不会再各说各话。
   */
  function syncEntryErrorMarks(node, d) {
    const issues = C.rowIssues(week, d);
    const errs = issues.filter(x => x.level === 'error');

    // 底部那行提示
    const status = node.querySelector('.day-status');
    if (status) {
      if (issues.length) {
        status.className = 'hintline day-status ' + (errs.length ? 'bad' : 'warn');
        status.textContent = (errs.length ? '✕ ' : '! ') + issues[0].msg;
      } else {
        status.className = 'hintline day-status';
        status.textContent = '✓ 这一行没问题';
      }
    }

    /*
     * 红框按卡片逐张算，不看"这一天总共几条错"。
     *
     * 一天两场时，第 2 场没填时间不该让第 1 场的框变红 —— 那是
     * 最容易让人以为自己填错的一种提示。所以按条目索引对齐卡片，
     * 而不是"有错就全红"。
     */
    const entries = C.rowEntries(d);
    node.querySelectorAll('.entry-card').forEach((card, k) => {
      const inp = card.querySelector('[data-role="time"]');
      if (!inp) return;
      inp.classList.toggle('err', timeNeedsErr(week, d, entries[k]));
    });
  }

  /* ---------------------------------------------------------------- 时间字段 */

  /**
   * 时间选择浮层。
   *
   * 为什么不是 <input type="time">：系统控件在 WebView2 里长得像 Windows 设置面板，
   * 和整页的浅色圆角风格完全不搭；而且它没法带「+2 小时」这种快捷项 ——
   * 那才是这个场景真正省事的东西（谁排周表是逐分钟数的？）。
   *
   * 所以自己叠一个：上面一行「确定 / 清除」，下面两列滚动（小时、分钟），
   * 再下面一排常用时长。点一下就落数据，不用点确定。
   */
  let timePop = null;      // { el, close() }
  let timePopOwner = null; // 当前打开浮层的输入框

  function closeTimePop() {
    if (timePop) {
      timePop.el.remove();
      document.removeEventListener('mousedown', timePop.onDocDown, true);
      timePop = null;
      timePopOwner = null;
    }
  }

  /**
   * 打开时间选择浮层。
   *
   * @param {{get:()=>string, set:(v:string)=>void, el:HTMLElement}} target
   */
  function openTimePop(anchor, getVal, setVal, opts) {
    closeTimePop();
    const o = opts || {};

    const el = document.createElement('div');
    el.className = 'timepop';

    // 顶部：当前值 + 清除
    const head = document.createElement('div');
    head.className = 'timepop-head';
    const cur = document.createElement('span');
    cur.className = 'timepop-cur';
    cur.textContent = getVal() || '--:--';
    head.appendChild(cur);
    const clr = document.createElement('button');
    clr.type = 'button';
    clr.className = 'timepop-clear';
    clr.textContent = '清除';
    clr.onclick = () => { setVal(''); closeTimePop(); };
    head.appendChild(clr);
    el.appendChild(head);

    /*
     * 两列滚轮。
     *
     * 小时 0~23、分钟按 5 分一档。为什么分钟不是 1 分一档：
     * 60 个按钮排下来要滚半天，而周表里 19:37 这种时间几乎不存在。
     * 真要精确到分，输入框直接打字就行 —— 两条路都留着。
     */
    const cols = document.createElement('div');
    cols.className = 'timepop-cols';

    const mkCol = (vals, unit) => {
      const col = document.createElement('div');
      col.className = 'timepop-col';
      vals.forEach(v => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'timepop-cell';
        b.dataset.v = String(v);
        b.textContent = String(v).padStart(2, '0');
        b.onclick = () => {
          const now = getVal() || '20:00';
          const [h, m] = now.split(':');
          const next = unit === 'h'
            ? String(v).padStart(2, '0') + ':' + (m || '00')
            : (h || '20') + ':' + String(v).padStart(2, '0');
          setVal(next);
          cur.textContent = next;
          syncCells();
        };
        col.appendChild(b);
      });
      return col;
    };

    const hourVals = []; for (let i = 0; i < 24; i++) hourVals.push(i);
    const minVals = []; for (let i = 0; i < 60; i += 5) minVals.push(i);
    cols.appendChild(mkCol(hourVals, 'h'));
    cols.appendChild(mkCol(minVals, 'm'));
    el.appendChild(cols);

    function syncCells() {
      const v = getVal();
      const [h, m] = (v || '').split(':');
      el.querySelectorAll('.timepop-cell').forEach(c => {
        const val = Number(c.dataset.v);
        const isHour = val < 24 && c.parentNode === cols.children[0];
        const on = isHour ? Number(h) === val : Number(m) === val;
        c.classList.toggle('on', on && !!v);
      });
    }
    syncCells();

    /* 常用时长：点一下 = 用当前开播时间 + 这个时长算出下播时间 */
    if (o.durations && o.durations.length) {
      const dwrap = document.createElement('div');
      dwrap.className = 'timepop-durs';
      const lab = document.createElement('span');
      lab.className = 'timepop-durlab';
      lab.textContent = '常用时长';
      dwrap.appendChild(lab);
      o.durations.forEach(min => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'timepop-dur';
        b.textContent = C.durationText(min);
        b.onclick = () => { if (o.onPickDur) o.onPickDur(min); closeTimePop(); };
        dwrap.appendChild(b);
      });
      el.appendChild(dwrap);
    }

    // 定位到输入框下方；靠近右边界就往左收，靠近底部就往上翻
    document.body.appendChild(el);
    const r = anchor.getBoundingClientRect();
    const pw = el.offsetWidth, ph = el.offsetHeight;
    let left = r.left;
    if (left + pw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pw - 8);
    let top = r.bottom + 4;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 4);
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';

    // 点别处关掉。用捕获阶段，免得被上层 stopPropagation 挡住
    const onDocDown = e => {
      if (el.contains(e.target) || anchor.contains(e.target)) return;
      closeTimePop();
    };
    document.addEventListener('mousedown', onDocDown, true);

    timePop = { el, onDocDown };
    timePopOwner = anchor;
  }

  /** 输入框里的时间文本归一：支持 930 / 09:30 / 0930 */
  function normTimeInput(raw) {
    let v = String(raw || '').replace(/[^\d:]/g, '');
    if (/^\d{3,4}$/.test(v)) v = v.slice(0, 2) + ':' + v.slice(2, 4);
    if (/^\d{1,2}$/.test(v)) v = v.padStart(2, '0') + ':00';
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(v);
    return m ? m[1].padStart(2, '0') + ':' + m[2] : v;
  }

  /**
   * 时间字段：开播 → 下播，加时长快捷。
   *
   * 布局是「[开播] → [下播] [时长徽章]」，一行放下。
   * 时长徽章不是输入项，是**只读的推算结果** —— 让人一眼知道这场多久，
   * 不用自己减。点它没反应，免得用户以为能直接改（要改就改下播时间）。
   */
  function buildTimeField(target, firstCard, isWeekly) {
    const wrap = document.createElement('div');
    wrap.className = 'field timefield';
    wrap.style.marginBottom = '0';

    const labelTxt = isWeekly ? (firstCard ? '开播 / 下播' : '这场时间') : '时间';
    const lab = document.createElement('label');
    lab.textContent = labelTxt;
    wrap.appendChild(lab);

    const row = document.createElement('div');
    row.className = 'timefield-row';

    /* --- 开播 --- */
    const iStart = document.createElement('input');
    iStart.className = 'input input-time';
    iStart.dataset.role = 'time';
    iStart.placeholder = '20:00';
    iStart.value = target.time || '';
    iStart.maxLength = 5;
    iStart.title = '开播时间，可直接输入 2000 或点右侧选';

    /* --- 箭头 --- */
    const arrow = document.createElement('span');
    arrow.className = 'timefield-arrow';
    arrow.textContent = '→';

    /* --- 下播 --- */
    const iEnd = document.createElement('input');
    iEnd.className = 'input input-time';
    iEnd.dataset.role = 'endTime';
    iEnd.placeholder = '下播';
    iEnd.value = target.endTime || '';
    iEnd.maxLength = 5;
    iEnd.title = '下播时间（可留空，只写开播）';

    /* --- 时长徽章（只读） --- */
    const durTag = document.createElement('span');
    durTag.className = 'timefield-dur';

    function paintDur() {
      const d = C.durationMin(target);
      if (d == null) { durTag.textContent = ''; durTag.classList.add('is-empty'); return; }
      if (d <= 0) { durTag.textContent = '?'; durTag.classList.remove('is-empty'); return; }
      durTag.textContent = C.durationText(d);
      durTag.classList.remove('is-empty');
    }
    paintDur();

    iStart.oninput = e => {
      const v = normTimeInput(e.target.value);
      e.target.value = v;
      target.time = v;
      /*
       * 开播时间改了、下播时间还是空的，就**顺手补一个默认下播**。
       *
       * 理由：填完开播马上就该知道"播多久"。这里不补的话，
       * 下播框永远是空的，用户得自己去点时长按钮 —— 多一步。
       * 补的是常用时长里的第一个（默认 1 小时），随时能改。
       */
      paintDur();
      touch();
    };
    iStart.onclick = () => {
      openTimePop(iStart, () => target.time || '',
        v => { target.time = v; iStart.value = v; paintDur(); touch(); },
        {
          durations: C.loadDurations(),
          onPickDur: min => {
            // 选时长时若没有开播时间，先按 20:00 起算，省得"点了没反应"
            if (!target.time) { target.time = '20:00'; iStart.value = '20:00'; }
            const end = C.addDuration(target.time, min);
            target.endTime = end;
            iEnd.value = end;
            paintDur();
            touch();
          }
        });
    };
    iStart.onfocus = () => { closeTimePop(); };

    iEnd.oninput = e => {
      const v = normTimeInput(e.target.value);
      e.target.value = v;
      target.endTime = v;
      paintDur();
      touch();
    };
    iEnd.onclick = () => {
      openTimePop(iEnd, () => target.endTime || '',
        v => { target.endTime = v; iEnd.value = v; paintDur(); touch(); },
        { durations: C.loadDurations() });
    };
    iEnd.onfocus = () => { closeTimePop(); };

    row.appendChild(iStart);
    row.appendChild(arrow);
    row.appendChild(iEnd);
    row.appendChild(durTag);
    wrap.appendChild(row);

    /*
     * 时长快捷条：点一下就用「开播 + 时长」算出下播。
     * 放在字段下面而不是塞进浮层，是因为这是**最高频**的动作 ——
     * 排一周七天的表，七次都要用，不该多点一次开浮层。
     */
    const quick = document.createElement('div');
    quick.className = 'timefield-quick';
    const durs = C.loadDurations();
    durs.slice(0, 4).forEach(min => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'durbtn';
      b.textContent = '+' + C.durationText(min);
      b.title = '按开播时间往后加 ' + C.durationText(min);
      b.onclick = () => {
        if (!target.time) {
          target.time = '20:00';
          iStart.value = '20:00';
        }
        const end = C.addDuration(target.time, min);
        target.endTime = end;
        iEnd.value = end;
        paintDur();
        touch();
      };
      quick.appendChild(b);
    });

    // 更多：打开常用时长的管理（在弹层里增删改）
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'durbtn is-more';
    more.textContent = '⋯';
    more.title = '管理常用时长';
    more.onclick = e => { e.preventDefault(); openDurManager(more); };
    quick.appendChild(more);

    wrap.appendChild(quick);
    return wrap;
  }

  /* ---------------------------------------------------------------- 复制到其他天 */

  /**
   * 「把这天复制到哪几天」。
   *
   * 交互刻意做成**多选 + 一次确认**，而不是"复制到明天"这种单步按钮：
   * 真实用法是"周一的排法，周三周四全照搬"，一次选两天比点两次省事，
   * 而且顺序上不会出现"复制到周三之后、原周二又被改了"这种混乱。
   */
  function openCopyDayPop(anchor, fromIdx) {
    closeTimePop();
    const el = document.createElement('div');
    el.className = 'timepop copypop';

    const head = document.createElement('div');
    head.className = 'timepop-head';
    const fromLabel = C.rowLabelLong(week, fromIdx) || ('第 ' + (fromIdx + 1) + ' 天');
    head.innerHTML = `<span class="timepop-cur">复制「${escapeHtml(fromLabel)}」到</span>`;
    el.appendChild(head);

    const list = document.createElement('div');
    list.className = 'copypop-list';

    const picked = new Set();
    week.days.forEach((d, i) => {
      if (i === fromIdx) return;                 // 自己不用复制
      const row = document.createElement('label');
      row.className = 'copypop-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.onchange = () => { if (cb.checked) picked.add(i); else picked.delete(i); };
      row.appendChild(cb);
      const nm = document.createElement('span');
      nm.className = 'copypop-name';
      nm.textContent = C.rowLabelLong(week, i) || ('第 ' + (i + 1) + ' 天');
      row.appendChild(nm);

      // 标出"这天已经有内容"，避免用户糊里糊涂覆盖掉
      const has = C.rowHasContent(d) && !d.off;
      const tag = document.createElement('span');
      tag.className = 'copypop-tag' + (has ? ' is-full' : '');
      tag.textContent = d.off ? '休息中' : (has ? '已有内容' : '空');
      row.appendChild(tag);

      list.appendChild(row);
    });
    el.appendChild(list);

    const acts = document.createElement('div');
    acts.className = 'copypop-acts';
    const btnAll = document.createElement('button');
    btnAll.type = 'button';
    btnAll.className = 'btn sm ghost';
    btnAll.textContent = '全选';
    btnAll.onclick = () => {
      const boxes = Array.from(list.querySelectorAll('input'));
      const allOn = boxes.every(b => b.checked);
      boxes.forEach(b => {
        b.checked = !allOn;
        const i = Number(b.dataset.i);
        if (b.checked) picked.add(i); else picked.delete(i);
      });
      btnAll.textContent = allOn ? '全选' : '全不选';
    };
    acts.appendChild(btnAll);

    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'btn sm primary';
    go.textContent = '复制';
    go.onclick = () => {
      if (!picked.size) { toast('先勾选要复制到哪几天'); return; }
      const from = week.days[fromIdx];
      let n = 0;
      picked.forEach(i => {
        if (C.copyDayInto(from, week.days[i])) n++;
      });
      closeTimePop();
      renderAll();
      touch();
      markDirty();
      toast(`已复制到 ${n} 天`);
    };
    acts.appendChild(go);
    el.appendChild(acts);

    document.body.appendChild(el);
    // 勾选框的 dataset 要在 append 之后补，避免被 innerHTML 重建覆盖
    Array.from(list.querySelectorAll('input')).forEach((b, k) => {
      const idx = week.days.map((_, i) => i).filter(i => i !== fromIdx)[k];
      b.dataset.i = String(idx);
    });

    positionPop(el, anchor);

    const onDocDown = e => {
      if (el.contains(e.target) || anchor.contains(e.target)) return;
      closeTimePop();
    };
    document.addEventListener('mousedown', onDocDown, true);
    timePop = { el, onDocDown };
  }

  /** 浮层定位：优先右下方，靠边就翻转。抽出共用，免得三处各写一遍。 */
  function positionPop(el, anchor) {
    const r = anchor.getBoundingClientRect();
    const pw = el.offsetWidth, ph = el.offsetHeight;
    let left = r.left;
    if (left + pw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - pw - 8);
    let top = r.bottom + 4;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 4);
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  /* ---------------------------------------------------------------- 模版 */

  /**
   * 模版面板：存一份 / 套一份 / 删一份。
   *
   * 为什么不自动保存模版：模版列表一旦自动累积，很快就变成一堆
   * 「未命名」谁也认不出。显式命名 + 显式套用，虽然多一步，
   * 但用户知道自己在干什么。
   */
  function openTemplatePop(anchor) {
    closeTimePop();
    const el = document.createElement('div');
    el.className = 'timepop tplpop';

    const head = document.createElement('div');
    head.className = 'timepop-head';
    head.innerHTML = '<span class="timepop-cur">模版</span>';
    el.appendChild(head);

    /* 存：一行输入 + 按钮 */
    const saveRow = document.createElement('div');
    saveRow.className = 'tpl-save';
    const inp = document.createElement('input');
    inp.className = 'input';
    inp.placeholder = '给这份起个名字';
    inp.maxLength = 16;
    // 起手给一个能用的默认名，省得每次从空白想
    const d0 = new Date(week.start + 'T00:00:00');
    inp.value = String(week.title || '').trim()
      || ((d0.getMonth() + 1) + '月' + d0.getDate() + '日那周');
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn sm primary';
    saveBtn.textContent = '存为模版';
    saveRow.appendChild(inp);
    saveRow.appendChild(saveBtn);
    el.appendChild(saveRow);

    const list = document.createElement('div');
    list.className = 'tpl-list';
    el.appendChild(list);

    const render = () => {
      list.innerHTML = '';
      const tpls = C.loadTemplates();
      if (!tpls.length) {
        const e = document.createElement('div');
        e.className = 'hintline';
        e.textContent = '还没有模版。把常用的一周存下来，下次直接套用。';
        list.appendChild(e);
        return;
      }
      tpls.forEach(t => {
        const row = document.createElement('div');
        row.className = 'tpl-row';
        const nm = document.createElement('span');
        nm.className = 'tpl-name';
        nm.textContent = t.name;
        nm.title = t.name;
        row.appendChild(nm);

        const nDays = (t.week && t.week.days) ? t.week.days.length : 0;
        const meta = document.createElement('span');
        meta.className = 'tpl-meta';
        meta.textContent = nDays + ' 天';
        row.appendChild(meta);

        const use = document.createElement('button');
        use.type = 'button';
        use.className = 'tpl-act';
        use.textContent = '套用';
        use.onclick = () => {
          if (!confirm(`套用「${t.name}」？当前这一周的内容会被替换。`)) return;
          const next = C.applyTemplate(t, week);
          if (!next) { toast('这个模版坏了'); return; }
          week = next;
          openDow = -1;
          closeTimePop();
          renderAll();
          touch();
          markDirty();
          toast('已套用模版');
        };
        row.appendChild(use);

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'tpl-act is-del';
        del.textContent = '×';
        del.title = '删掉这个模版';
        del.onclick = () => {
          if (!confirm(`删除模版「${t.name}」？`)) return;
          C.saveTemplates(C.loadTemplates().filter(x => x.id !== t.id));
          render();
        };
        row.appendChild(del);

        list.appendChild(row);
      });
    };
    render();

    saveBtn.onclick = () => {
      const name = String(inp.value || '').trim();
      if (!name) { toast('起个名字再存'); inp.focus(); return; }
      const list0 = C.loadTemplates();
      // 同名覆盖，而不是堆两个一模一样的 —— 用户改完再存是常见操作
      const exist = list0.findIndex(x => x.name === name);
      const t = C.makeTemplate(name, week);
      if (exist >= 0) { t.id = list0[exist].id; list0[exist] = t; }
      else list0.push(t);
      C.saveTemplates(list0);
      render();
      toast(exist >= 0 ? '已更新模版' : '已存为模版');
    };

    document.body.appendChild(el);
    positionPop(el, anchor);

    const onDocDown = e => {
      if (el.contains(e.target) || anchor.contains(e.target)) return;
      closeTimePop();
    };
    document.addEventListener('mousedown', onDocDown, true);
    timePop = { el, onDocDown };
  }

  /* ---------------------------------------------------------------- 常用时长管理 */

  /**
   * 常用时长的增删改。
   *
   * 直接改 localStorage 再重画整个列表：这个操作频率极低（一个月调一次），
   * 没必要为它做增量更新 —— 增量更新反而更容易和"正在编辑的输入框"打架。
   */
  function openDurManager(anchor) {
    closeTimePop();
    const el = document.createElement('div');
    el.className = 'timepop durmgr';

    const head = document.createElement('div');
    head.className = 'timepop-head';
    head.innerHTML = '<span class="timepop-cur">常用直播时长</span>';
    el.appendChild(head);

    const list = document.createElement('div');
    list.className = 'durmgr-list';
    el.appendChild(list);

    const render = () => {
      list.innerHTML = '';
      const durs = C.loadDurations();
      if (!durs.length) {
        const e = document.createElement('div');
        e.className = 'hintline';
        e.textContent = '还没有常用时长，下面加一个';
        list.appendChild(e);
      }
      durs.forEach(min => {
        const rowEl = document.createElement('div');
        rowEl.className = 'durmgr-row';
        const t = document.createElement('span');
        t.className = 'durmgr-txt';
        t.textContent = C.durationText(min);
        rowEl.appendChild(t);

        // 改：直接点数字，就地编辑成"几小时几分"
        const ed = document.createElement('button');
        ed.type = 'button';
        ed.className = 'durmgr-act';
        ed.textContent = '改';
        ed.onclick = () => {
          const hh = Math.floor(min / 60), mm = min % 60;
          rowEl.innerHTML = '';
          const ih = document.createElement('input');
          ih.className = 'input input-mini'; ih.type = 'number';
          ih.min = '0'; ih.max = '12'; ih.value = String(hh);
          const im = document.createElement('input');
          im.className = 'input input-mini'; im.type = 'number';
          im.min = '0'; im.max = '59'; im.value = String(mm);
          const ok = document.createElement('button');
          ok.type = 'button'; ok.className = 'durmgr-act is-ok'; ok.textContent = '存';
          ok.onclick = () => {
            const v = Math.max(0, Math.min(720, (Number(ih.value) || 0) * 60 + (Number(im.value) || 0)));
            const next = C.loadDurations().filter(x => x !== min);
            if (v > 0) next.push(v);
            C.saveDurations(next);
            render();
            renderQuickRefresh();
          };
          rowEl.appendChild(ih);
          rowEl.appendChild(document.createTextNode('时'));
          rowEl.appendChild(im);
          rowEl.appendChild(document.createTextNode('分'));
          rowEl.appendChild(ok);
          ih.focus(); ih.select();
        };
        rowEl.appendChild(ed);

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'durmgr-act is-del';
        del.textContent = '×';
        del.title = '删掉这个';
        del.onclick = () => {
          C.saveDurations(C.loadDurations().filter(x => x !== min));
          render();
          renderQuickRefresh();
        };
        rowEl.appendChild(del);
        list.appendChild(rowEl);
      });
    };
    render();

    /* 新增：时 + 分两个小输入 + 一个「加」 */
    const addRow = document.createElement('div');
    addRow.className = 'durmgr-add';
    const ah = document.createElement('input');
    ah.className = 'input input-mini'; ah.type = 'number';
    ah.min = '0'; ah.max = '12'; ah.value = '3'; ah.title = '小时';
    const am = document.createElement('input');
    am.className = 'input input-mini'; am.type = 'number';
    am.min = '0'; am.max = '59'; am.value = '0'; am.title = '分钟';
    const ab = document.createElement('button');
    ab.type = 'button';
    ab.className = 'btn sm';
    ab.textContent = '＋ 加一条';
    ab.onclick = () => {
      const v = (Number(ah.value) || 0) * 60 + (Number(am.value) || 0);
      if (!(v > 0) || v > 720) return;
      const next = C.loadDurations();
      next.push(v);
      C.saveDurations(next);
      render();
      renderQuickRefresh();
    };
    addRow.appendChild(document.createTextNode('新增'));
    addRow.appendChild(ah);
    addRow.appendChild(document.createTextNode('时'));
    addRow.appendChild(am);
    addRow.appendChild(document.createTextNode('分'));
    addRow.appendChild(ab);
    el.appendChild(addRow);

    document.body.appendChild(el);
    const r = anchor.getBoundingClientRect();
    const pw = el.offsetWidth, ph = el.offsetHeight;
    let left = Math.min(r.left, window.innerWidth - pw - 8);
    let top = r.bottom + 4;
    if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 4);
    el.style.left = Math.round(Math.max(8, left)) + 'px';
    el.style.top = Math.round(top) + 'px';

    const onDocDown = e => {
      if (el.contains(e.target) || anchor.contains(e.target)) return;
      closeTimePop();
    };
    document.addEventListener('mousedown', onDocDown, true);
    timePop = { el, onDocDown };
  }

  /**
   * 时长改完之后，把左栏里所有快捷条重画一遍。
   *
   * 只重画快捷条，不重建整个列表 —— 列表里有用户正在打的字，
   * 重建会丢焦点。快捷条是纯派生 UI，重画它没有任何副作用。
   */
  function renderQuickRefresh() {
    $$('#dayList .timefield-quick').forEach(q => {
      const durs = C.loadDurations();
      // 只留按钮，重建
      q.innerHTML = '';
      durs.slice(0, 4).forEach(min => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'durbtn';
        b.textContent = '+' + C.durationText(min);
        b.onclick = () => applyDur(min, q);
        q.appendChild(b);
      });
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'durbtn is-more';
      more.textContent = '⋯';
      more.title = '管理常用时长';
      more.onclick = e => { e.preventDefault(); openDurManager(more); };
      q.appendChild(more);
    });
  }

  /** 快捷时长按钮的落地逻辑（重画后走这里，和初次创建时一致） */
  function applyDur(min, qEl) {
    /*
     * 找到这个快捷条所属的场次：沿 DOM 往上走到 .entry-card，
     * 再用序号在当天的 sessions 里取回数据对象。
     * 这样就不用在 DOM 上挂一堆闭包，重建快捷条后行为仍然正确。
     */
    const card = qEl.closest('.entry-card');
    const dayEl = qEl.closest('.day');
    if (!card || !dayEl) return;
    const allCards = Array.from(dayEl.querySelectorAll('.entry-card'));
    const k = allCards.indexOf(card);
    const dayIdx = Array.from(dayEl.parentNode.children).indexOf(dayEl);
    const d = week.days[dayIdx];
    if (!d || !d.sessions || !d.sessions[k]) return;
    const s = d.sessions[k];

    if (!s.time) {
      s.time = '20:00';
      const iS = card.querySelector('[data-role="time"]');
      if (iS) iS.value = '20:00';
    }
    s.endTime = C.addDuration(s.time, min);
    const iE = card.querySelector('[data-role="endTime"]');
    if (iE) iE.value = s.endTime;
    const tag = card.querySelector('.timefield-dur');
    if (tag) {
      const dd = C.durationMin(s);
      tag.textContent = dd != null && dd > 0 ? C.durationText(dd) : '';
    }
    touch();
  }

  function renderDayList() {
    const host = $('#dayList');
    host.innerHTML = '';

    const doc = C.docOf(week.doc);
    const isWeekly = doc.key === 'weekly';
    const hasTime = C.docUsesTime(week);

    week.days.forEach((d, i) => {
      const firstList = C.rowEntries(d);
      const first = firstList[0] || { time: '', title: '', type: 'talk', typeText: '' };
      const t = C.typeOf(first.type, first.typeText);

      const box = document.createElement('div');
      box.className = 'day'
        + (isOpen(i) ? ' open' : '')
        + (d.off ? ' is-off' : '');
      if (firstList.some(s => s.highlight)) box.classList.add('hl');

      const issues = C.rowIssues(week, d).filter(x => x.level === 'error');
      if (issues.length) box.classList.add('has-err');

      /* --- 头部 --- */
      const head = document.createElement('div');
      head.className = 'day-head';
      // 徽章文字随文档类型：周表「一」，公告「01」，生活分享不写
      const badgeTxt = C.rowLabel(week, i);
      const summary = d.off
        ? '<span style="color:var(--ui-ink3)">休息</span>'
        : `${hasTime ? `<span class="t">${escapeHtml(C.timeRangeText(first) || '--:--')}</span>` : ''}${escapeHtml(summaryOf(d))}${multiMark(d)}`;
      head.innerHTML =
        `<div class="day-badge${badgeTxt ? '' : ' is-dot'}">${badgeTxt || '·'}</div>
         <div class="day-summary ${d.off ? 'empty' : (summaryOf(d) ? '' : 'empty')}">
           ${summary}
         </div>
         ${firstList.some(s => s.highlight) ? '<span class="day-flag">重点</span>' : ''}
         ${issues.length ? '<span class="day-warnmark" title="有必填项未完成">!</span>' : ''}
         ${isWeekly ? `<div class="day-switch">
           <button data-act="live" class="${d.off ? '' : 'on'}">播</button>
           <button data-act="off" class="${d.off ? 'on' : ''}">休</button>
         </div>` : ''}
         <svg class="day-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      box.appendChild(head);

      /* --- 展开体 --- */
      const body = document.createElement('div');
      body.className = 'day-body' + (isOpen(i) ? '' : ' hidden');

      /*
       * 一天可以有多场 —— 每一场都是一张「场次卡」，纵向排开。
       *
       * 平级模型：`d.sessions[]` 里每一项字段完全一样，没有"主条目"。
       * 所以这里每张卡的结构、字段、可操作性全部一致 ——
       * 都能改时间/内容/标签，都能标重点，都能删。
       *
       * 唯一的视觉差别是卡头写「第 N 场」只从第二张开始：
       * 第一张写「第 1 场」是废话，那本来就是这一天的第一行。
       *
       * 删光会怎样：允许。这时这天就是"还没排"，图上画一个空行，
       * 体检会提示没填内容。真不想播应该按「休」—— 那才是另一个语义。
       */
      const entries = C.rowEntries(d);
      if (!entries.length) {
        const empty = document.createElement('div');
        empty.className = 'hintline';
        empty.textContent = '这天还没排场次，点下面的按钮加一场';
        body.appendChild(empty);
      }

      entries.forEach((entry, k) => {
        // 平级之后目标就是 d.sessions[k] 本身，不再有"主条目直接改 d"的特例
        const target = d.sessions[k];
        if (!target) return;
        const firstCard = k === 0;

        const card = document.createElement('div');
        card.className = 'entry-card' + (firstCard ? ' is-main' : '');

        // 场次抬头：第 2 场起才需要标题 + 删除
        if (!firstCard || entries.length > 1) {
          const bar = document.createElement('div');
          bar.className = 'entry-head';
          bar.innerHTML = `<span class="entry-no">第 ${k + 1} 场</span>`;
          const del = document.createElement('button');
          del.className = 'entry-del';
          del.type = 'button';
          del.textContent = entries.length > 1 ? '删除这场' : '清空';
          del.onclick = () => {
            if (entries.length > 1) {
              C.removeSession(d, k);
            } else {
              // 只剩一场时"删除"等于清空：留着这一场的壳，好继续填
              target.time = '';
              target.title = '';
              target.note = '';
              target.typeText = '';
              target.highlight = false;
            }
            touch();
            renderDayList();
          };
          bar.appendChild(del);
          card.appendChild(bar);
        }

        /*
         * 栏目
         *
         * 预设之外还能自己起名。自定义标签**压过**预设：写了「深夜闲聊」
         * 就画「深夜闲聊」，而不是画「游戏」。所以只要 typeText 有值，
         * 预设一律不高亮 —— 否则两颗 chip 同时亮着，用户分不清哪个算数。
         */
        const customTxt = () => String(target.typeText || '').trim();

        const chips = document.createElement('div');
        chips.className = 'typechips';

        C.TYPES.forEach(ty => {
          if (ty.key === 'rest') return;
          const b = document.createElement('button');
          b.className = 'tchip'
            + (target.type === ty.key && !customTxt() ? ' on' : '');
          b.textContent = ty.label;
          b.dataset.key = ty.key;
          /*
           * 点完必须当场把「选中」挪过去。
           *
           * touch() 只重绘画布和摘要，不重建左栏（重建会丢输入焦点）。
           * 所以 chip 的 .on 类不会自己更新 —— 表现为"点了没反应"，
           * 用户会以为第二场写不了标签。这里手动把这一组的高亮换掉。
           */
          b.onclick = () => {
            target.type = ty.key;
            // 点预设 = 撤销自定义。不清的话自定义文字会一直盖住预设
            target.typeText = '';
            // 选中非休息的形态 = 这一天要播。off 是"天"的属性，不是场的
            if (ty.key !== 'rest' && firstCard) d.off = false;
            chips.querySelectorAll('.tchip').forEach(x => {
              const on = x.dataset.key === ty.key && !x.classList.contains('is-custom');
              x.classList.toggle('on', on);
            });
            paintCustom();
            touch();
          };
          chips.appendChild(b);
        });

        /*
         * 自定义标签槽。
         *
         * 平时是一颗虚线的「＋ 自定义」，点开就地变成输入框 ——
         * 不弹窗、不换层，回车或失焦就落地。已经有自定义文字时，
         * 这里显示那颗 chip 本身，右边挂一个 × 用来删掉它。
         */
        const customSlot = document.createElement('span');
        customSlot.className = 'tchip-custom';

        function paintCustom() {
          customSlot.innerHTML = '';
          const txt = customTxt();

          if (txt) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'tchip is-custom on';
            b.title = '自定义标签';
            b.textContent = txt;
            // 点 chip 本身 = 再次编辑
            b.onclick = () => openEditor(txt);
            customSlot.appendChild(b);

            const x = document.createElement('button');
            x.type = 'button';
            x.className = 'tchip-x';
            x.title = '删除这个标签';
            x.setAttribute('aria-label', '删除这个标签');
            x.textContent = '×';
            x.onclick = () => {
              target.typeText = '';
              paintCustom();
              // 删了自定义，预设要重新亮起来
              chips.querySelectorAll('.tchip').forEach(c => {
                if (c.classList.contains('is-custom')) return;
                c.classList.toggle('on', c.dataset.key === target.type);
              });
              touch();
            };
            customSlot.appendChild(x);
            return;
          }

          const add = document.createElement('button');
          add.type = 'button';
          add.className = 'tchip is-ghost';
          add.textContent = '＋ 自定义';
          add.onclick = () => openEditor('');
          customSlot.appendChild(add);
        }

        function openEditor(init) {
          customSlot.innerHTML = '';
          const inp = document.createElement('input');
          inp.className = 'tchip-input';
          inp.placeholder = '标签名，6 字以内';
          inp.maxLength = 6;
          inp.value = init || '';
          customSlot.appendChild(inp);

          // 不用重建列表：就地换掉这一颗，输完再落数据
          let done = false;
          const commit = (save) => {
            // Enter 之后失焦会再进来一次；不加这个闸门就会重复落一次数据
            if (done) return;
            done = true;
            if (save) {
              target.typeText = inp.value.trim().slice(0, 6);
            }
            paintCustom();
            chips.querySelectorAll('.tchip').forEach(c => {
              if (c.classList.contains('is-custom')) return;
              const on = !customTxt() && c.dataset.key === target.type;
              c.classList.toggle('on', on);
            });
            touch();
          };

          inp.onkeydown = e => {
            if (e.key === 'Enter') { e.preventDefault(); commit(true); }
            else if (e.key === 'Escape') { e.preventDefault(); commit(false); }
          };
          inp.onblur = () => commit(true);
          inp.focus();
          inp.select();
        }

        paintCustom();
        chips.appendChild(customSlot);
        card.appendChild(chips);

        // 时间 + 备注。没有时间列的文档（公告、生活分享、清单）不出现时间输入框，
        // 否则用户填了也不会被画出来 —— 那是最让人困惑的一种 UI。
        const row2 = document.createElement('div');
        row2.className = 'row2';
        if (hasTime) {
          row2.appendChild(buildTimeField(target, firstCard, isWeekly));
        }

        const fNote = document.createElement('div');
        fNote.className = 'field';
        fNote.style.marginBottom = '0';
        fNote.innerHTML = `<label>备注 <span style="color:#c6ccd6">选填</span></label>`;
        const iNote = document.createElement('input');
        iNote.className = 'input';
        iNote.placeholder = '嘉宾 / 游戏名';
        iNote.value = target.note || '';
        iNote.maxLength = 20;
        iNote.oninput = e => { target.note = e.target.value; touch(); };
        fNote.appendChild(iNote);
        row2.appendChild(fNote);
        card.appendChild(row2);

        // 标题 + 字数
        const fTitle = document.createElement('div');
        fTitle.className = 'field';
        fTitle.style.marginBottom = '0';
        const len = C.charLen(target.title);
        fTitle.innerHTML = `<label style="display:flex;justify-content:space-between">
          <span>${firstCard ? '内容标题' : '这场做什么'}</span>
          <span class="charcount ${len > C.GUARD.titleMaxChars ? 'over' : ''}">
            ${Math.round(len * 10) / 10} / ${C.GUARD.titleMaxChars}
          </span></label>`;
        const iTitle = document.createElement('input');
        iTitle.className = 'input';
        iTitle.placeholder = (firstCard && d.off) ? '休息' : '例：新作首发';
        iTitle.value = target.title || '';
        iTitle.maxLength = 30;
        iTitle.oninput = e => { target.title = e.target.value; touch(); };
        fTitle.appendChild(iTitle);
        card.appendChild(fTitle);

        /*
         * 重点。平级之后挂在**这一场**上，不是"这一天" ——
         * 一天三场里可能就晚上那场是生日回。绘制层会把这一场的
         * 时间/标题强调上色，卡片左侧的粗条则在任一场标重点时出现。
         */
        {
          const hi = document.createElement('label');
          hi.className = 'checkrow';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = !!target.highlight;
          cb.onchange = e => { target.highlight = e.target.checked; touch(); };
          hi.appendChild(cb);
          hi.appendChild(document.createTextNode('这场是重点'));
          card.appendChild(hi);
        }

        body.appendChild(card);
      });

      /*
       * 「＋ 加一场」。到上限就不再长按钮，而是给一句话说明为什么 ——
       * 无声消失的按钮会让人以为是坏了。
       */
      if (!d.off) {
        const addWrap = document.createElement('div');
        addWrap.className = 'entry-addwrap';
        if (C.entryCount(d) < C.MAX_SESSIONS) {
          const add = document.createElement('button');
          add.className = 'btn sm ghost entry-add';
          add.type = 'button';
          add.textContent = `＋ 加一场（这天第 ${C.entryCount(d) + 1} 场）`;
          add.onclick = () => {
            C.addSession(d);
            touch();
            renderDayList();
          };
          addWrap.appendChild(add);
        } else {
          const cap = document.createElement('div');
          cap.className = 'hintline';
          cap.textContent = `一天最多 ${C.MAX_SESSIONS} 场。更多的内容可以写成一条，时间和内容连在前一场后面`;
          addWrap.appendChild(cap);
        }
        body.appendChild(addWrap);
      }

      /*
       * 「复制这一天到别天」。
       *
       * 这是"一周里每天播的差不多"最痛的那一步：周二排好了五场，
       * 周三周四一模一样，却要重新打三遍。给一个按钮，选哪几天，
       * 一次全铺过去。
       *
       * 放在「加一场」下面而不是头部，是因为它属于"批量操作"，
       * 不常用但不能没有；头部那排是每天都要看的信息，别被它挤。
       */
      {
        const copyWrap = document.createElement('div');
        copyWrap.className = 'entry-addwrap';
        const cp = document.createElement('button');
        /*
         * 类名不能复用 .entry-add。
         *
         * 「加一场」到 4 场上限时按钮会消失，断言正是靠
         * `!day.querySelector('.entry-add')` 判"到顶了"。
         * 复制按钮要是也用这个类，就永远查得到——断言会以为
         * 上限没生效。加功能时挑类名前先看一眼谁在用它。
         */
        cp.className = 'btn sm ghost entry-copy';
        cp.type = 'button';
        cp.textContent = '⧉ 复制到其他天';
        cp.title = '把这天的内容整份复制到选中的其他天';
        cp.onclick = () => openCopyDayPop(cp, i);
        copyWrap.appendChild(cp);
        body.appendChild(copyWrap);
      }

      /*
       * 提示行。文案不在这里拼，交给 syncEntryErrorMarks ——
       * 它和 touch() 后的刷新共用同一段逻辑，不会再出现
       * "改完数据、提示还停在旧说法"的情况。
       */
      const hint = document.createElement('div');
      hint.className = 'hintline day-status';
      body.appendChild(hint);

      box.appendChild(body);

      /* --- 交互 --- */
      // 整条头部都可点开（"播/休"开关自己 stopPropagation，不会误触）
      head.onclick = () => {
        // 全展开状态下点某天 = 只看这一天；其余情况正常切换
        if (openDow === -2) openDow = i;
        else openDow = openDow === i ? -1 : i;
        renderDayList();
      };
      head.querySelectorAll('.day-switch button').forEach(b => {
        b.onclick = e => {
          e.stopPropagation();
          const wantOff = b.dataset.act === 'off';
          // 已经是这个状态就别再折腾一遍，免得反复重建场次数据
          if (!!d.off === wantOff) return;
          d.off = wantOff;
          /*
           * 「休」不是删场次，是给这一天打状态。
           *
           * 场次数据原样留着 —— 下周想复活同一天的内容时点「播」就回来了，
           * 不用重写一遍。绘制层看到 off 就只画一条描边和「休息」，
           * 不会去看 sessions。
           */
          if (wantOff) {
            if (!Array.isArray(d.sessions) || !d.sessions.length) {
              d.sessions = [C.emptySession('rest')];
            }
          }
          touch();
        };
      });

      host.appendChild(box);
    });

    /*
     * 列表建完了，但提示行和红框还是空的 / 未标 —— 统一由同一个函数补上。
     *
     * 放在循环外而不是循环里，是为了保证"首屏"和"改完之后"走的是
     * 同一条路径。只要这里调的是 syncEntryErrorMarks，refreshDaySummaries
     * 调的也是它，两边就不可能再分叉。
     */
    refreshDaySummaries();

    // 计数器：周表说「播几天/休几天」，其他文档只说填了几条
    $('#dayCounter').textContent = counterText();

    const ta = $('#btnToggleAll');
    if (ta) ta.textContent = (openDow === -2) ? '收起全部' : '展开全部';
  }

  /* ---------------------------------------------------------------- 附加内容区块 */

  /*
   * 礼物编辑器。
   *
   * 为什么礼物不用文本框而是表单：调研里翻到的每一份真实周表，
   * 观众追问的都固定是那三两件事 —— 截止到哪天、冲多少算、
   * 舰长和提督是不是同一套。这些是**字段**，不是段落。
   * 用文本框写就必须每次记得写全，写成表单就不会漏。
   */
  function renderGiftEditor(blk) {
    const wrap = document.createElement('div');
    wrap.className = 'gift-edit';

    // 区块标题
    const fTitle = document.createElement('div');
    fTitle.className = 'field';
    fTitle.innerHTML = '<label>区块标题</label>';
    const iTitle = document.createElement('input');
    iTitle.className = 'input';
    iTitle.maxLength = 14;
    iTitle.placeholder = '礼物与福利';
    iTitle.value = blk.title || '';
    iTitle.oninput = e => { blk.title = e.target.value; touch(); };
    fTitle.appendChild(iTitle);
    wrap.appendChild(fTitle);

    const list = document.createElement('div');
    list.className = 'gift-list';

    if (!week.gifts) week.gifts = [];

    const redraw = () => { renderBlocks(); };

    week.gifts.forEach((g, gi) => {
      const row = document.createElement('div');
      row.className = 'gift-row';

      // 层级
      const selTier = document.createElement('select');
      selTier.className = 'input gift-tier';
      C.GIFT_TIERS.forEach(t => {
        const o = document.createElement('option');
        o.value = t.key; o.textContent = t.label;
        if (t.key === g.tier) o.selected = true;
        selTier.appendChild(o);
      });
      selTier.onchange = e => { g.tier = e.target.value; redraw(); touch(); };

      // 物品名
      const iItem = document.createElement('input');
      iItem.className = 'input gift-item';
      iItem.placeholder = '礼包内容，例：生日限定立牌';
      iItem.maxLength = 24;
      iItem.value = g.item || '';
      iItem.oninput = e => { g.item = e.target.value; touch(); };

      // 阈值：只有冲舰阶梯用得上
      const iThr = document.createElement('input');
      iThr.className = 'input gift-thr';
      iThr.type = 'number';
      iThr.min = '0';
      iThr.placeholder = C.giftTierOf(g.tier).key === 'ladder' ? '人数' : '门槛';
      iThr.value = Number(g.threshold) > 0 ? g.threshold : '';
      iThr.oninput = e => { g.threshold = Number(e.target.value) || 0; touch(); };

      // 截止日
      const iDl = document.createElement('input');
      iDl.className = 'input gift-dl';
      iDl.type = 'date';
      iDl.value = g.deadline || '';
      iDl.oninput = e => { g.deadline = e.target.value; touch(); };

      // 礼包组：判断"是不是同一套"用，重叠警告靠它
      const iPack = document.createElement('input');
      iPack.className = 'input gift-pack';
      iPack.placeholder = '礼包组，例：生日回礼包';
      iPack.maxLength = 16;
      iPack.value = g.pack || '';
      iPack.oninput = e => { g.pack = e.target.value; touch(); };

      const del = document.createElement('button');
      del.className = 'btn sm danger';
      del.textContent = '×';
      del.title = '删除这条';
      del.onclick = () => {
        week.gifts.splice(gi, 1);
        redraw();
        touch();
      };

      /*
       * 两行式，而不是六列一行。
       *
       * 左栏最窄只有 320px（26vw 的上限），六列平分下来物品名只剩 56px ——
       * 「生日限定舰长礼」这种名字塞不进去，全靠 tooltip 猜。
       * 改成两行：上排「层级 + 物品名 + 删除」，下排「阈值 + 截止 + 礼包组」。
       * 每个字段都能拿到 80px 以上，且上下两排语义清晰：
       * 上排是"给什么"，下排是"怎么算、到哪天"。
       */
      const l1 = document.createElement('div');
      l1.className = 'gift-l1';
      l1.appendChild(selTier);
      l1.appendChild(iItem);
      l1.appendChild(del);

      const l2 = document.createElement('div');
      l2.className = 'gift-l2';
      l2.appendChild(labelled('门槛', iThr));
      l2.appendChild(labelled('截止', iDl));
      l2.appendChild(labelled('礼包组', iPack));

      row.appendChild(l1);
      row.appendChild(l2);
      list.appendChild(row);
    });

    wrap.appendChild(list);

    // 小标签 + 输入框，横排一行
    function labelled(text, input) {
      const f = document.createElement('label');
      f.className = 'gift-f';
      f.appendChild(Object.assign(document.createElement('span'), { textContent: text }));
      f.appendChild(input);
      return f;
    }

    const add = document.createElement('button');
    add.className = 'btn sm';
    add.textContent = '+ 添加礼物条目';
    add.onclick = () => {
      week.gifts.push({
        tier: 'captain', item: '', threshold: 0,
        deadline: '', pack: (week.gifts[0] && week.gifts[0].pack) || '', note: ''
      });
      redraw();
      touch();
    };
    wrap.appendChild(add);

    // 底部说明：省私信的一句话
    const fNote = document.createElement('div');
    fNote.className = 'field';
    fNote.innerHTML = '<label>底部说明 <span style="color:#c6ccd6">（领取方式 / 发货时间）</span></label>';
    const iNote = document.createElement('input');
    iNote.className = 'input';
    iNote.placeholder = '例：舰礼在回后 7 个工作日内发出';
    iNote.maxLength = 40;
    iNote.value = week.giftNote || '';
    iNote.oninput = e => { week.giftNote = e.target.value; touch(); };
    fNote.appendChild(iNote);
    wrap.appendChild(fNote);

    // 高度三档：礼物区内容多时需要更高
    const row = document.createElement('div');
    row.className = 'blk-row';
    row.innerHTML = `<div class="seg tiny" data-role="weight">
      ${C.WEIGHT_LEVELS.map(l =>
        `<button data-w="${l.w}" class="${C.weightLevelOf(blk.weight).id === l.id ? 'on' : ''}">${l.label}</button>`
      ).join('')}
    </div>`;
    row.querySelectorAll('[data-w]').forEach(x => {
      x.onclick = () => { blk.weight = Number(x.dataset.w); redraw(); touch(); };
    });
    wrap.appendChild(row);

    return wrap;
  }

  /* ---------------------------------------------------------------- 本周活动 */

  /*
   * 活动面板。整周只有一个，而且它**不是**某天的一个标签 ——
   * 这是调研里最容易做错的一点：把「生日回」当成 day.type 塞进某一天，
   * 导出时就只是"那天多写了三个字"，整周的份量感没了。
   * 所以它单独成形，导出时走角标。
   */
  function renderEvent() {
    const host = $('#eventPanel');
    if (!host) return;
    host.innerHTML = '';

    const cur = week.event && week.event.key ? week.event : null;

    // 一行：开关 + 类型下拉
    const row1 = document.createElement('div');
    row1.className = 'event-row';

    const sel = document.createElement('select');
    sel.className = 'input';
    const optNone = document.createElement('option');
    optNone.value = ''; optNone.textContent = '（本周没有活动）';
    sel.appendChild(optNone);
    C.EVENTS.forEach(ev => {
      const o = document.createElement('option');
      o.value = ev.key;
      o.textContent = ev.label + (ev.arc ? ' · 有预热弧' : '');
      if (cur && cur.key === ev.key) o.selected = true;
      sel.appendChild(o);
    });
    sel.onchange = e => {
      const k = e.target.value;
      if (!k) { week.event = null; }
      else {
        // 换活动时保留已选的那天，省得重新点
        const dow = cur && Number.isFinite(Number(cur.dayDow)) ? Number(cur.dayDow) : firstLiveDow();
        week.event = { key: k, dayDow: dow, customText: '', note: '' };
      }
      renderEvent();
      touch();
    };
    row1.appendChild(sel);
    host.appendChild(row1);

    if (!cur) {
      const hint = document.createElement('div');
      hint.className = 'blk-note';
      hint.textContent = '生日回、周年回、新衣回这类"整周特殊"的事放这里，导出时会加上角标。';
      host.appendChild(hint);
      return;
    }

    const ev = C.eventOf(cur.key);

    // 选哪一天：只有有播的那天可点
    const row2 = document.createElement('div');
    row2.className = 'field';
    row2.innerHTML = '<label>放在哪条</label>';
    const days = document.createElement('div');
    days.className = 'seg tiny ev-days';
    week.days.forEach((d, i) => {
      const b = document.createElement('button');
      // 标签跟着文档类型：周表写「一」，公告写「01」，生活分享写序号
      // （原来写死 C.WEEKDAY，非周表文档上会出现「一」却对应第 1 条公告，
      //   点击目标与所标文字不匹配）
      b.textContent = C.rowLabel(week, i) || String(i + 1);
      b.className = (Number(cur.dayDow) === i ? 'on' : '') + (d.off ? ' off' : '');
      b.title = d.off ? '这天空着' : (summaryOf(d) || `第 ${i + 1} 条`);
      b.onclick = () => { cur.dayDow = i; renderEvent(); touch(); };
      days.appendChild(b);
    });
    row2.appendChild(days);
    host.appendChild(row2);

    // 自定义文字：粉丝里程碑这类没有固定说法
    if (ev && ev.custom) {
      const f = document.createElement('div');
      f.className = 'field';
      f.innerHTML = '<label>具体名目</label>';
      const inp = document.createElement('input');
      inp.className = 'input';
      inp.placeholder = '例：10 万粉纪念';
      inp.maxLength = 16;
      inp.value = cur.customText || '';
      inp.oninput = e => { cur.customText = e.target.value; touch(); };
      f.appendChild(inp);
      host.appendChild(f);
    }

    if (ev && ev.arc) {
      const hint = document.createElement('div');
      hint.className = 'blk-note';
      hint.textContent = '这类活动通常要走一段弧：预热 → 主场 → 收尾。可以再加一个文本块写预热安排。';
      host.appendChild(hint);
    }
  }

  function firstLiveDow() {
    const i = week.days.findIndex(d => !d.off);
    return i < 0 ? 0 : i;
  }

  function renderBlocks() {
    const host = $('#blockList');
    if (!host) return;
    host.innerHTML = '';
    const blocks = C.ensureBlocks(week);

    blocks.forEach((b, i) => {
      const card = document.createElement('div');
      card.className = 'blk' + (b.kind === 'days' ? ' is-days' : '') + (b.kind === 'gift' ? ' is-gift' : '');

      const isDays = b.kind === 'days';
      const isGift = b.kind === 'gift';
      const kindLabel = isDays ? '七天排期' : (b.title || (isGift ? '礼物与福利' : '文本块'));

      const head = document.createElement('div');
      head.className = 'blk-head';
      head.innerHTML =
        `<span class="blk-idx">${i + 1}</span>
         <span class="blk-name">${escapeHtml(kindLabel)}</span>
         <span class="blk-tag${isGift ? ' gift' : ''}">${isDays ? '固定' : (isGift ? '礼物' : '文本')}</span>
         <div class="blk-ops">
           <button data-op="up" title="上移" ${i === 0 ? 'disabled' : ''}>↑</button>
           <button data-op="down" title="下移" ${i === blocks.length - 1 ? 'disabled' : ''}>↓</button>
           ${isDays ? '' : '<button data-op="del" class="danger" title="删除这个区块">×</button>'}
         </div>`;
      head.querySelectorAll('[data-op]').forEach(btn => {
        btn.onclick = e => {
          e.stopPropagation();
          const op = btn.dataset.op;
          if (op === 'del') {
            if (!confirm(`删除「${kindLabel}」？`)) return;
            C.removeBlock(week, b.id);
            renderBlocks();
            touch();
            toast('已删除');
            return;
          }
          C.moveBlock(week, b.id, op === 'up' ? -1 : 1);
          renderBlocks();
          touch();
        };
      });
      card.appendChild(head);

      if (isGift) {
        card.appendChild(renderGiftEditor(b));
      } else if (isDays) {
        card.appendChild(Object.assign(document.createElement('div'), {
          className: 'blk-note',
          textContent: '七天排期是周表主体，不能删除，但可以移到文本块下面。'
        }));
      } else {
        // 标题
        const fTitle = document.createElement('div');
        fTitle.className = 'field';
        fTitle.innerHTML = '<label>小标题 <span style="color:#c6ccd6">（可留空）</span></label>';
        const iTitle = document.createElement('input');
        iTitle.className = 'input';
        iTitle.placeholder = '例：主播想说的话';
        iTitle.maxLength = 16;
        iTitle.value = b.title || '';
        iTitle.oninput = e => { b.title = e.target.value; touch(); };
        fTitle.appendChild(iTitle);
        card.appendChild(fTitle);

        // 正文
        const fBody = document.createElement('div');
        fBody.className = 'field';
        fBody.innerHTML = '<label>内容 <span style="color:#c6ccd6">（支持换行）</span></label>';
        const iBody = document.createElement('textarea');
        iBody.className = 'input ta';
        iBody.rows = 3;
        iBody.placeholder = '想说什么就写什么，导出时会自动排版';
        iBody.maxLength = 320;
        iBody.value = b.body || '';
        iBody.oninput = e => { b.body = e.target.value; touch(); };
        fBody.appendChild(iBody);
        card.appendChild(fBody);

        // 高度 + 样式
        const row = document.createElement('div');
        row.className = 'blk-row';
        row.innerHTML =
          `<div class="seg tiny" data-role="weight">
             ${C.WEIGHT_LEVELS.map(l =>
               `<button data-w="${l.w}" class="${C.weightLevelOf(b.weight).id === l.id ? 'on' : ''}">${l.label}</button>`
             ).join('')}
           </div>
           <div class="seg tiny" data-role="tone">
             <button data-t="plain" class="${(!b.tone || b.tone === 'plain') ? 'on' : ''}">普通</button>
             <button data-t="quote" class="${b.tone === 'quote' ? 'on' : ''}">引用</button>
             <button data-t="list" class="${b.tone === 'list' ? 'on' : ''}">清单</button>
           </div>`;
        row.querySelectorAll('[data-w]').forEach(x => {
          x.onclick = () => { b.weight = Number(x.dataset.w); renderBlocks(); touch(); };
        });
        row.querySelectorAll('[data-t]').forEach(x => {
          x.onclick = () => { b.tone = x.dataset.t; renderBlocks(); touch(); };
        });
        card.appendChild(row);

        // 字数提示：帮用户判断是不是写太多了
        const len = (b.body || '').length;
        const badge = document.createElement('div');
        badge.className = 'blk-len' + (len > 180 ? ' warn' : '');
        badge.textContent = len ? `${len} 字` : '';
        card.appendChild(badge);
      }

      host.appendChild(card);
    });

    const hint = $('#blockHint');
    if (hint) {
      const n = blocks.filter(b => b.kind !== 'days').length;
      hint.textContent = n ? `${n} 个文本块` : '可自由增删、上下移动';
    }
  }

  function renderAddMenu() {
    const btn = $('#btnAddBlock');
    const menu = $('#addMenu');
    if (!btn || !menu) return;

    C.TEXT_PRESETS.forEach(p => {
      const b = document.createElement('button');
      b.textContent = p.label;
      b.onclick = () => {
        const blk = C.addTextBlock(week, p.key);
        menu.classList.remove('show');
        renderBlocks();
        touch();
        toast('已添加「' + (blk.title || p.label) + '」');
        // 添加后滚动到它，否则用户不知道加到了哪里
        requestAnimationFrame(() => {
          const cards = $$('#blockList .blk');
          const last = cards[cards.length - 1];
          if (last) last.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
      };
      menu.appendChild(b);
    });

    btn.onclick = e => {
      e.stopPropagation();
      menu.classList.toggle('show');
    };

    // 礼物区不是文本框——它是结构化表单，所以单独一项，且全局只能有一个
    const giftBtn = document.createElement('button');
    giftBtn.className = 'is-gift-item';
    giftBtn.textContent = C.hasGiftBlock(week) ? '礼物区（已有）' : '＋ 礼物与福利';
    giftBtn.disabled = C.hasGiftBlock(week);
    giftBtn.onclick = () => {
      C.ensureGiftBlock(week);
      menu.classList.remove('show');
      renderBlocks();
      touch();
      toast('已添加礼物区');
      requestAnimationFrame(() => {
        const cards = $$('#blockList .blk');
        const last = cards[cards.length - 1];
        if (last) last.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
    };
    menu.appendChild(giftBtn);

    document.addEventListener('click', e => {
      if (!menu.contains(e.target) && e.target !== btn) menu.classList.remove('show');
    });
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ---------------------------------------------------------------- 文档类型 */

  /*
   * 这一栏是「周表工坊」变成「信息海报工坊」的开关。
   *
   * 它不是一个装饰性选项卡 —— 换类型会真的改行数、标签风格、
   * 有没有时间列、默认主题和默认版式。代价是行数会变，
   * 所以必须把「保留已写内容」和「丢了几条」如实说出来。
   */
  const DOC_ICONS = {
    weekly: '<i></i><i></i><i></i><i></i>',
    notice: '<i></i><i></i><i></i>',
    promo: '<i></i><i></i>',
    life: '<i></i><i></i><i></i>',
    list: '<i></i><i></i><i></i><i></i><i></i>'
  };

  function renderDocPick() {
    const host = $('#docPick');
    host.innerHTML = '';
    const cur = C.docOf(week.doc).key;

    C.DOC_TYPES.forEach(d => {
      const b = document.createElement('button');
      b.className = 'docbtn' + (d.key === cur ? ' on' : '');
      b.title = d.desc;
      b.innerHTML =
        `<div class="doc-ico">${DOC_ICONS[d.key] || '<i></i>'}</div>
         <div class="doc-txt">
           <b>${d.label}</b>
           <span>${d.rows} 条${d.time ? ' · 带时间' : ''}</span>
         </div>`;
      b.onclick = () => switchDocTo(d.key);
      host.appendChild(b);
    });
  }

  function switchDocTo(key) {
    const cur = C.docOf(week.doc).key;
    if (cur === key) return;
    const res = C.switchDoc(week, key);
    week = res.week;
    openDow = -1;

    const label = C.docOf(key).label;
    if (res.restored > 0) {
      // 回到去过的类型：整份还原，这是最好的情况，明确说出来
      toast(`已切回「${label}」，上次写的 ${res.restored} 条都还在`);
    } else if (res.stashed > 0) {
      // 旧类型行数更多：超出的部分留在那边的草稿里，不是丢了
      toast(`已换成「${label}」：前 ${res.kept} 条带过来，另外 ${res.stashed} 条存在原类型的草稿里，切回去还在`);
    } else {
      toast(`已换成「${label}」`);
    }
    markDirty();
    renderAll();
  }

  /* ---------------------------------------------------------------- 尺寸 / 版式 / 主题 */

  /*
   * 尺寸标签。
   *
   * 不写「16:9」了 —— 加了附加内容画布会自动变高，导出的根本不是 16:9，
   * 还硬标 16:9 就是在骗人。改叫方向：横向 / 纵向 常规 / 纵向 长图 / 方形。
   * 鼠标悬停才给具体像素和用途。
   */
  function renderSizeTabs() {
    const host = $('#sizeTabs');
    host.innerHTML = '';
    C.SIZES.forEach(s => {
      const b = document.createElement('button');
      b.textContent = s.short || s.label;
      /*
       * 提示里写「用在哪」+ 实际起手像素。
       *
       * 只写 1080×1350 对用户没用 —— 他不知道 1350 和 1440 差在哪。
       * 写"发动态 / 粉丝群"和"小红书笔记"，他立刻知道该点哪个。
       * 比例是给导出用的，用途才是给人看的。
       */
      b.title = `${s.use || s.label}\n起手 ${s.w}×${s.h}　${s.note || ''}`;
      b.dataset.sizeId = s.id;
      b.dataset.shape = s.shape;
      b.className = s.id === sizeId ? 'on' : '';
      b.onclick = () => {
        sizeId = s.id;
        settings.lastSize = s.id;
        C.saveSettings(settings);
        renderSizeTabs();
        /*
         * 尺寸变了，立绘区的内容也要跟着变：
         * 「放哪边」这个开关只在横版出现，竖版没有左右可言。
         * 不重建的话，从横版切到竖版，那个按了没反应的按钮还挂在那儿。
         */
        renderPortraitBox();
        renderCanvas();
      };
      host.appendChild(b);
    });
  }

  /**
   * 画布下方的「实际尺寸」提示。
   *
   * 自动延展是件好事，但**必须让用户看见**：他选了「横向」，
   * 导出却是一张 1920×1430 的图，如果界面上一个字都不说，
   * 他会以为软件出错了。所以这里把基准和实际都写出来。
   */
  function renderCanvasMeta() {
    const el = $('#canvasMeta');
    if (!el) return;
    const box = lastRender && lastRender.box;
    if (!box) { el.textContent = ''; return; }

    const parts = [`${box.W} × ${box.H}`];
    if (box.grown > 0) {
      parts.push(`已自动加高 ${box.grown}px（${box.baseH} → ${box.H}）`);
    }
    if (box.growCapped) {
      parts.push(`到上限了，还想再放就换「纵向 长图」`);
    }
    el.textContent = parts.join('　·　');
    el.classList.toggle('warn', !!box.growCapped);
  }

  function renderLayouts() {
    const host = $('#layoutList');
    host.innerHTML = '';
    C.LAYOUTS.forEach(l => {
      const b = document.createElement('button');
      b.className = 'layout' + (week.layout === l.id ? ' on' : '');
      b.dataset.layout = l.id;
      b.innerHTML =
        `<div class="layout-ico">
           ${l.id === 'list' ? '<i class="a"></i><i></i><i></i><i></i>' : ''}
           ${l.id === 'card' ? '<i class="a"></i><i></i><i class="a"></i>' : ''}
           ${l.id === 'minimal' ? '<i></i><i class="a" style="width:60%"></i><i></i>' : ''}
         </div>
         <div class="layout-txt"><b>${l.name}</b><span>${l.desc}</span></div>`;
      b.onclick = () => {
        week.layout = l.id;
        rememberStyle();
        /*
         * 选中态必须当场挪过去。
         *
         * --- 用户：「版式切换有个蓝色边框」 ---
         *
         * 那个蓝框就是 .layout.on 的 border + box-shadow 光晕。
         * 原来这里只写 week.layout，**没人去改按钮的类** ——
         * 于是画布换了版式、数据也对了，但蓝框永远停在「列表条」上。
         * 用户点「宫格卡」看到的是：图变了，蓝框没动。
         *
         * 这不是"加个动效"的问题，是选中态从来没被同步过。
         *
         * 用「只切类」而不是「整块重建 renderLayouts()」：
         * 重建会把刚被点的这个按钮从文档里摘掉，键盘操作和焦点会断。
         * 换类不动 DOM 结构，是这个项目一贯的做法（同 touch 的理由）。
         */
        host.querySelectorAll('.layout').forEach(x =>
          x.classList.toggle('on', x.dataset.layout === l.id));
        /*
         * 切版式要顺便更新立绘区：宫格放不下立绘，那块区域要变成
         * 一句说明而不是上传框；切回列表条时上传框又该回来。
         * 不重建的话，用户会在宫格下看到一个"能传图"的框，
         * 传完发现图上没有 —— 那正是他说的"开关不顶用"的另一半。
         */
        renderPortraitBox();
        touch();
      };
      host.appendChild(b);
    });
  }

  function renderThemes() {
    const host = $('#themeList');
    host.innerHTML = '';
    C.THEMES.forEach(t => {
      const b = document.createElement('button');
      b.className = 'theme' + (week.theme === t.id ? ' on' : '');
      b.dataset.theme = t.id;
      const dark = E.isDark(t.bg);
      b.innerHTML =
        `<div class="theme-swatch" style="background:linear-gradient(135deg,${t.bg},${t.bg2})">
           <i style="background:${t.accent}"></i>
           <i style="background:${t.accent2}"></i>
           <i style="background:${dark ? '#ffffff' : t.ink};opacity:.55"></i>
           <b style="color:${dark ? 'rgba(255,255,255,.6)' : 'rgba(0,0,0,.32)'}">Aa</b>
         </div>
         <div class="theme-name">${t.name}</div>
         <div class="theme-mood">${t.mood}</div>`;
      /*
       * 和版式按钮同一个问题，一起修：原来只改 week.theme，不挪选中态，
       * 于是换了主题、画布变了，蓝框还挂在旧主题上。
       */
      b.onclick = () => {
        week.theme = t.id;
        rememberStyle();
        host.querySelectorAll('.theme').forEach(x =>
          x.classList.toggle('on', x.dataset.theme === t.id));
        touch();
      };
      host.appendChild(b);
    });
  }

  /*
   * 颜色面板。
   *
   * --- 设计上的两个决定 ---
   *
   * ① 每格都用**原生取色器**（<input type="color">），不自己做色轮。
   *    自己做要处理拖拽、色相环、透明度、键盘操作，几百行换不来更多功能。
   *    原生那个在小窗口里也够用，而且用户熟悉。
   *
   * ② 取色器旁边**同时给一个十六进制输入框**。
   *    做直播的人经常是从 OBS / 皮套 / 封面里抠出来的色值，
   *    能直接粘贴比在色轮上找半天准得多。
   */
  function renderColors() {
    const host = $('#colorList');
    if (!host) return;
    host.innerHTML = '';

    const theme = C.THEMES.find(t => t.id === week.theme) || C.THEMES[0];
    const eff = C.resolveColors(theme, week);
    const bad = C.lowContrastKeys(theme, week);

    C.COLOR_SLOTS.forEach(slot => {
      const cur = C.colorOf(week, slot.key);
      const val = eff[slot.key] || '#000000';
      const isCustom = !!cur;
      const isWeak = bad.indexOf(slot.key) >= 0;

      const row = document.createElement('div');
      row.className = 'cw' + (isCustom ? ' custom' : '') + (isWeak ? ' weak' : '');
      /*
       * 把色位键写进 DOM。
       *
       * 没有它的话，只能按"第几行"找控件 —— 以后往 COLOR_SLOTS 中间插一个
       * 色位，所有按序号找的代码（测试、快捷键、将来的"跳到某色位"）
       * 全部静默错位，而且错得不报错。
       */
      row.dataset.key = slot.key;
      row.title = slot.hint + (isWeak ? '\n！和背景太接近，导出后可能看不清' : '');

      const label = document.createElement('span');
      label.className = 'cw-label';
      label.textContent = slot.label;
      row.appendChild(label);

      const pick = document.createElement('input');
      pick.type = 'color';
      pick.className = 'cw-pick';
      pick.value = val;
      pick.oninput = () => {
        C.setColor(week, slot.key, pick.value);
        rememberStyle();
        touch();
        syncColorStates();
      };
      /*
       * change 是"松手"事件。只挂 input 的话，每次拖色轮都会重画整张图
       * （预览是 2 倍分辨率，一次二三十毫秒），拖起来会卡。
       * 但也不能只挂 change —— 那样松手前看不到效果。
       * 两个都挂：input 给实时感，change 落盘。
       */
      pick.onchange = () => { rememberStyle(); };
      row.appendChild(pick);

      const hex = document.createElement('input');
      hex.type = 'text';
      hex.className = 'cw-hex';
      hex.value = val.replace('#', '').toUpperCase();
      hex.maxLength = 7;
      hex.spellcheck = false;
      hex.onchange = () => {
        const v = C.normHex(hex.value.trim().startsWith('#')
          ? hex.value.trim() : '#' + hex.value.trim());
        if (v) {
          C.setColor(week, slot.key, v);
          rememberStyle();
          touch();
        } else {
          // 非法输入：退回去，别把用户的配色搞成半残状态
          hex.value = (C.resolveColors(theme, week)[slot.key] || '#000000')
            .replace('#', '').toUpperCase();
        }
      };
      row.appendChild(hex);

      // 单项复位：主题有默认值、用户改过，才给这个按钮
      const rst = document.createElement('button');
      rst.className = 'cw-rst';
      rst.textContent = '↺';
      rst.title = isCustom ? '恢复这一项的默认颜色' : '当前就是默认颜色';
      rst.disabled = !isCustom;
      rst.onclick = () => {
        C.setColor(week, slot.key, '');
        rememberStyle();
        touch();
      };
      row.appendChild(rst);

      host.appendChild(row);
    });

    // 一键配色：从主题自带的强调色推几个邻近方案，点一下就整套换掉
    const qp = $('#quickPal');
    if (qp) {
      qp.innerHTML = '';
      /*
       * 基准色相锚在**主题自带**的强调色上，不用 eff.accent。
       *
       * 用 eff.accent 会形成一个跑步机：点「补色」→ accent 变成补色 →
       * 五个色点跟着整体旋转 → 再点「补色」又是另一个颜色。
       * 用户点三次得不到同一个结果，还以为程序在乱跳。
       * 锚在主题上，五个点就是五个固定方向，点几次都一样。
       */
      const baseHue = C.hexToHsl(theme.accent).h;
      const dark = !!week.darkBase;
      const seeds = [
        { name: '原色', h: baseHue },
        { name: '偏暖', h: baseHue + 42 },
        { name: '补色', h: baseHue + 180 },
        { name: '偏冷', h: baseHue - 48 },
        { name: '邻近', h: baseHue + 22 }
      ];
      seeds.forEach(seed => {
        const hex = C.hslToHex(seed.h, 72, dark ? 62 : 46);
        const b = document.createElement('button');
        b.className = 'qp-dot';
        b.style.background = hex;
        b.title = seed.name + '　' + hex.toUpperCase();
        b.onclick = () => {
          week.colors = C.paletteFrom(hex, dark);
          rememberStyle();
          touch();
        };
        qp.appendChild(b);
      });
    }

    /*
     * 深浅底切换。
     *
     * --- 原来这个开关是「哑」的，用户说"好像这功能也没用" ---
     *
     * 老实现只写了 `week.darkBase = ...` 然后重建面板，
     * 而 darkBase 唯一的作用是**下一次点色点时** paletteFrom 走哪个分支。
     * 也就是说：不点色点，这个开关什么都不会发生。
     * 用户点了「深」，画布纹丝不动 —— 他的判断完全正确。
     *
     * 更糟的是如果他从没点过色点，week.colors 是空的，
     * 连"下次点会变"都算不上 —— 纯粹一个死开关。
     *
     * 现在的语义：**切「深」就当场把整套配色推到深底上，切「浅」推回来**。
     * 这才对得上"深夜底色"这四个字。推导锚在主题自带的 accent 上，
     * 不锚在用户当前色上 —— 和色点那一排同一个理由：
     * 锚在会被自己改变的量上，来回切两次回不到原样。
     */
    $$('#segDarkBase button').forEach(b => {
      b.classList.toggle('on', (b.dataset.v === '1') === !!week.darkBase);
      b.onclick = () => {
        const want = (b.dataset.v === '1');
        if (want === !!week.darkBase) return;   // 点当前档不重复推导

        /*
         * 切「深」之前把原来那套颜色存起来，切回「浅」时还原。
         *
         * 不存的话，点两次深浅往返，week.colors 会从"用户自己的配色"
         * 变成"程序推出来的一套浅色" —— 后者是显式值，会盖住主题。
         * 后果很隐蔽：之后换主题，那九个色位纹丝不动，用户会以为
         * 换主题坏了。往返不该改变任何东西，这条是底线。
         *
         * 存在**模块级变量**里，不挂在 week 上：
         * week 会被 save() 整个序列化进 weeks.json，挂上去就等于把
         * 一个纯 UI 临时量写进用户数据文件，下次打开还阴魂不散。
         * 这个备份只在本次运行内有效，重开程序就是"当前状态即基准"。
         */
        if (want) {
          colorsBeforeDark = JSON.parse(JSON.stringify(week.colors || {}));
          colorsBeforeDarkFor = week.start;
        }

        week.darkBase = want;
        const theme = C.THEMES.find(t => t.id === week.theme) || C.THEMES[0];

        if (want) {
          /*
           * 取 eff.accent 而不是 theme.accent：用户可能已经改过强调色，
           * 他期待"我选的这个颜色在深底上是什么样"。
           * paletteFrom 会把强调色原样写回，所以挑的颜色不会被吞。
           */
          const eff = C.resolveColors(theme, week);
          week.colors = C.paletteFrom(eff.accent, true);
        } else {
          /*
           * 还原到进深底之前那一套（可能是空对象 = 完全跟随主题）。
           * 先核对快照是不是这一周的：换了周表还用旧快照的话，
           * 会把上一周的配色硬塞进这一周。
           */
          week.colors = (colorsBeforeDark && colorsBeforeDarkFor === week.start)
            ? colorsBeforeDark
            : {};
        }

        rememberStyle();
        renderColors();
        touch();
      };
    });
  }

  /**
   * 只更新颜色面板的状态（哪些行已自定义、哪些行对比度太弱、取色器当前色），
   * **不重建 DOM**。
   *
   * 为什么不直接调 renderColors()：
   *   拖原生取色器时 oninput 是连续触发的。renderColors() 第一句就是
   *   host.innerHTML = '' —— 正在被拖的那个 <input type=color> 会被从文档里
   *   摘下来，Chrome 立刻中断拖拽，用户的手一松色轮就关掉了，根本没法调色。
   *
   * 所以拆两件事：
   *   renderColors()     → 建 DOM，只在"该重建"的时候调（切主题、切文档类型）
   *   syncColorStates()  → 只改 class / value，任何时候都能安全调
   */
  function syncColorStates() {
    const host = $('#colorList');
    if (!host) return;

    const theme = C.THEMES.find(t => t.id === week.theme) || C.THEMES[0];
    const eff = C.resolveColors(theme, week);
    const bad = C.lowContrastKeys(theme, week);
    const rows = host.querySelectorAll('.cw');
    if (!rows.length) return;

    C.COLOR_SLOTS.forEach((slot, i) => {
      const row = rows[i];
      if (!row) return;

      const cur = C.colorOf(week, slot.key);
      const isCustom = !!cur;
      const isWeak = bad.indexOf(slot.key) >= 0;
      const val = eff[slot.key] || '#000000';

      row.classList.toggle('custom', isCustom);
      row.classList.toggle('weak', isWeak);
      row.title = slot.hint + (isWeak ? '\n！和背景太接近，导出后可能看不清' : '');

      const pick = row.querySelector('.cw-pick');
      // 正在拖的那个不能动 value，否则色轮会跳回原位
      if (pick && document.activeElement !== pick) pick.value = val;

      const hex = row.querySelector('.cw-hex');
      if (hex && document.activeElement !== hex) {
        hex.value = val.replace('#', '').toUpperCase();
      }

      const rst = row.querySelector('.cw-rst');
      if (rst) {
        rst.disabled = !isCustom;
        rst.title = isCustom ? '恢复这一项的默认颜色' : '当前就是默认颜色';
      }
    });
  }

  function renderSegs() {
    $$('#segAccent button').forEach(b => {
      b.classList.toggle('on', b.dataset.v === (week.accentTarget || 'time'));
      b.onclick = () => { week.accentTarget = b.dataset.v; rememberStyle(); touch(); };
    });
    $$('#segPortrait button').forEach(b => {
      const on = (b.dataset.v === '1') === !!week.showPortrait;
      b.classList.toggle('on', on);
      b.onclick = () => {
        week.showPortrait = (b.dataset.v === '1');
        /*
         * 这个开关和别的开关不一样：它不只是改一个值，还要**把下面那块
         * 区域从空变成上传框**（或反过来）。
         *
         * 原来这里只调 touch()，而 touch() 刻意不重建 DOM（为了保住
         * 输入焦点、色轮拖动），于是 showPortrait 变成 true 了、
         * 画布上也画出立绘区了，但侧栏那块永远是空的 ——
         * 用户看到的景象就是「开关不顶用」。
         *
         * 所以这里必须显式重建三样东西：按钮高亮、上传区、画布。
         */
        $$('#segPortrait button').forEach(x => {
          x.classList.toggle('on', (x.dataset.v === '1') === !!week.showPortrait);
        });
        renderPortraitBox();
        touch();
      };
    });
    /*
     * 导出签名开关。
     *
     * 判据用 `!== false` 而不是 `!!`：老数据里没有这个字段，
     * 按 `!!` 会得到 false —— 所有存量周表一夜之间都没签名了，
     * 用户并不知道自己"关过"。默认开是设计意图，就要让缺省值等于开。
     */
    $$('#segStamp button').forEach(b => {
      const on = (b.dataset.v === '1') === (week.showStamp !== false);
      b.classList.toggle('on', on);
      b.onclick = () => { week.showStamp = (b.dataset.v === '1'); touch(); };
    });
  }

  /* ================================================================ 背景图 */

  /*
   * 背景图这一块的做法和立绘**故意不一样**，理由值得写下来。
   *
   * 立绘那块的每个按钮点一下都 renderPortraitBox() 整块重建 —— 因为
   * 开/关会改变"这块区域里有哪些东西"，重建是必须的。
   *
   * 背景图这里有三个滑杆（透明度/清晰度/压暗）。滑杆在拖动时
   * 每动一像素就 input 一次，如果每次 input 都整块重建 DOM，
   * 正在拖的那个 input 会被摘下来 —— 表现是"滑杆拖一下就跳走、
   * 手感断裂"。这就是 touch() 不肯重建 DOM 的原因。
   *
   * 所以这里的分工是：
   *   - 数值类（三个滑杆 + 滤镜）：**只改数据 + 重绘**，绝不重建 DOM
   *   - 结构类（放图 / 移除图）：必须重建，因为 DOM 形状变了
   *
   * 判据很简单：会不会改变"这块区域里有几个元素"。会 → 重建；不会 → 别碰。
   */

  const BG_DROP_HINT = '<b>拖入背景图</b>或点击选择文件';

  /*
   * 「排期条底色」透明度滑杆。
   *
   * --- 用户：「希望"周几"的那个横条可以调整透明度…我加了背景，
   *             但是横条透明度没有，完全看不到背景」 ---
   *
   * 那个"横条"就是每一行的卡片底（painter.chipFill）。它原来是实色填充，
   * 压在铺满画布的背景图上就是一块板子，背景彻底被挡。
   *
   * 三件事决定了它的位置和形态：
   *   ① 放在「背景图」区块里 —— 用户是"加了背景才想让它透"，
   *      旋钮跟着因走，比放在通用设置里好找。
   *   ② **没背景图时也显示** —— 否则用户先找旋钮找不到，
   *      以为没这功能；而且调了之后他可能才去放图。
   *   ③ 值贴着一个 % 标签实时变 —— 这个旋钮的效果是渐变的，
   *      没有数字反馈用户不知道自己拉到了多少。
   *
   * 抽成函数是因为它要在 renderBgBox 的两个分支里各出现一次
   * （有图 / 没图）。两处各写一遍必然会有一处忘了同步 ——
   * 这个项目里"同一件事两条路径只修一条"已经栽过三次。
   */
  function appendRowOpacity(host) {
    const row = document.createElement('div');
    row.className = 'srow bg-slider-row';

    const lab = document.createElement('span');
    lab.textContent = '排期条底色';
    lab.title = '每一天那块浅色底的透明度。调低就能透出背景图';
    /*
     * label 用「排期条底色」而不是「周几」——
     * 用户口语说的是"周几那个横条"，但它盖住的不只是周几那一栏，
     * 而是整行（含内容）。叫「周几」会让人以为只影响左边那一小块。
     */

    const inp = document.createElement('input');
    inp.type = 'range';
    inp.className = 'slider';
    inp.min = 0; inp.max = 1; inp.step = 0.01;
    inp.value = Number.isFinite(Number(week.rowOpacity))
      ? Math.max(0, Math.min(1, Number(week.rowOpacity)))
      : 1;
    inp.title = '0% = 完全透明（只剩文字浮在背景上）；100% = 现在的实色底';

    const val = document.createElement('span');
    val.className = 'slider-val';
    val.textContent = Math.round(Number(inp.value) * 100) + '%';

    // 和立绘/背景那几个滑杆同一套：只改数据 + 合并重绘，不重建 DOM
    inp.oninput = () => {
      week.rowOpacity = Number(inp.value);
      val.textContent = Math.round(Number(inp.value) * 100) + '%';
      scheduleCanvas();
    };
    /*
     * 松手才记一次样式。
     *
     * 拖动过程中每 5ms 写一次 localStorage 是纯浪费，
     * 而这个值属于"样式"，该跟 rememberStyle 那套走 ——
     * 换周新建时能沿用过。
     */
    inp.onchange = () => rememberStyle();

    row.appendChild(lab);
    row.appendChild(inp);
    row.appendChild(val);
    host.appendChild(row);

    /*
     * 一句话解释它到底改了哪儿。
     *
     * 这个旋钮的现象很反直觉：拉到 0 时"卡片底整个消失"，
     * 但在浅色主题+没有背景图的情况下，看起来就是"什么都没变"
     * （因为主题底色本来是白的，白底变透明看不出差别）。
     * 不解释的话，用户会以为坏了。
     */
    if (Number(inp.value) < 0.999 && !week.bgImage) {
      const hint = document.createElement('div');
      hint.className = 'hintline';
      hint.textContent = '没有背景图时调这个看不出变化（底下是主题底色）。放一张背景图才有效果';
      host.appendChild(hint);
    }
    return row;
  }

  function renderBgBox() {
    const host = $('#bgBox');
    if (!host) return;
    host.innerHTML = '';

    const btnClear = $('#btnBgClear');
    if (btnClear) btnClear.hidden = !week.bgImage;

    if (!week.bgImage) {
      const drop = document.createElement('div');
      drop.className = 'portrait-drop bg-drop';
      drop.innerHTML = BG_DROP_HINT +
        '<div style="margin-top:5px;font-size:10px;color:var(--ui-ink3)">' +
        '会按画布比例裁切，不拉伸</div>';

      const file = document.createElement('input');
      file.type = 'file';
      file.accept = 'image/png,image/webp,image/jpeg';
      file.style.display = 'none';
      file.onchange = () => file.files[0] && readBgImage(file.files[0]);
      drop.onclick = () => file.click();
      drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
      drop.ondragleave = () => drop.classList.remove('over');
      drop.ondrop = e => {
        e.preventDefault();
        drop.classList.remove('over');
        const f = e.dataTransfer.files[0];
        if (f) readBgImage(f);
      };

      host.appendChild(drop);
      host.appendChild(file);
      /*
       * 这里**不 return** —— 下面那个「排期条底色」滑杆和有没有背景图无关，
       * 两种状态下都该出现（见后面那段注释）。原来的 return 会把它挡掉，
       * 用户没放背景图时就找不到这个旋钮，而他恰恰是"先放图再找旋钮"，
       * 于是永远觉得"没有这个功能"。
       */
      return appendRowOpacity(host);
    }

    /* ---- 已经有图：预览卡 + 三个滑杆 + 滤镜 ---- */
    const prev = document.createElement('div');
    prev.className = 'portrait-prev bg-prev';
    const mb = (week.bgImage.length / 1024 / 1024).toFixed(1);
    prev.innerHTML = `<img src="${week.bgImage}" alt="">
      <div style="font-size:11px;color:var(--ui-ink2)">背景图已放入<br>
      <span style="color:var(--ui-ink3);font-size:10px">${mb}MB · 铺满并居中裁切</span></div>`;
    host.appendChild(prev);

    /*
     * 三个滑杆。
     *
     * show 把 0~1 映射成百分比显示，但**存的是 0~1 的原值** ——
     * 存百分比的话，以后要改区间（比如允许 1.2 过曝）就得迁移数据。
     */
    const rows = [
      { key: 'bgOpacity', label: '透明度', lo: 0, hi: 1, step: 0.01, fmt: v => Math.round(v * 100) + '%' },
      { key: 'bgClarity', label: '清晰度', lo: 0, hi: 100, step: 1, fmt: v => Math.round(v) + '' },
      { key: 'bgDim', label: '压暗', lo: 0, hi: 1, step: 0.01, fmt: v => Math.round(v * 100) + '%' }
    ];

    rows.forEach(r => {
      const row = document.createElement('div');
      row.className = 'srow bg-slider-row';
      const lab = document.createElement('span');
      lab.textContent = r.label;
      const inp = document.createElement('input');
      inp.type = 'range';
      inp.className = 'slider';
      inp.min = r.lo; inp.max = r.hi; inp.step = r.step;
      inp.value = Number(week[r.key]);
      const val = document.createElement('span');
      val.className = 'slider-val';
      val.textContent = r.fmt(inp.value);

      /*
       * input 事件里**只改数据 + 重绘**，不重建 DOM。
       * 重建会把 inp 从文档里摘掉，拖动立刻中断。
       *
       * 重绘走 scheduleCanvas()，不走 touch()：和立绘透明度滑杆同一个理由
       * ——数字标签每像素都更新，画布一帧最多画一次。三个滑杆
       * （透明度/清晰度/压暗）拖起来重绘频率是一样的，只修一个没意义。
       */
      inp.oninput = () => {
        week[r.key] = Number(inp.value);
        val.textContent = r.fmt(inp.value);
        scheduleCanvas();
      };
      row.appendChild(lab);
      row.appendChild(inp);
      row.appendChild(val);
      host.appendChild(row);
    });

    /* 滤镜：点选式，和滑杆相反 —— 它只有几个离散值，用按钮更直观 */
    const frow = document.createElement('div');
    frow.className = 'srow';
    frow.innerHTML = '<span>滤镜</span>';
    const fseg = document.createElement('div');
    fseg.className = 'seg bg-filter-seg';
    C.BG_FILTERS.forEach(f => {
      const b = document.createElement('button');
      b.dataset.v = f.id;
      b.textContent = f.name;
      b.classList.toggle('on', (week.bgFilter || 'none') === f.id);
      b.onclick = () => {
        week.bgFilter = f.id;
        fseg.querySelectorAll('button').forEach(x =>
          x.classList.toggle('on', x.dataset.v === f.id));
        touch();
      };
      fseg.appendChild(b);
    });
    frow.appendChild(fseg);
    host.appendChild(frow);

    /*
     * 字看不清的提醒。
     *
     * 这不是"多做一步"—— 照片当底、主题给的深色字，两者叠一起就是
     * 看不见。程序能算出来（近似），就该当场告诉用户按哪个键。
     * 不算的话，用户只会觉得"放背景图之后字变糊了"，然后放弃这个功能。
     */
    if (Number(week.bgOpacity) > 0.45 && Number(week.bgDim) < 0.2) {
      const warn = document.createElement('div');
      warn.className = 'hintline warn';
      warn.textContent = '! 图比较实、又没压暗，正文可能看不清。把「压暗」拉高一点';
      host.appendChild(warn);
    }

    /*
     * 排期条底色放在最后 —— 它调的是"正文那一层的底"，
     * 而上面几个调的是"背景图本身"。先改图、再改图的遮挡物，
     * 顺序和用户动手的顺序一致。
     */
    appendRowOpacity(host);
  }

  /*
   * 读背景图。
   *
   * 和立绘不同的一点：背景图是 cover 铺满整张画布的，裁切后
   * 有效分辨率决定清晰度。所以长边阈值给得比立绘高 ——
   * 立绘最多占半幅宽，背景铺满 1920，1200 长边会被拉糊。
   * 但也不能不压：一张 6000px 的原图 base64 之后是十几 MB，
   * 每次保存都要写一遍，纯属浪费。
   */
  const BG_MAX_SIDE = 1920;
  const BG_MAX_BYTES = 4.5 * 1024 * 1024;

  function readBgImage(file) {
    if (!file.type.startsWith('image/')) { toast('需要图片文件'); return; }

    const r = new FileReader();
    r.onload = () => {
      const img = new Image();
      img.onload = () => {
        const long = Math.max(img.width, img.height);
        if (long <= BG_MAX_SIDE) { putBgImage(r.result); return; }

        const k = BG_MAX_SIDE / long;
        const cv = document.createElement('canvas');
        cv.width = Math.round(img.width * k);
        cv.height = Math.round(img.height * k);
        const cx = cv.getContext('2d');
        cx.imageSmoothingQuality = 'high';
        cx.drawImage(img, 0, 0, cv.width, cv.height);

        /*
         * 背景图**可以转 JPEG**，不像立绘必须保透明 —— 背景是铺满的，
         * 底下透不透没有任何意义（永远被它自己盖住）。JPEG 同画质下
         * 体积通常只有 PNG 的三分之一，这种"确定不需要 alpha"的场合
         * 用 PNG 纯属白白撑大数据文件。
         */
        let out = cv.toDataURL('image/jpeg', 0.9);
        if (out.length > BG_MAX_BYTES) {
          out = cv.toDataURL('image/jpeg', 0.78);
        }
        putBgImage(out);
        toast(`背景图已压缩到 ${cv.width}×${cv.height}`);
      };
      img.onerror = () => toast('这张图读不出来，换一张试试');
      img.src = r.result;
    };
    r.onerror = () => toast('读不了这个文件');
    r.readAsDataURL(file);
  }

  function putBgImage(dataUrl) {
    const prev = week.bgImage;
    week.bgImage = dataUrl;

    const sizeMB = (dataUrl.length / 1024 / 1024).toFixed(1);
    if (dataUrl.length > BG_MAX_BYTES) {
      week.bgImage = prev;
      toast(`这张图压完还有 ${sizeMB}MB，存不下。换分辨率低一点的`, 4200);
      return;
    }

    // 试存一次；存不下就回退，不假装成功
    const before = dirty;
    save(true);
    if (dirty === true && before !== true) {
      week.bgImage = prev;
      renderBgBox();
      touch();
      return;
    }

    renderBgBox();          // 结构变了（从上传框 → 预览+滑杆），必须重建
    touch();
    toast(`背景图已放入（${sizeMB}MB）`);
  }

  function renderPortraitBox() {
    const host = $('#portraitBox');
    host.innerHTML = '';
    if (!week.showPortrait) return;

    /*
     * 宫格版式不支持立绘 —— 但这里不能只是"提示一下"。
     *
     * 原来的做法是显示一行"宫格版式不支持"，可开关还留在"开"的位置，
     * 用户切回列表条时立绘突然冒出来，或者更常见的：他以为提示是
     * 无关紧要的警告，导出后发现根本没有立绘。
     *
     * 现在直接说清楚是**谁来负责关掉它**：不是让用户自己去关开关，
     * 而是告诉他"这个版式放不下，换版式就有"。同时把已存的图留在
     * 数据里，切回去立刻还在 —— 不因为他切了下版式就把图丢了。
     */
    if (week.layout === 'card') {
      const warn = document.createElement('div');
      warn.className = 'hintline warn';
      warn.innerHTML = week.portraitDataUrl
        ? '! 宫格版式放不下立绘。图还留着，切回「列表条」或「极简」就会出现'
        : '! 宫格版式放不下立绘。切回「列表条」或「极简」再放图';
      host.appendChild(warn);
      return;
    }

    if (week.portraitDataUrl) {
      const box = document.createElement('div');
      box.className = 'portrait-prev';
      // 体积要显示出来 —— 这是唯一会撑爆本机存储的东西，不能藏
      const mb = (week.portraitDataUrl.length / 1024 / 1024).toFixed(1);
      box.innerHTML = `<img src="${week.portraitDataUrl}" alt="">
        <div style="font-size:11px;color:var(--ui-ink2)">已放入立绘<br>
        <span style="color:var(--ui-ink3);font-size:10px">${mb}MB · 建议透明底 PNG</span></div>
        <button class="x" title="移除">×</button>`;
      box.querySelector('.x').onclick = () => {
        week.portraitDataUrl = '';
        /*
         * 必须显式重建，不能只调 touch()。
         *
         * --- 这和「开关不顶用」是同一个根因，我又犯了一次 ---
         *
         * 用户：「我移除之后还需要重新开闭一次立绘位的按钮才会消失。」
         *
         * 数据是对的（portraitDataUrl 立刻变空、画布上立绘也没了），
         * 但侧栏那张预览卡还挂着，连"大小 / 放哪边"两行也还在 ——
         * 因为 touch() 刻意不重建 DOM（为了保输入焦点和色轮拖动）。
         *
         * 判据还是那条：**会不会改变"这块区域里有几个元素"**。
         * 移除一张图，从「预览卡 + 调参 + 空」变成「上传框」，
         * 元素数量变了 → 必须重建。
         */
        renderPortraitBox();
        touch();
        toast('立绘已移除');
      };
      host.appendChild(box);

      /*
       * 尺寸与方位。
       *
       * 只给"开/关"是不够的 —— 用户说的"功能不完善"，具体就是放进来之后
       * 只能认命：竖长条的立绘被框在 34% 里显得又瘦又小，横构图的又被
       * 切掉两侧。而"太大/太小/该放左边"这三件事，只有用户自己知道。
       *
       * 竖版（9:16）不显示方位 —— 那时候立绘是横置在头部下方的，
       * 没有左右可言，摆一个按了没反应的按钮比不摆更糟。
       */
      const tune = document.createElement('div');
      tune.className = 'portrait-tune';

      /*
       * 叠放方式 —— 这一行是「立绘挤压正文」的正解。
       *
       * 用户原话：「立绘直接压在文字上面+可修改透明度，或者立绘垫在文字下面。」
       *
       * 所以三档的措辞必须说清**正文会怎么样**，而不是只说立绘在哪：
       *   「占位」——三个字讲不明白为什么正文变窄，写成"正文让开"
       *   「压上」——要顺带交代"会盖住字，调透明度"
       * 用户不需要知道内部的 portraitLayer 叫什么，只需要知道按下去之后
       * 那张图上会发生什么。
       */
      const layerRow = document.createElement('div');
      layerRow.className = 'srow';
      layerRow.innerHTML = '<span>叠放</span>';
      const layerSeg = document.createElement('div');
      layerSeg.className = 'seg';
      [
        ['front', '压在上面', '立绘盖在正文上面，用透明度让字透出来'],
        ['behind', '垫在下面', '正文盖在立绘上面，字完全不受影响'],
        ['aside', '占一块', '正文给立绘让开，文字会被挤窄']
      ].forEach(([v, label, tip]) => {
        const b = document.createElement('button');
        b.dataset.v = v;
        b.textContent = label;
        b.title = tip;
        b.classList.toggle('on', (week.portraitLayer || 'front') === v);
        b.onclick = () => {
          week.portraitLayer = v;
          /*
           * 必须整块重建，不能只改 class。
           *
           * 切到「占一块」时下面要冒出一行「放哪边」以外的东西没有，
           * 但切到 behind / front 时透明度滑杆要出现、切回 aside 时要消失 ——
           * 元素数量变了，正是那条"必须显式重建"的判据。
           * 顺带把 on 状态刷成新的，两件事一次做完。
           */
          renderPortraitBox();
          touch();
        };
        layerSeg.appendChild(b);
      });
      layerRow.appendChild(layerSeg);
      tune.appendChild(layerRow);

      /*
       * 透明度只在 behind / front 下有意义。
       *
       * aside 的立绘是"占一块矩形"，没有东西叠着它，调透明度只会
       * 让立绘变淡 —— 那是另一个功能（做旧），不是这里要的。
       * 不给它滑杆，比给一个"拖了只是变淡"的滑杆诚实。
       */
      const lay = week.portraitLayer || 'front';
      if (lay === 'front' || lay === 'behind') {
        const opRow = document.createElement('div');
        opRow.className = 'srow bg-slider-row';
        const opLab = document.createElement('span');
        opLab.textContent = '透明度';
        const opInp = document.createElement('input');
        opInp.type = 'range';
        opInp.className = 'slider';
        opInp.min = 0.15; opInp.max = 1; opInp.step = 0.01;
        opInp.value = Number.isFinite(Number(week.portraitOpacity))
          ? Number(week.portraitOpacity) : 0.85;
        const opVal = document.createElement('span');
        opVal.className = 'slider-val';
        opVal.textContent = Math.round(opInp.value * 100) + '%';
        // 滑杆只改数据，不重建 DOM —— 重建会把滑块从文档里摘掉、拖动中断
        opInp.oninput = () => {
          week.portraitOpacity = Number(opInp.value);
          opVal.textContent = Math.round(opInp.value * 100) + '%';
          /*
           * 走合并调度，不走 touch()。
           *
           * 用户：「拖动立绘透明度调整的时候画面会疯狂闪烁…
           *       没必要每拖一次就瞬间渲染一下，渲染频率过高了。」
           *
           * 数字标签必须**每一像素都更新**（那是文字，即时反馈是应该的），
           * 但画布只需要跟到"一帧一次"。重绘一次 1ms，而 input 事件
           * 密到 5ms 一次 —— 多出来的那些画的是肉眼分辨不出的差异。
           */
          scheduleCanvas();
        };
        opRow.appendChild(opLab);
        opRow.appendChild(opInp);
        opRow.appendChild(opVal);
        tune.appendChild(opRow);
      }

      const sizeRow = document.createElement('div');
      sizeRow.className = 'srow';
      sizeRow.innerHTML = '<span>大小</span>';
      const sizeSeg = document.createElement('div');
      sizeSeg.className = 'seg';
      [['0.7', '小'], ['1', '中'], ['1.25', '大'], ['1.4', '特大']].forEach(([v, label]) => {
        const b = document.createElement('button');
        b.dataset.v = v;
        b.textContent = label;
        const cur = Number.isFinite(week.portraitScale) ? week.portraitScale : 1;
        b.classList.toggle('on', Math.abs(cur - Number(v)) < 0.001);
        b.onclick = () => { week.portraitScale = Number(v); touch(); };
        sizeSeg.appendChild(b);
      });
      sizeRow.appendChild(sizeSeg);
      tune.appendChild(sizeRow);

      /*
       * 方位只在横版时有意义。
       *
       * 判据用 `h / w > 0.85` —— 和 computeBox 里的 isPortrait 同一口径
       * （core 里就这一条，两处都照它走）。不自己另写"宽小于高"之类的
       * 近似判断，否则方形图会被判成横版、摆出一个点了没反应的按钮。
       */
      const szObj = C.SIZES.find(s => s.id === sizeId) || C.SIZES[0];
      if (!(szObj.h / szObj.w > 0.85)) {
        const sideRow = document.createElement('div');
        sideRow.className = 'srow';
        sideRow.innerHTML = '<span>放哪边</span>';
        const sideSeg = document.createElement('div');
        sideSeg.className = 'seg';
        [['left', '左'], ['right', '右']].forEach(([v, label]) => {
          const b = document.createElement('button');
          b.dataset.v = v;
          b.textContent = label;
          b.classList.toggle('on', (week.portraitSide === 'left' ? 'left' : 'right') === v);
          b.onclick = () => { week.portraitSide = v; touch(); };
          sideSeg.appendChild(b);
        });
        sideRow.appendChild(sideSeg);
        tune.appendChild(sideRow);
      }

      /*
       * 压在上面又几乎不透明 —— 提醒。
       *
       * 这和背景图那条"图实、没压暗、字看不清"是同一类：程序算得出来，
       * 就该当场说。不然用户把透明度拖到 100%，发现整行标题被立绘盖住，
       * 第一反应是"生成坏了"，而不是"我拖到 100% 了"。
       */
      const layNow = week.portraitLayer || 'front';
      const opNow = Number.isFinite(Number(week.portraitOpacity))
        ? Number(week.portraitOpacity) : 0.85;
      if (layNow === 'front' && opNow > 0.95) {
        const warn = document.createElement('div');
        warn.className = 'hintline warn';
        warn.textContent = '! 压在上面又不透明，正文会被完全盖住。往下拉一点，或改成「垫在下面」';
        tune.appendChild(warn);
      }

      host.appendChild(tune);
    } else {
      const drop = document.createElement('div');
      drop.className = 'portrait-drop';
      drop.innerHTML = '<b>拖入立绘图片</b>或点击选择文件';
      const file = document.createElement('input');
      file.type = 'file';
      file.accept = 'image/png,image/webp,image/jpeg';
      file.style.display = 'none';
      file.onchange = () => file.files[0] && readPortrait(file.files[0]);
      drop.onclick = () => file.click();
      drop.ondragover = e => { e.preventDefault(); drop.classList.add('over'); };
      drop.ondragleave = () => drop.classList.remove('over');
      drop.ondrop = e => {
        e.preventDefault();
        drop.classList.remove('over');
        const f = e.dataTransfer.files[0];
        if (f) readPortrait(f);
      };
      host.appendChild(drop);
      host.appendChild(file);
    }
  }

  /*
   * 读立绘。
   *
   * 这里的关键数字是从 localStorage 实测配额倒推出来的，不是拍脑袋：
   *
   *   localStorage 写到 6MB 就 QuotaExceededError（实测）
   *   base64 是原图的 4/3
   *   → 原图必须 ≲ 4MB 才装得下，还要给别的周留余量
   *
   * 所以处理顺序是：**先压缩，再看大小**。原图 4MB 的 PNG 压成
   * 长边 1200 的 PNG，通常只剩几百 KB —— 这一张图在画布上最多占
   * 半幅宽，1200px 长边导出 2x 完全够用，再大就是纯浪费配额。
   *
   * 原来只做"超过 8MB 就拒绝"，而 8MB 这个数比配额本身还大，
   * 等于把用户放进一个必然失败的路径里 —— 他能选进来，却存不上。
   */
  const PORTRAIT_MAX_SIDE = 1200;   // 压缩后的长边
  const PORTRAIT_MAX_BYTES = 3.2 * 1024 * 1024;  // 压缩后再超这个就拒绝

  function readPortrait(file) {
    if (!file.type.startsWith('image/')) { toast('需要图片文件'); return; }

    const r = new FileReader();
    r.onload = () => {
      const img = new Image();
      img.onload = () => {
        // 长边超过阈值才压，不然白白重编码一次
        const long = Math.max(img.width, img.height);
        if (long <= PORTRAIT_MAX_SIDE) { putPortrait(r.result); return; }

        const k = PORTRAIT_MAX_SIDE / long;
        const cv = document.createElement('canvas');
        cv.width = Math.round(img.width * k);
        cv.height = Math.round(img.height * k);
        const cx = cv.getContext('2d');
        cx.imageSmoothingQuality = 'high';
        cx.drawImage(img, 0, 0, cv.width, cv.height);

        // PNG 保透明底（立绘几乎都是透明底，转 JPEG 会把底变白）
        const out = cv.toDataURL('image/png');
        if (out.length > PORTRAIT_MAX_BYTES) {
          // PNG 还太大，退到 WebP —— 透明底一样能保，体积小很多
          const webp = cv.toDataURL('image/webp', 0.92);
          if (webp.length < out.length && webp.indexOf('data:image/webp') === 0) {
            putPortrait(webp);
            toast(`立绘已压缩到 ${cv.width}×${cv.height}`);
            return;
          }
        }
        putPortrait(out);
        toast(`立绘已压缩到 ${cv.width}×${cv.height}`);
      };
      img.onerror = () => toast('这张图读不出来，换一张试试');
      img.src = r.result;
    };
    r.onerror = () => toast('读不了这个文件');
    r.readAsDataURL(file);
  }

  /** 落进数据并当场验证能不能存下 —— 存不下就立刻说，不要等下次自动保存 */
  function putPortrait(dataUrl) {
    const prev = week.portraitDataUrl;
    week.portraitDataUrl = dataUrl;

    const sizeMB = (dataUrl.length / 1024 / 1024).toFixed(1);
    if (dataUrl.length > PORTRAIT_MAX_BYTES) {
      week.portraitDataUrl = prev;
      toast(`这张图压完还有 ${sizeMB}MB，本机存不下。换分辨率低一点的`, 4200);
      return;
    }

    /*
     * 试存一次。存不下就回退，而不是让用户以为成功了。
     * 这里复用的是真实的保存路径（save），不是另写一套判断 ——
     * 否则又是"两套规则"。
     */
    const before = dirty;
    save(true);
    if (dirty === true && before !== true) {
      // 保存失败（save 里已经把提示打出来了），把立绘退回去
      week.portraitDataUrl = prev;
      renderPortraitBox();
      touch();
      return;
    }

    /*
     * 必须显式重建侧栏，不能只调 touch()。
     *
     * --- 这个坑犯到第三次了，前两次是「开关不顶用」和「移除不消失」 ---
     *
     * 用户：「立绘位开启之后导入图片，在导入图片那边不会立即更新，
     * 需要关闭再重新开启立绘位后才会发现已经有导入图片了。」
     *
     * 判据还是那一条：**会不会改变"这块区域里有几个元素"**。
     * 导入一张图，从「上传框」变成「预览卡 + 叠放 + 大小 + 方向 + 透明度」，
     * 元素数量变了 → 必须重建。
     *
     * 而 touch() 刻意不重建 DOM（为了保输入焦点、保色轮拖动），
     * 所以它**永远**不会更新这块区域。移除那一次我加了 renderPortraitBox()，
     * 导入这一次却漏了 —— 同一件事两条路径，一条修了一条没修。
     * 不对称比全错更难查：用户会觉得"有时候灵有时候不灵"。
     */
    renderPortraitBox();
    touch();
    toast(`立绘已放入（${sizeMB}MB）`);
  }

  /* ---------------------------------------------------------------- 自检 */

  function renderGuard() {
    const host = $('#guardList');
    const res = C.validate(week, sizeId);
    host.innerHTML = '';

    const cnt = $('#guardCount');
    if (!res.issues.length) {
      cnt.textContent = '全部通过';
      cnt.className = 'mini';
      host.innerHTML = '<div class="guard-item k"><span class="g">✓</span><span>没有发现排版问题，可以导出</span></div>';
      return;
    }
    const errs = res.issues.filter(i => i.level === 'error');
    cnt.textContent = errs.length ? `${errs.length} 处必填未完成` : `${res.issues.length} 条建议`;
    cnt.className = 'mini' + (errs.length ? ' bad' : '');

    res.issues.slice(0, 8).forEach(it => {
      const d = document.createElement('div');
      d.className = 'guard-item ' + (it.level === 'error' ? 'e' : 'w');
      const where = it.dow != null ? C.WEEKDAY_FULL[it.dow] + '：' : '';
      d.innerHTML = `<span class="g">${it.level === 'error' ? '✕' : '!'}</span><span>${where}${escapeHtml(it.msg)}</span>`;
      if (it.dow != null) {
        d.style.cursor = 'pointer';
        d.onclick = () => { openDow = it.dow; renderDayList(); };
      }
      host.appendChild(d);
    });
    if (res.issues.length > 8) {
      const more = document.createElement('div');
      more.className = 'hintline';
      more.textContent = `还有 ${res.issues.length - 8} 条…`;
      host.appendChild(more);
    }
  }

  /* ---------------------------------------------------------------- 改动调度 */

  function touch() {
    markDirty();
    renderCanvas();
    // 列表摘要会变，但不重建整个列表以保留输入焦点
    refreshDaySummaries();
    /*
     * 颜色面板同理，只同步状态、不重建 DOM。
     * 颜色一变，"哪些行已自定义 / 哪些行对比度太弱 / 复位键能不能点"
     * 这几件事全都跟着变，不同步的话面板显示的和画布上的是两回事。
     * 但绝不能在这里调 renderColors() —— 拖色轮时 oninput 连续触发，
     * 重建 DOM 会把正在拖的 input 摘下来，色轮当场中断。
     */
    syncColorStates();
    renderGuard();
    renderWeekLabel();
  }

  /**
   * 用户开始动手改内容了，示范标记就该撤掉，
   * 否则「当前是示范内容」这条提醒会一直挂着。
   */
  function clearDemoFlag() {
    if (week && week.isDemo) week.isDemo = false;
  }

  function refreshDaySummaries() {
    const nodes = $$('#dayList .day');
    const hasTime = C.docUsesTime(week);
    nodes.forEach((node, i) => {
      const d = week.days[i];
      if (!d) return;
      const first = C.rowEntries(d)[0] || { time: '', title: '', type: 'talk', typeText: '' };
      const sum = node.querySelector('.day-summary');
      if (!sum) return;
      sum.className = 'day-summary' + (d.off || !summaryOf(d) ? ' empty' : '');
      sum.innerHTML = d.off
        ? '<span style="color:var(--ui-ink3)">休息</span>'
        : `${hasTime ? `<span class="t">${escapeHtml(C.timeRangeText(first) || '--:--')}</span>` : ''}${escapeHtml(summaryOf(d))}${multiMark(d)}`;
      node.classList.toggle('is-off', !!d.off);
      node.classList.toggle('hl', C.rowEntries(d).some(s => s.highlight));

      /*
       * 「播 / 休」那对按钮的高亮必须在这里换。
       *
       * 这是同一类 bug 的第二个实例（第一个是时间红框）：
       * 高亮的 .on 类只在 renderDayList 建元素时设过一次，
       * 而 touch() 刻意不重建列表（要保住输入焦点），
       * 于是点「休」之后数据变了、画布变了、头部摘要也变了，
       * **只有那两个按钮还亮在原来那个上**。
       * 用户的原话是「“休”和“播”的按钮切换也不顺利」。
       *
       * 顺手把展开体整块的可见性也重算一遍：展开/收起走的是
       * renderDayList（会重建），但「休」影响到的是另一批派生显示，
       * 放在同一个函数里统一维护，比散在事件处理器里可靠。
       */
      node.querySelectorAll('.day-switch button').forEach(b => {
        const act = b.dataset.act;
        const on = (act === 'off') ? !!d.off : !d.off;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });

      /*
       * 展开面板里的那些东西也必须跟着刷 —— 而且必须和首屏用同一段代码。
       *
       * 这里原来只更新了头部的摘要和 has-err 类，**漏掉了展开体**：
       *   - 底部那行提示（「✕ 没填开播时间」）
       *   - 时间输入框的红框 .err
       *
       * 于是出现一个很难看的假象：用户明明把 20:00 打进去了，
       * 画面也立刻更新了，可输入框还红着、下边还写着「没填开播时间」。
       * 收起来再展开就好了 —— 因为 renderDayList 全量重建了展开体。
       * 用户的原话是「我明明写了时间，它和我说我没写时间」。
       *
       * 病根是 touch() 刻意不重建列表（要保住输入焦点），
       * 那么它就得**负责把展开体里所有"由数据派生"的显示刷新掉**。
       * 只刷一半，就会得到"数据对了、界面还错着"的状态。
       */
      syncEntryErrorMarks(node, d);

      node.classList.toggle('has-err', C.rowIssues(week, d).some(x => x.level === 'error'));
    });
    $('#dayCounter').textContent = counterText();
  }

  /**
   * 底部计数文案。
   *
   * 一天多场时「播 5 天」会漏掉场次信息 —— 用户真正关心的是
   * 这一周总共播几场。所以有多场时补一个「共 N 场」，
   * 一场一天的时候保持原文案，不要为了极少数情况把常见情况写啰嗦。
   */
  function counterText() {
    const isWeekly = C.docOf(week.doc).key === 'weekly';
    const total = week.days.length;
    const live = week.days.filter(d => !d.off).length;
    const extra = C.totalEntries(week) - total;

    if (!isWeekly) {
      const filled = week.days.filter(d => C.rowHasContent(d)).length;
      return extra > 0
        ? `${filled} 条已填 · 共 ${C.totalEntries(week)} 条`
        : `${live} 条已填 · 共 ${total} 条`;
    }
    return extra > 0
      ? `播 ${live} 天 · 休 ${total - live} 天 · 共 ${C.totalEntries(week)} 场`
      : `播 ${live} 天 · 休 ${total - live} 天`;
  }

  function markDirty() {
    dirty = true;
    $('#saveState').textContent = '未保存';
    $('#saveState').style.color = 'var(--ui-warn)';
    clearTimeout(saveTimer);
    // 1.2s 防抖：既不会每敲一个字就写 localStorage，也不至于关窗时还没落盘
    saveTimer = setTimeout(() => save(true), 1200);
  }

  /* ---------------------------------------------------------------- 保存 / 读档 */

  /*
   * 保存。
   *
   * --- 这版的存储换了地方，配额那段历史仍然值得留 ---
   *
   * 原来是 localStorage，实测在本机写到 6MB 就抛 QuotaExceededError
   * （1/2/4MB 成功，6MB 失败）。而立绘以 base64 存进
   * week.portraitDataUrl，base64 体积是原图的 4/3 ——
   * 一张 5MB 的 PNG 变成 6.99MB 字符串，必然超配额。
   *
   * 那时没有 try/catch 的后果很具体：setItem 抛错 → 冒泡进 markDirty 的
   * 定时器 → 没人接 → dirty 永远 true → 状态栏永远「未保存」，
   * 而且**这一份之前的内容也没存进去**。
   *
   * 现在数据写进 exe 旁边的 data\weeks.json（见 core.js 存储层），
   * 没有配额天花板，立绘再大也只是文件大一点。
   * 但**失败仍然要接住** —— 磁盘满、目录没权限、被杀软拦住，
   * 任何一种都还是会让写入失败，而"看起来已保存"比报错糟得多。
   */
  function save(silent) {
    const all = C.loadAll();
    const idx = all.findIndex(w => w.start === week.start);
    const payload = JSON.parse(JSON.stringify(week));
    if (idx >= 0) all[idx] = payload; else all.push(payload);
    all.sort((a, b) => (a.start < b.start ? 1 : -1));

    let wrote = false;
    try {
      /*
       * saveAll 现在返回布尔值（写文件是异步的，但"请求有没有发出去"
       * 是同步能知道的）。宿主那边的真实落盘结果通过
       * window.__wssStoreError 回来，由下面注册的处理器统一提示。
       */
      wrote = C.saveAll(all) !== false;
      // 「上次编辑的是哪一周」也用文件存，跟着整个 data 目录一起走
      C.writeStoreFile('active-week.txt', week.start);
    } catch (e) {
      wrote = false;
      console.error('[save] 失败', e);
    }

    if (!wrote) {
      dirty = true;
      $('#saveState').textContent = '保存失败';
      $('#saveState').style.color = 'var(--ui-danger)';
      toast('保存失败。检查一下程序目录里的 data 文件夹能不能写', 4800);
      return;
    }

    dirty = false;
    $('#saveState').textContent = '已保存';
    $('#saveState').style.color = '';
    if (!silent) toast('已保存到 data 目录');
  }

  function loadOrCreate() {
    const all = C.loadAll();
    const today = C.isoDate(C.mondayOf(new Date()));

    // 1) 上次在编辑的那一周（换周后重开应停在原地，而不是弹回本周）
    let remembered = '';
    try { remembered = C.readStoreFile('active-week.txt') || ''; } catch (e) {}
    remembered = String(remembered).trim();
    if (remembered) {
      const hit = all.find(w => w.start === remembered);
      if (hit) { week = hit; return; }
      // 有记录但那份数据还没落盘：直接按记录建一份
      if (/^\d{4}-\d{2}-\d{2}$/.test(remembered)) {
        week = C.createWeek(new Date(remembered + 'T00:00:00'));
        const last = all.find(w => w.start === remembered) || all[0];
        if (last) applyAsTemplate(week, last);
        return;
      }
    }

    // 2) 本周
    const hit = all.find(w => w.start === today);
    if (hit) { week = hit; return; }

    // 3) 拿最近一份当模板，排到本周
    const last = all[0];
    if (last) {
      week = C.createWeek(new Date());
      applyAsTemplate(week, last);
      return;
    }
    week = C.demoWeek(new Date());
  }

  /** 沿用上一份的样式与排期习惯，但清空标题（新的一周内容会变） */
  function applyAsTemplate(target, src) {
    target.theme = src.theme;
    target.layout = src.layout;
    target.accentTarget = src.accentTarget;
    target.title = src.title;
    target.handle = src.handle;
    target.subtitle = src.subtitle;
    target.timezoneNote = src.timezoneNote;
    target.showPortrait = src.showPortrait;
    target.portraitDataUrl = src.portraitDataUrl;
    (src.days || []).forEach((d, i) => {
      if (!target.days[i]) return;
      // 场次结构允许整体沿用（时间/栏目），标题不沿用 ——
      // 新一周的"播什么"一定不一样，抄过来只会让人忘改
      const srcList = C.rowEntries(d);
      if (!srcList.length) return;
      target.days[i].off = d.off;
      target.days[i].sessions = srcList.map(s => ({
        time: s.time,
        type: s.type,
        typeText: s.typeText,
        title: '',
        note: '',
        highlight: false
      }));
    });
  }

  /* ---------------------------------------------------------------- 与宿主通信 */

  // 在 exe 里运行时，window.chrome.webview 由 WebView2 注入。
  // 直接用浏览器打开 html 调试时它是 undefined，此时退回 a[download]。
  const host = (window.chrome && window.chrome.webview) || null;

  /*
   * 宿主的回复**必须按序号配对**，不能靠先进先出。
   *
   * 原来是一个数组 + shift()。那时候只有 EXPORT / OPENEXPORT 两种消息，
   * 一问一答，FIFO 恰好等价。
   *
   * 现在存储也走这条路（每次保存都发一条 SAVE），而保存是**不等回复**的 ——
   * 于是队列就乱了：保存的回复会被当成"上一次导出的结果"，
   * 导出拿到 "OK\ndata\weeks.json"，然后把它当成 PNG 的落盘路径。
   * 这类 bug 不报错、只是行为诡异，最难查。
   *
   * 现在：每条请求带 `#<seq>` 前缀，宿主原样带回，这里按 seq 查表。
   * 没登记过的 seq（就是 SAVE 那类后台请求）不进队列，只做错误上报。
   */
  const hostWaiters = new Map();
  let hostSeq = 0;

  if (host) {
    host.addEventListener('message', e => {
      const s = String(e.data || '');
      /*
       * 宿主回复的格式是：  #<seq>\nOK\n<正文>   或   #<seq>\nERR\n<原因>
       *
       * 这里把 `#<seq>` 这一行剥掉再往下传，于是 askHost 的调用方
       * 拿到的仍然是老格式（首行 OK/ERR，后面是正文）——
       * 各处解析代码一行都不用改。
       */
      const nl = s.indexOf('\n');
      const head = nl < 0 ? s : s.slice(0, nl);
      const rest = nl < 0 ? '' : s.slice(nl + 1);

      const m = /^#(\d+)$/.exec(head);
      if (!m) {
        // 不带序号的回复：多半是宿主还是老版本，退回"给第一个等待者"
        const first = hostWaiters.keys().next();
        if (!first.done) {
          const k = first.value;
          const fn = hostWaiters.get(k);
          hostWaiters.delete(k);
          if (fn) fn(s);
        }
        return;
      }

      const seq = Number(m[1]);
      const fn = hostWaiters.get(seq);
      if (fn) {
        hostWaiters.delete(seq);
        fn(rest);
        return;
      }

      /*
       * 没人等这条回复 —— 它是 SAVE 那类"发了就不管"的请求。
       * 但失败必须说：写盘失败等于这次编辑会丢。
       */
      if (rest.indexOf('ERR') === 0) {
        const why = rest.slice(rest.indexOf('\n') + 1) || rest;
        if (typeof window.__wssStoreError === 'function') window.__wssStoreError(why);
      }
    });
  }

  /** 给宿主发一条消息并等回复 */
  function askHost(msg) {
    return new Promise(resolve => {
      if (!host) { resolve('NOHOST'); return; }
      const seq = ++hostSeq;
      hostWaiters.set(seq, resolve);
      host.postMessage('#' + seq + '\n' + msg);
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('读取 PNG 失败'));
      r.readAsDataURL(blob);
    });
  }

  /* ---------------------------------------------------------------- 数据接口 */

  /*
   * 导出 / 导入 JSON。
   *
   * 这个功能的**用户**不是普通主播，而是"想把这份内容交给 AI 处理"的人。
   * 所以设计的重点不是"备份"（那是「保存到本机」的职责），而是让一份
   * 数据能出去、能被改、能回来，中间不需要点任何界面。
   *
   * 三个决定：
   *
   *   1. 导出就是当前 week 的完整快照，不裁剪、不省略空字段。
   *      裁剪会让"读进来再写回去"丢东西，AI 拿到的就不是全貌。
   *
   *   2. 导入**替换**当前这一份，但不动别的周。用户的心理模型是
   *      "我在改这一份"，不是"我在恢复整个数据库"。
   *
   *   3. 导入前必须跑 core.inspectImport，把「不会报错但也不显示」
   *      的问题当场说出来。否则用户改完导回来，看到图上少了一块，
   *      只会以为 AI 把内容吃了 —— 实际是字段名拼错了。
   */

  let dataTab = 'out';

  /** 当前这份的 JSON 文本（确定性的键顺序，方便 diff） */
  function weekJson() {
    const copy = JSON.parse(JSON.stringify(week));
    return JSON.stringify(copy, null, 2) + '\n';
  }

  function openData() {
    $('#dataOut').value = weekJson();
    $('#dataIn').value = '';
    $('#dataReport').innerHTML = '';
    $('#dataHint').textContent = '';
    // 真实存储位置：绿色版用户要确认"拷走文件夹能不能带走数据"
    const loc = $('#dataLoc');
    if (loc) loc.textContent = C.storeLocation();
    switchDataTab('out');
    $('#dataMask').classList.add('show');
  }

  function closeData() {
    $('#dataMask').classList.remove('show');
  }

  function switchDataTab(t) {
    dataTab = t;
    $$('.data-tab').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
    $('#paneOut').style.display = t === 'out' ? '' : 'none';
    $('#paneIn').style.display = t === 'in' ? '' : 'none';
    $('#dataApply').style.display = t === 'in' ? '' : 'none';
    $('#dataCopy').style.display = t === 'out' ? '' : 'none';
    if (t === 'in') checkDataInput();
  }

  /**
   * 边输边校验。
   *
   * 不等到点「导入」才报错 —— 那份 JSON 可能是几百行，等点了才说
   * "第 37 行的类型不认识"，用户还得自己去找。这里实时告诉他
   * 现在这份**能不能用**，以及哪些地方不会显示。
   */
  function checkDataInput() {
    const host = $('#dataReport');
    const txt = $('#dataIn').value.trim();
    host.innerHTML = '';
    $('#dataApply').disabled = false;

    if (!txt) {
      $('#dataHint').textContent = '';
      return;
    }

    let raw;
    try {
      raw = JSON.parse(txt);
    } catch (e) {
      $('#dataHint').textContent = '';
      addReportRow('e', '✗', '不是合法 JSON', e.message, '');
      $('#dataApply').disabled = true;
      return;
    }

    const rep = C.inspectImport(raw);
    const sys = C.adoptImport(raw, week.doc);

    if (rep.fatal.length) {
      $('#dataHint').textContent = '';
      rep.fatal.forEach(x => addReportRow('e', '✗', x.where, x.msg, x.fix));
      $('#dataApply').disabled = true;
      return;
    }

    // 语义：不会崩，但不显示 —— 最需要说清楚的一档
    rep.silent.forEach(x => addReportRow('s', '!', x.where, x.msg, x.fix));
    rep.notes.forEach(x => addReportRow('n', 'i', x.where, x.msg, x.fix));

    // 内容层：复用产品自检，和左侧「排版自检」是同一套结论
    const v = C.validate(sys.week, sizeId);
    v.issues.filter(i => i.level === 'error').forEach(i => addReportRow('e', '✗', '', i.msg, ''));
    v.issues.filter(i => i.level === 'warn').forEach(i => addReportRow('n', '!', '', i.msg, ''));

    /*
     * 拦不拦，判据是"导进去之后用户会不会觉得被骗"。
     *
     *   有 error                → 拦。图直接画不全。
     *   有 silent（内容不显示）  → 拦。这条才是这个功能存在的理由：
     *                              8 处不显示还放它进去，用户看到的是
     *                              "导入成功"然后图上空了一块 —— 比报错
     *                              更让人困惑，因为他不知道该改哪。
     *   只有 warn / notes        → 放行。都是"能看，但可能不是本意"，
     *                              比如标题全一样、礼物没写截止日。
     *
     * 一开始我只拦 error，结果一份带 8 处静默失效的数据畅通无阻。
     * 那条断言（`applyDisabled: false`）是我自己写下去时觉得"应该会是
     * true"的地方，跑出来才发现判据漏了一整个档位。
     *
     * 拦住了不等于不让用：旁边就是报告，逐条列出 where 和怎么改。
     * 用户改完再进来即可。
     */
    const blocked = v.errors > 0 || rep.silent.length > 0;
    $('#dataApply').disabled = blocked;

    const summary = [];
    if (rep.silent.length) summary.push(`${rep.silent.length} 处不会显示，先修`);
    else if (v.errors) summary.push(`${v.errors} 处必须先修`);
    else summary.push('可以导入');
    $('#dataHint').textContent = `${C.docOf(sys.week.doc).label} · ${sys.week.days.length} 条 · ${summary.join(' · ')}`;

    if (!rep.silent.length && !v.errors && !rep.notes.length) {
      addReportRow('k', '✓', '', '这份可以直接导入，内容和格式都没问题', '');
    } else if (blocked) {
      addReportRow('e', '✗', '', '上面这些会让图上看不到你写的内容，改完再导', '');
    }
  }

  function addReportRow(kind, glyph, where, msg, fix) {
    const host = $('#dataReport');
    const el = document.createElement('div');
    el.className = 'dr-item ' + kind;
    const g = document.createElement('span');
    g.className = 'dr-g';
    g.textContent = glyph;
    const box = document.createElement('span');
    if (where) {
      const w = document.createElement('span');
      w.className = 'dr-w';
      w.textContent = where;
      box.appendChild(w);
      box.appendChild(document.createElement('br'));
    }
    box.appendChild(document.createTextNode(msg));
    if (fix) {
      const f = document.createElement('span');
      f.className = 'dr-f';
      f.textContent = '→ ' + fix;
      box.appendChild(f);
    }
    el.appendChild(g);
    el.appendChild(box);
    host.appendChild(el);
  }

  function applyData() {
    const txt = $('#dataIn').value.trim();
    if (!txt) { toast('先粘贴一份 JSON'); return; }
    let raw;
    try { raw = JSON.parse(txt); }
    catch (e) { toast('不是合法 JSON'); return; }

    const got = C.adoptImport(raw, week.doc);
    if (!got.ok) { toast('这份数据读不了，看下面的报告'); return; }

    /*
     * 换掉内容，但保留"看的是哪一周"这件事吗？——不保留。
     * 导入的是一份完整的周，它的 start 自带周次；把旧的 start 留着
     * 会让数据停在错误的日期上，而日期是这个软件的索引键。
     * 所以整份替换，唯一例外是样式（配色/主题），因为那属于"我的口味"，
     * 不属于"这一周的内容"，AI 通常也不会去改它。
     */
    const keepStyle = {
      theme: got.week.theme || week.theme,
      layout: got.week.layout || week.layout,
      darkBase: !!got.week.darkBase
    };
    week = got.week;
    Object.assign(week, keepStyle);

    // 导入的内容是用户自己的，不是示范
    week.isDemo = false;

    openDow = -1;
    closeData();
    renderAll();
    touch();          // 走真实重绘路径，和用户手改一样
    save(true);
    toast(`已导入 ${C.docOf(week.doc).label} · ${week.start || ''}`);
  }

  async function copyData() {
    const ta = $('#dataOut');
    ta.focus();
    ta.select();
    try {
      await navigator.clipboard.writeText(ta.value);
      toast('JSON 已复制');
    } catch (e) {
      // WebView2 下 clipboard API 可能要用户手势，execCommand 仍可用
      try { document.execCommand('copy'); toast('JSON 已复制'); }
      catch (e2) { toast('复制失败，手动全选复制'); }
    }
  }

  function pickDataFile() {
    const inp = $('#dataFile');
    if (inp) inp.click();
  }

  function readDataFile(file) {
    if (!file) return;
    const r = new FileReader();
    r.onload = () => {
      $('#dataIn').value = String(r.result || '');
      $('#dataHint').textContent = file.name;
      checkDataInput();
    };
    r.onerror = () => toast('读不了这个文件');
    r.readAsText(file, 'utf-8');
  }

  /* ---------------------------------------------------------------- 导出 */

  let lastExportPath = '';

  async function exportPng() {
    const btn = $('#btnExport');
    const res = C.validate(week, sizeId);
    const errs = res.issues.filter(i => i.level === 'error');
    if (errs.length) {
      toast(`还有 ${errs.length} 处必填没完成，先在右侧自检里处理`);
      return;
    }

    btn.disabled = true;
    btn.textContent = '导出中…';
    try {
      const size = currentSize();
      /*
       * 签名：默认带，用户关掉就不带。
       *
       * 传 `week.showStamp === false ? '' : undefined` 而不是布尔值 ——
       * engine 里 `undefined` 的含义是"按默认来（带）"，`''` 才是"不要"。
       * 传 false 会被当成空字符串以外的东西，语义就浑了。
       */
      const stampOpt = week.showStamp === false ? '' : undefined;
      // 用 Canvas 2D 按目标尺寸重新绘制（不是把预览截图放大）
      const { blob, at, portraitBroken } = await E.toPng(week, size.id, 2, { stamp: stampOpt });
      /*
       * 文件名带导出时刻。
       *
       * 原来是 `周表_2026-12-07_横16-9.png` —— 那个日期是**周表覆盖哪一周**，
       * 不是**什么时候导的**。同一天改两版分别导出，第二个直接盖掉第一个，
       * 回头想找上一版就没了。用户报的就是这件事。
       *
       * 顺序：周表日期 → 尺寸 → 导出时刻。前面两段用来认内容，
       * 最后一段用来认版本，排序时也天然按时间排。
       */
      const stampSlug = C.stampSlug(at);
      const filename = `周表_${week.start}_${size.id}_${stampSlug}.png`;

      if (host) {
        const dataUrl = await blobToDataUrl(blob);
        const reply = await askHost(`EXPORT\n${filename}\n${dataUrl}`);
        const nl = reply.indexOf('\n');
        const code = nl < 0 ? reply : reply.slice(0, nl);
        const body = nl < 0 ? '' : reply.slice(nl + 1);
        if (code !== 'OK') throw new Error(body || '宿主写入失败');
        lastExportPath = body;
        showExported(body, size);
      } else {
        download(blob, filename);
        toast(`已导出 ${size.w}×${size.h}`);
      }

      week.lastExport = Date.now();
      save(true);

      /*
       * 立绘读不出来要说。导出结果是"成功"的，图上却没有立绘 ——
       * 用户很可能就这样发出去，事后才发现人没了。
       */
      if (portraitBroken) {
        toast('立绘这张图读不出来，导出结果里没有它。换一张试试', 5200);
      }
    } catch (e) {
      console.error(e);
      toast('导出失败：' + e.message, 3200);
    } finally {
      btn.disabled = false;
      btn.textContent = '导出 PNG';
    }
  }

  /**
   * 导出成功后给一条可点开目录的提示。
   *
   * --- 这里改过一次，因为原来的做法其实很麻烦 ---
   *
   * 原来的 toast 只活 6 秒，按钮是「打开所在文件夹」，点了之后
   * 资源管理器打开、用户还得自己在几十张图里找刚才那张。
   * 用户的原话：「我要能简单访问到我的导出的 png 图片的位置。
   * 不能每次导出之后再点击弹出的文件夹，这太麻烦了。」
   *
   * 所以两处一起改：
   *   ① toast 上的按钮改成「看导出位置」——不是打开文件夹，
   *      而是弹面板，里面已经列出最近几张，点哪个选中哪个
   *   ② toast 超时从 6 秒提到 12 秒。导出之后人的第一反应是去看图，
   *      不是看提示；6 秒经常已经过去，按钮消失了
   *
   * 顶栏那个「位置」按钮是常驻入口，不依赖这条 toast ——
   * 隔天想找回昨天的图，不该需要重新导出一次。
   */
  function showExported(fullPath, size) {
    const t = $('#toast');
    t.innerHTML =
      `<span>已导出 ${size.w}×${size.h}</span>` +
      `<button class="toast-act" id="toastOpen">看导出位置</button>`;
    t.classList.add('show', 'rich');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show', 'rich'), 12000);
    const b = $('#toastOpen');
    if (b) b.onclick = () => { t.classList.remove('show', 'rich'); openExportPanel(); };
    console.log('[export] ' + fullPath);
  }

  /* ---------------------------------------------------------------- 导出位置面板 */

  /*
   * 上次从宿主拿到的导出目录。缓存起来是为了「复制路径」和
   * 「打开目录」在列表还没刷出来时也能用 —— 但**不拿它当列表数据源**，
   * 列表永远重新问磁盘。
   *
   * 为什么不缓存列表：导出是可以从外部发生的（用户自己往目录里放图、
   * 或者重启程序）。缓存列表就会显示已经不存在的文件，点了报错。
   */
  let exportDirCache = '';

  /** 文件大小，人看的 */
  function fmtSize(n) {
    const v = Number(n) || 0;
    if (v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + 'MB';
    if (v >= 1024) return Math.round(v / 1024) + 'KB';
    return v + 'B';
  }

  /**
   * 文件名里的导出时刻 → 人看的时间。
   *
   * 文件名形如 `周表_2026-12-07_landscape_20261201-213045.png`。
   * 列表里显示完整文件名太长（一屏装不下几行），所以拆成
   * 「哪一周 + 尺寸」和「什么时候导的」两段，用文件名解析而不是
   * 用文件修改时间 —— 后者会被复制/解压改掉，前者是导出那一刻写死的。
   *
   * 解析不出来就原样显示，不猜。宁可不美化，也不显示错的。
   */
  function splitExportName(name) {
    const m = /^(.*)_(\d{8}-\d{6})\.png$/i.exec(name);
    if (!m) return { main: name.replace(/\.png$/i, ''), when: '' };
    const s = m[2];
    const when = `${s.slice(0, 4)}.${s.slice(4, 6)}.${s.slice(6, 8)} ` +
                 `${s.slice(9, 11)}:${s.slice(11, 13)}`;
    return { main: m[1], when };
  }

  async function openExportPanel() {
    $('#expMask').classList.add('show');
    await refreshExportList();
  }

  async function refreshExportList() {
    const list = $('#expList');
    const pathEl = $('#expPath');

    if (!host) {
      pathEl.textContent = '浏览器里没有本机目录，导出走的是「下载」';
      list.innerHTML = '<div class="exp-empty">运行 exe 版才有固定的导出目录</div>';
      return;
    }

    const reply = await askHost('LISTEXPORT');
    const nl = reply.indexOf('\n');
    const code = nl < 0 ? reply : reply.slice(0, nl);
    if (code !== 'OK') {
      pathEl.textContent = '读不到导出目录';
      list.innerHTML = '<div class="exp-empty">' + code + '</div>';
      return;
    }
    const rest = reply.slice(nl + 1);
    const lines = rest.split('\n');
    exportDirCache = lines.shift() || '';
    pathEl.textContent = exportDirCache;

    const items = lines.filter(Boolean).map(line => {
      const p = line.split('\t');
      return { name: p[0], ticks: Number(p[1]) || 0, size: Number(p[2]) || 0 };
    }).filter(x => x.name);

    list.innerHTML = '';
    if (!items.length) {
      list.innerHTML = '<div class="exp-empty">还没有导出过图。按「导出 PNG」就有了</div>';
      return;
    }

    items.forEach(it => {
      const n = splitExportName(it.name);
      const row = document.createElement('button');
      row.className = 'exp-item';
      row.title = '在资源管理器里选中：' + it.name;
      // 文件名是外部输入（用户可能自己往目录里放图），所以走 textContent
      const main = document.createElement('span');
      main.className = 'exp-name';
      main.textContent = n.main;
      const when = document.createElement('span');
      when.className = 'exp-when';
      when.textContent = n.when || new Date(it.ticks / 1e4 - 11644473600000)
        .toLocaleString('zh-CN');
      const sz = document.createElement('span');
      sz.className = 'exp-size';
      sz.textContent = fmtSize(it.size);
      row.appendChild(main);
      row.appendChild(when);
      row.appendChild(sz);
      row.onclick = async () => {
        const r = await askHost('REVEALEXPORT\n' + it.name);
        if (r.slice(0, 2) === 'OK') {
          toast('已在资源管理器里选中 ' + it.name);
        } else {
          toast('打不开：' + r.slice(r.indexOf('\n') + 1), 3200);
        }
      };
      list.appendChild(row);
    });
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /* ---------------------------------------------------------------- 文案 */

  function openPost() {
    $('#postText').value = C.buildPost(week);
    $('#postMask').classList.add('show');
  }

  async function copyPost() {
    const ta = $('#postText');
    ta.select();
    try {
      await navigator.clipboard.writeText(ta.value);
      toast('文案已复制');
    } catch (e) {
      document.execCommand('copy');
      toast('文案已复制');
    }
    $('#postMask').classList.remove('show');
  }

  /* ---------------------------------------------------------------- 新建 / 复制上周 */

  function newBlank() {
    const keep = { theme: week.theme, layout: week.layout, accentTarget: week.accentTarget };
    week = C.createWeek(new Date());
    Object.assign(week, keep);
    openDow = -1;
    renderAll();
    markDirty();
    toast('已新建空白周表');
  }

  function copyLast() {
    const all = C.loadAll();
    const cur = new Date(week.start + 'T00:00:00');
    const prevStart = C.isoDate(C.addDays(cur, -7));
    const prev = all.find(w => w.start === prevStart);

    if (!prev) { toast('没找到上周的周表'); return; }

    const keepStyle = {
      theme: week.theme, layout: week.layout,
      accentTarget: week.accentTarget, showPortrait: week.showPortrait,
      portraitDataUrl: week.portraitDataUrl,
      // 配色也算样式，抄上周底稿时不该被重置回主题默认
      colors: JSON.parse(JSON.stringify(week.colors || {})),
      darkBase: !!week.darkBase
    };
    week = JSON.parse(JSON.stringify(prev));
    week.start = C.isoDate(cur);
    week.end = C.isoDate(C.addDays(cur, 6));
    Object.assign(week, keepStyle);
    openDow = -1;
    renderAll();
    markDirty();
    toast('已以上周为底稿，注意改日期');
  }

  /* ---------------------------------------------------------------- 一键清空 */

  /*
   * 清空这一周的排期内容。
   *
   * --- 用户：「希望新增一个一键清空功能，但是要有防误触。」 ---
   *
   * 三件事都要想清楚，缺一件这个功能就不敢用：
   *
   * ① **清什么**。只清「内容」，不动「样式」。
   *    样式（主题/配色/背景图/立绘/版式/各项透明度）是用户花时间调出来的，
   *    清排期时把它一起清掉等于惩罚用户 —— 下次他就不敢点这个按钮了。
   *    内容则是：七天的场次、活动信息、礼物清单。
   *
   * ② **怎么防误触**。光靠二次确认不够 —— 一只手滑过去点两下就没了。
   *    所以要求**照着一串随机码打一遍**：复制粘贴不行也得行（粘贴能通过，
   *    但那仍然是有意识的行为），手滑则几乎不可能。码不用中文，避免
   *    输入法状态影响手感。
   *
   * ③ **错了怎么回来**。防误触只管"挡住"，不管"救回"。
   *    真正让人敢用的是**可撤回**：清完之后 15 秒内能整份还原。
   *    清空前的整份快照留在内存里（不写盘 —— 写盘就意味着它可能
   *    在下次启动时被误当成"上一版"恢复出来，那是另一种惊吓）。
   */
  var pendingClear = null;      // { snap, start, left, timer }
  var clearCodeWant = '';

  /** 生成一串要好打、但不会手滑打出来的确认码 */
  function makeClearCode() {
    // 去掉了 0/O/1/I/L 这些看错就填错的字符
    const pool = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    let s = '';
    const arr = new Uint32Array(4);
    (globalThis.crypto || {}).getRandomValues
      ? globalThis.crypto.getRandomValues(arr)
      : arr.forEach((_, i) => { arr[i] = Math.random() * 4294967296; });
    for (let i = 0; i < 4; i++) s += pool[arr[i] % pool.length];
    return s;
  }

  function openClear() {
    clearCodeWant = makeClearCode();
    $('#clearCode').textContent = clearCodeWant;
    const label = $('#wkLabel');
    $('#clearWeekLabel').textContent = (label && label.textContent && label.textContent !== '—')
      ? label.textContent.trim() : week.start;
    const inp = $('#clearInput');
    inp.value = '';
    $('#clearGo').disabled = true;
    $('#clearMask').classList.add('show');
    // 焦点放进输入框：让"要打字"这件事第一眼就看得见
    setTimeout(() => { try { inp.focus(); } catch (e) {} }, 30);
  }

  function closeClear() {
    $('#clearMask').classList.remove('show');
    $('#clearInput').value = '';
    $('#clearGo').disabled = true;
  }

  function doClear() {
    // 快照要**深拷贝**：清空是就地改 week，浅引用等于没存
    pendingClear = {
      snap: JSON.parse(JSON.stringify(week)),
      start: week.start,
      left: 15,
      timer: 0
    };

    const docKey = (C.docOf(week.doc) || {}).key || 'weekly';
    // 行数保持不变：公告/清单不是七天，清空不该顺手把行数改成 7
    const keepRows = (week.days || []).length;
    const rows = Math.max(1, keepRows);
    week.days = [];
    for (let i = 0; i < rows; i++) week.days.push(C.emptyRow(docKey, i));

    week.event = null;
    week.gifts = [];
    if ('giftNote' in week) week.giftNote = '';

    openDow = -1;
    closeClear();
    renderAll();
    /*
     * 立刻落盘，不走 1.2s 防抖。
     *
     * 理由：这是破坏性操作。如果用户清完立刻关窗，防抖定时器还没到，
     * 盘上仍是旧内容 —— 下次打开会"清空没生效"，比丢了更让人困惑。
     * 撤回时再存一次就是了。
     */
    markDirty();
    clearTimeout(saveTimer);   // 别等防抖那一次，下面立刻写
    save(true);

    showUndoBar();
    toast('已清空这一周', 2200);
  }

  function showUndoBar() {
    if (!pendingClear) return;
    clearInterval(pendingClear.timer);
    pendingClear.left = 15;
    const bar = $('#undoBar');
    $('#undoLeft').textContent = '15s';
    bar.classList.add('show');
    pendingClear.timer = setInterval(() => {
      if (!pendingClear) return;
      pendingClear.left -= 1;
      const el = $('#undoLeft');
      if (el) el.textContent = pendingClear.left + 's';
      if (pendingClear.left <= 0) dismissUndo();
    }, 1000);
  }

  function dismissUndo() {
    if (pendingClear) clearInterval(pendingClear.timer);
    pendingClear = null;
    const bar = $('#undoBar');
    if (bar) bar.classList.remove('show');
  }

  function undoClear() {
    if (!pendingClear) return;
    const snap = pendingClear.snap;
    const sameWeek = snap.start === week.start;
    dismissUndo();

    /*
     * 只在**同一周**才整份还原。
     *
     * 如果清空之后用户翻了周（Ctrl+←/→），此刻 week 已经是另一周了，
     * 把快照盖上去等于把那一周的内容抹掉 —— 用"撤回"造成一次新的丢失，
     * 那是最糟的结局。这种情况只提示，不动数据。
     */
    if (!sameWeek) {
      toast('已经换到别的周了，撤回取消（原内容可用「数据」里的 JSON 恢复）', 4200);
      return;
    }

    week = snap;
    openDow = -1;
    renderAll();
    markDirty();
    clearTimeout(saveTimer);   // 同上：立刻落盘，别等防抖
    save(true);
    toast('已还原');
  }

  function bindClear() {
    const btn = $('#btnClear');
    if (btn) btn.onclick = openClear;
    const close = $('#clearClose');
    if (close) close.onclick = closeClear;
    const cancel = $('#clearCancel');
    if (cancel) cancel.onclick = closeClear;

    const inp = $('#clearInput');
    if (inp) {
      inp.oninput = () => {
        // 大小写不敏感、去空格：防的是手滑，不是防人
        const got = String(inp.value || '').trim().toUpperCase();
        $('#clearGo').disabled = got !== clearCodeWant;
      };
      inp.onkeydown = e => {
        if (e.key === 'Enter' && !$('#clearGo').disabled) { e.preventDefault(); doClear(); }
      };
    }

    const go = $('#clearGo');
    if (go) go.onclick = doClear;

    const undoGo = $('#undoGo');
    if (undoGo) undoGo.onclick = undoClear;
    const undoX = $('#undoX');
    if (undoX) undoX.onclick = dismissUndo;

    // 点遮罩空白处关掉（和别的弹层一致）；Esc 同理
    const mask = $('#clearMask');
    if (mask) {
      mask.addEventListener('mousedown', e => { if (e.target === mask) closeClear(); });
    }
    document.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (mask && mask.classList.contains('show')) { closeClear(); return; }
      if (pendingClear) dismissUndo();
    });
  }

  /* ---------------------------------------------------------------- 绑定 */

  function bind() {
    // 任何编辑动作都应撤掉「示范内容」标记。
    // 用捕获阶段统一拦一遍，比在十几个 oninput 里各写一次可靠。
    document.addEventListener('input', clearDemoFlag, true);
    document.addEventListener('change', clearDemoFlag, true);

    $('#inTitle').oninput = e => { week.title = e.target.value; touch(); };
    $('#inHandle').oninput = e => { week.handle = e.target.value; touch(); };
    $('#inSubtitle').oninput = e => { week.subtitle = e.target.value; touch(); };
    $('#inTz').oninput = e => { week.timezoneNote = e.target.value; touch(); };

    $('#prevWeek').onclick = () => shiftWeek(-1);
    $('#nextWeek').onclick = () => shiftWeek(1);
    $('#btnNew').onclick = newBlank;
    $('#btnCopyLast').onclick = copyLast;
    bindClear();

    const tplBtn = $('#btnTpl');
    if (tplBtn) tplBtn.onclick = e => { e.preventDefault(); openTemplatePop(tplBtn); };

    renderAddMenu();

    const ta = $('#btnToggleAll');
    if (ta) {
      ta.onclick = () => {
        openDow = (openDow === -2) ? -1 : -2;
        renderDayList();
      };
    }

    // 加一条 / 删末条。加完自动展开这一条，否则用户不知道加到了哪里
    const addRowBtn = $('#btnAddRow');
    if (addRowBtn) {
      addRowBtn.onclick = () => {
        const r = C.addRow(week);
        if (!r) return;
        openDow = week.days.length - 1;
        // 增删行必须整表重建：touch() 刻意不重建列表（那会丢输入焦点），
        // 但行的**数量**变了，摘要刷新救不了，只能 renderAll
        renderAll();
        touch();
        toast(`已加第 ${week.days.length} 条`);
        // 滚到最后一条，长列表里不加这句等于什么都没发生
        requestAnimationFrame(() => {
          const nodes = $$('#dayList .day');
          const last = nodes[nodes.length - 1];
          if (last) last.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
      };
    }

    const delRowBtn = $('#btnDelRow');
    if (delRowBtn) {
      delRowBtn.onclick = () => {
        const last = week.days[week.days.length - 1];
        const hasContent = last && (String(last.title || '').trim() || String(last.note || '').trim());
        // 删掉有内容的行要说清楚删了什么，不能静默吞掉
        const r = C.removeRow(week);
        if (!r) return;
        openDow = -1;
        renderAll();
        touch();
        toast(hasContent
          ? `已删「${String(last.title || '').trim() || '末条'}」`
          : `已删第 ${week.days.length + 1} 条（空行）`);
      };
    }

    $('#btnSave').onclick = () => save(false);
    $('#btnExport').onclick = exportPng;
    $('#btnPost').onclick = openPost;

    /*
     * 导出位置面板。
     *
     * 这是常驻入口，和 toast 上那个按钮是同一个面板 —— 但存在理由不同：
     * toast 只活 12 秒，而"我昨天导的那张图在哪"是随时会问的问题。
     */
    const expBtn = $('#btnExportDir');
    if (expBtn) expBtn.onclick = openExportPanel;
    ['#expClose', '#expClose2'].forEach(sel => {
      const b = $(sel);
      if (b) b.onclick = () => $('#expMask').classList.remove('show');
    });
    const expMask = $('#expMask');
    if (expMask) {
      // 点遮罩关闭；点面板内部不关
      expMask.onclick = e => {
        if (e.target === expMask) expMask.classList.remove('show');
      };
    }
    const expOpen = $('#expOpenDir');
    if (expOpen) {
      expOpen.onclick = async () => {
        const r = await askHost('OPENEXPORT');
        if (r.slice(0, 2) !== 'OK') toast('打不开：' + r.slice(r.indexOf('\n') + 1), 3200);
      };
    }
    const expCopy = $('#expCopyPath');
    if (expCopy) {
      expCopy.onclick = async () => {
        const p = exportDirCache || $('#expPath').textContent || '';
        if (!p) return;
        try {
          await navigator.clipboard.writeText(p);
          toast('路径已复制');
        } catch (e) {
          // 剪贴板在 WebView 里偶发被拒 —— 退到"选中文本让用户自己 Ctrl+C"
          const el = $('#expPath');
          const rng = document.createRange();
          rng.selectNodeContents(el);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(rng);
          toast('复制被拒，路径已选中，按 Ctrl+C', 3600);
        }
      };
    }

    /* ---- 数据接口 ---- */
    const dataBtn = $('#btnData');
    if (dataBtn) dataBtn.onclick = openData;
    const dc1 = $('#dataClose');
    if (dc1) dc1.onclick = closeData;
    const dc2 = $('#dataClose2');
    if (dc2) dc2.onclick = closeData;
    const dm = $('#dataMask');
    if (dm) {
      dm.onclick = e => { if (e.target.id === 'dataMask') closeData(); };
    }
    $$('.data-tab').forEach(b => {
      b.onclick = () => switchDataTab(b.dataset.tab);
    });
    const dApply = $('#dataApply');
    if (dApply) dApply.onclick = applyData;
    const dCopy = $('#dataCopy');
    if (dCopy) dCopy.onclick = copyData;
    const dPick = $('#dataPick');
    if (dPick) dPick.onclick = pickDataFile;
    /*
     * 打开数据目录。
     *
     * 绿色版的价值就是"整个文件夹拷走 = 数据一起带走"，
     * 所以必须让用户能一步跳到那个文件夹 —— 只写一行路径不够，
     * 他还要自己一级级点进去。
     */
    const dDir = $('#btnDataDir');
    if (dDir) {
      dDir.onclick = () => {
        if (!host) { toast('浏览器里调试时没有数据目录，数据在 localStorage'); return; }
        askHost('OPENDATA');
      };
    }
    const dFile = $('#dataFile');
    if (dFile) {
      dFile.onchange = () => {
        readDataFile(dFile.files && dFile.files[0]);
        dFile.value = '';   // 允许重复选同一个文件
      };
    }
    const dIn = $('#dataIn');
    if (dIn) {
      // 边打边校验；节流是为了不每敲一个字符就重算一遍排版
      let dt = null;
      dIn.oninput = () => {
        clearTimeout(dt);
        dt = setTimeout(checkDataInput, 260);
      };
    }

    $('#postClose').onclick = () => $('#postMask').classList.remove('show');
    $('#postClose2').onclick = () => $('#postMask').classList.remove('show');
    $('#postCopy').onclick = copyPost;
    $('#postMask').onclick = e => {
      if (e.target.id === 'postMask') e.target.classList.remove('show');
    };

    const rstColors = $('#btnColorsReset');
    if (rstColors) {
      rstColors.onclick = () => {
        if (!C.hasCustomColors(week)) return;
        C.clearColors(week);
        rememberStyle();
        touch();
      };
    }

    const z = $('#zoom');
    z.oninput = () => {
      zoom = z.value / 100;
      $('#zoomVal').textContent = z.value + '%';
      renderCanvas();
    };

    /*
     * 背景图的「移除」。
     *
     * 在 boot 里绑一次，不放在 renderBgBox 里 —— 那个按钮在 HTML 里
     * 是常驻节点，只有 hidden 属性在变。每次重建都重绑一遍虽然不致命，
     * 但会在同一个节点上反复覆盖 onclick，且掩盖"这个按钮归谁管"。
     */
    const bgClear = $('#btnBgClear');
    if (bgClear) {
      bgClear.onclick = () => {
        week.bgImage = '';
        renderBgBox();
        touch();
        toast('背景图已移除');
      };
    }

    // 窗口尺寸变化时重排
    let rt = null;
    window.addEventListener('resize', () => {
      clearTimeout(rt);
      rt = setTimeout(renderCanvas, 90);
    });

    // 快捷键
    window.addEventListener('keydown', e => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      // 清空确认框开着时，不许用快捷键换周 / 导出 / 保存
      const cm = $('#clearMask');
      if (cm && cm.classList.contains('show')) return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); shiftWeek(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); shiftWeek(1); }
      else if (e.key.toLowerCase() === 's') { e.preventDefault(); save(false); }
      else if (e.key.toLowerCase() === 'e') { e.preventDefault(); exportPng(); }
    });

    // 关窗 / 重载前落盘，并记下当前停在那一周
    window.addEventListener('beforeunload', () => {
      clearTimeout(saveTimer);
      save(true);
    });
    // WebView2 里页面被关闭时 beforeunload 不一定跑完，再加一道
    window.addEventListener('pagehide', () => {
      clearTimeout(saveTimer);
      save(true);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && dirty) save(true);
    });
  }

  /* ---------------------------------------------------------------- 启动 */

  function boot() {
    /*
     * 挂上写入失败的处理。写文件是异步的，失败只能从宿主回来，
     * 这里接住并告诉用户；不接的话失败是完全静默的 ——
     * 界面上一直写「已保存」，实际什么都没落盘。
     *
     * （旧的 localStorage 数据搬迁已经在上面的 settings 初始化里做掉了，
     *   必须在第一次读设置之前。）
     */
    window.__wssStoreError = function (msg) {
      $('#saveState').textContent = '保存失败';
      $('#saveState').style.color = 'var(--ui-danger)';
      toast('存盘失败：' + msg + '。检查 data 文件夹是否可写、磁盘是否还有空间', 5600);
    };

    sizeId = C.normSizeId(settings.lastSize);
    loadOrCreate();
    if (!week.days) week.days = C.createWeek(new Date()).days;

    // 兼容早期数据
    if (week.showPortrait == null) week.showPortrait = false;
    if (!week.accentTarget) week.accentTarget = 'time';

    openDow = -1;
    renderAll();
    bind();

    $('#zoom').value = Math.round(zoom * 100);
    $('#zoomVal').textContent = Math.round(zoom * 100) + '%';
    $('#saveState').textContent = '已保存';

    // 首屏完成后再渲染一次，确保容器尺寸正确
    requestAnimationFrame(() => renderCanvas());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 暴露给调试用
  window.__wss = {
    core: C,
    engine: E,
    getWeek: function () { return week; },
    setWeek: function (v) { week = v; renderAll(); },
    /*
     * 重绘入口。
     *
     * 探针必须走**真实的重绘路径**（touch），不能自己拼一条：
     * 如果探针绕开 touch 直接调 renderCanvas，那它验证的就不是
     * 用户点按钮时实际发生的那条链路，「动态失效」这类 bug 会漏掉。
     */
    rerender: function () { touch(); },
    renderAll: function () { renderAll(); },
    getSizeId: function () { return sizeId; },
    getLastRender: function () { return lastRender; },
    exportPng: exportPng,
    save: save,
    /*
     * 导出位置面板也暴露出去。
     *
     * 断言要验「不先导出也能找到目录和最近的图」—— 那正是用户抱怨的点。
     * 靠模拟点击顶栏按钮也能验，但那样断言就绑死在 DOM 结构上；
     * 直接给个入口，断言可以只验"面板打开后路径和列表都对"。
     */
    openExportPanel: openExportPanel,
    refreshExportList: refreshExportList,
    fmtSize: fmtSize,
    splitExportName: splitExportName,
    /*
     * 宿主桥也暴露。
     *
     * 断言要验「LISTEXPORT 报的文件在磁盘上真的存在、体积一致」——
     * 这件事只能拿宿主返回的原始协议文本来对，从 DOM 反推的话，
     * 一旦面板的展示层改动（比如截断、格式化），断言就跟着变了，
     * 而它本该验的是**协议**。
     *
     * 这和 painter 里暴露 listGutter / drawList 是同一个理由：
     * 断言量真实的那一份数，不另写一套。
     */
    askHost: askHost,
    /*
     * 数据接口的可编程入口。
     *
     * 界面上的按钮是给"偶尔改一次"的人用的；这三个是给脚本和 AI 用的：
     * 它们不碰 DOM 就能拿到/塞进当前这一份数据，因此可以在 CDP 里
     * 一行调用完成"改完再画一遍"，不必模拟点按钮。
     */
    getJson: weekJson,
    setJson: function (text) {
      const raw = typeof text === 'string' ? JSON.parse(text) : text;
      const got = C.adoptImport(raw, week.doc);
      if (!got.ok) return { ok: false, report: got.report };
      week = got.week;
      week.isDemo = false;
      openDow = -1;
      renderAll();
      touch();
      save(true);
      return { ok: true, report: got.report };
    },
    inspect: function (text) {
      const raw = typeof text === 'string' ? JSON.parse(text) : text;
      return C.inspectImport(raw);
    }
  };
})();