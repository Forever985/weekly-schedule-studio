#!/usr/bin/env node
/* ============================================================================
 * gen-schema.js —— 从 core.js 生成机器可读的 schema
 *
 * --- 为什么是"生成"而不是"手写一份 JSON" ---
 *
 * 手写一份 schema 放在仓库里，第一周是对的，第二周就开始腐烂：
 * 加了栏目类型忘了加进 schema、改了尺寸忘了改文档、删了主题 schema 里还留着。
 * 而 schema 腐烂的后果比代码腐烂更糟 —— 代码错了测试会红，
 * schema 错了没有测试会红，只会有一个 AI 或一个人照着错的说明写错文件，
 * 然后在真机上看到一张莫名其妙的图。
 *
 * 所以：**凡是能从代码抽的，一律抽**。
 * 这个脚本只做两件事：
 *   ① 把 core.js 里已有的常量原样搬过来（枚举值、默认值、约束上限）
 *   ② 补上代码里没有、但对"照着写一个 week.json"必需的语义说明
 *
 * 第二件事是手写文案，它不会因为代码改动而失效（说明的是"字段是什么意思"，
 * 不是"有哪些合法值"）。真正会漂的那部分全部来自 require('./web/js/core.js')。
 *
 * --- 怎么防止漂移 ---
 *
 * tools/doc-schema.js 会重新跑一遍生成逻辑，和磁盘上的 schema 逐字节比对。
 * 改了 core.js 忘了重新生成 → 断言直接红。见那条测试里的说明。
 *
 * 用法：
 *   node tools/gen-schema.js            # 写入 schema/week-model.json
 *   node tools/gen-schema.js --check    # 只比对，不写（CI / 测试用）
 * ==========================================================================*/
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const C = require(path.join(ROOT, 'web', 'js', 'core.js'));

const OUT_DIR = path.join(ROOT, 'schema');
const OUT_FILE = path.join(OUT_DIR, 'week-model.json');

/* ---------------------------------------------------------------- 枚举抽取 */

const pick = (obj, keys) => {
  const out = {};
  keys.forEach(k => { if (obj[k] !== undefined) out[k] = obj[k]; });
  return out;
};

/** 文档类型 → 精简成"写文件时需要知道的" */
function docTypes() {
  return C.DOC_TYPES.map(d => ({
    key: d.key,
    label: d.label,
    desc: d.desc,
    rows: d.rows,
    time: !!d.time,
    labelKind: d.labelKind,
    requireAll: !!d.requireAll,
    defaultTitle: d.title,
    subtitleHint: d.subtitleHint || '',
    rowLabel: d.blockLabel,
    presets: d.presets || [],
    defaultTheme: d.theme,
    defaultLayout: d.layout
  }));
}

/** 栏目（每天的"形态"） */
function types() {
  return C.TYPES.map(t => ({
    key: t.key,
    label: t.label,
    drawsAs: t.text,
    tone: t.tone,
    freq: t.freq,
    // lost: 已被弱化但仍接受（兼容老数据）
    legacy: !!t.lost
  }));
}

/** 整周活动 */
function events() {
  return C.EVENTS.map(e => ({
    key: e.key,
    label: e.label,
    drawsAs: e.text,
    arc: !!e.arc,
    // custom: 图上不画固定文字，必须自己填 customText
    needsCustomText: !!e.custom
  }));
}

/** 礼物层级 */
function giftTiers() {
  return C.GIFT_TIERS
    .slice()
    .sort((a, b) => a.order - b.order)
    .map(t => ({ key: t.key, label: t.label, drawsAs: t.text }));
}

/** 尺寸 */
function sizes() {
  return C.SIZES.map(s => ({
    id: s.id,
    label: s.label,
    shape: s.shape,
    base: { w: s.w, h: s.h },
    use: s.use,
    note: s.note,
    grows: true   // 全部尺寸都会按内容自动向下延展
  }));
}

/** 主题（只给 id/名字/风格，色值不写死——它们由 resolveColors 派生） */
function themes() {
  return C.THEMES.map(t => ({
    id: t.id,
    name: t.name,
    mood: t.mood,
    pattern: t.pattern,
    radius: t.radius,
    font: t.font
  }));
}

function layouts() {
  return C.LAYOUTS.map(l => ({
    id: l.id,
    name: l.name,
    desc: l.desc,
    best: l.best
  }));
}

function colorSlots() {
  return C.COLOR_SLOTS.map(s => ({
    key: s.key,
    label: s.label,
    hint: s.hint,
    // 主题里没有这个键时继承谁（见 core 的 DEFAULT_OF）
    inherits: C.DEFAULT_OF[s.key] || null
  }));
}

function blockKinds() {
  return Object.keys(C.BLOCK_KINDS).map(k => ({
    kind: k,
    label: C.BLOCK_KINDS[k].label,
    single: !!C.BLOCK_KINDS[k].single,
    weight: C.BLOCK_KINDS[k].weight
  }));
}

function weightLevels() {
  return C.WEIGHT_LEVELS.map(l => ({ id: l.id, label: l.label, weight: l.w }));
}

function textPresets() {
  return C.TEXT_PRESETS.map(p => ({
    key: p.key,
    label: p.label,
    title: p.title,
    tone: p.tone,
    weight: p.weight
  }));
}

/* ------------------------------------------------------- 结构（字段说明） */

/*
 * 这一段是手写的，因为它说的是"字段是什么意思"，不是"有哪些合法值"。
 * 代码改动不会让"title 是什么"过期，但会让"有哪些 type"过期 ——
 * 后者全部从上面抽，不在这里。
 *
 * 每个字段：type / required / default / 说明。
 * 说明写得尽量像人话，因为这份 schema 的第一读者是 AI。
 */
function fields() {
  return {
    week: {
      version: { type: 'number', default: C.DATA_VERSION, note: '数据版本。不要改，导入时会自动迁移。' },
      doc: { type: 'string', required: true, enumSource: 'docTypes', note: '文档类型。决定行数、是否有时间列、默认标题。' },
      start: { type: 'string', format: 'YYYY-MM-DD', required: true, note: '这一期的第一天（周表是周一）。' },
      end: { type: 'string', format: 'YYYY-MM-DD', note: '这一期的最后一天。由 start + 行数推算，写错会在自检里被指出来。' },
      title: { type: 'string', note: '图上顶部那行大标题。' },
      subtitle: { type: 'string', note: '标题下面那行小字，通常是固定档位说明。' },
      handle: { type: 'string', note: '署名 / 频道号，画在右下。' },
      timezoneNote: { type: 'string', note: '时区角注，例如「时间为 UTC+8」。' },
      theme: { type: 'string', enumSource: 'themes', note: '主题 id。' },
      layout: { type: 'string', enumSource: 'layouts', note: '版式 id。' },
      accentTarget: { type: 'string', enum: ['time', 'title'], note: '【已废弃】旧字段，仅为兼容老数据保留。想让时间换个颜色请用 colors.time。' },
      colors: { type: 'object', keyedBy: 'colorSlots', valueFormat: '#rrggbb', note: '单项颜色覆盖。空对象 = 全用主题默认。只需要写想改的那几项。' },
      darkBase: { type: 'boolean', default: false, note: '一键配色的推导方向（往深底还是浅底推）。只是给界面上那五个色点用的，不直接改颜色。' },
      showPortrait: { type: 'boolean', default: false, note: '是否显示立绘位。' },
      portraitDataUrl: { type: 'string', format: 'data:image/…;base64,…', note: '立绘图片本身。自动压缩到长边 1200，压缩后仍超 3.2MB 会被拒绝。建议透明底 PNG。' },
      portraitScale: { type: 'number', default: 1, min: 0.7, max: 1.4, note: '立绘占多大。1 是默认（横版约内容宽 34%，竖版约内容高 24%）。只在 portraitLayer 为 aside 时会挤窄正文。' },
      portraitSide: { type: 'string', enum: ['left', 'right'], default: 'right', note: '横版时立绘放哪一边。竖版是横置在头部下方，这个字段不起作用。' },
      portraitLayer: {
        type: 'string', enum: ['front', 'behind', 'aside'], default: 'front',
        note: '立绘怎么放。front 压在正文上面（配 portraitOpacity 让字透出来）；behind 垫在正文下面（正文宽度完全不受影响，卡片底会转半透明让立绘透出来）；aside 占一块矩形、正文给它让开（正文会明显变窄，横版 p=1 时只剩 7 个汉字）。只有 aside 会改变排版。'
      },
      portraitOpacity: {
        type: 'number', default: 0.85, min: 0.15, max: 1,
        note: '立绘叠放时的透明度。只在 portraitLayer 为 front / behind 时生效，aside 恒为不透明。拉到 1 会完全盖住底下的正文。'
      },
      /*
       * 背景图。和立绘是两件事 —— 这段说明要写清楚，否则照着 schema 写
       * 文件的人（或 AI）很容易以为「放个立绘就等于有背景了」。
       */
      showBg: { type: 'boolean', default: true, note: '背景图总开关。bgImage 为空时这个开关不起作用。' },
      bgImage: { type: 'string', format: 'data:image/…;base64,…', note: '背景图本身。铺满画布并居中裁切（cover，不拉伸），自动压缩到长边 1920、转 JPEG，压缩后仍超 4.5MB 会被拒绝。与立绘（portraitDataUrl）互相独立。' },
      bgOpacity: { type: 'number', default: 0.55, min: 0, max: 1, note: '背景图自身的不透明度。0.35 左右「有氛围但不抢字」。' },
      bgClarity: { type: 'number', default: 60, min: 0, max: 100, note: '清晰度。100 是原图，越低越糊（内部换算成高斯模糊半径，平方曲线）。' },
      bgDim: { type: 'number', default: 0.35, min: 0, max: 1, note: '压暗强度。在图上再盖一层主题底色，**只压图不压字** —— 照片太花、正文看不清时用这个，不要靠调低 bgOpacity（图淡到能看清字时图也就没了）。' },
      bgFilter: { type: 'string', enumSource: 'bgFilters', default: 'none', note: '滤镜预设。只作用在背景图上，不影响正文。' },
      showStamp: { type: 'boolean', default: true, note: '导出时在图右下角打一行「导出于 2025.12.01 14:30」。文件名里的时间戳不受这个开关影响。' },
      event: { type: 'object|null', fields: 'event', note: '整期维度的活动（生日回之类）。最多一个，可以为 null。' },
      gifts: { type: 'array', items: 'gift', note: '礼物条目。注意：有内容时还需要 blocks 里有一个 kind=gift 的块才会画出来。' },
      blocks: { type: 'array', items: 'block', note: '版面从上到下的区块顺序。排期块（kind=days）必须且只能有一个。' },
      stash: { type: 'object', note: '每种文档类型各自的草稿。正常写文件时留空对象即可，不要手填。' },
      days: { type: 'array', items: 'day', required: true, note: '逐天内容。长度应等于 docTypes[doc].rows（周表是 7）。' }
    },

    day: {
      dow: { type: 'number', 0: '周一', 6: '周日', note: '第几天，从 0 开始。周表里 0=周一。' },
      off: { type: 'boolean', default: false, note: '是否休息。休息的行不画场次内容。' },
      sessions: { type: 'array', items: 'session', note: '这一天的场次，最多 ' + C.MAX_SESSIONS + ' 场。至少留一个（可以是空的），零场次会出问题。' }
    },

    session: {
      time: { type: 'string', format: 'HH:MM', note: '开播时间。不需要时间列的文档类型留空。' },
      endTime: { type: 'string', format: 'HH:MM', note: '下播时间。留空就只画开播。跨零点（23:00→02:00）按正常处理。' },
      type: { type: 'string', enumSource: 'types', note: '栏目形态。' },
      typeText: { type: 'string', note: '自定义栏目名。填了就用它替代 type 的默认文字（比如 type=game 但想写「只狼」）。' },
      title: { type: 'string', note: '这一场的内容标题，是图上最主要那行字。' },
      note: { type: 'string', note: '备注，画在标题旁边的小字。' },
      highlight: { type: 'boolean', default: false, note: '重点场次，会用强调色标出来。' }
    },

    event: {
      key: { type: 'string', enumSource: 'events', note: '活动类型。' },
      dayDow: { type: 'number', 0: '周一', 6: '周日', note: '活动落在第几天。' },
      customText: { type: 'string', note: '自定义活动文字。needsCustomText 为 true 的活动必须填。' },
      note: { type: 'string', note: '活动备注。' }
    },

    gift: {
      tier: { type: 'string', enumSource: 'giftTiers', note: '礼物层级。' },
      item: { type: 'string', note: '礼物内容 / 物品名。' },
      threshold: { type: 'number', default: 0, note: '解锁门槛（几人 / 多少钱）。0 表示无门槛。' },
      deadline: { type: 'string', note: '截止时间，自由文本。' },
      pack: { type: 'string', note: '所属礼包名，用来把几条归成一组。' },
      note: { type: 'string', note: '备注。' }
    },

    block: {
      id: { type: 'string', note: '区块 id。days 块固定叫 "days"，其他随意（不要重复）。' },
      kind: { type: 'string', enumSource: 'blockKinds', note: '区块类型。' },
      title: { type: 'string', note: '区块标题。' },
      body: { type: 'string', note: '正文（仅 kind=text）。空行分段。' },
      tone: { type: 'string', enum: ['plain', 'quote', 'list'], default: 'plain', note: '文本块的呈现风格（仅 kind=text）。' },
      weight: { type: 'number', default: 2, note: '高度权重。值越大这块越高。常用 1.6 / 2.6 / 4.2。' },
      align: { type: 'string', enum: ['left', 'center'], default: 'left', note: '对齐（仅 kind=text）。' },
      showTitle: { type: 'boolean', default: true, note: '是否画区块标题。' }
    }
  };
}

/* ------------------------------------------------------------ 组装 */

function build() {
  const schema = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'wss-week-model',
    title: '周表工坊 / 信息海报工坊 —— 数据文件格式',
    description:
      '这份文件由 tools/gen-schema.js 从 web/js/core.js 自动生成，请勿手改。' +
      '它是"一个 week.json 长什么样"的唯一权威说明，供人和 AI 读写数据文件使用。' +
      '校验命令：node tools/wss.js check <file.json>',
    generated: {
      by: 'tools/gen-schema.js',
      // 不放时间戳：同一个 core.js 必须生成字节完全相同的文件，
      // 否则"防漂移"那条断言会因为每次生成的时间不同而永远失败。
      from: 'web/js/core.js',
      note: '枚举与默认值全部从代码抽取；fields 里的文字说明是手写的语义描述。'
    },

    /* ---- 枚举：全部来自 core.js ---- */
    enums: {
      docTypes: docTypes(),
      types: types(),
      events: events(),
      giftTiers: giftTiers(),
      sizes: sizes(),
      themes: themes(),
      layouts: layouts(),
      colorSlots: colorSlots(),
      blockKinds: blockKinds(),
      /*
       * 背景图滤镜。这里只暴露 id 和中文名，**不暴露 css**：
       * css 是实现细节（`saturate(0.72) brightness(1.04)`），
       * 写进 schema 就等于承诺它可以手填 —— 而手填一段
       * 任意 CSS 到 ctx.filter 是不可控的（写错一个字符整张图就不画了）。
       * 想加滤镜就改 core.js 的 BG_FILTERS，那才是唯一入口。
       */
      bgFilters: C.BG_FILTERS.map(f => ({ id: f.id, name: f.name })),
      weightLevels: weightLevels(),
      textPresets: textPresets(),
      durations: C.DUR_PRESETS
    },

    /* ---- 约束：从代码里的常量抽，不手抄 ---- */
    limits: {
      maxSessionsPerDay: C.MAX_SESSIONS,
      minRows: C.MIN_ROWS,
      maxRows: C.MAX_ROWS,
      maxGrow: C.MAX_GROW,
      note: 'maxGrow 是画布自动延展的上限（基准高度的倍数）。到顶了图上会提示换尺寸。'
    },

    /* ---- 字段说明 ---- */
    fields: fields(),

    /* ---- 写文件的最小步骤 ---- */
    howto: [
      '1. 先看 enums.docTypes 决定 doc，看 enums.sizes 决定用哪张画布。',
      '2. 用 examples 里的样例当骨架（node tools/wss.js example weekly）。',
      '3. days 的长度必须等于该 doc 的 rows。每至少一个 sessions 项。',
      '4. 写完后跑 node tools/wss.js check my.json —— 它会用产品自身的校验器检查，不是另写一套。',
      '5. 导入：软件左下角「导入 JSON」。导出：先用「导出 JSON」拿一份真实的当前数据当参考。'
    ],

    /* ---- 常见错法：这些是真实踩过的 ---- */
    pitfalls: [
      {
        wrong: 'days 塞了 5 天，但 doc 是 weekly（要 7 天）',
        why: '排期行数由文档类型定义，不是由数组长度决定。少写会补空行，多写的会被丢掉。'
      },
      {
        wrong: 'day.sessions 写成 []（空数组）',
        why: '一天至少要有一个 session 对象（字段可以全空）。零场次会让「加一场」算出第 0 场。'
      },
      {
        wrong: '把 time 写成 "8:00" 或 "20点"',
        why: '要 HH:MM 两位。写成 "8:00" 解析会失败，图上就是空白。'
      },
      {
        wrong: '想要礼物区，只填了 gifts 没加 kind=gift 的 block',
        why: 'gifts 是数据，blocks 是版面顺序。没有那个块就不会画出来。'
      },
      {
        wrong: '想改时间颜色，去写 accentTarget',
        why: 'accentTarget 是已废弃的旧字段。用 colors: { "time": "#ffcc00" }。'
      },
      {
        wrong: 'colors 里写了 { "timeColor": "#fff" } 这种不存在的键',
        why: '只认 enums.colorSlots 里那 10 个 key，拼错的会被静默忽略（表现是"改了没反应"）。'
      },
      {
        wrong: 'event.key 用了 needsCustomText 的活动却没填 customText',
        why: '粉丝里程碑 / 舰队里程碑 / 平台赛事在图上不画固定文字，必须自己填。'
      }
    ]
  };

  return schema;
}

/* ------------------------------------------------------------ 样例生成 */

/*
 * 样例也是"算"出来的，不是手写的 JSON 字面量。
 * 手写样例的问题：core 加了字段，样例不会自动补，新人（或 AI）
 * 照着样例写就会漏字段。这里用 createWeek() 起手，天然是最新的。
 *
 * --- 但必须**确定**，不能每次生成都不一样 ---
 *
 * addTextBlock / ensureGiftBlock 给的 id 是 'b' + Date.now() + 序号。
 * 直接照抄进样例，每跑一次生成器就产出一个新文件：
 *   · schema/examples/*.json 在 git 里每次都显示"改过"，实际什么都没变
 *   · "防漂移"断言（重新生成后逐字节比对）永远红，
 *     而它红了以后人的第一反应是"关掉这条烦人的检查"，防线就没了
 *
 * 样例是给人看格式的，id 只要唯一、合法即可，不需要真的随机。
 * 所以生成完之后把非 days 块的 id 改成稳定值。
 */
function example(docKey) {
  const doc = C.docOf(docKey);
  const w = C.createWeek(new Date(2026, 11, 7), doc.key);

  /*
   * 按文档类型填一点像样的内容，让样例能直接导出成一张像样的图。
   *
   * 每行：[开播, 下播, type, typeText, 标题, 备注, highlight]
   *
   * typeText 那一格是给"这个类型但想换个说法"用的 —— 公告里想写
   * 「公告」两个字的标签，正确做法是 type:'talk' + typeText:'公告'，
   * 而不是编一个 type:'notice'。后者以前真写进过这里，结果是
   * 生成的样例自带一个不存在的枚举值，任何人拿它当底稿都会踩坑。
   * highlight 同理是布尔标记，不是栏目。
   */
  const DEMO = {
    weekly: [
      ['20:00', '21:00', 'talk', '', '上周回顾 + 下周规划', '', false],
      ['20:00', '22:00', 'sing', '', '点歌开放', '', false],
      ['', '', 'rest', '', '休息', '', false],
      ['20:00', '23:00', 'game', '', '新作首发', '首发', true],
      ['22:00', '23:30', 'collab', '', '双人联动', '嘉宾待定', false],
      ['20:00', '23:00', 'talk', '', '生日回 · 一起过', '生日回', true],
      ['', '', 'rest', '', '休息', '', false]
    ],
    notice: [
      ['', '', 'talk', '公告', '下周起周三档改为 21:00', '重要', false],
      ['', '', 'talk', '', '设备维护，周四可能延后', '', false],
      ['', '', 'talk', '公告', '生日回时间确定在周六', '', false],
      ['', '', 'talk', '', '新企划投票在动态里', '', false]
    ],
    promo: [
      ['20:00', '23:00', 'game', '', '新作首发直播', '当天', true],
      ['20:00', '21:00', 'talk', '', '抽奖：限定周边 3 份', '门槛 10 人', false],
      ['19:00', '20:00', 'talk', '', '参与方式见动态', '', false],
      ['21:00', '22:00', 'talk', '', '合作方：某某工作室', '', false]
    ],
    life: [
      ['', '', 'talk', '', '最近在补《某某》', '', false],
      ['', '', 'talk', '', '换了新麦克风', '', false],
      ['', '', 'talk', '', '想试试晨间杂谈', '', false],
      ['', '', 'talk', '', '谢谢你们还在', '', false]
    ],
    list: [
      ['', '', 'game', '', '《某某》二周目', '进度 3/10', false],
      ['', '', 'game', '', '《某某某》全成就', '差 2 个', false],
      ['', '', 'watch', '', '新番追看清单', '4 部', false],
      ['', '', 'sing', '', '想练的歌', '5 首', false],
      ['', '', 'draw', '', '约稿排期', '2 张', false],
      ['', '', 'talk', '', '杂项待办', '', false]
    ]
  };

  const seed = DEMO[doc.key] || DEMO.weekly;
  w.days.forEach((d, i) => {
    const s = seed[i];
    if (!s) return;
    d.off = s[2] === 'rest';
    d.sessions = [{
      time: s[0], endTime: s[1], type: s[2], typeText: s[3],
      title: s[4], note: s[5], highlight: !!s[6]
    }];
  });

  w.handle = '@你的频道';
  w.subtitle = doc.subtitleHint || '';

  // 周表给一个活动和一块文本
  if (doc.key === 'weekly') {
    w.event = { key: 'birthday', dayDow: 5, customText: '', note: '' };
    w.gifts = [
      { tier: 'captain', item: '生日限定舰长礼', threshold: 0, deadline: '', pack: '生日回礼包', note: '' }
    ];
    const t = C.addTextBlock(w, 'talk');
    t.title = '主播想说的话';
    t.body = '这周有点感冒，声音可能不太稳，大家见谅。\n周末想聊聊新企划，也想听听你们的想法。';
    C.ensureGiftBlock(w);
  }

  // 把随机 id 换成稳定 id，让生成结果可复现（见上面那段说明）
  let seq = 0;
  w.blocks.forEach(b => {
    if (b.kind === 'days') { b.id = 'days'; return; }
    seq += 1;
    b.id = 'blk' + seq;
  });

  return C.migrateWeek(JSON.parse(JSON.stringify(w)));
}

/* ------------------------------------------------------------ 主流程 */

function main() {
  const checkOnly = process.argv.indexOf('--check') >= 0;
  const json = JSON.stringify(build(), null, 2) + '\n';

  if (checkOnly) {
    let disk = '';
    try { disk = fs.readFileSync(OUT_FILE, 'utf8'); } catch (e) { disk = ''; }
    if (disk === json) {
      console.log('schema 与 core.js 一致。');
      return 0;
    }
    console.log('schema 与 core.js 不一致 —— core.js 改过但没重新生成 schema。');
    console.log('修法：node tools/gen-schema.js');
    return 1;
  }

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, json, 'utf8');

  // 顺手把五个文档类型的样例也写出去，AI 可以直接拿
  const exDir = path.join(OUT_DIR, 'examples');
  if (!fs.existsSync(exDir)) fs.mkdirSync(exDir, { recursive: true });
  C.DOC_TYPES.forEach(d => {
    fs.writeFileSync(
      path.join(exDir, d.key + '.json'),
      JSON.stringify(example(d.key), null, 2) + '\n',
      'utf8'
    );
  });

  const kb = (Buffer.byteLength(json, 'utf8') / 1024).toFixed(1);
  console.log(`schema/week-model.json  ${kb} KB`);
  console.log(`schema/examples/*.json   ${C.DOC_TYPES.length} 个（${C.DOC_TYPES.map(d => d.key).join(', ')}）`);
  return 0;
}

if (require.main === module) process.exit(main());

module.exports = { build, example };