/* ============================================================================
 * core.js — 数据层
 * 职责：数据模型、布局计算、排版护栏、导出尺寸定义、文案生成、存储键
 * 不碰 DOM，纯计算，可在 Node 里直接跑测试
 * ==========================================================================*/
(function (global) {
  'use strict';

  /* ---------------------------------------------------------------- 常量 */

  const WEEKDAY = ['一', '二', '三', '四', '五', '六', '日'];
  const WEEKDAY_FULL = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

  /*
   * 导出尺寸。
   *
   * w / h 是**基准比例**，不是最终画布尺寸 —— 加了附加栏目之后，
   * 画布会按内容需要往下延展（见 computeBox 的 auto-grow）。
   * 所以这里不再用「16:9」这种叫法唬人：用户选了横向，加了三块附加内容，
   * 导出的就不是 16:9 了，硬叫它 16:9 是在骗人。改叫方向 + 形态。
   *
   * id 保持不变（历史设置、断言、导出文件名都靠它），只换人类可读的叫法。
   */
  /*
   * 导出尺寸。
   *
   * --- 为什么按钮按「用途」命名，不按「比例」命名 ---
   *
   * 原来叫「横向 / 纵向 常规 / 纵向 长图 / 方形」。前两个竖版尤其糟：
   * 用户看到「纵向 常规」和「纵向 长图」，完全不知道什么时候该选哪个 ——
   * 这两个名字只描述比例，不描述用途。可内容多了画布本来就会自己变长，
   * 让人先选"要不要长图"是多余的一道题。
   *
   * 所以竖版只留**一个入口**（纵向），起始高度定 4:5，
   * 装不下时自动往下延展 —— 用户根本不用想比例。
   *
   * 另外两个是按**真实投稿场景**补的，不是凑数：
   *
   * 方形（1:1）：国内动态平台（微博 / B站动态 / 朋友圈九宫格 / QQ空间）
   *   三张图以上一律中心裁成 1:1。发周表常常是一次发好几张，
   *   给不出方图，平台就替你乱裁。
   *
   * 小红书（3:4）：小红书笔记只允许一种比例，3:4 才是它的标准竖版，
   *   4:5 是 Instagram / Facebook / Threads 那一系的。原来给 4:5 却不给 3:4，
   *   等于对着国内最主要的图文场景给错了尺寸。
   *
   * 16:9 的定位也顺带纠正了：它不是"发动态"用的，是 B站封面、
   * X 时间线、网页分享预览卡（OG image）用的横版。
   */
  const SIZES = [
    {
      id: 'landscape', label: '横向', short: '横向', shape: 'landscape',
      w: 1920, h: 1080,
      use: 'B站封面 / X / 分享预览卡',
      note: '横版。内容多时会自动变高'
    },
    {
      id: 'portrait', label: '纵向', short: '纵向', shape: 'portrait',
      w: 1080, h: 1350,
      use: '发动态 / 粉丝群 / 手机看',
      note: '从 4:5 起，装不下自动往下伸长'
    },
    {
      id: 'square', label: '方形', short: '方形', shape: 'square',
      w: 1080, h: 1080,
      use: '多图一起发（微博 / 动态 / 九宫格）',
      note: '平台会把多图裁成方形，先给方图就不会乱裁'
    },
    {
      id: 'xiaohongshu', label: '小红书', short: '小红书', shape: 'portrait',
      w: 1080, h: 1440,
      use: '小红书笔记（一篇只能一种比例）',
      note: '3:4 竖版。内容多时会自动变高'
    }
  ];

  /*
   * 旧尺寸 id 的兼容映射。
   *
   * 老用户 localStorage 里存着 lastSize: '9x16'，直接换 id 会读不到，
   * 于是"我上次选的尺寸怎么没了"。也要兜住 4x5 / 1x1 / 16x9 三种写法。
   */
  const SIZE_ALIAS = {
    '16x9': 'landscape',
    '4x5': 'portrait',
    '9x16': 'portrait',   // 长图取消，归到纵向（反正会自动伸长）
    '1x1': 'square'
  };

  /** 把任意写法（旧 id / 新 id / 空）归一成当前合法的 sizeId */
  function normSizeId(v) {
    if (!v) return SIZES[0].id;
    if (SIZES.some(s => s.id === v)) return v;
    const mapped = SIZE_ALIAS[v];
    if (mapped && SIZES.some(s => s.id === mapped)) return mapped;
    return SIZES[0].id;
  }

  /*
   * 自动延展上限：基准高度的 1.75 倍。
   *
   * 定这个数不是怕画布大，是怕用户失去参照 —— 加十块文本块，
   * 画布能拉到三倍高，导出一张又窄又长的怪图。1.75 倍之内，
   * 横向加两块附加内容刚好够，再多就该提示他去换纵向长图了。
   */
  const MAX_GROW = 1.75;

  /*
   * ============ 背景图滤镜预设 ============
   *
   * 为什么是"预设"而不是三个独立滑杆（色相/饱和/对比各一根）：
   *
   * 背景图的用途只有一个 —— 让画面像"这个人自己的空间"，而不是模板。
   * 用户拍一张自己的桌面、一张会场照，想要的通常是"别太抢字"，
   * 不是"我要调成互补色"。三个裸滑杆等于把调色师的工作丢给他，
   * 而且任何一项调过头，正文就糊在背景里了。
   *
   * 但如果只有预设、不能微调，又会遇到"这张照片偏暖，这个预设太蓝"。
   * 所以：预设负责**方向**（走哪一种调子），三个数值（透明度/清晰度/
   * 压暗）负责**强度**。方向用点、强度用拖，各管一段，不重叠。
   *
   * css 字段直接交给 ctx.filter。实测过 WebView2（Chrome 158）里
   * grayscale / brightness / contrast / saturate / sepia 全部真实生效
   * （不是只设了个没人读的属性），见 tools/_probe_filter.js。
   */
  const BG_FILTERS = [
    { id: 'none',   name: '原色',  css: '' },
    { id: 'soft',   name: '柔化',  css: 'saturate(0.72) brightness(1.04)' },
    { id: 'mono',   name: '黑白',  css: 'grayscale(1) contrast(1.06)' },
    { id: 'warm',   name: '暖调',  css: 'sepia(0.34) saturate(1.12) brightness(1.02)' },
    { id: 'cool',   name: '冷调',  css: 'hue-rotate(-12deg) saturate(0.92) brightness(1.02)' },
    { id: 'fade',   name: '褪色',  css: 'saturate(0.45) contrast(0.86) brightness(1.08)' },
    { id: 'deep',   name: '浓烈',  css: 'saturate(1.45) contrast(1.12)' }
  ];

  /** 按 id 取滤镜预设，认不出来就给原色（不抛错、不返回 undefined） */
  function bgFilterOf(id) {
    return BG_FILTERS.find(f => f.id === id) || BG_FILTERS[0];
  }

  /** 清晰度 0~100 → 高斯模糊半径（用户坐标 px）。
   *
   *  平方曲线而不是线性：0~100 的滑杆上，用户对"开始变糊"那段最敏感，
   *  线性的话前 60% 几乎没有可见变化，后 40% 一泻千里。
   *  用 (1-k)^2 让高清晰区更细腻，低清晰区更快失守。
   *
   *  上限 40px@1920：再大就只剩一团色块，那种情况用户想要的是"纯色"，
   *  该直接把背景图关掉，而不是继续拖滑杆。 */
  function bgBlurPx(clarity) {
    const c = Math.max(0, Math.min(100, Number(clarity)));
    const k = (Number.isFinite(c) ? c : 60) / 100;
    return (1 - k) * (1 - k) * 40;
  }

  /**
   * 拼 ctx.filter 串 —— 背景滤镜的唯一入口。
   *
   * --- 这里有个必须记住的实测结论 ---
   *
   * ctx.filter 的 blur 半径走的是**设备像素**，不跟 setTransform 缩放。
   * 实测（tools/_probe_blurspace.js）：
   *   sf=1  blur(10px) 过渡带宽 32 设备px  → 用户坐标 32
   *   sf=2  同一个值           32 设备px  → 用户坐标 16
   *   sf=3                     32 设备px  → 用户坐标 10.7
   * 也就是说预览（sf=2）上糊的宽度只有导出的 2 倍差异 —— 反过来讲，
   * 如果这里老老实实写 `blur(Npx)`，用户预览看到的效果和导出图**不一样**，
   * 而且是"导出看起来更糊"这种最容易被投诉的方向。
   *
   * 所以 blur 半径必须乘 sf 补偿。grayscale/brightness 那些是无量纲的
   * 乘法项，跟分辨率无关，不能乘。
   *
   * @param {object} week
   * @param {number} sf 当前绘制的超采样倍数
   */
  function bgCssFilter(week, sf) {
    const parts = [];
    const f = bgFilterOf(week && week.bgFilter);
    if (f.css) parts.push(f.css);
    const px = bgBlurPx(week && week.bgClarity) * (Number(sf) || 1);
    // 小于 0.15px 的糊看不出来，还白白多开一遍滤镜管线
    if (px >= 0.15) parts.push('blur(' + px.toFixed(2) + 'px)');
    return parts.length ? parts.join(' ') : 'none';
  }

  // 版式。所有尺寸基于 1920 宽坐标系，渲染时按 scale 等比缩小
  // kind: list=七行列表条 / card=宫格 / portrait=左表右立绘 / minimal=极简
  const LAYOUTS = [
    {
      id: 'list', name: '列表条', desc: '七行横条，扫读最快，信息密度最高',
      best: '每天内容差异小、以固定档期为主', portraitOpt: true, cardOpt: false
    },
    {
      id: 'card', name: '宫格卡', desc: '每天一张卡，可突出重点日',
      best: '一周里有个别重点场次（生日回、联动、首发）', portraitOpt: false, cardOpt: true
    },
    {
      id: 'minimal', name: '极简排版', desc: '靠字号与网格撑场，几乎不用装饰',
      best: '硬核游戏、竞技、技术流，追求克制', portraitOpt: false, cardOpt: false
    }
  ];

  /*
   * 栏目预设 = 「形态」。回答"今天用什么形式播"。
   *
   * 这一列刻意只放形态，不放活动。原来的版本把「舰长」当形态排进来了，
   * 那是个分类错误：舰长专场是回馈活动，不是直播形式。活动另走 EVENTS。
   *
   * text 是导出时显示在你的周表上的词，label 是编辑面板里的名字，
   * 两者允许不同：面板里写"同时视听"够清楚，导出写"同时视听"太占地方。
   *
   * 术语依据见 docs/research-gifts-events.html：
   *   - 「歌回」普遍意味着不留档，所以单独标注了 lost:true
   *   - 「耐久」「凸待」「台词回」是低频但触发条件明确的强形态
   */
  const TYPES = [
    // —— 高频：几乎每周都会出现
    { key: 'talk',    label: '杂谈',     text: '杂谈',     tone: 'calm',  freq: 'high' },
    { key: 'sing',    label: '歌回',     text: '歌回',     tone: 'warm',  freq: 'high', lost: true },
    { key: 'game',    label: '游戏',     text: '游戏',     tone: 'main',  freq: 'high' },
    { key: 'collab',  label: '联动',     text: '联动',     tone: 'hot',   freq: 'high' },
    { key: 'watch',   label: '同时视听', text: '同时视听', tone: 'calm',  freq: 'high' },
    { key: 'work',    label: '作业台',   text: '作业台',   tone: 'calm',  freq: 'high' },

    // —— 低频：有明确触发条件，但打出来很有效
    { key: 'endure',  label: '耐久',     text: '耐久',     tone: 'hot',   freq: 'low' },
    { key: 'callin',  label: '凸待',     text: '凸待',     tone: 'hot',   freq: 'low' },
    { key: 'callout', label: '逆凸',     text: '逆凸',     tone: 'hot',   freq: 'low' },
    { key: 'lines',   label: '台词回',   text: '台词回',   tone: 'warm',  freq: 'low' },
    { key: 'asmr',    label: 'ASMR',     text: 'ASMR',     tone: 'calm',  freq: 'low' },
    { key: 'draw',    label: '绘画',     text: '绘画',     tone: 'warm',  freq: 'low' },
    { key: 'cook',    label: '料理',     text: '料理',     tone: 'warm',  freq: 'low' },

    // —— 其他常见
    { key: 'read',    label: '读文',     text: '读文',     tone: 'calm',  freq: 'mid' },
    { key: 'music',   label: '乐器',     text: '乐器',     tone: 'warm',  freq: 'mid' },
    { key: 'pvp',     label: '水友赛',   text: '水友赛',   tone: 'main',  freq: 'mid' },
    { key: 'challenge', label: '挑战',   text: '挑战',     tone: 'main',  freq: 'mid' },
    { key: 'meme',    label: '整活',     text: '整活',     tone: 'hot',   freq: 'mid' },
    { key: 'hole',    label: '树洞',     text: '树洞',     tone: 'calm',  freq: 'mid' },
    { key: 'gacha',   label: '抽卡',     text: '抽卡',     tone: 'warm',  freq: 'mid' },
    { key: 'surprise', label: '突击',    text: '随机掉落', tone: 'muted', freq: 'mid' },
    { key: 'rest',    label: '休息',     text: '休息',     tone: 'rest',  freq: 'high' }
  ];

  /*
   * 活动 = 整周维度的高亮事件。回答"这周为什么特殊"。
   *
   * 和 TYPES 的关键差别：形态每天都有，活动一周最多一两个。
   * 所以它是 week.event 而不是 day.type —— 两者可以共存
   * （「周五 · 歌回 · 生日回」），导出时一个走标签、一个走角标。
   *
   * 调研里一个反复出现的规律：活动不是一格，是一段弧
   * （预热 → 主场 → 收尾）。arc 字段就是给后续自动排节奏用的。
   */
  const EVENTS = [
    { key: 'birthday', label: '生日回',   text: '生日回',   icon: 'cake',  arc: true,  warm: 'warm' },
    { key: 'anniv',    label: '周年回',   text: '周年回',   icon: 'star',  arc: true,  warm: 'peak' },
    { key: 'newdress', label: '新衣回',   text: '新衣回',   icon: 'dress', arc: true,  warm: 'peak' },
    { key: 'd100',     label: '百天',     text: '百天纪念', icon: 'star',  arc: false, warm: 'mid' },
    { key: 'month1',   label: '满月',     text: '满月纪念', icon: 'star',  arc: false, warm: 'mid' },
    { key: 'half',     label: '半周年',   text: '半周年',   icon: 'star',  arc: false, warm: 'mid' },
    { key: 'fans',     label: '粉丝里程碑', text: '',      icon: 'up',    arc: false, warm: 'mid', custom: true },
    { key: 'fleet',    label: '舰队里程碑', text: '',      icon: 'ship',  arc: false, warm: 'mid', custom: true },
    { key: 'return',   label: '复播',     text: '复播',     icon: 'back',  arc: false, warm: 'soft' },
    { key: 'graduate', label: '毕业',     text: '毕业',     icon: 'leaf',  arc: false, warm: 'cold' },
    { key: 'platform', label: '平台赛事', text: '',         icon: 'flag',  arc: false, warm: 'mid', custom: true },
    { key: 'partner',  label: '工商联动', text: '工商',     icon: 'tag',   arc: false, warm: 'mid' }
  ];

  function eventOf(key) {
    return EVENTS.find(e => e.key === key) || null;
  }

  /*
   * 礼物。调研里最明确的一条：这部分本质是结构化数据
   * （层级 × 阈值 × 时间窗），用自由文本写必然漏。
   *
   * 真实周表里这三套礼包常常并行且窗口不重叠，比如同时挂
   * 「7月夏日舰礼 6/26–7/31」「3D回限定 6/30–7/16」「新衣回 7/16–7/31」。
   * 所以 deadline 是必需品，不是可选。
   */
  const GIFT_TIERS = [
    { key: 'captain', label: '舰长',     text: '舰长礼',   order: 0 },
    { key: 'admiral', label: '提督',     text: '提督礼',   order: 1 },
    { key: 'governor', label: '总督',    text: '总督礼',   order: 2 },
    { key: 'ladder',  label: '冲舰阶梯', text: '',         order: 3 },
    { key: 'lottery', label: '抽奖',     text: '抽奖',     order: 4 }
  ];

  function giftTierOf(key) {
    return GIFT_TIERS.find(t => t.key === key) || GIFT_TIERS[0];
  }

  /**
   * 整理礼物列表：按层级分组、阶梯按阈值升序。
   * 渲染时直接消费，不用在绘制层再排序。
   */
  function sortGifts(gifts) {
    const arr = Array.isArray(gifts) ? gifts.slice() : [];
    arr.sort((a, b) => {
      const ta = giftTierOf(a.tier).order, tb = giftTierOf(b.tier).order;
      if (ta !== tb) return ta - tb;
      return (Number(a.threshold) || 0) - (Number(b.threshold) || 0);
    });
    return arr;
  }

  /** 检查多套礼包的时间窗是否重叠（重叠容易让观众误以为叠加） */
  function giftWindowIssues(week) {
    const out = [];
    const gifts = (week.gifts || []).filter(g => g.deadline);
    const byDeadline = {};
    gifts.forEach(g => {
      const d = g.deadline;
      if (!byDeadline[d]) byDeadline[d] = new Set();
      byDeadline[d].add(g.pack || '默认礼包');
    });
    Object.keys(byDeadline).forEach(d => {
      if (byDeadline[d].size > 1) {
        out.push({
          level: 'warn',
          msg: `${d} 有多套礼包同时截止（${Array.from(byDeadline[d]).join(' / ')}），确认一下是不是都发`
        });
      }
    });
    return out;
  }

  /* ---------------------------------------------------------------- 文档类型 */
  /*
   * 这套东西的本质不是「周表制作器」，而是「一张信息海报的生成器」。
   *
   * 拆开看，它做的每件事都跟"周"无关：
   *   排一组带标签的条目 → 配主题 → 按画布重排 → 导出 PNG → 生成文案
   * 「七天」只是其中最常用的一种**条目集合**而已。
   *
   * 所以加一层 doc 类型：它决定"有哪些条目、标签叫什么、时间字段要不要"。
   * 排版、主题、尺寸、导出、自检全部复用 —— 多一种用途几乎不增加成本。
   *
   * 三个字段足以覆盖绝大多数场景：
   *   rows    —— 条目数（周表 7，公告可以 3~5，清单可以任意）
   *   label   —— 左侧徽章显示什么（周一 / 01 / ①）
   *   time    —— 要不要时间列（公告一般不要，日程要）
   */
  const DOC_TYPES = [
    {
      key: 'weekly',
      label: '周表',
      icon: 'week',
      desc: '七天排期。最常用的一种',
      rows: 7,
      labelKind: 'weekday',      // 周一…周日
      time: true,
      blockLabel: '七天排期',
      title: '本周周表',
      subtitleHint: '固定档：周三 / 周六 20:00',
      presets: ['talk', 'notice', 'highlight'],
      theme: 'macaron',
      layout: 'list'
    },
    {
      key: 'notice',
      label: '公告',
      icon: 'notice',
      desc: '停播 / 调整 / 重要通知',
      rows: 4,
      labelKind: 'number',       // 01 02 03
      time: false,
      blockLabel: '公告条目',
      title: '公告',
      subtitleHint: '请务必看完，涉及下周安排',
      presets: ['notice', 'talk'],
      theme: 'paper',
      layout: 'list',
      // 公告不需要"休息日"，每条都必须写满
      requireAll: true
    },
    {
      key: 'promo',
      label: '宣传',
      icon: 'promo',
      desc: '活动 / 广告 / 合作推广',
      rows: 4,
      labelKind: 'number',
      time: true,
      blockLabel: '亮点',
      title: '活动预告',
      subtitleHint: '时间 / 地点 / 怎么参加',
      presets: ['highlight', 'notice', 'talk'],
      theme: 'pop',
      layout: 'card'
    },
    {
      key: 'life',
      label: '生活分享',
      icon: 'life',
      desc: '日常 / 随笔 / 近况',
      rows: 4,
      labelKind: 'dot',          // 圆点，最轻
      time: false,
      blockLabel: '正文',
      title: '最近',
      subtitleHint: '',
      presets: ['talk', 'list'],
      theme: 'paper',
      layout: 'minimal'
    },
    {
      key: 'list',
      label: '清单',
      icon: 'list',
      desc: '推荐 / 盘点 / 收藏夹',
      rows: 6,
      labelKind: 'number',
      time: false,
      blockLabel: '条目',
      title: '清单',
      subtitleHint: '',
      presets: ['list', 'highlight'],
      theme: 'mint',
      layout: 'list'
    }
  ];

  function docOf(key) {
    return DOC_TYPES.find(d => d.key === key) || DOC_TYPES[0];
  }

  /** 文档当前有多少行。老数据没有 doc，按周表算。 */
  function docRows(week) {
    const d = docOf(week && week.doc);
    return Math.max(1, Math.min(12, Number(week && week.days && week.days.length) || d.rows));
  }

  /*
   * 加一行 / 删一行。
   *
   * 为什么需要：文档类型给的只是**起手行数**，不是牢笼。
   * 公告写着 4 条，用户这周要发 5 件事；清单写着 6 条，只凑出 3 首。
   * 硬卡在 D.rows 上，用户只能换类型或者把两件事挤成一条。
   *
   * 边界都是 12：再多就排不下了（排版层按 12 行验过几何），
   * 1 是下限（空文档没有意义，不如直接新建）。
   *
   * 周表例外：它的 7 行跟星期一一对应，多一行少一行都会让标签失真，
   * 所以周表不允许增删。这条限制写在这里，而不是散在 UI 里。
   */
  const MIN_ROWS = 1;
  const MAX_ROWS = 12;

  function canAddRow(week) {
    if (!week || !Array.isArray(week.days)) return false;
    if (docOf(week.doc).key === 'weekly') return false;
    return week.days.length < MAX_ROWS;
  }

  function canRemoveRow(week) {
    if (!week || !Array.isArray(week.days)) return false;
    if (docOf(week.doc).key === 'weekly') return false;
    return week.days.length > MIN_ROWS;
  }

  function addRow(week) {
    if (!canAddRow(week)) return null;
    const i = week.days.length;
    const row = emptyRow(week.doc, i);
    week.days.push(row);
    // end 跟着走：非周表文档的日期范围也要覆盖到新增的行
    if (week.start) {
      week.end = isoDate(addDays(new Date(week.start + 'T00:00:00'), week.days.length - 1));
    }
    return row;
  }

  /** 删最后一行。返回被删的那行，方便 UI 做「刚才删了什么」的提示 */
  function removeRow(week) {
    if (!canRemoveRow(week)) return null;
    const row = week.days.pop();
    if (week.start) {
      week.end = isoDate(addDays(new Date(week.start + 'T00:00:00'), week.days.length - 1));
    }
    return row;
  }

  /** 左侧徽章文字。weekday / number / dot 三种风格 */
  function rowLabel(week, i) {
    const d = docOf(week && week.doc);
    if (d.labelKind === 'weekday') return WEEKDAY[i] || String(i + 1);
    if (d.labelKind === 'number') return String(i + 1).padStart(2, '0');
    return '';   // dot 不画文字，只画点
  }

  /** 这个文档要不要时间列 */
  function docUsesTime(week) {
    return docOf(week && week.doc).time !== false;
  }

  /**
   * 宫格版式用的长标签。list 的徽章只有一格宽，写「一」；
   * 宫格里标签是独立一行，有地方写成「周一」，读起来更顺。
   * dot 风格在宫格里也得有个字，否则一格空白没法认，退化成序号。
   */
  function rowLabelLong(week, i) {
    const d = docOf(week && week.doc);
    if (d.labelKind === 'weekday') return WEEKDAY_FULL[i] || `第${i + 1}天`;
    if (d.labelKind === 'dot') return String(i + 1).padStart(2, '0');
    return String(i + 1).padStart(2, '0');
  }

  /* ---------------------------------------------------------------- 区块 */
  /**
   * 周表不是"只能是七天列表"，而是一叠可排序的区块。
   *   days —— 七天排期。全场唯一，不能删，但可以上下移动
   *   text —— 自由文本块。想说的话、公告、本周看点，随便加几个
   *
   * 用"行单位"做高度权重：days 固定占 7 个单位（正好等于七天），
   * 一个文本块默认 1.7 个单位。这样加一块就等于从每行里匀一点高度出来，
   * 不用让用户去理解百分比。
   */
  const BLOCK_KINDS = {
    days: { label: '七天排期', single: true,  weight: 7 },
    text: { label: '文本块',   single: false, weight: 2.4 },
    gift: { label: '礼物区',   single: true,  weight: 3.0 }
  };

  // 文本块预设。用户点「添加」时按这些起手，省得从空白开始想。
  // weight 是起手高度，按"这个栏目一般会写多长"定：
  // 「想说的话」通常是三五句，给得比公告宽一点
  const TEXT_PRESETS = [
    { key: 'talk',    label: '主播想说的话', title: '主播想说的话', tone: 'quote', weight: 3.2 },
    { key: 'notice',  label: '公告 / 须知',  title: '公告',         tone: 'plain', weight: 2.4 },
    { key: 'highlight', label: '本周看点',   title: '本周看点',     tone: 'plain', weight: 1.8 },
    { key: 'list',    label: '追番 / 游戏清单', title: '',          tone: 'list',  weight: 2.4 },
    { key: 'blank',   label: '空白文本块',   title: '',             tone: 'plain', weight: 2.0 }
  ];

  // 高度档位。给三档比给一个数字好选
  const WEIGHT_LEVELS = [
    { id: 's', label: '矮', w: 1.6 },
    { id: 'm', label: '中', w: 2.6 },
    { id: 'l', label: '高', w: 4.2 }
  ];

  function weightLevelOf(w) {
    let best = WEIGHT_LEVELS[1], bestD = Infinity;
    WEIGHT_LEVELS.forEach(l => {
      const d = Math.abs(l.w - (Number(w) || 2.6));
      if (d < bestD) { bestD = d; best = l; }
    });
    return best;
  }

  /**
   * 区块高度权重（单位 = 一行的高度）。
   *
   * 排期的权重不能是常量 7 —— 公告只有 4 行，还按 7 算就等于凭空
   * 多占了 3 行的地盘，把文本块挤扁。传 rows 进来时按实际行数，
   * 不传就退回 7（周表各处的默认假设，保持向后兼容）。
   */
  function blockWeight(b, rows) {
    if (b && b.kind === 'days') {
      const n = Number(rows);
      return Number.isFinite(n) && n > 0 ? n : BLOCK_KINDS.days.weight;
    }
    const def = (b && BLOCK_KINDS[b.kind]) ? BLOCK_KINDS[b.kind].weight : BLOCK_KINDS.text.weight;
    const w = Number(b && b.weight);
    return Number.isFinite(w) && w > 0 ? w : def;
  }

  let blockSeq = 0;
  function newBlockId() {
    blockSeq += 1;
    return 'b' + Date.now().toString(36) + blockSeq.toString(36);
  }

  /**
   * 补齐 / 迁移区块数组。老数据里没有 blocks，就地补一个 days 块。
   * 每次读写 week 前都过一遍，避免半残数据把渲染搞崩。
   */
  function ensureBlocks(week) {
    if (!week) return [];
    if (!Array.isArray(week.blocks) || !week.blocks.length) {
      week.blocks = [{ id: 'days', kind: 'days' }];
    }
    if (!week.blocks.some(b => b && b.kind === 'days')) {
      week.blocks.unshift({ id: 'days', kind: 'days' });
    }
    week.blocks.forEach(b => {
      if (!b.id) b.id = b.kind === 'days' ? 'days' : newBlockId();
      if (b.kind === 'text') {
        if (!Number.isFinite(Number(b.weight)) || Number(b.weight) <= 0) b.weight = BLOCK_KINDS.text.weight;
        // 从旧版升上来的块权重偏小，给个下限，免得文字压到放不下
        if (Number(b.weight) < 1.2) b.weight = 2.4;
        if (!b.align) b.align = 'left';
        if (!b.tone) b.tone = 'plain';
        if (b.showTitle == null) b.showTitle = true;
        if (b.body == null) b.body = '';
        if (b.title == null) b.title = '';
      }
      if (b.kind === 'gift') {
        if (!Number.isFinite(Number(b.weight)) || Number(b.weight) <= 0) b.weight = BLOCK_KINDS.gift.weight;
        if (b.showTitle == null) b.showTitle = true;
        if (b.title == null) b.title = '礼物与福利';
      }
    });
    return week.blocks;
  }

  /** 礼物区块（全局唯一）。没有就创建，保证「礼物」总能一键显示出来。 */
  function ensureGiftBlock(week) {
    const list = ensureBlocks(week);
    let b = list.find(x => x && x.kind === 'gift');
    if (!b) {
      b = {
        id: newBlockId(), kind: 'gift', title: '礼物与福利',
        weight: BLOCK_KINDS.gift.weight, showTitle: true
      };
      list.push(b);
    }
    return b;
  }

  function hasGiftBlock(week) {
    return ensureBlocks(week).some(x => x && x.kind === 'gift');
  }

  function findBlock(week, id) {
    return ensureBlocks(week).find(b => b.id === id) || null;
  }

  function addTextBlock(week, presetKey) {
    const p = TEXT_PRESETS.find(x => x.key === presetKey) || TEXT_PRESETS[4];
    const b = {
      id: newBlockId(),
      kind: 'text',
      title: p.title || '',
      body: '',
      tone: p.tone || 'plain',
      weight: p.weight || BLOCK_KINDS.text.weight,
      align: 'left',
      showTitle: true
    };
    ensureBlocks(week).push(b);
    return b;
  }

  function removeBlock(week, id) {
    const list = ensureBlocks(week);
    const b = list.find(x => x.id === id);
    if (!b || b.kind === 'days') return false;   // 七天排期不给删
    week.blocks = list.filter(x => x.id !== id);
    return true;
  }

  /** 移动区块。dir = -1 上移 / +1 下移 */
  function moveBlock(week, id, dir) {
    const list = ensureBlocks(week);
    const i = list.findIndex(x => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return false;
    const t = list[i]; list[i] = list[j]; list[j] = t;
    return true;
  }

  // 主题：色板 + 字体 + 背景质感 + 装饰
  /*
   * 主题。
   *
   * `pattern` 这个字段留着但**全部为 none** —— 原来每个主题都铺一层花纹
   * （圆点 / 网格 / 扫描线 / 纸屑 / 放射），当时想让六套主题一眼能分辨。
   * 实际上那一层是最没有信息量的东西：它不表达任何内容，只是在说
   * "我做了一个背景"。周表是要被人反复读的图，背景越安静，字越清楚。
   *
   * 现在靠**配色 + 圆角 + 字体**区分主题：这些恰恰是观感里真正起作用的部分，
   * 而且都是"整体调性"，不会跟文字抢注意力。
   *
   * 想恢复花纹时把 pattern 改回去即可，drawBackground 的分支都还在。
   */
  const THEMES = [
    {
      id: 'macaron', name: '马卡龙', mood: '软 / 甜 / 治愈',
      bg: '#fdf6f4', bg2: '#f7eff3', ink: '#3f3540', ink2: '#6d6069', ink3: '#a094a0',
      accent: '#d96c86', accent2: '#f2dae1', line: '#e8dce4', chip: '#ffffff',
      radius: 18, pattern: 'none', font: 'round', deco: false
    },
    {
      id: 'mint', name: '薄荷', mood: '清爽 / 中性',
      bg: '#f4faf8', bg2: '#ebf5f2', ink: '#22343a', ink2: '#4d666e', ink3: '#8ba3aa',
      accent: '#2f9e8f', accent2: '#d8ece8', line: '#dbeae6', chip: '#ffffff',
      radius: 14, pattern: 'none', font: 'round', deco: false
    },
    {
      id: 'ink', name: '墨黑', mood: '冷 / 毒舌 / 高冷',
      bg: '#141417', bg2: '#0f0f12', ink: '#f2f2f4', ink2: '#b4b4bd', ink3: '#71717c',
      accent: '#ff4d6d', accent2: '#2a1a1f', line: '#2a2a30', chip: '#1e1e23',
      radius: 6, pattern: 'none', font: 'sans', deco: false
    },
    {
      id: 'neon', name: '霓虹竞技', mood: '硬核 / 竞技',
      bg: '#0b1020', bg2: '#0d1428', ink: '#e9f0ff', ink2: '#9fb2d4', ink3: '#5f7091',
      accent: '#38e8c8', accent2: '#16302e', line: '#1c2744', chip: '#141d36',
      radius: 4, pattern: 'none', font: 'mono', deco: false
    },
    {
      id: 'paper', name: '牛皮纸', mood: '文艺 / 生活',
      bg: '#f6f1e6', bg2: '#f0e9db', ink: '#2f2a22', ink2: '#5a5142', ink3: '#958a76',
      accent: '#a8442c', accent2: '#e6d6c8', line: '#ddd2bb', chip: '#fbf7ee',
      radius: 8, pattern: 'none', font: 'serif', deco: false
    },
    {
      id: 'pop', name: '撞色整活', mood: '搞怪 / 整活',
      bg: '#fffbe8', bg2: '#fff5cc', ink: '#1a1a1a', ink2: '#4a4a4a', ink3: '#8a8a8a',
      accent: '#ff3d3d', accent2: '#ffe680', line: '#e8dcae', chip: '#ffffff',
      radius: 22, pattern: 'none', font: 'sans', deco: false
    }
  ];

  /* ---------------------------------------------------------------- 自定义颜色 */

  /*
   * 颜色层。
   *
   * --- 为什么需要一层 ---
   *
   * 六套主题是"整套换风格"，但用户想要的是"这套主题挺好，就是时间想要橙色"。
   * 主题是打包的，改不了里面单独一项。所以加一层**覆盖**：
   * week.colors = { key: '#rrggbb' }，落在主题之上。
   *
   * --- 关键设计：painter 一行都不用改 ---
   *
   * painter 里所有颜色都从 `theme.xxx` 读，那个 theme 对象是**参数**而不是
   * 全局常量。所以只要在 paint() 入口把 theme 换成"主题 + 覆盖"合出来的
   * 新对象，几十处绘制代码全部自动生效。要是反过来在各绘制点插 if，
   * 那是几十个入口、几百行改动，而且必然漏。
   *
   * 断言测的是 resolveColors 本身 —— 它是唯一"某个元素用什么颜色"的答案，
   * 不测 painter 里的拷贝。
   */
  /*
   * 主题里**只有 9 个色位**（bg / ink / ink2 / ink3 / accent / accent2 /
   * line / chip + 背景渐变 bg2）。而用户想调的东西比这多 ——
   * 时间是时间、标题是标题、星期是星期，它们在主题里全挤在 accent 或 ink
   * 名下，没法单独改。
   *
   * 所以这里声明**比主题更细的色位**，多出来的三个靠 DEFAULT_OF 继承：
   *   时间 → accent（时间原来就是用强调色画的）
   *   标题 → ink
   *   星期 → ink
   *
   * 继承规则必须写死在一个地方（DEFAULT_OF），因为绘制层拿到的 theme
   * 必须**永远有值**。少了这一层，painter 读 theme.time 得到 undefined，
   * fillStyle 会静默沿用上一个填色 —— 那就是"改了没反应"。
   */
  const COLOR_SLOTS = [
    { key: 'bg',      label: '背景',       hint: '画布主色，上面所有文字都压在它上面' },
    { key: 'ink',     label: '正文',       hint: '场次标题、清单条目、正文' },
    { key: 'title',   label: '大标题',     hint: '页面顶部那行标题（默认跟正文同色）' },
    { key: 'time',    label: '时间',       hint: '开播时间、时长徽章（默认跟强调色）' },
    { key: 'day',     label: '星期',       hint: '左栏「周一～周日」（默认跟正文）' },
    { key: 'accent',  label: '强调色',     hint: '活动角标、高亮场次、分隔与装饰' },
    { key: 'ink2',    label: '次要文字',   hint: '眉标、署名、日期范围' },
    { key: 'ink3',    label: '弱化文字',   hint: '角注、备注、休息日的字' },
    { key: 'line',    label: '线条',       hint: '分隔线、边框、休息日的底' },
    { key: 'chip',    label: '卡片底',     hint: '每行/每格的底色' }
  ];

  /** 主题没定义的色位继承谁 */
  const DEFAULT_OF = { title: 'ink', time: 'accent', day: 'ink' };

  /** 只认 #rgb / #rrggbb。别的一律当"没设"，退回主题值 */
  function normHex(v) {
    if (typeof v !== 'string') return '';
    const s = v.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase();
    if (/^#[0-9a-fA-F]{3}$/.test(s)) {
      return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
    }
    return '';
  }

  /** 取某份配色里的一个值；没有/非法就返回 '' */
  function colorOf(week, key) {
    const c = (week && week.colors) || {};
    return normHex(c[key]);
  }

  /**
   * 主题 + 用户覆盖 → 实际用的主题对象。
   *
   * 只覆盖**存在于主题里的键**：typo 的键（比如 'tme'）不该被静默接受，
   * 否则用户改了个没用的键会以为生效了、却怎么调都没反应。
   */
  function resolveColors(theme, week) {
    const out = Object.assign({}, theme);
    const c = (week && week.colors) || {};

    /*
     * 第一步：补主题缺的色位。
     *
     * 顺序重要 —— 必须先补再覆盖，否则用户设 title 时
     * `'title' in out` 是 false，会被当成非法键丢掉。
     */
    Object.keys(DEFAULT_OF).forEach(k => {
      if (!normHex(out[k])) out[k] = out[DEFAULT_OF[k]];
    });

    // 第二步：套用户覆盖
    Object.keys(c).forEach(k => {
      if (!(k in out)) return;
      const v = normHex(c[k]);
      if (v) out[k] = v;
    });

    /*
     * 第三步：强调色的**浅色底**要跟着走。
     *
     * accent2 是强调色的浅版，专门铺徽章/角标的底色。用户把强调色
     * 从粉改成绿，如果 accent2 还留在粉的浅版上，画出来就是
     * 「绿字粉底」—— 撞得难看，而且他根本没地方改它（面板里没这一格）。
     *
     * 所以只要用户改了 accent 却没指定 accent2，就按新色推一个同色的
     * 浅底。深底上取低明度、浅底上取高明度，两边都压得住。
     */
    const userAccent = normHex(c.accent);
    if (userAccent && !normHex(c.accent2)) {
      const hsl = hexToHsl(userAccent);
      const onDark = relLum(out.bg) < 0.22;
      out.accent2 = hslToHex(hsl.h, Math.min(62, Math.max(28, hsl.s)),
        onDark ? 17 : 88);
    }

    return out;
  }

  /** 设一个颜色；传空 / 非法 = 恢复主题默认 */
  function setColor(week, key, value) {
    if (!week.colors || typeof week.colors !== 'object') week.colors = {};
    const v = normHex(value);
    if (v) week.colors[key] = v;
    else delete week.colors[key];
    return week.colors;
  }

  function clearColors(week) {
    week.colors = {};
    return week.colors;
  }

  /** 有没有任何一项被改过 —— UI 要据此显示「已自定义」和「恢复默认」 */
  function hasCustomColors(week) {
    const c = (week && week.colors) || {};
    return Object.keys(c).some(k => !!normHex(c[k]));
  }

  /**
   * 自动配一套：从一个主色推出去，六个位置各按不同明度散开。
   *
   * 用户说「颜色太单调」，很多时候是不知道该配什么。给一键生成，
   * 比让他对着六色盘瞎试好用。主色当强调色，其余按 HSL 明度阶梯推 ——
   * 这样生成出来**天然是同一套调子的**，不会花。
   */
  function hexToHsl(hex) {
    const h = normHex(hex) || '#888888';
    const r = parseInt(h.slice(1, 3), 16) / 255;
    const g = parseInt(h.slice(3, 5), 16) / 255;
    const b = parseInt(h.slice(5, 7), 16) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const l = (mx + mn) / 2;
    let s = 0, hue = 0;
    if (mx !== mn) {
      const d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      if (mx === r) hue = ((g - b) / d + (g < b ? 6 : 0));
      else if (mx === g) hue = (b - r) / d + 2;
      else hue = (r - g) / d + 4;
      hue *= 60;
    }
    return { h: hue, s: s * 100, l: l * 100 };
  }

  function hslToHex(h, s, l) {
    const H = ((h % 360) + 360) % 360, S = Math.max(0, Math.min(100, s)) / 100;
    const L = Math.max(0, Math.min(100, l)) / 100;
    const c = (1 - Math.abs(2 * L - 1)) * S;
    const x = c * (1 - Math.abs(((H / 60) % 2) - 1));
    const m = L - c / 2;
    let r = 0, g = 0, b = 0;
    if (H < 60) { r = c; g = x; }
    else if (H < 120) { r = x; g = c; }
    else if (H < 180) { g = c; b = x; }
    else if (H < 240) { g = x; b = c; }
    else if (H < 300) { r = x; b = c; }
    else { r = c; b = x; }
    const to = v => Math.round((v + m) * 255).toString(16).padStart(2, '0');
    return '#' + to(r) + to(g) + to(b);
  }

  /**
   * 从一个主色生成整套配色。
   *
   * `dark` 决定往深底还是浅底推 —— 深底上文字要亮、浅底上文字要暗，
   * 这个方向搞反了整张图会不可读。判据用主色自己的明度：
   * 主色很暗（多半是深色主题底），就按深底推。
   */
  function paletteFrom(baseHex, dark) {
    const { h } = hexToHsl(baseHex);
    const s = hexToHsl(baseHex).s;
    // 主色太灰时给一点饱和度，否则推出来的整套都是灰的，仍然单调
    const sat = Math.max(28, Math.min(85, s));
    if (dark) {
      return {
        bg:     hslToHex(h, Math.min(30, sat * 0.32), 8),
        ink:    hslToHex(h, Math.min(14, sat * 0.18), 95),
        ink2:   hslToHex(h, Math.min(16, sat * 0.22), 74),
        ink3:   hslToHex(h, Math.min(16, sat * 0.22), 50),
        title:  hslToHex(h, Math.min(10, sat * 0.12), 98),
        time:   normHex(baseHex),
        day:    hslToHex(h, Math.min(40, sat * 0.5), 90),
        accent: normHex(baseHex),
        line:   hslToHex(h, Math.min(24, sat * 0.3), 20),
        chip:   hslToHex(h, Math.min(26, sat * 0.34), 13)
      };
    }
    return {
      bg:     hslToHex(h, Math.min(38, sat * 0.5), 96),
      ink:    hslToHex(h, Math.min(30, sat * 0.4), 16),
      ink2:   hslToHex(h, Math.min(26, sat * 0.34), 36),
      ink3:   hslToHex(h, Math.min(22, sat * 0.3), 58),
      title:  hslToHex(h, Math.min(34, sat * 0.44), 13),
      time:   normHex(baseHex),
      day:    hslToHex(h, Math.min(50, sat * 0.64), 30),
      accent: normHex(baseHex),
      line:   hslToHex(h, Math.min(30, sat * 0.4), 86),
      chip:   '#ffffff'
    };
  }

  /**
   * 对比度自检。用户把正文调成和背景一样的颜色，图就废了。
   *
   * 用 WCAG 的相对亮度公式算对比度，低于 2.2 就提醒 —— 不硬拦，
   * 只是告诉他"这两个颜色挨太近了"。阈值取 2.2 而不是 4.5：
   * 海报是大字，4.5 那条是正文小字的规范，套在这里会天天误报。
   */
  function relLum(hex) {
    const h = normHex(hex) || '#000000';
    const ch = i => {
      const v = parseInt(h.substr(i, 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
  }

  function contrastRatio(a, b) {
    const la = relLum(a), lb = relLum(b);
    const hi = Math.max(la, lb), lo = Math.min(la, lb);
    return (hi + 0.05) / (lo + 0.05);
  }

  /** 哪些颜色压在背景上太糊了。返回 key 数组，空数组 = 都没问题 */
  function lowContrastKeys(theme, week) {
    const t = resolveColors(theme, week);
    const bad = [];
    ['ink', 'ink2', 'ink3', 'time', 'day'].forEach(k => {
      if (!t[k]) return;
      if (contrastRatio(t[k], t.bg) < 2.2) bad.push(k);
    });
    return bad;
  }

  // 字体栈。思源/Noto 优先（设计一致），系统字体兜底
  const FONT_STACK = {
    round: '"Noto Sans SC","Source Han Sans SC","PingFang SC","Microsoft YaHei UI",sans-serif',
    sans:  '"Noto Sans SC","Source Han Sans SC","PingFang SC","Microsoft YaHei UI",sans-serif',
    serif: '"Noto Serif SC","Source Han Serif SC","Songti SC","SimSun",serif',
    mono:  '"JetBrains Mono","Cascadia Mono",Consolas,"Noto Sans SC",monospace'
  };

  /* ---------------------------------------------------------------- 护栏阈值 */
  // 全部基于 1920 宽画布 → 390pt 手机等比反推
  const GUARD = {
    minFontAny: 34,      // 任何文字不得小于此值
    minFontBody: 52,     // 正文级
    titleMaxChars: 12,   // 每行标题最多汉字数
    titleMaxLines: 2,
    marginRatio: 0.08    // 左右外边距
  };

  /* ---------------------------------------------------------------- 默认数据 */

  function isoDate(d) {
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  // 取某日期所在周的周一
  function mondayOf(d) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const wd = (x.getDay() + 6) % 7; // 周一=0
    x.setDate(x.getDate() - wd);
    return x;
  }

  function addDays(d, n) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() + n);
    return x;
  }

  function shortDate(d) {
    return (d.getMonth() + 1) + '.' + d.getDate();
  }

  /** 一场直播。这是最小单位，没有"主/次"之分 */
  function emptySession(type) {
    return {
      time: '',
      /*
       * 下播时间。
       *
       * 直播是个**区间**，不是时间点 —— 观众真正想知道的是
       * 「几点到几点」，光有开播时间还得自己掐指头算。
       * 所以数据模型里必须有它，而不是靠备注写一句。
       *
       * 可以为空：只说开播时间的周表也很常见，那时候就只画开播。
       * 跨零点（23:00→01:00）是正常用法，不按"非法"处理，
       * 判定见 durationMin()。
       */
      endTime: '',
      type: type || 'game',
      typeText: '',
      title: '',
      note: '',
      highlight: false
    };
  }

  /* ---------------------------------------------------------------- 时间工具 */

  /** "HH:MM" → 分钟数；不合法返回 null */
  function timeToMin(s) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || ''));
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  /** 分钟数 → "HH:MM"，自动按 24 小时回绕 */
  function minToTime(min) {
    let v = Math.round(Number(min) || 0) % 1440;
    if (v < 0) v += 1440;
    return String(Math.floor(v / 60)).padStart(2, '0') + ':' + String(v % 60).padStart(2, '0');
  }

  /**
   * 直播时长（分钟）。
   *
   * **跨零点按正常处理**：23:00 → 01:00 是 120 分钟，不是 -1320。
   * 判据是"结束不晚于开始就当作加了 24 小时"，这是直播场景的常识 ——
   * 一场播到凌晨的情况远比"播满 24 小时"常见。
   *
   * 返回 null 表示没法算（缺一头，或格式不对）。
   */
  function durationMin(sess) {
    const a = timeToMin(sess && sess.time);
    const b = timeToMin(sess && sess.endTime);
    if (a == null || b == null) return null;
    let d = b - a;
    if (d <= 0) d += 1440;
    // 超过 12 小时基本是填错了（把 08:00 写成 20:00 之类）
    return d > 720 ? d - 1440 : d;
  }

  /** 时长说成人话：「3 小时」「2 小时 30 分」「45 分」 */
  function durationText(min) {
    if (min == null || !isFinite(min)) return '';
    const neg = min < 0;
    const v = Math.abs(Math.round(min));
    const h = Math.floor(v / 60), m = v % 60;
    let t;
    if (h && m) t = h + ' 小时 ' + m + ' 分';
    else if (h) t = h + ' 小时';
    else t = m + ' 分';
    return (neg ? '-' : '') + t;
  }

  /** 给一个开播时间 + 时长，算出下播时间（会自动跨零点回绕） */
  function addDuration(startTime, min) {
    const a = timeToMin(startTime);
    if (a == null) return '';
    return minToTime(a + Math.round(Number(min) || 0));
  }

  /**
   * 排期上要画的时间文字。
   *
   *   "20:00" + "23:00"  →  "20:00–23:00"
   *   "20:00" + ""       →  "20:00"
   *   两头都空           →  ""
   *
   * 用 en dash（–）不是连字符：连字符太短，两个时间之间会连成一片。
   * 跨零点时在末尾补一个「次日」标记 —— 不然 "23:00–01:00" 会被
   * 读成数据错误。
   */
  function timeRangeText(sess) {
    const a = String((sess && sess.time) || '');
    const b = String((sess && sess.endTime) || '');
    if (!b) return a;
    if (!a) return b;
    const d = durationMin(sess);
    const nextDay = timeToMin(b) != null && timeToMin(a) != null
      && timeToMin(b) <= timeToMin(a);
    return a + '–' + b + (nextDay ? '⁺¹' : '');
  }

  function emptyDay(i) {
    return { dow: i, off: i >= 5, sessions: [emptySession('game')] };
  }

  /** 按文档类型建一行。公告/清单这些不需要"休息"，也不该默认周末歇 */
  function emptyRow(docKey, i) {
    const d = docOf(docKey);
    const isWeekly = d.key === 'weekly';
    return {
      // 只有周表有"休息日"这个概念；公告的每一条都是要读的
      dow: i,
      off: isWeekly ? i >= 5 : false,
      sessions: [emptySession(isWeekly ? 'game' : 'talk')]
    };
  }

  /*
   * 一天多场：`day.sessions[]` 平级数组
   * ---------------------------------------------------------------
   *
   * 直播现场是这样的：周六晚上 20:00 杂谈、22:00 歌回，甚至再加一场
   * 深夜耐久。原来的一天一个 time 装不下第二场。
   *
   * 中间走过一条弯路：`day` 当主条目、额外场次塞进 `day.more[]`。
   * 那是**层级**模型 —— 第 1 场是"正文"，第 2、3 场是"附注"。
   * 于是绘制层不得不区分主/次（字号一小一大、一条细线切开）、
   * 界面层也不得不给第 1 场开特例（不可删、才有重点勾选）。
   * 用户的判断是一句话：「每一场直播都是直接隶属于当天的，
   * 不要搞出"子级"这样的」。
   *
   * 现在 `day` 只回答"星期几、休不休"，"播什么"全部在 `sessions[]` 里，
   * 每一项字段完全一样。带来的直接好处：
   *   - 绘制层不再有主/次分支，每场同一套几何
   *   - 界面层每场都能删（删空 = 这一天没排 = 剩个空壳）
   *   - 导出 JSON 是自解释的，读者不需要知道"第 0 项特殊"
   *
   * 「一场直播分几个环节」不单独建层级 —— 用户自己写两条、
   * 时间连起来（20:00 杂谈 / 21:00 歌回）就表达了。
   */
  const MAX_SESSIONS = 4;   // 一天最多 4 场，再多卡片里排不下

  /*
   * 数据版本号 —— **只在这里定义一次**。
   *
   * 原来 createWeek() 和 switchDoc() 各写死 version: 4，
   * migrateWeek() 结尾又写 w.version = 5。于是"新建一份"和
   * "读一份老数据"产出不同的 version，导出再导入会变样 ——
   * 表现是 AI 改完导回来，文件内容没动但数据"看起来变过"。
   *
   * 这是同一个量被写了四遍的老毛病（本项目第五次栽在这类事上）。
   * 现在只有一个来源，谁要改版本号只改这一行。
   */
  const DATA_VERSION = 5;

  /** 取出这一天的所有场次（已经是同一形状，只补缺省值） */
  function rowEntries(day) {
    if (!day || !Array.isArray(day.sessions)) return [];
    /*
     * 这里是绘制层读场次的**唯一入口** —— 加新字段必须同步加在这儿。
     *
     * 漏加过一次 endTime：数据里明明有下播时间，输入框、摘要、时长徽章
     * 全都对，就画布上永远只出现开播时间。查了半天以为是我的宽度判断
     * 把区间退回了单点，其实这一层就已经把 endTime 丢了。
     * 教训：凡是"数据对、显示不对"的 bug，先看数据在层与层之间
     * 那个映射函数里有没有被筛掉，而不是先怀疑下游的呈现逻辑。
     */
    return day.sessions.filter(Boolean).map((s, i) => ({
      time: s.time || '',
      endTime: s.endTime || '',
      type: s.type || 'talk',
      typeText: s.typeText || '',
      title: s.title || '',
      note: s.note || '',
      highlight: !!s.highlight,
      idx: i
    }));
  }

  /** 这一天实际有几场。用来算排版和体检 */
  function entryCount(day) {
    return day && Array.isArray(day.sessions) ? day.sessions.length : 0;
  }

  /** 整份文档有多少个条目（不是多少天） */
  function totalEntries(week) {
    if (!week || !Array.isArray(week.days)) return 0;
    return week.days.reduce((s, d) => s + entryCount(d), 0);
  }

  /**
   * 加一场到某一天。
   *
   * 起手时间不猜 —— 猜错了改起来比空着更烦。但**栏目沿用上一场**，
   * 因为一天里连播两场通常是一个路子（游戏日连开两台）。
   */
  function addSession(day) {
    if (!day) return null;
    if (!Array.isArray(day.sessions)) day.sessions = [];
    if (day.sessions.length >= MAX_SESSIONS) return null;
    const prev = day.sessions[day.sessions.length - 1];
    const item = emptySession(prev ? prev.type : 'talk');
    day.sessions.push(item);
    return item;
  }

  /** 删掉第 k 场。删到最后一场也允许 —— 那天就变成"还没排" */
  function removeSession(day, k) {
    if (!day || !Array.isArray(day.sessions)) return null;
    const i = Number(k);
    if (!Number.isFinite(i) || i < 0 || i >= day.sessions.length) return null;
    return day.sessions.splice(i, 1)[0];
  }

  /** 这一行是否"有内容"：任一场写了标题或时间 */
  function rowHasContent(day) {
    return rowEntries(day).some(s =>
      String(s.title || '').trim() || String(s.time || '').trim());
  }

  /**
   * 切换文档类型。
   *
   * 这里唯一的难点是「不能把用户已经写的东西扔掉」。
   * 换类型时行数会变（7 → 4、4 → 6），所以规则分两半：
   *
   *   **第一次去某个类型** —— 保留共同前缀，能带多少带多少。
   *     用户写了七天，切到公告，前 4 条原样跟上，这符合直觉。
   *
   *   **回到已经去过的类型** —— 原样还给他上次的模样。
   *     真实场景是「这周发公告 → 顺手也排一下周表 → 发现公告写错了要改」，
   *     中间那步如果只是前缀拷贝，公告后 3 条就没了。
   *
   * 实现上就是给每种类型存一份完整草稿 `week.stash[docKey]`：
   * 离开时存下整份 days，回来时整份取回。所以它不是"溢出备份"，
   * 而是**每种类型各自的工作区** —— 本来公告和周表就是两份不同的东西，
   * 各自记住自己的样子才对。
   *
   * 每次离开只更新被离开的那一种，别的类型草稿不动；草稿被取回即删除，
   * 避免下次误判成"还有旧内容要还"。
   *
   * 标题 / 主题 / 版式按新类型重置，但**只在用户没自己改过的时候**才重置：
   * title 等于旧类型默认值 = 用户没动过。
   */
  function switchDoc(week, docKey) {
    if (!week) return { week, dropped: 0, kept: 0, restored: 0 };
    const oldDoc = docOf(week.doc);
    const newDoc = docOf(docKey);
    if (oldDoc.key === newDoc.key) {
      return { week, dropped: 0, kept: week.days.length, restored: 0 };
    }

    const oldDays = Array.isArray(week.days) ? week.days : [];
    // 离开前存档：整份存下来，供以后切回来时还原
    const stash = Object.assign({}, week.stash);
    stash[oldDoc.key] = oldDays.map(cloneRow);

    // 回到去过的类型：整份取回，取完即删
    const saved = stash[newDoc.key];
    if (Array.isArray(saved) && saved.length) {
      delete stash[newDoc.key];
      const next = Object.assign({}, week, {
        version: DATA_VERSION,
        doc: newDoc.key,
        days: saved.map(cloneRow),
        stash,
        title: (week.title === oldDoc.title || !String(week.title || '').trim())
          ? newDoc.title : week.title,
        subtitle: week.subtitle || '',
        theme: week.theme === oldDoc.theme ? newDoc.theme : week.theme,
        layout: week.layout === oldDoc.layout ? newDoc.layout : week.layout
      });
      next.event = clampEventDow(next.event, next.days.length);
      return { week: next, dropped: 0, kept: 0, restored: saved.length };
    }

    // 第一次来：保留共同前缀
    const want = newDoc.rows;
    const kept = Math.min(oldDays.length, want);
    const stashed = Math.max(0, oldDays.length - want);

    const days = [];
    for (let i = 0; i < kept; i++) {
      const src = oldDays[i];
      days.push({
        dow: i,
        // 新类型不允许休息就必须站起来 —— 公告里写「休息」是自相矛盾
        off: newDoc.key === 'weekly' ? !!src.off : false,
        // 一天多场跟着行一起搬；新类型不排时间就把时间清空，场次本身留着
        sessions: (Array.isArray(src.sessions) ? src.sessions : []).map(s => ({
          time: newDoc.time ? (s.time || '') : '',
          type: s.type || (newDoc.key === 'weekly' ? 'game' : 'talk'),
          typeText: s.typeText || '',
          title: s.title || '',
          note: s.note || '',
          highlight: !!s.highlight
        }))
      });
      if (!days[days.length - 1].sessions.length) {
        days[days.length - 1].sessions = [emptySession(newDoc.key === 'weekly' ? 'game' : 'talk')];
      }
    }
    for (let i = kept; i < want; i++) days.push(emptyRow(newDoc.key, i));

    const next = Object.assign({}, week, {
      version: DATA_VERSION,
      doc: newDoc.key,
      days,
      stash,
      // 用户没改过标题才跟着类型走
      title: (week.title === oldDoc.title || !String(week.title || '').trim())
        ? newDoc.title : week.title,
      subtitle: week.subtitle || '',
      theme: week.theme === oldDoc.theme ? newDoc.theme : week.theme,
      layout: week.layout === oldDoc.layout ? newDoc.layout : week.layout
    });

    // 活动只对周表有意义：换到别的类型时保留数据但不动它（用户切回来还在）
    // 礼物是跨文档都成立的，不碰。

    /*
     * 活动指向的那一条可能不存在了。
     *
     * 事件带的是 dayDow（行下标），切到条数更少的类型时下标会越界，
     * 等于活动"指向空气" —— 导出时角标照样画（角标不依赖行），
     * 但体检会说"还没指定放在哪一天"，而界面里根本点不到。
     * 这里顺手夹到有效区间。
     */
    next.event = clampEventDow(next.event, days.length);

    // stashed = 超出当前行数、留在旧类型草稿里的条数（提示用，不是丢失）
    return { week: next, dropped: 0, kept, restored: 0, stashed };
  }

  /**
   * 行对象深拷贝（只深到 sessions 这一层）。
   *
   * stash 里存的必须是副本，否则后续编辑会改到存档。
   * sessions 也必须一起搬 —— 一天多场是行的一部分，漏了它切类型时第二场起整批消失。
   */
  function cloneRow(r) {
    return {
      dow: r.dow,
      off: !!r.off,
      sessions: (Array.isArray(r.sessions) ? r.sessions : []).map(s => ({
        time: s.time || '',
        type: s.type || 'talk',
        typeText: s.typeText || '',
        title: s.title || '',
        note: s.note || '',
        highlight: !!s.highlight
      }))
    };
  }

  /** 某个文档类型存着几条草稿（UI 用来提示「切回去给你 N 条」） */
  function stashedRows(week, docKey) {
    const s = week && week.stash && week.stash[docKey];
    return Array.isArray(s) ? s.length : 0;
  }

  /** 活动指向的行下标夹进 [0, rowCount-1]。越界等于"指向空气" */
  function clampEventDow(ev, rowCount) {
    if (!ev || !ev.key) return ev;
    const n = Math.max(1, Number(rowCount) || 1);
    const cur = Number(ev.dayDow);
    if (!Number.isFinite(cur) || cur < 0 || cur > n - 1) {
      return Object.assign({}, ev, { dayDow: 0 });
    }
    return ev;
  }

  function createWeek(startDate, docKey) {
    const doc = docOf(docKey);
    const monday = mondayOf(startDate || new Date());
    const days = [];
    for (let i = 0; i < doc.rows; i++) days.push(emptyRow(doc.key, i));
    return {
      version: DATA_VERSION,
      doc: doc.key,
      start: isoDate(monday),
      end: isoDate(addDays(monday, doc.rows - 1)),
      title: doc.title,
      subtitle: '',
      handle: '',
      timezoneNote: '',
      theme: doc.theme,
      layout: doc.layout,
      accentTarget: 'time',   // 旧字段，保留只为兼容老数据（现由 colors 接管）
      colors: {},             // { key: '#rrggbb' } —— 覆盖主题里的单项颜色
      darkBase: false,        // 一键配色往深底还是浅底推
      showPortrait: false,
      /*
       * 立绘位。原来只有 showPortrait 一个开关，于是"能放"和"放得合适"
       * 是两件事被挤成一个布尔值 —— 有的立绘是竖长条，占 34% 宽绰绰有余；
       * 有的是横构图，塞进同一个框里人被切一半。给两个旋钮就够了：
       *
       *   portraitScale 0.7 ~ 1.4，绕 1 缩放（不绕 0，否则"默认"无处可依）
       *   portraitSide  'right' | 'left'，横版时立绘在哪一边
       *
       * 都在 legGeom 里一次性换成像素，绘制层不再做任何缩放判断。
       */
      portraitScale: 1,
      portraitSide: 'right',
      /*
       * ============ 立绘的叠放方式 ============
       *
       * 用户原话：「立绘直接压在文字上面 + 可修改透明度，或者立绘垫在文字下面」。
       *
       * 在此之前立绘只有一种形态：**占位**。它把正文区切掉 34%×比例，
       * 横版 p=1 时正文列从 894px 掉到 429px（7 个汉字），连时间
       * 「20:00–23:00」都被截成「20:0…」。实测账本见 docs/DESIGN.md。
       *
       * 现在给三个档：
       *   'behind' 垫在正文之下 —— 正文宽度完全不受影响，立绘当水印
       *   'front'  压在正文之上 —— 立绘完整可见，正文被盖住的部分只能靠透明度救
       *   'aside'  仍占一块矩形（旧行为），正文让位
       *
       * **默认 front**：用户要的是"立绘出来的效果"，而不是"立绘把正文挤没"。
       * 但 front 会盖字，所以必须配 portraitOpacity —— 这两个字段是一对，
       * 少一个就变成"放上去之后整行都读不了"。
       *
       * 为什么不当成"垫底"默认：垫底时立绘被排期格子压在下面，只从
       * 缝隙里露出一点，第一眼看不到效果，用户会以为"放了没反应"。
       */
      portraitLayer: 'front',
      /*
       * 叠放透明度。只在 behind / front 下生效，aside 恒为 1。
       *
       * 0.85 是"看得出是立绘、压着的字还读得出来"的起点。
       * 拉到 1 会完全盖住底下的正文 —— 界面里要提示这件事，
       * 否则用户会以为是 bug（"我的字怎么没了"）。
       */
      portraitOpacity: 0.85,
      /*
       * ============ 背景图 ============
       *
       * 和立绘位是两件完全不同的事，一开始想合并成"一张图"，想错了：
       *   - 立绘是**前景**，占一块矩形，把正文挤到一边（改的是排版）
       *   - 背景是**垫底**，铺满整张画布，不占任何空间（改的是观感）
       * 合并的话，一张图同时要"有透明通道能当立绘"和"能铺满当背景"，
       * 而调透明度对前者没意义、调位置对后者没意义 —— 两个旋钮互相打架。
       *
       * 所以字段也分开：bgImage 与 portraitDataUrl 各自独立，
       * 同一张图可以被两处共用，也可以只用一处。
       *
       * bgOpacity  0~1   图片本身的不透明度。0.35 左右"有氛围但不抢字"
       * bgClarity  0~100 清晰度。100 = 原图，越低越糊（内部换算成 blur 半径）
       * bgDim      0~1   压暗/压亮。在图上再盖一层主题底色，专治"照片太花字看不清"
       * bgFilter   id    滤镜预设（见 BG_FILTERS），只作用在图上，不碰正文
       *
       * 为什么要 bgDim 这个看起来重复的旋钮：
       * 正文颜色来自主题（浅底配深字）。照片当底时，深字压在深色照片上
       * 就是看不见 —— 这不是"再调调透明度"能解决的，因为把图调淡到能看清字，
       * 图本身也就没了。bgDim 是单独的、只压图不压字的一层，才是正解。
       */
      showBg: true,
      bgImage: '',
      bgOpacity: 0.55,
      bgClarity: 60,
      bgDim: 0.35,
      bgFilter: 'none',
      /*
       * 排期条（"周几"那一行的底色）的不透明度。0~1，默认 1 = 不透明。
       *
       * --- 用户：「周表里面我加了背景，但是横条透明度没有，完全看不到背景」 ---
       *
       * 每一行的卡片底原来是实色填充（theme.chip），压在背景图上就是一块
       * 白/浅色板子，背景被彻底挡住 —— 而背景图又是"铺满整张画布"的，
       * 用户会觉得"我明明放了背景，怎么一点都看不见"。
       *
       * 原来只有一个硬编码的例外：立绘「垫在下面」时把卡片底降到 0.5
       * （见 painter.chipFill）。那是为了立绘能透出来，不是给用户用的旋钮。
       * 现在把它变成一个真字段，立绘那条例外仍然保留（取两者较小值）。
       *
       * 为什么默认 1（不透明）而不是学背景图给个 0.55：
       * 没有背景图时，半透明卡片底会让它和主题底色混成一块脏灰 ——
       * 那是纯损失。所以默认保持现在的观感，要透背景得用户自己去拉。
       */
      rowOpacity: 1,
      /*
       * 导出时在图右下角打一行「导出于 2025.12.01 14:30」。
       *
       * 默认开。用户要的是"一眼能认出这张图是哪一版"，
       * 默认关掉等于没做。不想露时刻的话界面里有关闭开关，
       * 也可以只留文件名（文件名那段永远带着，且关不掉 ——
       * 那是唯一能防止两版互相覆盖的东西）。
       */
      showStamp: true,
      event: null,            // { key, dayDow, customText, note } —— 只对周表有意义
      gifts: [],              // [{ tier, item, threshold, deadline, pack, note }]
      blocks: [{ id: 'days', kind: 'days' }],
      stash: {},              // { [docKey]: days[] } —— 每种类型的独立草稿
      days
    };
  }

  // 一份可用的示例，让新用户第一次打开就有东西看。
  // 打上 isDemo 标记：自检会据此提醒「这还不是你的内容」，
  // 避免有人直接把示范的「生日纪念 / 新作首发」当自己的周表发出去。
  function demoWeek(startDate) {
    const w = createWeek(startDate);
    //           时间     栏目         标题                     备注      休息  重点
    const seed = [
      ['20:00', 'talk',      '上周回顾 + 下周规划',    '',        false, false],
      ['21:00', 'sing',      '点歌开放',              '',        false, false],
      ['',      'rest',      '休息',                  '',        true,  false],
      ['20:00', 'game',      '新作首发',              '首发',    false, true ],
      ['22:00', 'collab',    '双人联动',              '嘉宾待定', false, false],
      ['20:00', 'talk',      '生日回 · 一起过',        '生日回',  false, true ],
      ['',      'rest',      '休息',                  '',        true,  false]
    ];
    w.days = seed.map((s, i) => ({
      dow: i,
      off: s[4],
      sessions: [{
        time: s[0], type: s[1], typeText: '', title: s[2],
        note: s[3], highlight: s[5]
      }]
    }));
    w.handle = '@你的频道';
    w.subtitle = '固定档：周三 / 周六 20:00';

    // 活动走独立字段：形态是「杂谈」，活动是「生日回」，两者同时成立
    w.event = { key: 'birthday', dayDow: 5, customText: '', note: '' };

    // 礼物是结构化数据：层级 × 阈值 × 时间窗。示范只放两项，免得看着太满
    w.gifts = [
      { tier: 'captain', item: '生日限定舰长礼', threshold: 0, deadline: '', pack: '生日回礼包', note: '' },
      { tier: 'ladder',  item: '冲舰 30 人解锁全员挂画', threshold: 30, deadline: '', pack: '生日回礼包', note: '' }
    ];
    w.giftNote = '舰礼在回后 7 个工作日内发出';

    // 默认带一块附加内容，让人一眼看到这个功能存在
    w.blocks.push({
      id: newBlockId(), kind: 'text', title: '主播想说给大家的话',
      body: '这个月想多开几次歌回，也想试试一直没敢碰的那个游戏。',
      tone: 'quote', weight: 2.4, align: 'left', showTitle: true
    });

    /*
     * 礼物块必须和图一起出现。
     *
     * 以前这里只填了 w.gifts 却没加 gift 块，于是画布不画礼物区、
     * 文案却把这两条打印出来 —— 用户看到的就是「我没加过的东西」。
     * 示范数据要么两边都有、要么都没有，不能一边有一边没有。
     * 现在补齐块，图上有礼物区，文案里的同一批条目就有了画面依据；
     * 不想要的话在左侧把礼物块删掉，两边一起消失。
     */
    ensureGiftBlock(w);

    w.isDemo = true;
    return w;
  }

  /* ---------------------------------------------------------------- 校验 / 护栏 */

  /*
   * 取一条栏目的显示信息。
   *
   * 自定义标签存在**每条数据自己身上**（day.typeText / more[].typeText），
   * 不是全局表。这样删掉某一条的自定义标签不会影响别处，
   * 导出的 JSON 也是自解释的 —— 换台机器打开，标签照样在。
   */
  function typeOf(key, custom) {
    const base = TYPES.find(t => t.key === key) || TYPES[0];
    const txt = String(custom == null ? '' : custom).trim();
    if (!txt) return base;
    // 返回副本：不能改到 TYPES 里的常量对象
    return Object.assign({}, base, { text: txt, custom: true });
  }

  function charLen(s) {
    // 中文按 1，英文/数字按 0.55 估算宽度
    let n = 0;
    for (const ch of String(s || '')) {
      n += /[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.55;
    }
    return n;
  }

  /**
   * 单行体检。
   *
   * opts.time === false 时跳过时间校验 —— 公告、生活分享、清单本来
   * 就没有时间列，逼用户填一个不会被画出来的字段是纯粹的折磨。
   * opts.weekly 决定「休息日」的措辞，别的文档没有这个概念。
   */
  function dayIssues(day, opts) {
    const o = opts || {};
    const needTime = o.time !== false;
    const out = [];
    if (!day) return out;
    const list = rowEntries(day);

    if (day.off) {
      const hasRest = list.some(s => typeOf(s.type, s.typeText).key === 'rest'
        || String(s.title || '').trim());
      if (!hasRest) {
        out.push({ level: 'warn', field: 'title', msg: '休息日也要写「休息」，留空会被读成忘记填' });
      }
      return out;
    }

    /*
     * 每场单独体检，措辞按"第几场"说。
     *
     * 平级之后没有"主条目"可言，所以第一场也走同一套规则 ——
     * 原来第一场必须写标题、后续场次可以只写时间，那种不对称正是
     * 层级模型留下的痕迹。现在一律：没标题就是没交代清楚要播什么。
     */
    list.forEach((s, k) => {
      const label = list.length > 1 ? `第 ${k + 1} 场` : '';
      const pre = label ? label + '：' : '';
      if (needTime) {
        if (!s.time) {
          out.push({ level: 'error', field: 'time', msg: `${pre}没填开播时间`, session: k });
        } else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time)) {
          out.push({ level: 'error', field: 'time', msg: `${pre}时间格式应为 HH:MM（24 小时制）`, session: k });
        }
        /*
         * 下播时间：填了才检查，不填不报错（只说开播的周表也很常见）。
         *
         * 填了格式不对要报；比开播还早**不报错**——那是跨零点，
         * 23:00 播到 01:00 是常规操作，不是填反了。
         * 只有"算出来的时长荒谬"才提醒，那一类几乎都是把小时数按错。
         */
        if (s.endTime) {
          if (timeToMin(s.endTime) == null) {
            out.push({ level: 'error', field: 'endTime', msg: `${pre}下播时间格式应为 HH:MM`, session: k });
          } else if (s.time && timeToMin(s.time) != null) {
            const d = durationMin(s);
            if (d != null && d <= 0) {
              out.push({ level: 'warn', field: 'endTime', msg: `${pre}开播和下播时间一样，确认一下`, session: k });
            }
          }
        }
      }
      if (!String(s.title || '').trim()) {
        out.push({ level: 'error', field: 'title', msg: `${pre}没填内容`, session: k });
      } else if (charLen(s.title) > GUARD.titleMaxChars) {
        out.push({ level: 'warn', field: 'title', msg: `${pre}标题超过 12 字，手机上会被压到看不清`, session: k });
      }
    });

    // 同一天多场，时间要递增。反了多半是打错
    if (needTime && list.length > 1) {
      const times = list.map(s => s.time).filter(x => /^\d{2}:\d{2}$/.test(x || ''));
      for (let k = 1; k < times.length; k++) {
        if (times[k] < times[k - 1]) {
          out.push({ level: 'warn', field: 'time', msg: `第 ${k + 1} 场的时间比上一场早，确认一下顺序`, session: k });
          break;
        }
      }
    }
    return out;
  }

  /** 按整份文档的设定体检单行，省得调用方每次都手搓 opts */
  function rowIssues(week, day) {
    return dayIssues(day, {
      time: docUsesTime(week),
      weekly: docOf(week && week.doc).key === 'weekly'
    });
  }

  function validate(week, sizeId) {
    const issues = [];
    const isWeekly = docOf(week.doc).key === 'weekly';
    week.days.forEach((d, i) => {
      rowIssues(week, d).forEach(x => issues.push(Object.assign({ dow: i }, x)));
    });
    // 整份检查
    const live = week.days.filter(d => !d.off);
    if (isWeekly && live.length === 0) {
      issues.push({ level: 'warn', msg: '整周都是休息，确认一下是不是漏填' });
    }
    // 非周表文档不一定有空行（off 恒为 false），所以按"有没有写标题"算空条
    if (!isWeekly) {
      const blank = week.days.filter(d => !rowHasContent(d)).length;
      if (blank > 0) {
        issues.push({ level: 'warn', msg: `有 ${blank} 条还是空的，建议填满或者删掉` });
      }
    }
    if (isWeekly && !week.start) {
      issues.push({ level: 'error', msg: '缺少周次日期，一周后会被当成这周的' });
    }

    // 行数被用户改过（增删条），但文档类型的默认行数不等于实际：
    // 这不是错，但存草稿 / 切类型时会以实际行数为准，提醒一句免得意外
    const docDef = docOf(week.doc);
    if (!isWeekly && week.days.length > docDef.rows) {
      issues.push({
        level: 'info',
        msg: `加了 ${week.days.length - docDef.rows} 条，切到别的类型再切回来会原样保留（每种类型各存一份）`
      });
    }

    // 还在用示范数据：这不是错误，但不该被当成自己的周表发出去
    if (week.isDemo) {
      issues.push({ level: 'warn', msg: '当前是示范内容，把标题和排期换成你自己的' });
    }

    // 标题重复度
    const titles = [];
    live.forEach(d => rowEntries(d).forEach(s => {
      const t = String(s.title || '').trim();
      if (t) titles.push(t);
    }));
    if (titles.length > 1 && new Set(titles).size === 1) {
      issues.push({ level: 'warn', msg: `全部 ${titles.length} 条标题完全一样，可能忘了改` });
    }

    // 文本块：空块和超长块都要提醒
    const blocks = ensureBlocks(week).filter(b => b.kind === 'text');
    blocks.forEach(b => {
      const name = b.title || '文本块';
      if (!String(b.body || '').trim()) {
        issues.push({ level: 'warn', msg: `「${name}」还是空的` });
      } else if (String(b.body).length > 180) {
        issues.push({ level: 'warn', msg: `「${name}」写得比较长（${String(b.body).length} 字），导出时可能被截断` });
      }
    });
    // 文本块太多会让画布一直往下长，最后变成一张长条 —— 值得提一句
    if (blocks.length >= 5) {
      issues.push({ level: 'warn', msg: `${blocks.length} 个文本块，画布会拉得很长，考虑合并一些` });
    }

    /*
     * 内容塞不下 —— **只在"画布已经延展到上限"时才报**。
     *
     * 自动延展之后，绝大多数"放不下"都不再是问题：加一块内容，
     * 画布自己长一截就装下了。再拿旧的"差多少 px"去吓人，
     * 就是在指责用户做了一件系统已经自动处理好、而且处理得对的事。
     *
     * 真正需要说的是顶到 MAX_GROW（基准高度 1.75 倍）那一刻：
     *     不能再长了 —— 再长就不是这张画布该干的事，
     *     让他换「纵向 长图」，或者删掉一些附加内容。
     *
     * 判据仍然用实测，不用固定场次数字：不同尺寸、有没有立绘、
     * 头部占多高，都会改变可用高度，写死阈值必错。
     */
    if (sizeId) {
      try {
        const b = computeBox(sizeId, week);
        if (b.growCapped) {
          const scenes = week.days.reduce((s, d) => s + entryCount(d), 0);
          issues.push({
            level: 'warn',
            msg: `内容太多了，画布已经加高到上限（${b.H}px）还是不够。换「纵向 长图」，或者删掉一些附加栏目`
          });
          void scenes;
        }
        // 排期本身被压到下限以下，说明七天真的挤了 —— 这个仍要报
        const totalU = (b.rowUnits || []).reduce((s, v) => s + v, 0);
        const needH = b.rowH * totalU + b.rowGap * (week.days.length - 1);
        const daysBlk = (b.layoutBlocks || []).find(x => x.kind === 'days');
        const haveH = daysBlk ? daysBlk.h : b.tableH;
        if (!b.growCapped && needH > haveH + 1) {
          const scenes = week.days.reduce((s, d) => s + entryCount(d), 0);
          issues.push({
            level: 'warn',
            msg: `一共 ${scenes} 场，排期还是被压扁了（差 ${Math.round(needH - haveH)}px）。减几场，或者换「纵向 长图」`
          });
        }
      } catch (e) { /* 尺寸算不出来时不影响其他检查 */ }
    }

    /* ---- 活动：一周最多一个，且要落在真实有播的那天 ---- */
    if (week.event && week.event.key) {
      const ev = eventOf(week.event.key);
      if (!ev) {
        issues.push({ level: 'warn', msg: '活动类型已失效，重新选一个' });
      } else {
        const dow = Number(week.event.dayDow);
        const target = Number.isFinite(dow) ? week.days[dow] : null;
        if (!target) {
          issues.push({ level: 'warn', msg: `「${ev.label}」还没指定放在哪一天` });
        } else if (target.off) {
          // 只有周表才有"休息日"这个概念，别在公告里也冒出周一~周日
          const where = isWeekly && WEEKDAY_FULL[dow] ? `（${WEEKDAY_FULL[dow]}）` : `（第 ${dow + 1} 条）`;
          issues.push({
            level: 'error',
            msg: isWeekly
              ? `「${ev.label}」放在了休息日${where}，要么改成有播，要么换个日子`
              : `「${ev.label}」放在了一条空着的${where}，换个有内容的`
          });
        }
        // custom 类活动必须自己补文字，否则导出只有一个空角标
        if (ev.custom && !String(week.event.customText || '').trim()) {
          issues.push({ level: 'warn', msg: `「${ev.label}」需要填具体说明（比如「10 万粉纪念」）` });
        }
        // 复播 / 毕业是"状态"，不该和庆祝活动混在一周
        if (ev.key === 'graduate') {
          issues.push({ level: 'info', msg: '毕业回记得在附加内容里写清楚后续安排，别让人以为是休一周' });
        }
        if (ev.key === 'return') {
          issues.push({ level: 'info', msg: '复播回建议同时说明这段时间去哪了，一句话就够' });
        }
      }
    } else {
      // 没有活动但周表里出现了「生日 / 周年」字样 —— 多半是活动忘了登记
      const hintRe = /生日|周年|百天|满月|半周|新衣|毕业|复播/;
      let hit = '';
      week.days.forEach(d => {
        if (d.off) return;
        rowEntries(d).forEach(s => {
          if (!hit && hintRe.test(String(s.title || ''))) hit = String(s.title);
        });
      });
      if (hit) {
        issues.push({ level: 'info', msg: `「${hit}」看起来是活动，登记到「本周活动」里才能加上角标` });
      }
    }

    /* ---- 礼物：结构化的东西，缺字段就是缺 ---- */
    const gifts = Array.isArray(week.gifts) ? week.gifts : [];
    gifts.forEach((g, i) => {
      const tier = giftTierOf(g.tier);
      const label = g.item || `${tier.label}礼`;
      if (!String(g.item || '').trim() && tier.key !== 'ladder') {
        issues.push({ level: 'warn', msg: `第 ${i + 1} 项礼物没写是什么（${tier.label}）` });
      }
      if (!g.deadline) {
        issues.push({ level: 'warn', msg: `「${label}」没填截止日期，礼物区最容易被追问的就是这个` });
      }
      if (tier.key === 'ladder' && !(Number(g.threshold) > 0)) {
        issues.push({ level: 'warn', msg: `「${label}」是冲舰阶梯，要填门槛数量` });
      }
    });
    giftWindowIssues(week).forEach(x => issues.push(x));
    if (gifts.length > 0 && !String(week.giftNote || '').trim()) {
      issues.push({ level: 'info', msg: '礼物区建议加一句领取方式或发货时间，能省掉大量私信' });
    }

    // 画布装不下时如实说，别让用户导出后才发现
    try {
      const b = computeBox(normSizeId(sizeId), week);
      if (b.textCramped) {
        issues.push({ level: 'warn', msg: '附加内容偏多，当前尺寸下它们会很矮；换竖版或减少几块会好些' });
      }
    } catch (e) { /* 排版算不出来时不阻塞自检 */ }

    /* ---- 颜色：不要把字调成和底色一样 ---- */
    try {
      const th = THEMES.find(t => t.id === week.theme) || THEMES[0];
      const bad = lowContrastKeys(th, week);
      if (bad.length) {
        const names = bad.map(k => {
          const slot = COLOR_SLOTS.find(x => x.key === k);
          return slot ? slot.label : k;
        });
        issues.push({
          level: 'warn',
          msg: `「${names.join('」「')}」和背景颜色太接近，导出后可能看不清`
        });
      }
    } catch (e) { /* 配色算不出来时不阻塞自检 */ }

    const errors = issues.filter(i => i.level === 'error').length;
    return { issues, errors, ok: errors === 0 };
  }

  /* ---------------------------------------------------------------- 外来数据体检 */

  /*
   * 给"从外面拿进来的一份 week"做体检。
   *
   * 和 validate() 的分工必须说清楚，否则一定有人把两套规则混成一锅：
   *
   *   validate()      —— 假设数据是**本程序自己造的**，结构一定合法，
   *                      只判"作为一张海报够不够好"（缺时间、标题重复、
   *                      礼物没截止日）。它不怀疑 days 是不是数组。
   *
   *   inspectImport() —— 数据**不是本程序造的**：手写 JSON、AI 生成、
   *                      从别处改过再粘回来。结构可能一开始就不对，
   *                      字段名可能拼错，枚举值可能不认。
   *
   * 后者要抓的是**静默失效**：字段名打错一个字母、枚举值拼错，
   * 程序不崩、不报错，只是那块内容不显示。用户看到的是"我明明写了
   * 生日回，图上没有" —— 这是本项目最贵的一类 bug，因为它不留痕迹。
   *
   * 为什么放在 core.js 而不是留在 tools/wss.js：
   * 这份知识（哪些字段存在、哪些枚举合法）属于数据模型本身。
   * CLI 和界面导入各写一份，就是同一个量算了两遍 —— 这种事本项目
   * 已经栽过五次，每次都表现为"一边说没问题、一边说有问题"。
   *
   * 返回按严重度分三档：
   *   fatal  —— 读都读不了，后面两层没意义
   *   silent —— 读得了，但这部分内容不会出现在图上 / 不会生效
   *   notes  —— 能正常显示，只是可能不是本意
   */
  function inspectImport(raw) {
    const fatal = [];
    const silent = [];
    const notes = [];

    /* ---- ① 结构：连对象都不是 ---- */
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      fatal.push({
        where: '(根)',
        msg: '顶层必须是一个对象 { ... }，不是数组也不是单个值',
        fix: '用「导出 JSON」拿一份对的当底稿'
      });
      return { fatal, silent, notes, ok: false };
    }

    // doc
    const docKeys = DOC_TYPES.map(d => d.key);
    if (!raw.doc) {
      fatal.push({ where: 'doc', msg: '缺 doc 字段，程序不知道该画成哪种文档', fix: '填 ' + docKeys.join(' / ') + ' 之一' });
    } else if (docKeys.indexOf(raw.doc) < 0) {
      fatal.push({ where: 'doc', msg: `doc 是「${raw.doc}」，不认识`, fix: '可用：' + docKeys.join(' / ') });
    }

    // days
    if (!Array.isArray(raw.days)) {
      fatal.push({ where: 'days', msg: raw.days == null ? '缺 days 字段（排期都在这）' : 'days 不是数组', fix: 'days 是一个数组，每个元素是一行' });
    } else if (!raw.days.length) {
      fatal.push({ where: 'days', msg: 'days 是空数组，至少要有一行', fix: '照 doc 的默认行数补几行' });
    }

    if (fatal.length) return { fatal, silent, notes, ok: false };

    /* ---- ② 语义：读得了，但某些值不生效 ---- */

    const docDef = docOf(raw.doc);
    const isWeekly = docDef.key === 'weekly';

    /*
     * 行数。
     *
     * 周表固定 7 天 —— 少的补上、多的留着都不会崩，但补出来的那些是
     * 空行，多出来的那些会挤进画面。两种都不是用户写的时候想要的，
     * 所以算 silent 而不是 notes：它的表现是"我写了 5 天，图上多了 2 天"。
     */
    if (isWeekly && raw.days.length !== 7) {
      silent.push({
        where: 'days',
        msg: `周表是 7 天，这份写了 ${raw.days.length} 条`,
        fix: raw.days.length < 7 ? '会补出空行，建议补齐 7 条' : '多出的行会一起画进图里，建议删到 7 条'
      });
    }

    // 起止日期
    if (raw.start != null && raw.start !== '') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw.start))) {
        silent.push({ where: 'start', msg: `日期「${raw.start}」不是 YYYY-MM-DD`, fix: '例如 2026-12-07' });
      } else {
        const d = new Date(String(raw.start) + 'T00:00:00');
        if (isNaN(d.getTime()) || isoDate(d) !== String(raw.start)) {
          silent.push({ where: 'start', msg: `日期「${raw.start}」不存在`, fix: '检查月份和日子' });
        }
      }
    }

    // 逐行逐场
    raw.days.forEach((d, i) => {
      const at = `days[${i}]`;
      if (!d || typeof d !== 'object') {
        silent.push({ where: at, msg: '这一行不是对象', fix: '每行要写成 { "sessions": [ ... ] }' });
        return;
      }

      // 已知的其它顶层键写在这一层会被忽略：老结构留下的 time/title/more
      const legacy = ['time', 'title', 'note', 'type', 'typeText', 'more'].filter(k => k in d);
      if (legacy.length) {
        silent.push({
          where: at + '.' + legacy[0],
          msg: `这一层不再放内容（${legacy.join(' / ')} 会被忽略），内容都在 sessions 里`,
          fix: '把这一场挪进 sessions: [{ time, type, title, ... }]'
        });
      }

      if (!Array.isArray(d.sessions)) {
        silent.push({ where: at + '.sessions', msg: '这行没有 sessions 数组', fix: '至少写 [{}] 占位' });
        return;
      }
      if (!d.sessions.length) {
        notes.push({ where: at + '.sessions', msg: '这行一场都没有，会显示成空行', fix: '至少写 [{}]' });
      } else if (d.sessions.length > MAX_SESSIONS) {
        silent.push({
          where: at + '.sessions',
          msg: `排了 ${d.sessions.length} 场，一天最多画 ${MAX_SESSIONS} 场`,
          fix: `第 ${MAX_SESSIONS + 1} 场起不会显示`
        });
      }

      d.sessions.forEach((s, j) => {
        const wat = `${at}.sessions[${j}]`;
        if (!s || typeof s !== 'object') {
          silent.push({ where: wat, msg: '这一场不是对象', fix: '每场写成 { "time": "20:00", "type": "game" }' });
          return;
        }

        // 栏目：拼错就退回默认，图上变成"杂谈" —— 最典型的静默失效
        if (s.type != null && s.type !== '' && !TYPES.some(t => t.key === s.type)) {
          silent.push({
            where: wat + '.type',
            msg: `栏目「${s.type}」不认识，图上会画成默认的「${TYPES[0].label}」`,
            fix: '用 ' + TYPES.map(t => t.key).join(' / ') + ' 之一；想自定义就填 typeText'
          });
        }

        /*
         * 时间格式不在这里判。
         *
         * dayIssues() 已经有一条 HH:MM 的检查（且用更严的
         * 24 小时制正则），这里再判一遍就是两套规则 —— 会出现
         * "导入时没吭声、导出时拦下来" 的分裂。宁可不报，也不重复报。
         */

        // 这一类型不画时间列，写了也不显示
        if (!docUsesTime(raw) && (s.time || s.endTime)) {
          notes.push({
            where: wat + '.time',
            msg: `「${docDef.label}」不画时间列，这里填的时间不会显示`,
            fix: '留着也行（切回周表会用上），只是图上没有'
          });
        }
      });
    });

    // 活动
    if (raw.event) {
      if (typeof raw.event !== 'object') {
        silent.push({ where: 'event', msg: 'event 不是对象', fix: '写成 { "key": "birthday", "dayDow": 5 } 或者干脆删掉' });
      } else if (raw.event.key != null && raw.event.key !== '') {
        const ev = eventOf(raw.event.key);
        if (!ev) {
          silent.push({
            where: 'event.key',
            msg: `活动「${raw.event.key}」不认识，图上不会有任何角标`,
            fix: '用 ' + EVENTS.map(e => e.key).join(' / ') + ' 之一'
          });
        } else {
          if (ev.custom && !String(raw.event.customText || '').trim()) {
            silent.push({
              where: 'event.customText',
              msg: `「${ev.label}」不出固定文字，customText 空着就只剩一个图标`,
              fix: '填一句，例如「10 万粉纪念」'
            });
          }
          if (raw.event.dayDow != null && raw.event.dayDow !== '') {
            const dow = Number(raw.event.dayDow);
            if (!Number.isInteger(dow) || dow < 0 || dow >= raw.days.length) {
              silent.push({
                where: 'event.dayDow',
                msg: `dayDow 是 ${raw.event.dayDow}，但这份只有 ${raw.days.length} 行（0 起算）`,
                fix: isWeekly ? '周表是 0~6，0 是周一' : '0 起算的行号'
              });
            }
          }
        }
      }
    }

    // 礼物
    if (raw.gifts != null && !Array.isArray(raw.gifts)) {
      silent.push({ where: 'gifts', msg: 'gifts 不是数组', fix: '写成 [ { "tier": "captain", "item": "..." } ]' });
    } else if (Array.isArray(raw.gifts)) {
      raw.gifts.forEach((g, i) => {
        if (!g || typeof g !== 'object') {
          silent.push({ where: `gifts[${i}]`, msg: '这一条礼物不是对象', fix: '写成 { "tier": "...", "item": "..." }' });
          return;
        }
        if (g.tier && !GIFT_TIERS.some(t => t.key === g.tier)) {
          silent.push({
            where: `gifts[${i}].tier`,
            msg: `礼物层级「${g.tier}」不认识，会画成默认的「${GIFT_TIERS[0].label}」`,
            fix: '用 ' + GIFT_TIERS.map(t => t.key).join(' / ')
          });
        }
      });

      /*
       * 填了礼物却没有礼物块 —— 这个坑在本项目真实发生过：
       * 图上没有礼物区，文案却把礼物一条条打印出来，用户看到的是
       * "我没加过的东西"。所以这不是 note，是 silent。
       */
      const hasData = raw.gifts.some(g => g && (String(g.item || '').trim()
        || String(g.note || '').trim() || Number(g.threshold) > 0));
      const hasBlock = Array.isArray(raw.blocks) && raw.blocks.some(b => b && b.kind === 'gift');
      if (hasData && !hasBlock) {
        silent.push({
          where: 'blocks',
          msg: '填了礼物，但版面里没有礼物块 —— 图上不会出现礼物区',
          fix: '在 blocks 里加 { "id": "gift", "kind": "gift" }'
        });
      }
    }

    // 区块
    if (raw.blocks != null && !Array.isArray(raw.blocks)) {
      silent.push({ where: 'blocks', msg: 'blocks 不是数组', fix: '写成 [ { "id": "days", "kind": "days" } ]' });
    } else if (Array.isArray(raw.blocks)) {
      const daysBlocks = raw.blocks.filter(b => b && b.kind === 'days');
      if (!daysBlocks.length) {
        silent.push({ where: 'blocks', msg: '没有 kind="days" 的排期块', fix: '排期是主体，必须有且只有一个；会自动补到最前面' });
      } else if (daysBlocks.length > 1) {
        silent.push({ where: 'blocks', msg: `有 ${daysBlocks.length} 个排期块，只会画一个`, fix: '删到只剩一个' });
      }

      raw.blocks.forEach((b, i) => {
        if (!b || typeof b !== 'object') {
          silent.push({ where: `blocks[${i}]`, msg: '这个块不是对象', fix: '写成 { "id": "...", "kind": "text" }' });
          return;
        }
        if (!b.kind) {
          silent.push({ where: `blocks[${i}].kind`, msg: '这个块没写 kind，不会显示', fix: '用 ' + Object.keys(BLOCK_KINDS).join(' / ') });
        } else if (!BLOCK_KINDS[b.kind]) {
          silent.push({
            where: `blocks[${i}].kind`,
            msg: `区块类型「${b.kind}」不认识，整块都不显示`,
            fix: '用 ' + Object.keys(BLOCK_KINDS).join(' / ')
          });
        }
        if (b.kind === 'text') {
          if (b.tone && ['plain', 'quote', 'list'].indexOf(b.tone) < 0) {
            silent.push({ where: `blocks[${i}].tone`, msg: `tone「${b.tone}」不认识，按 plain 画`, fix: 'plain / quote / list' });
          }
          if (!String(b.body || '').trim()) {
            notes.push({ where: `blocks[${i}].body`, msg: '这个文本块是空的，会占高度但没内容', fix: '写完或者删掉这块' });
          }
        }
      });

      const ids = raw.blocks.map(b => b && b.id).filter(Boolean);
      const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
      if (dup.length) {
        // id 重复会让"上移/下移/删除"点到错的那一块，这是操作层面的错乱
        silent.push({
          where: 'blocks[].id',
          msg: `区块 id 重复：${Array.from(new Set(dup)).join(', ')}`,
          fix: '每个 id 要唯一，否则移动和删除会作用到错的那一块'
        });
      }
    }

    // 主题 / 版式
    if (raw.theme != null && raw.theme !== '' && !THEMES.some(t => t.id === raw.theme)) {
      silent.push({
        where: 'theme',
        msg: `主题「${raw.theme}」不认识，会退回「${THEMES[0].name}」`,
        fix: '用 ' + THEMES.map(t => t.id).join(' / ')
      });
    }
    if (raw.layout != null && raw.layout !== '' && !LAYOUTS.some(l => l.id === raw.layout)) {
      silent.push({
        where: 'layout',
        msg: `版式「${raw.layout}」不认识，会退回默认`,
        fix: '用 ' + LAYOUTS.map(l => l.id).join(' / ')
      });
    }

    // 颜色
    if (raw.colors != null && (typeof raw.colors !== 'object' || Array.isArray(raw.colors))) {
      silent.push({ where: 'colors', msg: 'colors 不是对象', fix: '写成 { "accent": "#ff6b6b" }' });
    } else if (raw.colors) {
      const validKeys = COLOR_SLOTS.map(x => x.key);
      Object.keys(raw.colors).forEach(k => {
        if (validKeys.indexOf(k) < 0) {
          silent.push({
            where: 'colors.' + k,
            msg: `色位「${k}」不存在，这一项被整个忽略（表现是「改了没反应」）`,
            fix: '可用：' + validKeys.join(' / ')
          });
        } else if (!normHex(raw.colors[k])) {
          silent.push({ where: 'colors.' + k, msg: `颜色「${raw.colors[k]}」不是 #rrggbb`, fix: '例如 #ffcc00' });
        }
      });
    }

    // 尺寸存在 week 里，是给"导出时用哪个尺寸"留的口子
    if (raw.sizeId != null && raw.sizeId !== '' && normSizeId(raw.sizeId) !== raw.sizeId) {
      notes.push({
        where: 'sizeId',
        msg: `尺寸「${raw.sizeId}」已改名为「${normSizeId(raw.sizeId)}」`,
        fix: '会自动按新名字处理，不用改'
      });
    }

    // 不认识的顶层键：不报错，但值得提一句 —— 多半是字段名拼错了
    const KNOWN = ['version', 'doc', 'start', 'end', 'title', 'subtitle', 'handle', 'timezoneNote',
      'theme', 'layout', 'accentTarget', 'colors', 'darkBase', 'showPortrait', 'portraitDataUrl',
      'portraitScale', 'portraitSide', 'portraitLayer', 'portraitOpacity', 'showStamp',
      'showBg', 'bgImage', 'bgOpacity', 'bgClarity', 'bgDim', 'bgFilter', 'rowOpacity',
      'event', 'gifts', 'giftNote', 'blocks', 'stash', 'days', 'isDemo', 'lastExport', 'sizeId'];
    const unknown = Object.keys(raw).filter(k => KNOWN.indexOf(k) < 0);
    if (unknown.length) {
      notes.push({
        where: unknown.join(', '),
        msg: '这些字段程序不认识，会被原样保留但不起作用',
        fix: '若是想设置某个东西，核对一下字段名（schema 里有全部字段）'
      });
    }

    /*
     * 立绘比例：越界要在**导入时**就提醒，而不是悄悄夹到边界。
     *
     * migrateWeek 会把它夹进 0.7~1.4，但那是兜底、不吭声。手写 JSON
     * 填了 3.0 的人，导入后图上正文被挤成一条线，程序什么都不说 ——
     * 这正是本文件最在意的那类静默失效。
     */
    if (raw.portraitScale != null && raw.portraitScale !== '') {
      const ps = Number(raw.portraitScale);
      if (!Number.isFinite(ps)) {
        silent.push({
          where: 'portraitScale', msg: `「${raw.portraitScale}」不是数字，会退回 1`,
          fix: '填 0.7 ~ 1.4 之间的数'
        });
      } else if (ps < 0.7 || ps > 1.4) {
        silent.push({
          where: 'portraitScale', msg: `${ps} 超出范围，会被夹到 ${ps < 0.7 ? 0.7 : 1.4}`,
          fix: '填 0.7 ~ 1.4 之间。1 是默认，越大立绘越占地方'
        });
      }
    }

    // 立绘叠放方式：写错了要说，不能悄悄退回 aside
    if (raw.portraitLayer != null && raw.portraitLayer !== ''
        && ['behind', 'front', 'aside'].indexOf(raw.portraitLayer) < 0) {
      silent.push({
        where: 'portraitLayer',
        msg: `「${raw.portraitLayer}」不是可用的叠放方式，会按「占一块地方」处理`,
        fix: '填 behind（垫在正文下）/ front（压在正文上）/ aside（占位，正文让开）'
      });
    }
    if (raw.portraitOpacity != null && raw.portraitOpacity !== '') {
      const po = Number(raw.portraitOpacity);
      if (!Number.isFinite(po)) {
        silent.push({
          where: 'portraitOpacity', msg: `「${raw.portraitOpacity}」不是数字，会退回 0.85`,
          fix: '填 0.15 ~ 1 之间的数'
        });
      } else if (po < 0.15 || po > 1) {
        silent.push({
          where: 'portraitOpacity', msg: `${po} 超出范围，会被夹到 ${po < 0.15 ? 0.15 : 1}`,
          fix: '填 0.15 ~ 1。只在 behind / front 下有用'
        });
      }
    }

    // 背影图的旋钮同样是"越界要在导入时就说"，不是悄悄夹边界
    [
      ['bgOpacity', 0, 1, '0 ~ 1。0.35 左右图还有氛围、字还清楚'],
      ['bgClarity', 0, 100, '0 ~ 100。100 是原图，越低越糊；60 是默认'],
      ['bgDim', 0, 1, '0 ~ 1。只压图不压字，图太花时用它把字捞出来'],
      ['rowOpacity', 0, 1, '0 ~ 1。1 是不透明（默认）；调低让背景图透出来']
    ].forEach(([key, lo, hi, fix]) => {
      if (raw[key] == null || raw[key] === '') return;
      const v = Number(raw[key]);
      if (!Number.isFinite(v)) {
        silent.push({ where: key, msg: `「${raw[key]}」不是数字，会退回默认值`, fix });
      } else if (v < lo || v > hi) {
        silent.push({
          where: key, msg: `${v} 超出范围，会被夹到 ${v < lo ? lo : hi}`, fix
        });
      }
    });
    if (raw.bgFilter != null && raw.bgFilter !== '' &&
        !BG_FILTERS.some(f => f.id === raw.bgFilter)) {
      silent.push({
        where: 'bgFilter',
        msg: `没有叫「${raw.bgFilter}」的滤镜，会被当成「原色」`,
        fix: '可用：' + BG_FILTERS.map(f => f.id).join(' / ')
      });
    }

    return { fatal, silent, notes, ok: !fatal.length && !silent.length };
  }

  /**
   * 把外来数据变成可用的 week。
   *
   * 顺序是死的，这里踩过一次：
   *
   *   先体检 → 有 fatal 就拒绝 → 补兜底 → 再 migrate
   *
   * 反过来（先 migrate 再体检）会让坏数据被"修补"成看似合法的东西，
   * 然后体检什么都发现不了 —— 这就是把错误藏起来了。
   *
   * 但注意兜底 doc 必须在体检**之前**补上，否则"缺 doc"会被判 fatal，
   * fallbackDoc 永远轮不到生效。这两件事的先后是：
   *   补兜底 → 体检 → migrate
   */
  function adoptImport(raw, fallbackDoc) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, report: inspectImport(raw), week: null };
    }

    const src = JSON.parse(JSON.stringify(raw));
    // doc 缺失时允许用当前文档兜底（导入一份"只是排期"的片段时很常见）
    if (!src.doc && fallbackDoc) src.doc = fallbackDoc;

    const report = inspectImport(src);
    if (report.fatal.length) return { ok: false, report, week: null };

    const week = migrateWeek(src);
    ensureBlocks(week);
    return { ok: true, report, week };
  }

  /* ---------------------------------------------------------------- 布局计算 */

  /**
   * 计算单尺寸的排版盒子。返回的是「该尺寸的真实像素」坐标。
   * 每个尺寸都重新排一次版（不是缩放），所以 16:9 与 4:5 的行高、字号、
   * 立绘位置都各自成立。
   *
   * 纵向分配：把可用高度按区块权重切块。权重单位是"一行的高度"，
   * days 块固定 7 个单位，文本块 1.1~2.7 个单位。这样加一块文本，
   * 七天每行自然变矮，但七天之间始终等高——不需要用户懂百分比。
   */
  /**
   * 头部的行高 —— **全项目唯一的算法**。
   *
   * 为什么必须抽出来：painter 要按这个高度摆字，computeBox 要按这个高度
   * 留出 headerH。两处各写一份公式，结果必然是"排版层觉得头够高、
   * 绘制层画出去一点点"，就是用户看到的「副标题被压进第一天排期」。
   *
   * 这是本项目第三次栽在同一类坑上（前两次：假报错的两套校验、
   * 头部四件套各自硬编码 y）。共性是**同一个量被算了两遍**。
   * 所以凡是"某个东西要占多高/多宽"的量，只允许有一个函数说了算。
   *
   * 返回的是纯数值，不需要 canvas；painter 拿它定行高，再用
   * measureText 在行内做横向 fit。纵向归这里，横向归 painter。
   */
  function headerRows(W, H0, isPortrait, flags) {
    const f = flags || {};
    const k = (W / 1920) * (isPortrait ? 1.32 : 1);
    const fsTitle = Math.round(104 * k);
    const fsBody = Math.round(56 * k);
    const fsSub = Math.round(fsBody * 0.74);
    const fsNote = Math.round(fsBody * 0.68);
    const badgeFs = Math.round(Math.max(34, 46 * k) * (isPortrait ? 1.22 : 1));

    // 第一行：标题（基线 0.82em，上探 0.80em）与角标胶囊取高者
    const row1H = Math.max(
      Math.round(fsTitle * 1.10),
      f.hasBadge === false ? 0 : Math.round(badgeFs * 1.84)
    );
    /*
     * 第二行：副行与角注同一行，取字号大者，**再加一点行前留白**。
     *
     * 只给 1.32 倍行高的话，1:1 和 9:16 上两行墨迹只剩 6px 间隔
     * （探针量到的），虽然不算重叠，但看着像贴在一起。
     * 加 0.18 倍的呼吸，量出来变成 12~14px，刚好。
     */
    const row2H = (f.hasSub === false && f.hasNote === false)
      ? 0
      : Math.round(Math.max(fsSub, fsNote) * 1.32 + fsSub * 0.20);

    const padY = Math.round(H0 * 0.046);
    // 尾部 0.30 padY 是标题降部与第一块内容之间的呼吸
    const needH = row1H + row2H + Math.round(padY * 0.30);

    return {
      k, fsTitle, fsBody, fsSub, fsNote, badgeFs,
      row1H, row2H, needH, padY
    };
  }

  /**
   * 头部基础高度。
   *
   * 按**基准高度**算，不随画布延展而变 —— 页眉是页眉，加内容不该让它变胖。
   * 预算与内容需要取大：4:5 和 1:1 的比例预算连两行都装不下，
   * 所以必须用内容兜底，不能只给个百分比。
   */
  function headerBox(W, H0, isPortrait, flags) {
    const m = headerRows(W, H0, isPortrait, flags);
    const contentH0 = H0 - m.padY * 2;
    const budget = Math.round(isPortrait
      ? Math.min(contentH0 * 0.12, H0 * 0.085)
      : Math.min(contentH0 * 0.20, W * 0.17));
    return Math.max(budget, m.needH);
  }

  /** 粗估文字像素宽：CJK 按 1em，西文按 0.56em */
  function estTextW(text, fs) {
    let w = 0;
    for (const ch of String(text || '')) {
      w += ch.charCodeAt(0) > 0x2e80 ? fs : fs * 0.56;
    }
    return w;
  }

  /**
   * 一个附加块「舒服地画出来」要占多高。
   *
   * 这个数只用来决定画布该往下长多少。它**不是**区块最终分到的高度
   * （那由权重分配决定），而是"这块内容想画完整，得给我多少"。
   *
   * 量的口径必须和 painter 的绘制口径一致，否则会两头不对：
   * 估小了内容挤回去（这次要修的毛病），估大了画布一加就顶到上限。
   *
   * 我第一版按 `3 行 × 1.72em + 内边距` 估礼物块，算出来 300+，
   * 一块礼物就把 16:9 顶到 MAX_GROW —— 探针立刻报「文本+礼物不继续变高」。
   * 所以改成按**真实行数**：礼物几项就几行，文本按宽度折几行就几行。
   */
  function naturalBlockH(b, contentW, k, week) {
    const fs = Math.round(56 * k);
    const lineH = fs * 1.62;     // 正文行距，与 painter 的 1.62 一致
    const pad = fs * 0.85;       // 上下内边距
    const hasTitle = b.showTitle !== false && String(b.title || '').trim() !== '';
    const titleH = hasTitle ? Math.round(fs * 1.55) : 0;

    if (b.kind === 'gift') {
      /*
       * 礼物区的行数**必须从 week.gifts 数**，不能数 b.items。
       *
       * b.items 从来没人写过 —— 礼物条目一直存在 week.gifts 里。
       * 我照着一个不存在的字段数行，永远数出 0，于是礼物区的
       * "自然高度" 永远等于「标题 + 1 行」。两个礼包明明要占三行，
       * 它报一行，延展量就少算一半，礼物区最后还是挤。
       *
       * 而且礼物区有紧凑档：标题与第一个礼包同排，所以标题**不再
       * 额外占一行**。按"标题 + n 行"算会重复计一次标题的高度。
       */
      const n = (week && Array.isArray(week.gifts))
        ? week.gifts.length
        : (Array.isArray(b.items) ? b.items.length : 0);
      const rows = Math.max(1, Math.min(n, 4));
      return Math.round(pad + rows * lineH);
    }

    const body = String(b.body || '');
    // 一行约 contentW / 1.02em 个汉字
    const perLine = Math.max(6, Math.floor(contentW / (fs * 1.02)));
    let lines = 0;
    body.split('\n').forEach(seg => {
      lines += Math.max(1, Math.ceil(Array.from(seg).length / perLine));
    });
    lines = Math.max(1, Math.min(lines, 6));   // 超过 6 行交给 painter 截断
    return Math.round(titleH + lines * lineH + pad);
  }

  /**
   * 画布几何：留白、内容区、表格区、间距 —— 全部只在这里算一次。
   *
   * --- 为什么又抽一个函数 ---
   *
   * 这些量原来散在 computeBox 里，而 planGrow 要判断"基准高度下够不够"
   * 时又照着抄了一遍。抄漏一处就出鬼：我漏了 footerGap，card 版式
   * 在 16:9 上刚好差 12px，于是"什么都没加，画布先长了一截"，
   * 验证脚本报 1920×1092。补上之后又反过来 —— 判断时该不该扣它，
   * 两处各写一遍就得各答一遍，答案还不一样。
   *
   * 现在 computeBox 与 planGrow 都从这里取值，`H` 是参数：
   * 传 H0 就是基准状态（planGrow 要问的），传实际高度就是排版状态。
   *
   * **padY 按基准高度 H0 算，不按 H**。画布变长时页边距不该跟着膨胀，
   * 否则每加一块内容，页首页尾就多空出一截，越加越空。
   */
  function layoutGeom(W, H0, H, isPortrait, headerH, week) {
    const padX = Math.round(W * (isPortrait ? 0.058 : 0.055));
    const padY = Math.round(H0 * 0.046);
    const contentW = W - padX * 2;
    const contentH = H - padY * 2;

    /*
     * 页尾留白。用户说「页首和页尾要留出一点缝隙，不然不美观」。
     * 页首的缝隙是 padY，页尾原来一点都没有 —— 最后一块内容直接贴着
     * 裁切线，看着像被切掉了。取 padY 的六成：太少看不出是留白，
     * 太多等于白扔。
     */
    const footerGap = Math.round(padY * 0.62);

    /*
     * 间距按**基准高度**算，不按实际高度。
     * 否则每加一块内容画布变长，间距跟着变长，区块之间越加越散，
     * 最后整张图像被平均摊开的面团。间距是排版节奏，不该随内容量通胀。
     */
    const gapUnit = isPortrait
      ? H0 * (week.layout === 'card' ? 0.016 : 0.006)
      : H0 * (week.layout === 'card' ? 0.024 : 0.011);
    const blocks = ensureBlocks(week);
    const blockGap = Math.round(gapUnit * (blocks.length > 1 ? 1.8 : 1));
    const rowGap = Math.round(gapUnit);

    const wantsPortrait = !!week.showPortrait && week.layout !== 'card';
    /*
     * 叠放方式在这里决定 tableW 扣不扣。
     *
     * 这是「立绘挤压正文」的唯一修复点 —— 三个档里只有 aside 走占位逻辑：
     *
     *   aside  扣掉 portraitW + gap，正文让位（旧行为，会出现 7 个汉字）
     *   behind / front
     *          不扣，tableW 保持 contentW。立绘变成覆盖层，
     *          正文该多宽就多宽，一个字都不会因为这功能少掉。
     *
     * 为什么放在这一层而不是绘制层：tableW 是排版的总闸门 ——
     * 列宽、行高、标题宽度、是否溢出全由它推。等到了绘制层再"补回来"，
     * 等于正文按窄的排完再拉宽，字位置全错。
     */
    const pLayer = (week.portraitLayer === 'behind' || week.portraitLayer === 'front')
      ? week.portraitLayer : 'aside';
    let portraitW = 0, portraitH = 0;
    let tableW = contentW;
    let tableH = contentH - headerH;

    /*
     * 立绘比例与方位。
     *
     * 上下限是画出来的：低于 0.7 立绘小到没有存在感（还不如关掉），
     * 高于 1.4 立绘会盖掉大半个画面，正文一个字都看不见。
     * 数字卡在这里，界面里也只给这几个档，免得用户拖到必坏的位置。
     */
    const pScale = Math.max(0.7, Math.min(1.4,
      Number.isFinite(week.portraitScale) ? week.portraitScale : 1));
    const pSide = week.portraitSide === 'left' ? 'left' : 'right';

    /*
     * 覆盖层的框：仍然按 34% × 比例算容器宽，但**不扣 tableW**。
     *
     * 为什么还要算这个宽：叠放时立绘同样需要一个"站在多宽的范围里"，
     * 否则按原图尺寸铺满会随源图大小乱跳 —— 一张 300px 宽的图
     * 缩放到 700px 高会变得很窄，和一张 1200px 宽的图并排放，
     * 用户只改图不改旋钮，观感却完全不同。容器宽是稳定的那把尺子。
     *
     * 区别只在于：aside 用它的结果去扣 tableW，覆盖层只是画的时候参考。
     */
    if (wantsPortrait && !isPortrait) {
      // 横版：立绘靠一侧，占内容宽 34% × 比例
      portraitW = Math.round(contentW * 0.34 * pScale);
      if (pLayer === 'aside') {
        const gap = Math.round(contentW * 0.028);
        tableW = contentW - portraitW - gap;
      }
    } else if (wantsPortrait && isPortrait) {
      // 竖版：立绘在头部下方横置
      portraitH = Math.round(contentH * 0.24 * pScale);
      if (pLayer === 'aside') {
        tableH = contentH - headerH - portraitH - Math.round(padY * 0.6);
      }
    }

    /*
     * 基准表格区（**不扣 footerGap**）。
     *
     * 判断"放不放得下"用这个，不用扣完装饰留白的那个。
     * 理由是 footerGap 是排版装饰、不是内容：如果连装饰都要让出来才算
     * 放不下，那"什么都没加"的画布也会因为差这几十像素而先长一截。
     * 基准比例的含义是"这份内容刚好装得下"，装饰缝该从里面出。
     */
    const baseTableH = Math.max(0, (H0 - padY * 2) - headerH -
      /*
       * 必须复用上面算好的 portraitH，不能在这儿再写一遍 0.24 ——
       * 原来两边各写一份，只是恰好都等于 0.24 所以没露馅。
       * 这次给立绘加了比例，若这里还写死 0.24，"够不够放"的判断
       * 就和真实排版对不上：放大立绘后基准区算得偏大，
       * 于是本来该延展的画布不延展，最后一行被压扁。
       */
      (wantsPortrait && isPortrait ? portraitH + Math.round(padY * 0.6) : 0));

    // 排版用：扣掉页尾缝
    tableH = Math.max(0, tableH - footerGap);

    const kFont = (W / 1920) * (isPortrait ? 1.32 : 1);
    // 行高下限：正文 1.55 倍。再低七个行就分不清彼此了。
    const minRowH = Math.round(56 * kFont * 1.55);
    const gapTotal = blockGap * Math.max(0, blocks.length - 1);

    return {
      padX, padY, contentW, contentH, footerGap,
      gapUnit, blockGap, rowGap, gapTotal,
      isPortrait, wantsPortrait, portraitW, portraitH,
      /*
       * 立绘的两个旋钮也要摊出来。
       *
       * 绘制层只看 portraitW/H 就够摆位置，但断言拿不到"用户设成了多少"——
       * 只能靠反推 px 猜设置值，一条断言就变成三道算术。
       * 直接给出去，判据就是一次数值比较。
       */
      portraitScale: pScale, portraitSide: pSide,
      /*
       * 叠放方式也要摊出来。
       *
       * 绘制层靠它决定"画在正文之前还是之后"，断言靠它区分
       * "立绘有没有占位" —— 判据是 tableW 等不等于 contentW，
       * 而不是拿像素去猜。两处读同一个字段，不会各算一份。
       */
      portraitLayer: pLayer,
      tableW, tableH, baseTableH,
      kFont, minRowH,
      usable: Math.max(0, tableH - gapTotal),
      baseUsable: Math.max(0, baseTableH - gapTotal)
    };
  }


  /**
   * 自动延展：附加内容多一块，画布就长一截。
   *
   * --- 这个函数存在的理由 ---
   *
   * 之前画布高度是写死的（SIZES 里的 h），附加块只能在**固定高度里抢**：
   * 加一块文本，七天就被挤矮一点；加两块，礼物区只剩 28px，字叠在一起；
   * 一天排三场，十七个单位塞进七行的位置，直接画到画布外面。
   * 用户的原话是「附加内容添加了之后没法自动延展，应该自动向下延展」——
   * 打架是症状，写死高度才是病。
   *
   * 所以顺序改成：**先算画布要多高，再往里面排**。
   *
   * --- 这个函数被重写了四次，每次错在同一个动作上 ---
   *
   * 第一次：`grow += 每个附加块的自然高度`。账算两遍 —— 基准画布本来就
   * 会分给附加块一份，再加一整份就是重复。16:9 长 337px，底部空出 433px。
   *
   * 第二次：按「权重占比 × 基准可用高」估。16:9 两块附加权重 2.4+3.0
   * 除以总权重 12.4，算出每块能拿 161px，只补 42px。可排期地板是
   * **优先吃满**的，附加块实际只有 133px。
   *
   * 第三次：改成「基准可用区 − 排期地板 − 间距，剩下全给附加块」。
   * 16:9 修好了（估 67px，实测 81px，够接近），但**竖向版全废**：
   * 9:16 算出每块能分 546px，而附加块只要 237px，缺口为 0 ——
   * 于是 9:16 / 4:5 压根不延展，用户抱怨的正是这个。
   *
   * 三次都错在同一个动作上：**我在 planGrow 里又手写了一遍分配逻辑。**
   * 只要同一个量算两遍，两者迟早分叉；分叉后的表现又特别隐蔽 ——
   * 数字都"看着合理"，只是竖向版悄悄不生效，跑断言也不报错。
   *
   * 第四次（现在）：不再估。直接调 allocateHeights 拿基准高度试算一遍，
   * 量出每块**实际**分到多少，缺口就是它。分配规则只有一份实现，
   * 想改规则改那一处，排版和延展同时跟上。
   *
   * 上限 MAX_GROW（1.75 倍）不是怕画布大，是怕用户失去参照：
   * 十块文本能把画布拉到三倍高，导出一张又窄又长的怪图。
   * 顶到上限时会报 capped，由 validate 提示换纵向长图。
   */
  function planGrow(size, week, opt) {
    const W = size.w, H0 = size.h;
    const o = opt || {};
    const isPortrait = (H0 / W) > 0.85;

    const base = headerBox(W, H0, isPortrait);
    const wantHeader = Number(o.headerH);
    const headerH = (Number.isFinite(wantHeader) && wantHeader > 0)
      ? Math.max(Math.round(wantHeader), base)
      : base;

    if (o.noGrow) return { H: H0, H0, headerH, grown: 0, capped: false };

    const blocks = ensureBlocks(week);
    const rows = docRows(week);
    const G = layoutGeom(W, H0, H0, isPortrait, headerH, week);

    /*
     * 反复试算，直到附加块都拿到自然高度 —— 迭代，不是一次算完。
     *
     * --- 为什么必须迭代（这一步是第四个 bug 的修法）---
     *
     * 一次算完是这么想的：基准状态下附加块缺 X，那就把画布加高 X，
     * 缺口填上，收工。**错**。画布加高之后，新增的高度仍然按权重分，
     * 排期权重 7 照拿大头 —— 加高 659px，附加块可能只多拿到 44px。
     * 缺口没填上，只是换了个地方继续缺。
     *
     * 实测：16:9 塞四块附加，一次算完得出 +659px，画布确实长了
     * （1080 → 1739），可四块附加只从 81px 涨到 125px，
     * 自然高度是 225/229/138/138 —— **一眼就能看出还是挤的**。
     *
     * 所以改成：每轮问一次 allocateHeights「照现在这个高度，各块分到多少」，
     * 把所有还不够的缺口加起来，加高，再问一遍。一般三四轮就收敛。
     *
     * 收敛判据是 `本轮缺口 < 1px`，不是固定轮数 —— 固定轮数在不同
     * 内容量上要么不够要么浪费。给个 8 轮保险丝（MAX_GROW 在下面
     * 还会夹一次，所以迭代发散也伤不到画布）。
     */
    const naturalOf = b => naturalBlockH(b, G.contentW, G.kFont, week);
    let grow = 0;

    for (let guard = 0; guard < 8; guard++) {
      // 用"加高 grow 之后"的可用区，问分配层各块能拿多少
      const usableNow = G.baseUsable + grow;
      const probe = allocateHeights({
        usable: usableNow,
        blocks, rows,
        minRowH: G.minRowH,
        rowGap: G.rowGap,
        kFont: G.kFont
      });

      /*
       * 缺口 = 自然高度 − 这一轮分到的。
       *
       * 不和 textFloor/giftFloor 取 max：那两个是"画得出东西"的底线，
       * 比自然高度小得多，取 max 等于把自然高度让位给底线。
       * 底线的职责在 allocateHeights 里（分不到时别糊成一片），
       * 这里要的是"舒服地画出来"。
       */
      let need = 0;
      blocks.forEach((b, i) => {
        if (b.kind === 'days') return;
        need += Math.max(0, naturalOf(b) - probe.sizes[i]);
      });

      // 排期是否还放不下（只在地板装不下时才补，见下面的说明）
      if (blocks.some(b => b.kind === 'days')) {
        const units = Array.isArray(week.days) && week.days.length
          ? week.days.reduce((s, d) => s + Math.max(1, entryCount(d)), 0)
          : rows;
        need += Math.max(0, G.minRowH * units - usableNow);
      }

      if (need < 1) break;                 // 收敛
      // 每轮走一半，避免过冲（冲过头再往下收是发散的前兆）
      grow += Math.max(1, Math.round(need * 0.5));
    }

    /*
     * 页尾缝要单独补。
     *
     * baseUsable 是**不扣 footerGap** 的（见 layoutGeom 的说明），
     * 而真正排版时 tableH 会扣掉它。所以画布一旦要长高，就得多长
     * 这一道缝出来，否则新长的高度刚好被页尾留白吃掉，内容一点没松。
     *
     * 只在 grow > 0 时补：什么都没加时画布不该动，这是硬要求
     * （探针「只有排期时不延展」曾经因为差 19px 报错）。
     */
    if (grow > 0) grow += G.footerGap;

    const maxH = Math.round(H0 * MAX_GROW);
    const wantH = Math.round(H0 + grow);
    const H = Math.max(H0, Math.min(maxH, wantH));
    return { H, H0, headerH, grown: H - H0, capped: wantH > maxH + 1, wantH, maxH };
  }

  /**
   * 纵向分配：给定"可用高度 + 每块权重与地板"，算出每块分到多高。
   *
   * --- 为什么把它抽成独立函数 ---
   *
   * 这是**第五次**栽在"同一个量两个算法"上，而且是最贵的一次：
   * planGrow 要回答"基准高度下附加块能分到多少"，我在那儿又手写了
   * 一遍分配逻辑 —— 用「基准可用区 − 排期地板 − 间距，剩下全给附加块」估。
   * 那个估法假设排期只吃掉地板，可真实分配是按权重的：排期权重 7，
   * 剩余空间的大头它照吃。实测 16:9 里附加块只拿到 81px，planGrow
   * 以为能拿 133px，缺口算成 0，于是**竖向版完全不延展**。
   *
   * 现在只有这一份实现：computeBox 用它排版，planGrow 也用它回答
   * "每块能分到多少"。想改分配规则，改这里一处，两个调用方同时跟上。
   *
   * 参数都是显式传的，不读外部闭包 —— 这样 planGrow 可以拿"假想的
   * 画布高度"反复试算，而不动真实排版状态。
   */
  function allocateHeights(o) {
    const usable = Math.max(0, Number(o.usable) || 0);
    const blocks = o.blocks || [];
    const rows = o.rows || 7;
    const minRowH = o.minRowH;
    const rowGap = o.rowGap;
    const kFont = o.kFont;

    /*
     * 地板：从**字号**反推，不从像素拍。
     *
     * 给排期一个固定下限（比如 96px）再乘 W/1920 是会翻车的：
     * 4:5 只有 1080 宽，算出来 57px，比正常还矮，七天当场粘连。
     * 字号本身已经含了画布缩放，从它反推天然按比例，不用另做换算。
     *
     * 文本块地板 = 眉标 + 2 行正文 + 内边距。给 2 行不是 3 行：
     * 3 行地板太贵，加两块就把行高挤到 53px，反而两头都不可读。
     * 礼物块按 3 行 —— 它天生多行（层级 + 物品 + 阈值），一行装不下一个礼包。
     */
    const minBodyFont = Math.max(34, Math.round(34 * kFont));
    const minTextH = Math.round(
      2 * minBodyFont * 1.62 + minBodyFont * 1.5 + 22 * kFont
    );
    const minGiftH = Math.round(
      3 * minBodyFont * 1.72 + minBodyFont * 1.5 + 26 * kFont
    );
    const daysFloor = minRowH * rows + rowGap * (rows - 1);

    // 间距被压缩后的实际值；null 表示不用压
    let rowGapFit = null;

    // 每块的期望高度与地板
    const wants = blocks.map(b => ({
      b,
      want: blockWeight(b, rows),
      floor: b.kind === 'days' ? daysFloor
        : (b.kind === 'gift' ? minGiftH : minTextH)
    }));
    const wantSum = wants.reduce((s, x) => s + x.want, 0);
    let sizes = wants.map(x => usable * x.want / wantSum);

    /*
     * 地板总和超出可用区时怎么让路 —— 这里体现优先级：
     *
     *   排期地板（能读）  >  文本块地板（两行正文）  >  文本块一行
     *
     * 之前的做法是把所有地板按同一比例缩，结果四块文本时排期跟着一起被削，
     * 行高掉到 37px，七天粘成一片 —— 周表废了，而文本块其实还能再让。
     *
     * 现在的规则：**排期地板一分不让**，文本块均分剩下的。
     * 剩下的太少就让文本块变得很矮 —— 但这是真话，
     * textCramped 会把它报出来，自检会劝用户减块或换竖版。
     * 宁可让用户看到"这块塞不下了"，也不能让七天先糊掉。
     */
    const daysFloorSum = wants.reduce((s, x) => s + (x.b.kind === 'days' ? x.floor : 0), 0);
    const textItems = wants.filter(x => x.b.kind !== 'days');

    if (daysFloorSum > usable) {
      /*
       * 七天自己就放不下。card 版式最容易走到这里：它的行间距是
       * H*0.024（16:9 下 26px），七行光间距就吃掉 156px，
       * 再加行高地板就超出可用区了。
       *
       * 这时**先收行间距再收行高** —— 间距是装饰，行高是内容。
       * 之前是直接按比例削地板，结果 card 版的块总高溢出画布 176px，
       * 底部内容被画到裁切线以外。
       */
      const gapCost = rowGap * (rows - 1);
      const rowFloorBare = minRowH * rows;
      if (rowFloorBare + gapCost > usable && rowFloorBare <= usable) {
        // 间距可压缩到 0，行高保持满格
        rowGapFit = Math.max(0, Math.floor((usable - rowFloorBare) / (rows - 1)));
        wants.forEach(x => {
          if (x.b.kind === 'days') {
            x.floor = rowFloorBare + rowGapFit * (rows - 1);
          }
        });
      } else {
        // 连"零间距 + 最小行高"都放不下，才真正按比例缩
        const shrink = usable / daysFloorSum;
        wants.forEach(x => { x.floor = x.floor * shrink; });
      }
    }
    if (textItems.length) {
      const remain = Math.max(0, usable - wants.reduce((s, x) => s + (x.b.kind === 'days' ? x.floor : 0), 0));
      const each = remain / textItems.length;
      textItems.forEach(x => { x.floor = Math.min(x.floor, each); });

      /*
       * 附加块被挤到"画不出东西"的时候，排期必须让一让。
       *
       * --- 这是一条真实的退化链 ---
       *
       * 16:9 加一块文本 + 一块礼物，七天排期自己就要吃满 681px 地板
       * （行高地板 × 7 + 行距），剩下 57px 两个块平分 —— 每块 28px。
       * 28px 高的礼物区，无论字号怎么降都只能画一行，等于没有。
       * 用户看到的现象就是「礼物加了之后效果不好，字叠在一起」，
       * 而字号那一层其实已经尽力了 —— **病根在这里**。
       *
       * 排期的高贵下限是"七天还能分清彼此"，但那是一个**可再谈**的数字：
       * 行高从 87 降到 70，七天仍然一眼能数清，只是没那么舒展。
       * 而一个 28px 高的礼物区是彻底的信息丢失 —— 前者是排版品味，
       * 后者是功能失效。所以这里明确定价：宁可排期紧一点，
       * 也要给附加块一个"真能画出来"的最低高度。
       *
       * 让多少：附加块地板的一半（另一半继续由它自己缩）。
       * 不打折全给，是因为四块文本时全给会把排期压垮 —— 那又回到
       * 之前踩过的坑。折中值取 0.5，实测 16:9 两块附加时
       * 每块能拿到 ~55px，礼物区足够画出一行紧凑格式。
       */
      const daysW = wants.find(x => x.b.kind === 'days');
      if (daysW) {
        /*
         * 一个附加块"至少得像样"的高度。
         *
         * 这个数不是拍的：礼物区最紧的表格式也要一行字 + 上下内边距，
         * 而一行可读的字至少 minBodyFont 那么高，再加 1.35 的行距与呼吸。
         * 低于它就不是"排得紧"，是"画不出东西"。
         *
         * 之前这里写的是 `Math.max(46*kFont, minBodyFont*1.25)` = 43px，
         * 比当时实际分到的 31px 只高一点点，shortfall 算出来是负数，
         * 整个让路分支直接被跳过 —— 那三行代码等于从来没运行过。
         * 阈值必须定在"真能用"的水平，而不是"比现状稍好"。
         */
        const ADDON_MIN = Math.round(minBodyFont * 1.9 + 16 * kFont);
        const addonHave = textItems.reduce((s, x) => s + x.floor, 0);
        const shortfall = ADDON_MIN * textItems.length - addonHave;
        if (shortfall > 0) {
          /*
           * 排期最多让出自身地板的三成五。
           *
           * 三成五换算成行高：87 × 0.65 ≈ 57px 一行，七天仍然分得清。
           * 再多就会出现"七天粘成一片"，那是不能碰的红线。
           * 所以下面还要夹一次 —— 让出去之后行高不得低于 unitFloorH。
           */
          const canGive = Math.min(shortfall, daysW.floor * 0.35);
          if (canGive > 0) {
            daysW.floor -= canGive;
            const bonus = canGive / textItems.length;
            textItems.forEach(x => { x.floor += bonus; });
          }
        }
      }
    }
    const floorSum = wants.reduce((s, x) => s + x.floor, 0);

    /*
     * 地板总和可能已经超过可用区 —— 上面那两段"让路"逻辑只是把优先级
     * 排明白了，并**没有保证不出界**。出界会让第二轮削无可削，
     * 然后所有块都停在地板上，整块内容被画到画布以外。
     *
     * 所以真超了就在这里等比收回。这一步看起来和"排期一天不让"矛盾，
     * 但那是两回事：前面不让，是为了确定**谁先让**；这里收回，
     * 是因为物理上就是放不下，宁可七天略微变矮，也不能让底部内容消失。
     * 实际情况里几乎走不到这里 —— 走到就说明内容确实塞不进去了，
     * textCramped 会把这件事报给用户看。
     */
    if (floorSum > usable && floorSum > 0) {
      const shrinkF = usable / floorSum;
      wants.forEach(x => { x.floor = Math.floor(x.floor * shrinkF); });
    }

    // 第一轮：把低于地板的顶上去
    sizes = sizes.map((h, i) => Math.max(h, wants[i].floor));
    // 第二轮：削掉超出部分，从"余量最多"的开始削
    let total = sizes.reduce((s, h) => s + h, 0);
    const budget = usable;
    if (total > budget) {
      let over = total - budget;

      /*
       * 削的顺序有讲究：**先削期望值高于地板的部分，且不能让任何块掉到地板下**。
       *
       * 之前这里按"余量比例"分配削减量，看似公平，但有个致命副作用：
       * 排期的权重是 7，期望值远高于它被压过的地板，所以它余量最大、
       * 首当其冲被削 —— 上面刚给它让出去的 30% 转头又被收回，
       * 附加块最终还是只剩 31px。赋值顺序变成了语义顺序，白写。
       *
       * 现在改成：以地板为硬边界削，谁余量大谁多担，但**削到地板为止**。
       * 地板是上面那段代码算出来并表达过优先级的，这里必须尊重它。
       */
      for (let guard = 0; guard < 60 && over > 0.5; guard++) {
        const room = sizes.map((h, i) => h - wants[i].floor);
        const roomSum = room.reduce((s, r) => s + Math.max(0, r), 0);
        if (roomSum <= 0.5) break;
        let cut = 0;
        for (let i = 0; i < sizes.length; i++) {
          if (room[i] <= 0) continue;
          const take = Math.min(room[i], over * (room[i] / roomSum));
          sizes[i] -= take;
          cut += take;
        }
        if (cut <= 0.5) break;
        over -= cut;
      }
    }

    return { sizes, rowGapFit, minTextH, minGiftH, minBodyFont };
  }

  function computeBox(sizeId, week, opt) {
    const size = SIZES.find(s => s.id === sizeId) || SIZES[0];
    const o = opt || {};
    const W = size.w, H0 = size.h;
    // 4:5 / 1:1 / 9:16 归为竖向；16:9 为横向
    const isPortrait = (H0 / W) > 0.85;

    // 先定画布高度（附加内容会把它撑长），再往里面排
    const grow = planGrow(size, week, o);
    const H = grow.H;

    /*
     * 头部高度直接取自 planGrow —— 那边已经算过（并且可以外部覆盖）。
     *
     * 原来这里有一整段"两成 / 12% 再兜底"的计算，现在搬进 headerBox()，
     * 因为延展决策也需要知道头部多高，两处各算一遍必然分叉。
     */
    const headerH = grow.headerH;

    /*
     * 几何量全部来自 layoutGeom —— 留白、内容区、表格区、间距只有
     * 一份实现。这里传的 H 是**实际画布高度**（可能被延展过），
     * planGrow 那边传的是基准高度 H0，同一个函数答两个问题。
     */
    const G = layoutGeom(W, H0, H, isPortrait, headerH, week);
    const padX = G.padX, padY = G.padY;
    const contentW = G.contentW, contentH = G.contentH;
    const footerGap = G.footerGap;
    const gapUnit = G.gapUnit, blockGap = G.blockGap, gapTotal = G.gapTotal;
    const rowGap = G.rowGap;
    const wantsPortrait = G.wantsPortrait;
    const portraitW = G.portraitW, portraitH = G.portraitH;
    const tableW = G.tableW, tableH = G.tableH;
    const kFont = G.kFont, minRowH = G.minRowH;

    /*
     * 行数不再写死 7。
     *
     * 周表是 7，公告 4，清单 6 —— 行数由文档类型和实际条目数决定。
     * 这一处原来是 `const rows = 7`，是整套代码里唯一把"七天"
     * 焊死在排版层的地方。改掉它之后，排版、分配、绘制、导出对
     * "有多少行"完全无感。
     */
    const blocks = ensureBlocks(week);
    const rows = docRows(week);

    /*
     * 分配交给 allocateHeights —— 那是**唯一一份**分配实现。
     *
     * 这里原本有 165 行分配代码，而 planGrow 里还另写了一份估法，
     * 两份必然分叉（而且已经分了：见 allocateHeights 上的注释）。
     * 现在 computeBox 只负责"算出可用区"，怎么分由那个函数回答。
     */
    const alloc = allocateHeights({
      usable: G.usable, blocks, rows, minRowH, rowGap, kFont
    });

    const sizes = alloc.sizes;
    const rowGapFit = alloc.rowGapFit;
    // 地板常量也算在 allocateHeights 里（那是它们的唯一出处），这里只是拿来用
    const minBodyFont = alloc.minBodyFont;


    const daysIdx = blocks.findIndex(b => b.kind === 'days');
    const daysOuterH = daysIdx >= 0 ? sizes[daysIdx] : 0;
    // 间距被压缩过就用压缩值，否则用版式原值
    const rowGapFinal = rowGapFit == null ? rowGap : rowGapFit;

    /*
     * 行高上限。
     *
     * 行高一直是「可用高度 ÷ 行数」，这只在行数够多时成立。
     * 4 条内容的文档在 9:16 下会被算成 386px 一行，而一行字只有
     * 60~90px 高 —— 行内必然空出两三百像素，看起来像内容没画完。
     * 「拉满画布」不该是这个意思。
     *
     * 所以给行高一个上限：超过它就不再继续拉长，多出来的高度
     * 记为 tailSpace，交给绘制层当整块底部的留白。
     *
     * 注意 **区块高度本身不改**。区块的 top / h 是全套排版、
     * 断言、导出共用的契约，动它会在十几个地方引起连锁。
     * 这里只是把「这 600px 里有 300px 是留白」这件事说清楚，
     * 由 painter 决定怎么分配。
     *
     * 460 这个数是量出来的。9:16 的 4 行文档在不同上限下：
     *   cap=380 → 行高 282，底部留白 26%，行内内容占 74%  太稀
     *   cap=420 → 行高 312，底部留白 19%，行内内容占 67%  偏松
     *   cap=460 → 行高 342，底部留白 11%，行内内容占 61%  最平衡
     *   cap=500 → 行高 371，底部留白  4%，行内内容占 56%  又开始空
     *   cap=540 → 行高 383，等于不设限，回到"行内空洞"老问题
     * 15% 以内的底部留白读起来是"排版留了呼吸"，
     * 超过 25% 就变成"内容没填满"，低于 5% 就退化成拉长。
     *
     * ---
     *
     * 一天多场之后，"行"和"条目"不再是一回事：
     * 一天排了三场，这一行里要摆三个条目，它理所当然该比只有一场的
     * 那天高。所以**分配单位从 rows 换成 weighted units**：
     *
     *   一个只排了一场的天 = 1 单位
     *   一个排了三场的天     = 3 单位
     *
     * 早先额外场次只给 0.62 个单位（"后面的小一号"），结果是同一天里
     * 第一场字大、第二三场字明显小一截，还得靠裁剪把越界的笔画切掉。
     * 那张图看着像"主要内容 + 附注"，可用户要的是"这一天有三场"——
     * 三场是并列的，凭什么第一场更大。所以现在**每场都占满一个单位**，
     * 字号完全一致。代价是一天三场那行占三倍高度，别的行相应变矮，
     * 但这笔账是对的：高度该按内容量分，不该按"谁排第一"分。
     *
     * 对外仍然只暴露一个 `rowH`，含义是**一个单位的基准高度**
     * （即"只有一场的那天"的行高）。绘制层据此自己算每行的实际高度。
     * 这样既有断言、render-suite 的 boxes.json 都不用改口径。
     */
    const rowUnits = Array.isArray(week.days)
      ? week.days.map(d => Math.max(1, entryCount(d)))
      : [];
    const totalUnits = rowUnits.length ? rowUnits.reduce((s, v) => s + v, 0) : rows;

    let rowH = 0;
    let tailSpace = 0;
    /*
     * 行高上限。在这里先声明，是为了让它能出现在返回值里 ——
     * 断言要判断的正是"上限有没有真的起作用"，而这就要求它可见。
     * 没有 days 区块的文档不涉及行高，保持 0 表示"没有上限这回事"。
     */
    let maxRowH = 0;
    if (daysIdx >= 0) {
      // 每行之间的间距按"行数"算，不按单位数 —— 场次是行内的事
      const gapsTotal = rowGapFinal * (rows - 1);

      /*
       * 行高下限用 unitFloorH，**不是** minRowH。
       *
       * 两者是不同的东西，混用会误报：
       *   minRowH    = 56 × 1.55 ≈ 87px，是"区块分配"时给排期块的保底高度，
       *                假设的是七天各一场那种标准排布。
       *   unitFloorH = 字号下限 × 1.6，是"一个条目还看得清"的高度。
       *
       * 一个单位里只装一行内容（徽章 + 时间 + 标签 + 标题）。字号走
       * rowScale（下限 0.70），行高降到 77px 时正文约 43px、
       * 连同行距约 58px，装得下 —— 实测排版正常（徽章 49px、字清晰）。
       * 拿 minRowH（87px）当行高底线会把"周一排三场"这种正常用法
       * 误判成放不下（实测差 71px 就报警，纯属吓人）。
       */
      const unitFloorH = Math.round(56 * kFont * 0.70 * 1.6);

      // 这里原来只有 `Math.max(20, ...)` 挡除以零，等于没有保护
      const fitRowH = Math.floor((daysOuterH - gapsTotal) / totalUnits);
      maxRowH = Math.round(Math.max(minRowH * 2.6, 460 * kFont));
      rowH = Math.min(Math.max(fitRowH, unitFloorH), maxRowH);
      tailSpace = Math.max(0, daysOuterH - (rowH * totalUnits + gapsTotal));
    }

    // 逐块算出纵向布局，顺序即用户排序
    let cursor = 0;
    const layoutBlocks = blocks.map((b, i) => {
      const h = Math.max(0, sizes[i]);
      const item = {
        id: b.id, kind: b.kind, block: b,
        top: cursor, h: h, weight: blockWeight(b, rows)
      };
      cursor += h + blockGap;
      return item;
    });

    /*
     * 文本块有两档形态，painter 按拿到的高度自己选：
     *
     *   宽松档  眉标 + 2 行正文   —— 需要 textCore
     *   紧凑档  无眉标 + 1 行正文 —— 只需要 textCompact
     *
     * 为什么要有紧凑档：16:9 (1920×1080) 扣掉七天排期后，
     * 横版画布**在物理上**只能给附加内容留 82px 左右，
     * 装不下眉标 + 两行。但横版周表底部那句"本周想说"本来就是
     * 一行带过的东西，紧凑档才是它的自然形态，不是妥协。
     *
     * 真正的"挤"是连一行都塞不下 —— 那才值得报警。
     */
    const textCore = Math.round(2 * minBodyFont * 1.62 + minBodyFont * 1.5);
    const textCompact = Math.round(minBodyFont * 1.45 + 18 * kFont);
    const giftCompact = Math.round(minBodyFont * 1.72 + 20 * kFont);
    const textCramped = blocks.some((b, i) => {
      if (b.kind === 'days') return false;
      // 礼物区至少要放得下一个礼包
      return b.kind === 'gift'
        ? sizes[i] < giftCompact
        : sizes[i] < textCompact;
    });

    // 字号：以 1920 宽为基准，按宽度等比缩放；竖向版给 1.32 倍补偿
    // （竖向画布窄而高，字太小在手机上吃亏）
    const k = (W / 1920) * (isPortrait ? 1.32 : 1);
    const R = n => Math.round(n * k);

    return {
      sizeId: size.id, size,
      designW: W, designH: H, scale: 1,
      isPortrait, W, H,
      /*
       * baseH 是基准高度（SIZES 里那个），H 是**实际画布高度**。
       *
       * 两者相等说明这份内容刚好装进基准比例；H > baseH 说明加了
       * 附加内容、画布自动长了一截。UI 上要把这件事告诉用户，
       * 否则他选了「横向」，导出却是一张比 16:9 高的图，会觉得诡。
       */
      baseH: H0, grown: grow.grown, growCapped: !!grow.capped,
      growWantH: grow.wantH || H0, growMaxH: grow.maxH || Math.round(H0 * MAX_GROW),
      padX, padY, contentW, contentH,
      headerH,
      footerGap,
      tableTop: padY + headerH + (wantsPortrait && isPortrait ? portraitH + Math.round(padY * 0.6) : 0),
      tableW, tableH,
      portraitW, portraitH, portraitScale: G.portraitScale, portraitSide: G.portraitSide,
      portraitLayer: G.portraitLayer,
      /*
       * 排期条底色的透明度，直接带上，不走 G（几何）。
       *
       * 它不是几何量 —— 不影响任何宽度、行高、留白。挂在这里纯粹是因为
       * chipFill(theme, box) 手上只有这两个参数。放进 G 会让"几何"这个词
       * 变得不准，而这个词是本项目里最贵的一个约定（断言全靠它对齐）。
       *
       * 取不到就是 1（不透明），和 createWeek 的默认值一致。
       */
      rowOpacity: Number.isFinite(Number(week.rowOpacity))
        ? Math.max(0, Math.min(1, Number(week.rowOpacity)))
        : 1,
      hasPortrait: wantsPortrait,
      blocks, layoutBlocks, blockGap, textCramped,
      rows, rowGap: rowGapFinal, rowH, rowGapCompressed: rowGapFit != null, tailSpace,
      /*
       * 行高上限本身也摊开。
       *
       * 没有它的话，外部只能拿「行高 × 行数 < 表格高」间接推"有没有被截住"，
       * 而这个判断在有取整误差时只有 3px 的余量 —— 会随尺寸微调来回翻。
       * 直接给出 maxRowH，"上限有没有起作用"就是一次数值比较。
       */
      maxRowH,
      // 每行的高度权重（1 = 只排一场；多一场加 0.62）。绘制层据此算行高
      rowUnits, totalUnits,
      /*
       * 每行的实际纵向区间（相对内容区顶端，未取整）。
       *
       * 绘制层早就算过这些数，但它们散在行循环里，断言拿不到 ——
       * 而"多场分格后有没有互相压字"正是这次改动最该锁死的地方。
       * 在这里一次性摊开，断言直接比区间是否相交，比数像素靠谱得多。
       *
       * `slots` 是这一天内每一场自己的纵向区间（相对行顶端）。平级之后
       * 每场等高、直接按单位切，不再有"主条目占一格、其余再分"的说法。
       */
      rowBoxes: (() => {
        if (daysIdx < 0) return [];
        const out = [];
        let cy = 0;
        for (let i = 0; i < rows; i++) {
          const u = rowUnits[i] || 1;
          const h = rowH * u;
          const slots = [];
          for (let k = 0; k < u; k++) slots.push({ k, top: k * rowH, h: rowH });
          out.push({ i, top: cy, h: h, unit: u, slot: rowH, slots });
          cy += h + rowGapFinal;
        }
        return out;
      })(),
      font: { title: R(104), time: R(68), body: R(56), day: R(50), note: R(38) }
    };
  }

  /* ---------------------------------------------------------------- 文案生成 */

  function pad2(n) { return String(n).padStart(2, '0'); }

  /*
   * ---- 导出时刻 ----
   *
   * 用户的原话：「导出 png 的时候也没有时间戳等特征唯一标识符」。
   *
   * 痛点很具体：文件名原来只有 `周表_2026-12-07_横16-9.png`，
   * 那是**周表覆盖哪一周**，不是**什么时候导的**。改了两版内容分别导出，
   * 第二个直接把第一个覆盖掉 —— 想回头找上一版，没了。
   *
   * 所以这里出两种粒度：
   *   stampSlug() → 20251201-143052   放文件名，到秒，两次导出绝不撞
   *   stampText() → 2025.12.01 14:30  放图上，到分钟（图是给人看的，
   *                                     秒钟只会变成噪音）
   *
   * 两个都从同一个 Date 走，不许各自 new Date() —— 那样跨零点或跨分钟时
   * 文件名和图上的时刻会差一截，用户拿着文件对照图会以为导出错了。
   */
  function stampText(at) {
    const t = at instanceof Date ? at : new Date();
    return `${t.getFullYear()}.${pad2(t.getMonth() + 1)}.${pad2(t.getDate())} `
      + `${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
  }

  function stampSlug(at) {
    const t = at instanceof Date ? at : new Date();
    return `${t.getFullYear()}${pad2(t.getMonth() + 1)}${pad2(t.getDate())}`
      + `-${pad2(t.getHours())}${pad2(t.getMinutes())}${pad2(t.getSeconds())}`;
  }

  function dateRangeText(week) {
    if (!week.start) return '';
    const s = new Date(week.start + 'T00:00:00');
    const e = new Date(week.end + 'T00:00:00');

    /*
     * 日期写全。
     *
     * 原来是「同月就省一次月份」：
     *     12.01 – 07      ← 用户看到这个会想一下：这到底是 12 月 1 日到 7 日，
     *                        还是 12 月 1 日到明年 1 月 7 日？
     * 省那两个字符，换来的是一次停顿。而且跨年的时候更糟 ——
     * 「12.29 – 04」连年份都看不出来。
     *
     * 现在两端都带月份，跨年时再带上年份：
     *     12.01 – 12.07
     *     2026.12.29 – 2027.01.04
     *
     * 只有在**同年**时才省略年份：一份周表跨年是小概率事件，
     * 但一旦跨年，年份就是最要紧的信息，不能省。
     */
    const sameYear = s.getFullYear() === e.getFullYear();
    const sTxt = sameYear
      ? `${s.getMonth() + 1}.${pad2(s.getDate())}`
      : `${s.getFullYear()}.${s.getMonth() + 1}.${pad2(s.getDate())}`;
    const eTxt = sameYear
      ? `${e.getMonth() + 1}.${pad2(e.getDate())}`
      : `${e.getFullYear()}.${e.getMonth() + 1}.${pad2(e.getDate())}`;
    return `${sTxt} – ${eTxt}`;
  }

  function weekNumber(week) {
    if (!week.start) return '';
    const d = new Date(week.start + 'T00:00:00');
    const target = new Date(d.valueOf());
    const dayNr = (d.getDay() + 6) % 7;
    target.setDate(target.getDate() - dayNr + 3);
    const firstThursday = new Date(target.getFullYear(), 0, 4);
    const diff = target - firstThursday;
    const wk = 1 + Math.round((diff / 86400000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7);
    return 'W' + pad2(wk);
  }

  /** 生成可直接贴进 B 站动态的长文案 */
  function buildPost(week) {
    const range = dateRangeText(week);
    const doc = docOf(week.doc);
    const isWeekly = doc.key === 'weekly';
    const hasTime = docUsesTime(week);
    const lines = [];

    /*
     * 首行标题。周表带周次范围，其他文档类型带自己的名目。
     * 「周表」两个字不能跟着复制到公告/清单上 —— 那是模板味。
     */
    if (isWeekly) lines.push(`【${range} 周表】`);
    else lines.push(`【${String(week.title || doc.title || doc.label).trim()}】`);
    if (week.subtitle) lines.push(week.subtitle);

    /*
     * 活动写在最前面，紧跟着周次。
     *
     * 道理和画布上角标放头部一样：它是整周的旗帜。
     * 而且文案开头那两行是唯一会被"展开全文"截断前就看到的，
     * 活动放这儿才可能被看见 —— 塞在末尾等于没写。
     */
    const ev = week.event && week.event.key ? eventOf(week.event.key) : null;
    if (ev) {
      const label = String(week.event.customText || '').trim() || ev.text || ev.label;
      const dow = Number(week.event.dayDow);
      // 只有周表能把 dayDow 翻译成「周六」，其他文档的行没有星期语义
      const when = isWeekly && Number.isFinite(dow) && WEEKDAY_FULL[dow] ? `（${WEEKDAY_FULL[dow]}）` : '';
      if (label) lines.push(`★ ${label}${when}`);
    }
    lines.push('');

    const highlights = [];
    week.days.forEach((d, i) => {
      const lab = rowLabelLong(week, i);
      const list = rowEntries(d);

      if (d.off) {
        lines.push(`${lab}　休息`);
        return;
      }
      if (!list.length) {
        lines.push(`${lab}　还没排`);
        return;
      }

      /*
       * 同一天的多场：第一场带星期，后面用「└」并且不重复星期 ——
       * 重复写「周六」会让人以为又多了一天，而它们其实是同一天。
       *
       * 平级之后这里不再有"主条目 vs 附加"的措辞差别，每场的行格式
       * 完全一样，只靠前缀区分"这一天"和"这一天里的第几场"。
       */
      list.forEach((s, k) => {
        const st = typeOf(s.type, s.typeText);
        const sttl = String(s.title || '').trim() || st.text;
        /*
         * 时间是区间就写区间，配一个时长。
         *
         * 文案不受画布宽度限制，没必要像图里那样在窄处退回只写开播 ——
         * 这里把区间和时长都给全，观众复制到评论区时最省事。
         */
        const range = timeRangeText(s);
        const dur = durationMin(s);
        const durTxt = (dur != null && dur > 0) ? `（${durationText(dur)}）` : '';
        const smid = (hasTime && range) ? `${range}${durTxt}　` : '';
        const snote = s.note ? `（${s.note}）` : '';
        if (k === 0) lines.push(`${lab}　${smid}${st.text} · ${sttl}${snote}`);
        else lines.push(`└　${smid}${st.text} · ${sttl}${snote}`);
        if (s.highlight) highlights.push(`${lab} ${sttl}`);
      });
    });

    if (highlights.length) {
      lines.push('');
      lines.push((isWeekly ? '本周看点：' : '重点：') + highlights.join(' / '));
    }

    // 只有周表才有「休息日别扑空」这个说法
    const offDays = week.days
      .map((d, i) => (d.off ? rowLabelLong(week, i) : null))
      .filter(Boolean);
    if (isWeekly && offDays.length) {
      lines.push('');
      lines.push(`休息：${offDays.join('、')}，别扑空～`);
    }

    // 附带的文本块也一起带上，否则图和文案对不上
    ensureBlocks(week).forEach(b => {
      if (b.kind !== 'text' || !String(b.body || '').trim()) return;
      lines.push('');
      if (b.title) lines.push(`【${b.title}】`);
      lines.push(String(b.body).trim());
    });

    /*
     * 礼物：必须逐条列全。
     *
     * 这是调研里最实用的一条 —— 观众追问的永远是「截止到哪天」
     * 「冲多少算」，而这些信息在图上受排版限制只能写得很短。
     * 文案是唯一能写全的地方：层级、物品、阈值、截止日一个不落。
     * 顺带把「礼包组」也带上，让同一天截止的多套礼包不至于被当成叠加。
     *
     * 但**只在画布真的画了礼物区时才输出**。
     * 画布的判据是 blocks 里有 kind==='gift'（painter 的 drawGiftBlock），
     * 文案这里如果直接读 week.gifts，就会出现「图上没有、文案里蹦出来」
     * ——用户明确反馈过这条（把演示数据的生日礼物当成自己写的）。
     * 两个出口必须同一个数据源，否则用户没法相信任何一边。
     */
    const gifts = hasGiftBlock(week) ? sortGifts(week.gifts || []) : [];
    if (gifts.length) {
      lines.push('');
      lines.push('【礼物与福利】');
      gifts.forEach(g => {
        const tier = giftTierOf(g.tier);
        const name = String(g.item || '').trim() || tier.text || tier.label;
        const parts = [name];
        if (Number(g.threshold) > 0) parts.push(`满 ${g.threshold}`);
        if (g.deadline) parts.push(`截止 ${g.deadline}`);
        else parts.push('截止日待定');
        if (g.pack) parts.push(`〔${g.pack}〕`);
        lines.push(`· ${tier.label}：${parts.join('　')}`);
      });
      const note = String(week.giftNote || '').trim();
      if (note) lines.push(note);
    }

    if (week.handle) {
      lines.push('');
      lines.push(week.handle);
    }
    return lines.join('\n');
  }

  /* ---------------------------------------------------------------- 存储 */

  const STORE_KEY = 'wss.weeks.v1';
  const SETTINGS_KEY = 'wss.settings.v1';
  const DUR_KEY = 'wss.durations.v1';
  const TPL_KEY = 'wss.templates.v1';
  /*
   * 常用时长和模版也进 data\，各一个文件。
   *
   * 分成独立文件而不是全塞进 weeks.json：一个文件坏掉不该拖垮全部，
   * 而且用户想手工改模版时能直接编辑那一个文件（AGENTS.md 教的就是
   * "直接改 JSON"，文件比 localStorage 好改太多了）。
   */
  const FILE_DURATIONS = 'durations.json';
  const FILE_TEMPLATES = 'templates.json';

  /*
   * 常用直播时长。
   *
   * 为什么不写死四个按钮了事：主播的固定场次是**因人而异**的 ——
   * 有人每晚三小时，有人周末通宵六小时，有人午间一小时。
   * 写死的按钮对一半人有用，对另一半人是噪声。
   * 所以给一套起手值，之后完全由用户增删改。
   *
   * 单位统一用分钟（180 = 3 小时），因为要算数；显示时再转成人话。
   */
  const DUR_PRESETS = [60, 120, 180, 240];

  /*
   * 存储函数在文件下方才定义（那一整段讲清了为什么读写不对称），
   * 但常用时长和模版在它上面就要用。JS 的函数声明会提升，
   * 而这两个是 `function` 声明，所以直接调没问题 ——
   * 这里留一句注释，免得下次有人看到"先用了后定义"以为是 bug。
   */

  function loadDurations() {
    try {
      const raw = readStoreFile(FILE_DURATIONS);
      if (!raw) return DUR_PRESETS.slice();
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return DUR_PRESETS.slice();
      const clean = arr
        .map(v => Math.round(Number(v)))
        .filter(v => isFinite(v) && v > 0 && v <= 1440);
      // 去重后排序，顺手把重复的合并掉（用户手滑点两次不该出现两个「3 小时」）
      return clean.length ? Array.from(new Set(clean)).sort((a, b) => a - b) : DUR_PRESETS.slice();
    } catch (e) { return DUR_PRESETS.slice(); }
  }

  function saveDurations(list) {
    const clean = (Array.isArray(list) ? list : [])
      .map(v => Math.round(Number(v)))
      .filter(v => isFinite(v) && v > 0 && v <= 1440);
    const uniq = Array.from(new Set(clean)).sort((a, b) => a - b);
    writeStoreFile(FILE_DURATIONS, JSON.stringify(uniq));
    return uniq;
  }

  /* ---------------------------------------------------------------- 模板 */

  /**
   * 整周模板。
   *
   * 用户的真实痛点是「一周里每天播的内容都差不多」——
   * 那不是要重写七遍，而是要**先造一个像样的原型，再复制七份微调**。
   * 所以这里存的是完整的 week 快照（去掉日期类字段），
   * 套用时把日期换成目标周。
   *
   * 存的是深拷贝：模板必须和当前正在编辑的周表彻底解耦，
   * 否则改了模板里的东西，原来那张周表也跟着变，那是灾难。
   */
  function loadTemplates() {
    try {
      const raw = readStoreFile(FILE_TEMPLATES);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(t => t && t.name && t.week) : [];
    } catch (e) { return []; }
  }

  function saveTemplates(list) {
    writeStoreFile(FILE_TEMPLATES, JSON.stringify(Array.isArray(list) ? list : []));
  }

  /**
   * 把一天的场次深拷贝到另一天。
   *
   * **必须深拷贝**：一天两场时，如果新天和原天共用同一批 session 对象，
   * 改新天的时间会连带改掉原天 —— 那种 bug 极难察觉，用户会以为
   * "改了周二，周三跟着变"是程序疯了。
   *
   * `off` 不复制：星期几休不休息跟"播什么"不是一回事。
   * 复制内容的语义是"这天播的东西和那天一样"，不是"这天也休息"。
   */
  function copyDayInto(fromDay, toDay) {
    if (!fromDay || !toDay) return false;
    const src = Array.isArray(fromDay.sessions) ? fromDay.sessions : [];
    toDay.sessions = src.map(s => ({
      time: s.time || '',
      endTime: s.endTime || '',
      type: s.type || 'game',
      typeText: s.typeText || '',
      title: s.title || '',
      note: s.note || '',
      highlight: !!s.highlight
    }));
    if (!toDay.sessions.length) toDay.sessions = [emptySession('game')];
    return true;
  }

  /**
   * 从一份 week 造模板快照。
   *
   * 去掉的东西：日期、示范标记、立绘（体积大且因人而异）。
   * 留下的东西：内容（场次）、排版（版式/主题/强调）、附加区块、
   * 礼物、活动 —— 这些才是"每天播的东西差不多"里那个"东西"。
   */
  function makeTemplate(name, wk) {
    const clone = JSON.parse(JSON.stringify(wk || {}));
    delete clone.start;
    delete clone.end;
    delete clone.isDemo;
    delete clone.portraitDataUrl;
    /*
     * 背景图也不进模板 —— 同立绘：体积大，且是"这一份周表自己的画面"。
     * 但**旋钮要留下**：透明度/清晰度/滤镜属于风格，跟内容一样可以复用；
     * 只有那张图本身不该跟着模板跑到别的周表上去。
     */
    delete clone.bgImage;
    return {
      id: 't' + Date.now().toString(36),
      name: String(name || '').trim() || '未命名模版',
      savedAt: new Date().toISOString(),
      week: clone
    };
  }

  /**
   * 把模板套到当前 week 上（就地改）。
   *
   * 日期保留当前的 —— 套模板是为了省打字的力气，不是为了换一周。
   */
  function applyTemplate(tpl, wk) {
    if (!tpl || !tpl.week) return null;
    const keep = { start: wk.start, end: wk.end };
    const next = JSON.parse(JSON.stringify(tpl.week));
    next.start = keep.start;
    next.end = keep.end;
    next.isDemo = false;
    // 立绘是当前这份周表自己的，模板里没有
    if (wk.portraitDataUrl) next.portraitDataUrl = wk.portraitDataUrl;
    // 背景图同理：模板带过来的是旋钮，图本身用当前这份的
    if (wk.bgImage) next.bgImage = wk.bgImage;
    return migrateWeek(next);
  }

  /**
   * 把存盘的老周表补成当前结构。
   *
   * 历史上存在两代老结构，都要能读：
   *   v1~v3  day 上直接放 time/type/title/note（一天只能一场）
   *   v4     day 上放主条目 + day.more[]（第 1 场特殊，后面是"附加"）
   *   v5     day.sessions[]（本版，每场平级、字段完全一样）
   *
   * 迁移的原则是**只搬不改**：老数据里的文字一个都不能丢，
   * 老结构里"第 1 场"和"more 里的第 n 场"按原顺序拼成 sessions。
   *
   * 为什么要迁而不是在渲染层到处兜底：老结构留着的话，
   * ui/painter/断言三处都得写 `d.sessions || [d]` 这种分支，
   * 而分支里任何一处忘了判断，就是"某天内容凭空消失"。
   * 载入时一次性归一，后面所有代码只认识一种形状。
   */
  function migrateWeek(w) {
    if (!w || !Array.isArray(w.days)) return w;

    const normSession = (s, fallbackType) => ({
      time: s.time || '',
      // 下播时间：老数据没有这个字段，空着就行（只画开播）
      endTime: s.endTime || '',
      // 老数据里 more 的 type 缺省是继承主条目的，这里保持一致
      type: s.type || fallbackType || 'talk',
      typeText: typeof s.typeText === 'string' ? s.typeText : '',
      title: s.title || '',
      note: s.note || '',
      highlight: !!s.highlight
    });

    w.days.forEach(d => {
      if (!d) return;
      // fallback 用老 day 自己的 type，保证 more 里的缺省值不会跳成"杂谈"
      const fb = d.type || 'talk';
      const list = [];

      if (Array.isArray(d.sessions)) {
        d.sessions.forEach(s => { if (s) list.push(normSession(s, fb)); });
      } else {
        // 老结构：day 自己就是第 1 场
        if (d.time || d.title || d.note || d.type) {
          list.push(normSession(d, fb));
        }
        (Array.isArray(d.more) ? d.more : []).forEach(m => {
          if (m) list.push(normSession(m, fb));
        });
      }

      // 一天至少留一个空场次 —— 零场次的行会让"加一场"的按钮算出第 0 场
      if (!list.length) list.push(normSession({}, fb));
      d.sessions = list;

      // 老字段全部清掉，避免两份数据打架（尤其是给 day 直接赋值的地方）
      delete d.time;
      delete d.type;
      delete d.typeText;
      delete d.title;
      delete d.note;
      delete d.highlight;
      delete d.more;
    });

    // 颜色覆盖：老数据没有这个字段，补个空对象即可（空 = 全用主题值）
    if (!w.colors || typeof w.colors !== 'object' || Array.isArray(w.colors)) w.colors = {};

    /*
     * 立绘的两个旋钮。老数据没有，补默认 —— 但**只补缺省、不覆盖已有**：
     * 用户已经拖到 1.25 的，重开一次程序不该弹回 1。
     *
     * 范围也要在这里夹一遍。界面只给四档，但 JSON 是开放的
     * （AGENTS.md 教人直接写 JSON），有人手写 3.0 进来就是
     * "正文被挤成一条线"，而且没有任何提示。
     */
    if (!Number.isFinite(w.portraitScale)) w.portraitScale = 1;
    w.portraitScale = Math.max(0.7, Math.min(1.4, w.portraitScale));
    if (w.portraitSide !== 'left' && w.portraitSide !== 'right') w.portraitSide = 'right';

    /*
     * 叠放方式与透明度。
     *
     * 老数据里没有这两个字段 —— 它们会是 undefined，正好落到 'aside'，
     * 也就是**旧的占位行为**。这是刻意的：存量周表重开时排版不该突变，
     * 用户看到自己原来那张图突然换了位置会莫名其妙。
     *
     * 新建的周表才走 createWeek 里的 'front' 默认值。
     */
    if (w.portraitLayer !== 'behind' && w.portraitLayer !== 'front'
        && w.portraitLayer !== 'aside') {
      w.portraitLayer = 'aside';
    }
    if (!Number.isFinite(w.portraitOpacity)) w.portraitOpacity = 0.85;
    w.portraitOpacity = Math.max(0.15, Math.min(1, w.portraitOpacity));

    /*
     * 背景图那几个旋钮。
     *
     * 和立绘一样：**只补缺省、不覆盖已有**。老数据里没有这些字段，
     * 补上默认之后它们不会突然冒出一张图（bgImage 是空的），
     * 所以不用给存量数据加"是否升级过"的标记。
     *
     * showBg 缺省为 true：它只是个开关，图片为空时不做任何事。
     * 若缺省成 false，用户放进图之后还要再找开关打开一次 —— 多一步、没必要。
     */
    w.showBg = w.showBg !== false;
    if (typeof w.bgImage !== 'string') w.bgImage = '';

    if (!Number.isFinite(w.bgOpacity)) w.bgOpacity = 0.55;
    w.bgOpacity = Math.max(0, Math.min(1, w.bgOpacity));

    if (!Number.isFinite(w.bgClarity)) w.bgClarity = 60;
    w.bgClarity = Math.max(0, Math.min(100, w.bgClarity));

    if (!Number.isFinite(w.bgDim)) w.bgDim = 0.35;
    w.bgDim = Math.max(0, Math.min(1, w.bgDim));

    if (!BG_FILTERS.some(f => f.id === w.bgFilter)) w.bgFilter = 'none';

    /*
     * 排期条底色透明度（后加的字段）。
     *
     * 老数据里没有它，补 1 = 不透明 —— 也就是**保持存量周表现在的观感**。
     * 若补成 0.5，升级一次所有人的卡片底都突然半透明，
     * 底下又没有背景图，看起来就是"发灰的脏底"，属于平白无故的回归。
     */
    if (!Number.isFinite(w.rowOpacity)) w.rowOpacity = 1;
    w.rowOpacity = Math.max(0, Math.min(1, w.rowOpacity));

    if (!w.stash || typeof w.stash !== 'object') w.stash = {};
    Object.keys(w.stash).forEach(k => {
      if (Array.isArray(w.stash[k])) {
        // 存档里也是老结构，套一层临时 week 再迁一次
        const tmp = { days: w.stash[k] };
        migrateWeek(tmp);
        w.stash[k] = tmp.days;
      }
    });
    w.version = DATA_VERSION;
    return w;
  }

  /* ============================================================================
 * 存储层：绿色版走文件，浏览器里退回 localStorage
 *
 * --- 为什么要动这一层 ---
 *
 * 用户的原话：「不用非得用 localstorage 吧，绿色版的直接在目录下存东西
 * 不就好了？外置」。
 *
 * 他说得对。localStorage 在这个场景下有三个硬伤：
 *
 *   ① 有硬配额。实测写到 6MB 就抛 QuotaExceededError。立绘是 base64
 *      进数据的，一张大图就能把整个存储撑爆 —— 而且爆的时候
 *      不是"图存不上"，是"这一份内容全都存不上"。
 *   ② 看不见。用户没法自己备份，也没法确认到底存在哪。
 *      绿色版的意义就是"整个文件夹拷走就能带走"，数据在浏览器
 *      profile 里就完全违背了这一点。
 *   ③ 和 .profile 绑死。删掉 profile 目录（换机器、清缓存）数据就没了。
 *
 * 现在：exe 旁边的 data\ 目录，一个 weeks.json + 一个 settings.json。
 * 拷走整个文件夹 = 连数据一起带走。
 *
 * --- 读写为什么不对称 ---
 *
 * 读用**同步 XHR**，走宿主的资源拦截器（/__store/<name>）：
 *   loadAll() 这类函数被十几处同步调用，改成 Promise 就要动一大片，
 *   漏改一处就是"启动空白"。
 *
 * 写用 postMessage（异步）：
 *   写不需要返回值，异步没有代价。而且 postMessage 在宿主侧
 *   是原生走 HandleWebMessage，不用绕 HTTP。
 *
 * 浏览器里（没有 chrome.webview）两者都退回 localStorage ——
 * 双击 index.html 调试时仍能跑，只是没有便携存储。
 * ==========================================================================*/

const HAS_HOST = typeof window !== 'undefined'
    && !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage);

  /** 文件名常量。放在一处，宿主和前端不会各写一份拼错。 */
  const FILE_WEEKS = 'weeks.json';
  const FILE_SETTINGS = 'settings.json';

  /*
   * 存储文件名白名单。
   *
   * --- 这里踩过一个"测试通过但功能没生效"的坑，必须写下来 ---
   *
   * 原来只靠宿主侧的 SanitizeName 拦截 ../。测试写的是
   *   readStoreFile('..\\..\\windows\\win.ini')
   * 断言"读不到 win.ini 的内容" → 通过。
   *
   * 但其实请求根本没到宿主：浏览器先把 URL 规范化了
   *   /__store/../../windows/win.ini  →  /windows/win.ini
   * 前缀 /__store/ 直接被吃掉，宿主当成普通资源路径去查 kResMap，
   * 查不到就回 404 —— 于是"拦截成功"了，但 SanitizeName 一行都没执行。
   *
   * 这条断言是**假阳性**。而且那个 404 还被 Chromium 归因到发起同步
   * XHR 的脚本头上，在控制台报成 "js/core.js 404"，害人半天。
   *
   * 现在在拼 URL 之前就先卡住：文件名只允许 [A-Za-z0-9._-]，
   * 且不许含 ..，也不许有多段路径。非法就直接返回 null，不发请求 ——
   * 既真拦住了，也不会再制造那种"借刀杀人"的 404。
   */
  function isPlainFileName(name) {
    if (typeof name !== 'string' || !name) return false;
    if (name === '.' || name === '..') return false;
    if (name.indexOf('..') >= 0) return false;
    if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0) return false;
    if (name.indexOf(':') >= 0 || name.indexOf('\0') >= 0) return false;
    return /^[A-Za-z0-9._-]+$/.test(name);
  }

  /**
   * 同步读一个存储文件。返回字符串或 null（文件不存在 / 读不了）。
   *
   * 判据用 status === 200，不用 "拿到的内容非空" ——
   * 空文件是合法状态，不该和"文件不存在"混为一谈。
   */
  function readStoreFile(name) {
    if (!isPlainFileName(name)) {
      console.warn('[store] 非法文件名，已拒绝：' + String(name));
      return null;
    }
    if (!HAS_HOST) {
      try { return localStorage.getItem('wss.file.' + name); } catch (e) { return null; }
    }
    try {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/__store/' + name, false);   // false = 同步
      xhr.send(null);
      return xhr.status === 200 ? xhr.responseText : null;
    } catch (e) {
      /*
       * 同步 XHR 在极少数情况下会抛（比如宿主还没装拦截器）。
       * 这里不能沉默 —— 但要降级到 localStorage，让程序还能用。
       */
      console.warn('[store] 读文件失败，退回 localStorage：' + name, e);
      try { return localStorage.getItem('wss.file.' + name); } catch (e2) { return null; }
    }
  }

  /**
   * 写一个存储文件。异步，不返回结果。
   *
   * 失败时**必须让用户知道**：写盘失败意味着这次编辑会丢，
   * 而"看起来已保存"比"报错"糟得多。
   * 所以失败回调通过 window.__wssStoreError 抛出去，由 ui.js 接住提示。
   */
  let storeSeq = 0;
  function writeStoreFile(name, text) {
    if (!isPlainFileName(name)) {
      reportStoreError('非法文件名：' + String(name));
      return false;
    }
    if (!HAS_HOST) {
      try { localStorage.setItem('wss.file.' + name, text); return true; }
      catch (e) {
        reportStoreError(e && e.message ? e.message : String(e));
        return false;
      }
    }
    try {
      /*
       * 带序号前缀：宿主原样带回，ui.js 按它配对。
       *
       * 不带序号的话，保存的回复会落进"正在等回复"的那条队列 ——
       * 导出会把 data\\weeks.json 当成 PNG 的落盘路径。
       * 这里刻意不登记等待者：写盘不需要返回值，失败由
       * __wssStoreError 统一报。
       */
      storeSeq++;
      window.chrome.webview.postMessage('#' + (100000 + storeSeq) + '\nSAVE\n' + name + '\n' + text);
      return true;
    } catch (e) {
      reportStoreError(e && e.message ? e.message : String(e));
      return false;
    }
  }

  function reportStoreError(msg) {
    console.error('[store] 写入失败：' + msg);
    if (typeof window.__wssStoreError === 'function') {
      try { window.__wssStoreError(msg); } catch (e) { /* 不再套一层 */ }
    }
  }

  /**
   * 当前数据存在哪 —— 给界面显示用。
   * 宿主会把真实目录写进 window.__WSS_DATA_DIR__（见 main.cpp）。
   */
  function storeLocation() {
    if (!HAS_HOST) return '浏览器 localStorage（双击 html 调试时的临时存储）';
    const d = window.__WSS_DATA_DIR__;
    return d ? d + '\\' + FILE_WEEKS : '程序目录下的 data\\' + FILE_WEEKS;
  }

  /** 把老版本留在 localStorage 里的东西搬到文件里，搬完就把旧键删掉 */
  function migrateFromLocalStorage() {
    if (!HAS_HOST) return false;
    let moved = false;
    [[FILE_WEEKS, STORE_KEY], [FILE_SETTINGS, SETTINGS_KEY]].forEach(([file, key]) => {
      try {
        if (readStoreFile(file) != null) return;   // 文件已存在，不覆盖
        const old = localStorage.getItem(key);
        if (!old) return;
        writeStoreFile(file, old);
        localStorage.removeItem(key);
        moved = true;
      } catch (e) { /* 迁移失败不影响启动，用户下次还会再试 */ }
    });
    if (moved) console.info('[store] 已把 localStorage 里的旧数据搬到 data\\');
    return moved;
  }

  /*
   * 上一次**成功读到**的非空周表列表。
   *
   * 存在的理由很具体：读文件是同步 XHR，写盘曾经是"截断 + 写"，
   * 撞上写入中间态就会读到 0 字节，于是 loadAll 返回 []，
   * 而 save() 紧接着把「只有当前这一周」的列表写回磁盘 ——
   * 其余周表全没。2026-12-02 实测丢过两份。
   *
   * 宿主那边已经改成"写临时文件 + 原子改名"，正常情况不会再出现
   * 半截文件；这里再留一道防线：只要这台机器上见过非空列表，
   * 就不把"读到空"当成"真的没有周表"。宁可多一份旧数据，
   * 也不要在用户不知情的时候把别的周抹掉。
   *
   * 只在内存里，不落盘 —— 重启之后重新学习。
   */
  let lastWeeksSeen = [];

  function loadAll() {
    try {
      const raw = readStoreFile(FILE_WEEKS);
      if (!raw) {
        if (lastWeeksSeen.length) {
          console.warn('[store] weeks.json 读到空内容，先用上次读到的列表顶上');
          // 返回副本：调用方会就地改（save 里 all[idx] = ...），别把缓存改脏
          return JSON.parse(JSON.stringify(lastWeeksSeen));
        }
        return [];
      }
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      const list = arr.map(migrateWeek);
      if (list.length) lastWeeksSeen = list;
      return list;
    } catch (e) { return []; }
  }

  function saveAll(list) {
    return writeStoreFile(FILE_WEEKS, JSON.stringify(list));
  }

  function loadSettings() {
    try {
      const raw = readStoreFile(FILE_SETTINGS);
      const s = raw ? JSON.parse(raw) : {};
      /*
       * 读出来先归一。老版本存的是 '9x16' 之类的旧 id，
       * 不归一的话 computeBox 找不到尺寸、退回第一个，
       * 用户上次选的尺寸就"自己变回默认"了，还不报错。
       */
      return Object.assign({}, s, { lastSize: normSizeId(s.lastSize) });
    } catch (e) { return { lastSize: SIZES[0].id }; }
  }

  function saveSettings(s) {
    return writeStoreFile(FILE_SETTINGS, JSON.stringify(s));
  }

  /* ---------------------------------------------------------------- 导出 */
  const api = {
    WEEKDAY, WEEKDAY_FULL, SIZES, SIZE_ALIAS, normSizeId, LAYOUTS, TYPES, THEMES, FONT_STACK, GUARD,
    BG_FILTERS, bgFilterOf, bgCssFilter,
    DATA_VERSION,
    DOC_TYPES, docOf, docRows, rowLabel, rowLabelLong, docUsesTime, switchDoc, stashedRows,
    canAddRow, canRemoveRow, addRow, removeRow, MIN_ROWS, MAX_ROWS,
    EVENTS, GIFT_TIERS, eventOf, giftTierOf, sortGifts, giftWindowIssues,
    BLOCK_KINDS, TEXT_PRESETS, WEIGHT_LEVELS, weightLevelOf,
    isoDate, mondayOf, addDays, shortDate,
    createWeek, demoWeek, emptyDay, emptyRow, emptySession,
    // 时间：区间、时长、常用时长
    timeToMin, minToTime, durationMin, durationText, addDuration, timeRangeText,
    DUR_PRESETS, loadDurations, saveDurations,
    loadTemplates, saveTemplates, TPL_KEY, DUR_KEY,
    // 存储层：绿色版写 data\ 目录，浏览器里退回 localStorage
    HAS_HOST, FILE_WEEKS, FILE_SETTINGS, FILE_DURATIONS, FILE_TEMPLATES,
    readStoreFile, writeStoreFile, storeLocation, migrateFromLocalStorage,
    isPlainFileName,
    copyDayInto, makeTemplate, applyTemplate,
    // 一天多场：day.sessions[] 平级数组，每一场字段完全一样
    rowEntries, entryCount, totalEntries, addSession, removeSession,
    rowHasContent, MAX_SESSIONS,
    ensureBlocks, findBlock, addTextBlock, removeBlock, moveBlock,
    ensureGiftBlock, hasGiftBlock,
    blockWeight, newBlockId,
    typeOf, charLen, validate, dayIssues, rowIssues,
    // 外来数据（手写 JSON / AI 生成 / 从别处粘回来）的体检与收编
    inspectImport, adoptImport,
    computeBox, headerBox, headerRows, planGrow, naturalBlockH, dateRangeText, weekNumber, buildPost,
    stampText, stampSlug,
    // 几何与分配的唯一实现：断言要直接量它们，而不是复刻一遍公式
    layoutGeom, allocateHeights,
    // 颜色层：解析与应用颜色的唯一入口
    COLOR_SLOTS, DEFAULT_OF, normHex, colorOf, resolveColors, setColor, clearColors,
    hasCustomColors, paletteFrom, contrastRatio, lowContrastKeys, hexToHsl, hslToHex,
    MAX_GROW,
    loadAll, saveAll, loadSettings, saveSettings, migrateWeek,
    STORE_KEY, SETTINGS_KEY
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Core = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);