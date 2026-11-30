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

  // 导出尺寸。设计尺寸固定 1920 宽，height 由比例决定
  const SIZES = [
    { id: '16x9', label: '16:9 横版', w: 1920, h: 1080, note: 'B站动态 / X 置顶 / OBS 待机画面' },
    { id: '4x5',  label: '4:5 竖版',  w: 1080, h: 1350, note: 'B站动态信息流占屏最高' },
    { id: '9x16', label: '9:16 全屏', w: 1080, h: 1920, note: '手机壁纸 / Story / 抖音图文' },
    { id: '1x1',  label: '1:1 方图',  w: 1080, h: 1080, note: '群公告 / 群头像位' }
  ];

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

  // 栏目预设。{n} 处会替换成用户填的内容
  const TYPES = [
    { key: 'talk',    label: '杂谈',     text: '杂谈',       tone: 'calm' },
    { key: 'sing',    label: '歌回',     text: '歌回',       tone: 'warm' },
    { key: 'game',    label: '游戏',     text: '游戏',       tone: 'main' },
    { key: 'collab',  label: '联动',     text: '联动',       tone: 'hot' },
    { key: 'watch',   label: '观影',     text: '观影',       tone: 'calm' },
    { key: 'draw',    label: '绘画',     text: '绘画',       tone: 'warm' },
    { key: 'hole',    label: '树洞',     text: '树洞',       tone: 'calm' },
    { key: 'captain', label: '舰长',     text: '舰长专场',   tone: 'hot' },
    { key: 'gacha',   label: '盲盒',     text: '盲盒',       tone: 'warm' },
    { key: 'meme',    label: '整活',     text: '整活',       tone: 'hot' },
    { key: 'read',    label: '读文',     text: '读文',       tone: 'calm' },
    { key: 'music',   label: '乐器',     text: '乐器',       tone: 'warm' },
    { key: 'pvp',     label: '水友赛',   text: '水友赛',     tone: 'main' },
    { key: 'challenge', label: '挑战',   text: '挑战',       tone: 'main' },
    { key: 'surprise', label: '突击',    text: '随机掉落',   tone: 'muted' },
    { key: 'rest',    label: '休息',     text: '休息',       tone: 'rest' }
  ];

  // 主题：色板 + 字体 + 背景质感 + 装饰
  const THEMES = [
    {
      id: 'macaron', name: '马卡龙', mood: '软 / 甜 / 治愈',
      bg: '#fdf6f4', bg2: '#f6eef8', ink: '#3f3540', ink2: '#6d6069', ink3: '#a094a0',
      accent: '#d96c86', accent2: '#efb3c2', line: '#e8dce4', chip: '#ffffff',
      radius: 18, pattern: 'dots', font: 'round', deco: true
    },
    {
      id: 'mint', name: '薄荷', mood: '清爽 / 中性',
      bg: '#f2faf7', bg2: '#e8f5f1', ink: '#22343a', ink2: '#4d666e', ink3: '#8ba3aa',
      accent: '#2f9e8f', accent2: '#a7ddd4', line: '#d6e9e4', chip: '#ffffff',
      radius: 14, pattern: 'grid', font: 'round', deco: true
    },
    {
      id: 'ink', name: '墨黑', mood: '冷 / 毒舌 / 高冷',
      bg: '#141417', bg2: '#0d0d10', ink: '#f2f2f4', ink2: '#b4b4bd', ink3: '#71717c',
      accent: '#ff4d6d', accent2: '#8b1f31', line: '#2a2a30', chip: '#1e1e23',
      radius: 6, pattern: 'none', font: 'sans', deco: false
    },
    {
      id: 'neon', name: '霓虹竞技', mood: '硬核 / 竞技',
      bg: '#0b1020', bg2: '#111a33', ink: '#e9f0ff', ink2: '#9fb2d4', ink3: '#5f7091',
      accent: '#38e8c8', accent2: '#1b6f66', line: '#1c2744', chip: '#141d36',
      radius: 4, pattern: 'scan', font: 'mono', deco: false
    },
    {
      id: 'paper', name: '牛皮纸', mood: '文艺 / 生活',
      bg: '#f6f1e6', bg2: '#efe7d6', ink: '#2f2a22', ink2: '#5a5142', ink3: '#958a76',
      accent: '#a8442c', accent2: '#d8b9a8', line: '#ddd2bb', chip: '#fbf7ee',
      radius: 8, pattern: 'paper', font: 'serif', deco: true
    },
    {
      id: 'pop', name: '撞色整活', mood: '搞怪 / 整活',
      bg: '#fffbe8', bg2: '#fff3c4', ink: '#1a1a1a', ink2: '#4a4a4a', ink3: '#8a8a8a',
      accent: '#ff3d3d', accent2: '#ffd400', line: '#e8dcae', chip: '#ffffff',
      radius: 22, pattern: 'burst', font: 'sans', deco: true
    }
  ];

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

  function emptyDay(i) {
    return {
      dow: i,
      time: '',
      type: 'game',
      title: '',
      note: '',
      off: i >= 5,
      highlight: false
    };
  }

  function createWeek(startDate) {
    const monday = mondayOf(startDate || new Date());
    const days = [];
    for (let i = 0; i < 7; i++) days.push(emptyDay(i));
    return {
      version: 1,
      start: isoDate(monday),
      end: isoDate(addDays(monday, 6)),
      title: '本周周表',
      subtitle: '',
      handle: '',
      timezoneNote: '',
      theme: 'macaron',
      layout: 'list',
      accentTarget: 'time',   // time | title —— 强调色只用在一处
      showPortrait: false,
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
      ['',      'rest',      '',                      '',        true,  false],
      ['20:00', 'game',      '新作首发',              '首发',    false, true ],
      ['22:00', 'collab',    '双人联动',              '嘉宾待定', false, false],
      ['20:00', 'captain',   '生日纪念',              '舰长专场', false, true ],
      ['',      'rest',      '',                      '',        true,  false]
    ];
    w.days = seed.map((s, i) => ({
      dow: i, time: s[0], type: s[1], title: s[2],
      note: s[3], off: s[4], highlight: s[5]
    }));
    w.handle = '@你的频道';
    w.subtitle = '固定档：周三 / 周六 20:00';
    w.isDemo = true;
    return w;
  }

  /* ---------------------------------------------------------------- 校验 / 护栏 */

  function typeOf(key) {
    return TYPES.find(t => t.key === key) || TYPES[0];
  }

  function charLen(s) {
    // 中文按 1，英文/数字按 0.55 估算宽度
    let n = 0;
    for (const ch of String(s || '')) {
      n += /[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1 : 0.55;
    }
    return n;
  }

  function dayIssues(day) {
    const out = [];
    const t = typeOf(day.type);
    if (day.off) {
      if (!day.title && t.key !== 'rest') {
        out.push({ level: 'warn', field: 'title', msg: '休息日也要写「休息」，留空会被读成忘记填' });
      }
      return out;
    }
    if (!day.time) out.push({ level: 'error', field: 'time', msg: '没填开播时间' });
    else if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(day.time)) {
      out.push({ level: 'error', field: 'time', msg: '时间格式应为 HH:MM（24 小时制）' });
    }
    if (!day.title) out.push({ level: 'error', field: 'title', msg: '没填内容' });
    else if (charLen(day.title) > GUARD.titleMaxChars) {
      out.push({ level: 'warn', field: 'title', msg: '标题超过 12 字，手机上会被压到看不清' });
    }
    return out;
  }

  function validate(week) {
    const issues = [];
    week.days.forEach((d, i) => {
      dayIssues(d).forEach(x => issues.push(Object.assign({ dow: i }, x)));
    });
    // 全周检查
    const live = week.days.filter(d => !d.off);
    if (live.length === 0) issues.push({ level: 'warn', msg: '整周都是休息，确认一下是不是漏填' });
    if (!week.start) issues.push({ level: 'error', msg: '缺少周次日期，一周后会被当成这周的' });

    // 还在用示范数据：这不是错误，但不该被当成自己的周表发出去
    if (week.isDemo) {
      issues.push({ level: 'warn', msg: '当前是示范内容，把标题和排期换成你自己的' });
    }

    // 标题重复度
    const titles = live.map(d => d.title.trim()).filter(Boolean);
    if (titles.length > 1 && new Set(titles).size === 1) {
      issues.push({ level: 'warn', msg: '七天标题完全一样，可能忘了改' });
    }
    const errors = issues.filter(i => i.level === 'error').length;
    return { issues, errors, ok: errors === 0 };
  }

  /* ---------------------------------------------------------------- 布局计算 */

  /**
   * 计算单尺寸的排版盒子。返回的是「该尺寸的真实像素」坐标。
   * 每个尺寸都重新排一次版（不是缩放），所以 16:9 与 4:5 的行高、字号、
   * 立绘位置都各自成立。
   */
  function computeBox(sizeId, week) {
    const size = SIZES.find(s => s.id === sizeId) || SIZES[0];
    const W = size.w, H = size.h;
    const ratio = H / W;
    // 4:5 / 1:1 / 9:16 归为竖向；16:9 为横向
    const isPortrait = ratio > 0.85;

    // 横向留白按宽度算，纵向留白按高度算——两者不能混
    const padX = Math.round(W * (isPortrait ? 0.058 : 0.055));
    const padY = Math.round(H * 0.046);
    const contentW = W - padX * 2;
    const contentH = H - padY * 2;

    // 头部：横向按高度两成，竖向收紧到 12%（否则 9:16 会白掉一大块）
    const headerH = Math.round(isPortrait
      ? Math.min(contentH * 0.12, H * 0.085)
      : Math.min(contentH * 0.20, W * 0.17));

    const wantsPortrait = !!week.showPortrait && week.layout !== 'card';
    let portraitW = 0, portraitH = 0;
    let tableW = contentW, tableH = contentH - headerH;

    if (wantsPortrait && !isPortrait) {
      // 横版：立绘靠右，占内容宽 34%
      portraitW = Math.round(contentW * 0.34);
      const gap = Math.round(contentW * 0.028);
      tableW = contentW - portraitW - gap;
    } else if (wantsPortrait && isPortrait) {
      // 竖版：立绘在头部下方横置
      portraitH = Math.round(contentH * 0.24);
      tableH = contentH - headerH - portraitH - Math.round(padY * 0.6);
    }

    const rows = 7;
    const rowGap = Math.round(isPortrait
      ? H * (week.layout === 'card' ? 0.016 : 0.006)
      : H * (week.layout === 'card' ? 0.024 : 0.011));
    const rowH = Math.max(20, Math.floor((tableH - rowGap * (rows - 1)) / rows));

    // 字号：以 1920 宽为基准，按宽度等比缩放；竖向版给 1.32 倍补偿
    // （竖向画布窄而高，字太小在手机上吃亏）
    const k = (W / 1920) * (isPortrait ? 1.32 : 1);
    const R = n => Math.round(n * k);

    return {
      sizeId: size.id, size,
      designW: W, designH: H, scale: 1,
      isPortrait, W, H,
      padX, padY, contentW, contentH,
      headerH,
      tableTop: padY + headerH + (wantsPortrait && isPortrait ? portraitH + Math.round(padY * 0.6) : 0),
      tableW, tableH,
      portraitW, portraitH,
      hasPortrait: wantsPortrait,
      rows, rowGap, rowH,
      font: { title: R(104), time: R(68), body: R(56), day: R(50), note: R(38) }
    };
  }

  /* ---------------------------------------------------------------- 文案生成 */

  function pad2(n) { return String(n).padStart(2, '0'); }

  function dateRangeText(week) {
    if (!week.start) return '';
    const s = new Date(week.start + 'T00:00:00');
    const e = new Date(week.end + 'T00:00:00');
    const sameMonth = s.getMonth() === e.getMonth();
    return sameMonth
      ? `${s.getMonth() + 1}.${pad2(s.getDate())} – ${pad2(e.getDate())}`
      : `${s.getMonth() + 1}.${pad2(s.getDate())} – ${e.getMonth() + 1}.${pad2(e.getDate())}`;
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
    const lines = [];
    lines.push(`【${range} 周表】`);
    if (week.subtitle) lines.push(week.subtitle);
    lines.push('');

    const highlights = [];
    week.days.forEach((d, i) => {
      const t = typeOf(d.type);
      if (d.off) {
        lines.push(`${WEEKDAY_FULL[i]}　休息`);
        return;
      }
      const ttl = d.title || t.text;
      const note = d.note ? `（${d.note}）` : '';
      lines.push(`${WEEKDAY_FULL[i]}　${d.time}　${t.text} · ${ttl}${note}`);
      if (d.highlight) highlights.push(`${WEEKDAY_FULL[i]} ${ttl}`);
    });

    if (highlights.length) {
      lines.push('');
      lines.push('本周看点：' + highlights.join(' / '));
    }

    const offDays = week.days.filter(d => d.off).map((d, i) => WEEKDAY_FULL[d.dow]);
    if (offDays.length) {
      lines.push('');
      lines.push(`休息：${offDays.join('、')}，别扑空～`);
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

  function loadAll() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (e) { return []; }
  }

  function saveAll(list) {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      return raw ? JSON.parse(raw) : { lastSize: '16x9' };
    } catch (e) { return { lastSize: '16x9' }; }
  }

  function saveSettings(s) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  }

  /* ---------------------------------------------------------------- 导出 */
  const api = {
    WEEKDAY, WEEKDAY_FULL, SIZES, LAYOUTS, TYPES, THEMES, FONT_STACK, GUARD,
    isoDate, mondayOf, addDays, shortDate,
    createWeek, demoWeek, emptyDay,
    typeOf, charLen, validate, dayIssues,
    computeBox, dateRangeText, weekNumber, buildPost,
    loadAll, saveAll, loadSettings, saveSettings,
    STORE_KEY, SETTINGS_KEY
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Core = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);