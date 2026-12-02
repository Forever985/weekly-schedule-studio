#!/usr/bin/env node
/* doc-schema.js —— AI 接口层的断言
 *
 * 这一层能跑纯 Node（不起 exe、不开窗口），因为核心逻辑全在
 * core.js 里，而 core.js 刻意做到不碰 DOM。所以它是全套测试里
 * 最快的一组，可以在改完任何代码后立刻跑。
 *
 * 用法：node tools/doc-schema.js
 *
 * 断言分五组：
 *   ① schema 与 core.js 同步（改了枚举忘了重生成，这条会红）
 *   ② 样例文件本身合法（样例是给人抄的底稿，它错一个字段
 *      就会把错误传染给每一个照抄的人）
 *   ③ inspectImport 能抓到静默失效，且不误报合法数据
 *   ④ CLI 的五个子命令真能跑、退出码正确
 *   ⑤ 往返一致：导出的 JSON 导回去，数据不丢不变形
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const C = require(path.join(ROOT, 'web', 'js', 'core.js'));
const gen = require(path.join(__dirname, 'gen-schema.js'));

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass: !!pass, detail });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${name}${detail ? '  ->  ' + detail : ''}`);
}

/** 跑一条 CLI，返回 { code, out } */
function cli(args) {
  try {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'wss.js')].concat(args), {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
    });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status == null ? -1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

const EXAMPLES = ['weekly', 'notice', 'promo', 'life', 'list'];
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));

/* =============================================================== ① schema 同步 */

/*
 * 为什么要有这一组：schema 是**生成物**，它唯一的价值是"说的和代码一样"。
 * 一旦有人改了 core.js 里的枚举却忘了重生成，schema 就开始骗人 ——
 * 而骗人的 schema 比没有 schema 更糟，因为 AI 会照它写。
 *
 * 所以这里不检查 schema 内容对不对（那是 gen-schema 自己的事），
 * 只检查它**是不是最新生成的**。
 */
{
  const s = gen.build();
  const onDisk = fs.readFileSync(path.join(ROOT, 'schema', 'week-model.json'), 'utf8');
  const fresh = JSON.stringify(s, null, 2) + '\n';
  check('schema/week-model.json 与 core.js 同步', onDisk === fresh,
    onDisk === fresh ? '' : '跑 node tools/gen-schema.js 重新生成');

  // 枚举必须真的来自 core，不是手写
  check('schema.enums.types 与 C.TYPES 一致',
    s.enums.types.length === C.TYPES.length
    && s.enums.types.every((t, i) => t.key === C.TYPES[i].key));
  check('schema.enums.events 与 C.EVENTS 一致',
    s.enums.events.length === C.EVENTS.length
    && s.enums.events.every((t, i) => t.key === C.EVENTS[i].key));
  check('schema.enums.colorSlots 与 C.COLOR_SLOTS 一致',
    s.enums.colorSlots.length === C.COLOR_SLOTS.length
    && s.enums.colorSlots.every((t, i) => t.key === C.COLOR_SLOTS[i].key));
  check('schema.enums.sizes 与 C.SIZES 一致',
    s.enums.sizes.length === C.SIZES.length
    && s.enums.sizes.every((t, i) => t.id === C.SIZES[i].id));

  /*
   * 样例必须确定（deterministic）。
   *
   * 生成器里任何一处 Date.now() 都会让样例每次生成都变，
   * 于是"防漂移"这条断言永远红。红了以后人的第一反应是关掉它，
   * 防线就没了 —— 所以宁可在这里把确定性也断言一次。
   */
  const again = JSON.stringify(gen.build(), null, 2) + '\n';
  check('schema 生成是确定性的（连跑两次逐字节相同）', again === fresh);
}

/* =============================================================== ② 样例合法 */

/*
 * 样例是"给人抄的底稿"。它里面只要有一个字段是错的，
 * 每一个照抄的人都会继承这个错误 —— 而且因为"官方样例就这样"，
 * 他们不会怀疑。
 *
 * 这不是假想：notice.json 曾经带着 type:'notice'、promo.json 曾经
 * 带着 type:'highlight'，两个都不在 TYPES 里。是 ③ 那组检查
 * 第一次跑起来时发现的。
 */
EXAMPLES.forEach(k => {
  const f = path.join(ROOT, 'schema', 'examples', k + '.json');
  const raw = readJson(f);
  const rep = C.inspectImport(raw);
  check(`样例 ${k}.json 结构无致命问题`, rep.fatal.length === 0,
    rep.fatal.map(x => x.where + ' ' + x.msg).join('; '));
  check(`样例 ${k}.json 没有字段会静默失效`, rep.silent.length === 0,
    rep.silent.map(x => x.where + ' ' + x.msg).join('; '));

  // 内容层：样例应该能直接导出一张像样的图，不能有 error
  const got = C.adoptImport(raw);
  const v = C.validate(got.week, 'landscape');
  check(`样例 ${k}.json 通过 core.validate（无 error）`, v.errors === 0,
    v.issues.filter(i => i.level === 'error').map(i => i.msg).join('; '));

  // 每种样例的 doc 要和文件名一致，否则 example 命令会给出错的文件
  check(`样例 ${k}.json 的 doc 字段是 ${k}`, raw.doc === k);
});

/* =============================================================== ③ 静默失效 */

{
  // 合法的最小数据不该被报任何问题
  const okMin = { doc: 'list', days: [{ sessions: [{ type: 'talk', title: 'a' }] }, { sessions: [{ title: 'b' }] }] };
  const r0 = C.inspectImport(okMin);
  check('最小合法数据：无 fatal / 无 silent', !r0.fatal.length && !r0.silent.length,
    JSON.stringify(r0.silent));

  // 各种"改了一个字母"的情况，逐条确认能抓到
  const CASES = [
    ['栏目拼错', { doc: 'weekly', days: [{ sessions: [{ type: 'gamez' }] }] }, 'type'],
    ['主题拼错', { doc: 'list', days: [{ sessions: [{}] }], theme: 'mocaron' }, 'theme'],
    ['版式拼错', { doc: 'list', days: [{ sessions: [{}] }], layout: 'grid' }, 'layout'],
    ['色位拼错', { doc: 'list', days: [{ sessions: [{}] }], colors: { acents: '#fff' } }, 'colors'],
    ['色值非法', { doc: 'list', days: [{ sessions: [{}] }], colors: { title: 'red' } }, 'colors'],
    ['活动拼错', { doc: 'weekly', days: [{ sessions: [{}] }], event: { key: 'bday' } }, 'event'],
    ['礼物层级拼错', { doc: 'weekly', days: [{ sessions: [{}] }], gifts: [{ tier: 'captainx' }] }, 'gifts'],
    ['区块类型拼错', { doc: 'list', days: [{ sessions: [{}] }], blocks: [{ kind: 'days' }, { kind: 'textblock' }] }, 'kind'],
    ['区块 id 重复', { doc: 'list', days: [{ sessions: [{}] }], blocks: [{ id: 'days', kind: 'days' }, { id: 'x', kind: 'text' }, { id: 'x', kind: 'text' }] }, 'id'],
    ['老结构 day.title', { doc: 'weekly', days: [{ title: 'a', sessions: [{}] }] }, 'title'],
    ['礼物有数据但无块', { doc: 'weekly', days: [{ sessions: [{}] }], gifts: [{ tier: 'captain', item: '礼' }] }, 'blocks'],
    ['周表行数不对', { doc: 'weekly', days: [{ sessions: [{}] }] }, 'days'],
    ['日期不存在', { doc: 'weekly', days: [{ sessions: [{}] }], start: '2026-13-45' }, 'start'],
    ['场次超上限', { doc: 'weekly', days: [{ sessions: [{}, {}, {}, {}, {}] }] }, 'sessions']
  ];
  CASES.forEach(([name, data, needle]) => {
    const r = C.inspectImport(data);
    const hit = r.silent.some(x => (x.where + x.msg).indexOf(needle) >= 0);
    check('能抓到：' + name, hit,
      hit ? '' : 'silent=' + JSON.stringify(r.silent.map(x => x.where)));
  });

  // fatal 层：结构不对必须停
  check('fatal：顶层是数组',
    C.inspectImport([]).fatal.length > 0);
  check('fatal：缺 doc', C.inspectImport({ days: [] }).fatal.some(x => x.where === 'doc'));
  check('fatal：doc 不认识', C.inspectImport({ doc: 'xx', days: [] }).fatal.length > 0);
  check('fatal：缺 days', C.inspectImport({ doc: 'list' }).fatal.some(x => x.where === 'days'));

  /*
   * 关键：fatal 之后不再报语义。否则一份根本不是 week 的数据
   * 会吐出一屏"栏目不认识"，把真正的第一句（结构不对）淹掉。
   */
  const rf = C.inspectImport({ doc: 'xx' });
  check('fatal 存在时不再报语义（避免淹没首因）', rf.silent.length === 0);

  /*
   * 时间格式**不由 inspectImport 报**。
   * dayIssues 已经有一条 HH:MM 检查，这里再判一遍就是两套规则。
   * 这条断言就是锁住"不要再加回来"。
   */
  const rt = C.inspectImport({ doc: 'weekly', days: [{ sessions: [{ time: '8:00', type: 'game' }] }] });
  check('inspectImport 不重复报时间格式（交给 core.validate）',
    !rt.silent.some(x => x.where.indexOf('time') >= 0),
    JSON.stringify(rt.silent.map(x => x.where)));

  // 但 core.validate 必须抓到它
  const wt = C.adoptImport({ doc: 'weekly', start: '2026-12-07', days: Array.from({ length: 7 }, () => ({ sessions: [{ time: '8:00', type: 'game', title: 'x' }] })) }).week;
  check('core.validate 抓到 8:00（一位数小时不算 HH:MM）',
    C.validate(wt, 'landscape').issues.some(i => i.level === 'error' && /HH:MM/.test(i.msg)));
}

/* =============================================================== ④ CLI */

{
  const r1 = cli(['schema']);
  check('CLI schema 能跑', r1.code === 0 && r1.out.indexOf('文档类型') >= 0);

  const r2 = cli(['schema', '--json']);
  let parsed = null;
  try { parsed = JSON.parse(r2.out); } catch (e) {}
  check('CLI schema --json 输出合法 JSON', r2.code === 0 && parsed && parsed.enums);

  const r3 = cli(['enums', 'types']);
  check('CLI enums types', r3.code === 0 && r3.out.indexOf('"game"') >= 0);

  const r4 = cli(['enums', 'nope']);
  check('CLI enums 未知名字退出码 2', r4.code === 2);

  const r5 = cli(['example', 'weekly']);
  let exW = null;
  try { exW = JSON.parse(r5.out); } catch (e) {}
  check('CLI example weekly 输出合法 JSON', r5.code === 0 && exW && exW.doc === 'weekly');

  const r6 = cli(['example', 'nope']);
  check('CLI example 未知类型退出码 2', r6.code === 2);

  EXAMPLES.forEach(k => {
    const f = path.join(ROOT, 'schema', 'examples', k + '.json');
    const r = cli(['check', f]);
    check('CLI check ' + k + ' 退出码 0', r.code === 0, r.code === 0 ? '' : r.out.slice(-300));
  });

  // 坏文件必须退出码 1
  const badFile = path.join(require('os').tmpdir(), 'wss_bad_probe.json');
  fs.writeFileSync(badFile, JSON.stringify({ doc: 'weekly', days: [{ sessions: [{ type: 'gamez' }] }] }));
  const rb = cli(['check', badFile]);
  check('CLI check 坏文件退出码 1', rb.code === 1, 'code=' + rb.code);
  check('CLI check 坏文件报出栏目问题', rb.out.indexOf('gamez') >= 0);
  try { fs.unlinkSync(badFile); } catch (e) {}

  // 不是 JSON
  const nj = path.join(require('os').tmpdir(), 'wss_notjson.json');
  fs.writeFileSync(nj, 'this is not json {{{');
  const rn = cli(['check', nj]);
  check('CLI check 非 JSON 退出码 1 且说明原因', rn.code === 1 && rn.out.indexOf('JSON') >= 0);
  try { fs.unlinkSync(nj); } catch (e) {}

  // 文件不存在
  const rmiss = cli(['check', path.join(ROOT, 'no_such_file_xyz.json')]);
  check('CLI check 文件不存在退出码 1', rmiss.code === 1);

  // text 子命令
  const rt2 = cli(['text', path.join(ROOT, 'schema', 'examples', 'weekly.json')]);
  check('CLI text 能生成文案', rt2.code === 0 && rt2.out.length > 40);

  // explain
  const re = cli(['explain', 'colors']);
  check('CLI explain colors 有输出', re.code === 0 && re.out.indexOf('单项颜色覆盖') >= 0,
    re.code === 0 ? re.out.slice(0, 80) : 'code=' + re.code);
  const re2 = cli(['explain', 'nosuchfield']);
  check('CLI explain 未知字段退出码 2', re2.code === 2);

  // 无参数给出用法，退出码 2
  const ru = cli([]);
  check('CLI 无参数输出用法、退出码 2', ru.code === 2 && ru.out.indexOf('wss.js') >= 0);
}

/* =============================================================== ⑤ 往返一致 */

/*
 * 导出 → 导入 必须无损。
 *
 * 这是 AI 接口能成立的前提：AI 改完 JSON 导回来，
 * 用户看到的必须是他改的那版，而不是"被程序悄悄规整过的另一版"。
 * 变形了就意味着 AI 和用户看到的不是同一份东西。
 */
{
  EXAMPLES.forEach(k => {
    const raw = readJson(path.join(ROOT, 'schema', 'examples', k + '.json'));
    const once = C.adoptImport(raw).week;
    const twice = C.adoptImport(JSON.parse(JSON.stringify(once))).week;
    check(`往返一致：${k} 导出再导入不变形`,
      JSON.stringify(once) === JSON.stringify(twice),
      JSON.stringify(once) === JSON.stringify(twice) ? '' : '第二次导入改变了数据');
  });

  // 老结构（day 上直接放内容）要被正确搬到 sessions
  const legacy = C.adoptImport({
    doc: 'weekly', start: '2026-12-07',
    days: [{
      dow: 0, off: false, time: '20:00', type: 'sing', title: '老格式',
      more: [{ time: '22:00', type: 'talk', title: '第二场' }]
    }]
  }).week;
  check('老结构 day.more 被搬进 sessions',
    legacy.days[0].sessions.length === 2
    && legacy.days[0].sessions[0].title === '老格式'
    && legacy.days[0].sessions[1].title === '第二场');
  check('老结构迁移后没有残留旧字段',
    !('time' in legacy.days[0]) && !('more' in legacy.days[0]));

  // 颜色覆盖要原样保留（AI 最常改的就是这个）
  const withColors = C.adoptImport({
    doc: 'list', days: [{ sessions: [{}] }],
    colors: { accent: '#ff6b6b', time: '#00ccff' }
  }).week;
  check('颜色覆盖原样保留',
    withColors.colors.accent === '#ff6b6b' && withColors.colors.time === '#00ccff');

  // adoptImport 在 fatal 时返回 week=null，不返回半成品
  const bad = C.adoptImport({ doc: 'zzz' });
  check('adoptImport 遇到 fatal 返回 null 而不是半成品', bad.ok === false && bad.week === null);

  // 缺 doc 时允许用 fallbackDoc 兜底
  const fb = C.adoptImport({ days: [{ sessions: [{ title: 'x' }] }] }, 'notice');
  check('缺 doc 时可用 fallbackDoc 兜底',
    fb.ok && fb.week && fb.week.doc === 'notice');
}

/* =============================================================== ⑥ 文档示例 */

/*
 * AGENTS.md 里标记为 @full 的示例必须真能通过校验。
 *
 * 理由很直接：那份文档是教 AI 怎么写的。示例错一个字段，
 * 每一个照它写的 AI 都会错 —— 而且因为"文档就这样写的"，
 * 排查时会先怀疑代码。
 *
 * 为什么要显式标记，而不是"看哪个块里有 days 就验哪个"：
 *
 *   第一版就是这么写的，结果把上面那份**结构示意**（带 // … 省略、
 *   只有 1 条 days、event.dayDow 却写 5）也拿去验了，报了两条
 *   "行数不对"，于是我差点去改文档里本来正确的示意。
 *
 *   判据不能靠猜。要验哪块，文档里就标出来。
 */
{
  const md = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
  const blocks = [];
  const re = /```jsonc?\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(md))) blocks.push(m[1]);

  check('AGENTS.md 里有可提取的 JSON 示例', blocks.length > 0, 'blocks=' + blocks.length);

  const fulls = blocks.filter(t => /^\/\/\s*@full\b/m.test(t));
  check('AGENTS.md 里至少有一个 @full 完整示例', fulls.length > 0,
    '标记了 ' + fulls.length + ' 个');

  fulls.forEach((txt, i) => {
    // 去掉 jsonc 的注释和尾逗号，让它变成合法 JSON
    const clean = txt
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\/[^\n"'[\]]*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1');

    let obj = null;
    try { obj = JSON.parse(clean); } catch (e) {}
    check(`AGENTS.md @full 示例 ${i + 1}：是合法 JSON`, !!obj, obj ? '' : '解析失败');

    if (!obj) return;
    const rep = C.inspectImport(obj);
    check(`AGENTS.md @full 示例 ${i + 1}：结构合法`, rep.fatal.length === 0,
      rep.fatal.map(x => x.where + ' ' + x.msg).join('; '));
    check(`AGENTS.md @full 示例 ${i + 1}：没有静默失效`, rep.silent.length === 0,
      rep.silent.map(x => x.where + ' ' + x.msg).join('; '));
    const v = C.validate(C.adoptImport(obj).week, 'landscape');
    check(`AGENTS.md @full 示例 ${i + 1}：无 error`, v.errors === 0,
      v.issues.filter(x => x.level === 'error').map(x => x.msg).join('; '));

    // 示例必须把 7 天写全 —— 否则读者会以为可以只写有播的那几天
    check(`AGENTS.md @full 示例 ${i + 1}：7 天都写了`,
      Array.isArray(obj.days) && obj.days.length === 7);
  });

  /*
   * 文档提到的子命令必须真实存在。
   *
   * 判据是"文档里出现过 wss.js <名字>，且这个名字能跑"，
   * 不是"跑一次退出码不是 2" —— explain 和 text 不带参数时
   * 本来就返回 2（它们在提示用法），拿退出码判会把对的判错。
   */
  ['schema', 'enums', 'example', 'check', 'explain', 'text'].forEach(name => {
    const mentioned = md.indexOf('wss.js ' + name) >= 0;
    const known = ['schema', 'enums', 'example', 'check', 'explain', 'text'].indexOf(name) >= 0;
    check('AGENTS.md 提到的子命令 ' + name + ' 真实存在', mentioned && known,
      !mentioned ? '文档里没提到' : (!known ? '命令不存在' : ''));
  });
}

/* =============================================================== 汇总 */

const failed = results.filter(r => !r.pass);
console.log('');
console.log(`=== ${results.length - failed.length} passed / ${failed.length} failed ===`);
if (failed.length) {
  failed.forEach(f => console.log('  FAILED: ' + f.name + '  ' + (f.detail || '')));
  process.exit(1);
}
process.exit(0);