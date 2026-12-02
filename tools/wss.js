#!/usr/bin/env node
/* ============================================================================
 * wss.js —— 给人和 AI 用的命令行接口
 *
 * 为什么要有这个东西：周表工坊的产出是一张 PNG，但它的**输入**其实是一份
 * JSON（week 对象）。只要能可靠地写、读、改这份 JSON，就能用脚本或 AI
 * 批量生成海报，而不必手点界面。
 *
 * 但"能写 JSON"和"写得对"是两件事。所以这个 CLI 的核心不是生成，
 * 而是**用产品自身的校验器来判定一份文件对不对** —— 不另写一套规则。
 *
 *   两套规则必然分叉（这个项目已经栽过五次），
 *   到时候 CLI 说"没问题"、软件说"这里有问题"，用户不知道该信谁。
 *
 * 所有校验都走 core.migrateWeek() + core.validate()，和界面上点「自检」
 * 走的是同一段代码。
 *
 * 用法：
 *   node tools/wss.js schema                 打印 schema（可 --json 取原文）
 *   node tools/wss.js enums [名字]           列出枚举值
 *   node tools/wss.js example <doc> [> x.json]   生成样例（weekly/notice/promo/life/list）
 *   node tools/wss.js check <file.json>      校验文件
 *   node tools/wss.js explain <字段>          某个字段是什么意思
 *   node tools/wss.js text <file.json>       按当前数据生成发布文案
 *
 * 退出码：0 通过 / 1 有 error / 2 用法错误
 * ==========================================================================*/
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const C = require(path.join(ROOT, 'web', 'js', 'core.js'));
const { build, example } = require(path.join(__dirname, 'gen-schema.js'));

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);
const hasFlag = f => argv.indexOf(f) >= 0;

/* ---------------------------------------------------------------- 输出工具 */

const emit = s => process.stdout.write(s + '\n');
const pad = (s, n) => {
  // 中文字符占两格，按显示宽度补齐
  let w = 0;
  for (const ch of String(s)) w += (ch.charCodeAt(0) > 0x2e80 ? 2 : 1);
  return String(s) + ' '.repeat(Math.max(0, n - w));
};

function usage() {
  emit(`周表工坊 · 数据文件接口

  node tools/wss.js schema              列出字段说明（加 --json 输出原始 schema）
  node tools/wss.js enums [名字]        列出枚举（不加名字则列全部）
  node tools/wss.js example <doc>      生成样例：${C.DOC_TYPES.map(d => d.key).join(' / ')}
  node tools/wss.js check <file.json>  校验一份数据文件
  node tools/wss.js explain <字段>      查某个字段是什么意思
  node tools/wss.js text <file.json>   生成发布文案

校验用的是产品自身的规则（core.validate），和界面上「自检」完全同一段代码。
`);
  return 2;
}

/* ---------------------------------------------------------------- schema */

function cmdSchema() {
  const s = build();
  if (hasFlag('--json')) {
    emit(JSON.stringify(s, null, 2));
    return 0;
  }

  emit('周表工坊 · 数据文件格式（由 web/js/core.js 生成）\n');

  /* --- 枚举 --- */
  const E = s.enums;
  emit('【文档类型 doc】');
  E.docTypes.forEach(d => {
    emit(`  ${pad(d.key, 10)} ${pad(d.label, 8)} ${d.rows} 条 · ${d.time ? '带时间' : '无时间'} · 默认标题「${d.defaultTitle}」`);
  });

  emit('\n【尺寸 从哪看】');
  E.sizes.forEach(x => {
    emit(`  ${pad(x.id, 14)} ${pad(x.label, 8)} ${pad(x.base.w + '×' + x.base.h, 12)} ${x.use}`);
  });

  emit('\n【栏目形态 session.type】');
  const byFreq = { high: '高频', mid: '常见', low: '低频' };
  const groups = {};
  E.types.forEach(t => { (groups[t.freq] = groups[t.freq] || []).push(t); });
  Object.keys(groups).forEach(f => {
    emit('  ' + (byFreq[f] || f) + '：' + groups[f].map(t => t.key + '(' + t.label + ')').join(' '));
  });

  emit('\n【整期活动 event.key】');
  E.events.forEach(e => {
    emit(`  ${pad(e.key, 12)} ${pad(e.label, 10)}${e.needsCustomText ? '（必须自己填 customText）' : ''}${e.arc ? ' · 有预热弧' : ''}`);
  });

  emit('\n【礼物层级 gift.tier】');
  emit('  ' + E.giftTiers.map(t => t.key + '(' + t.label + ')').join(' '));

  emit('\n【主题 theme】');
  emit('  ' + E.themes.map(t => t.id + '(' + t.name + ')').join(' '));

  emit('\n【版式 layout】');
  emit('  ' + E.layouts.map(t => t.id + '(' + t.name + ')').join(' '));

  emit('\n【可调色位 colors 的键】');
  E.colorSlots.forEach(c => {
    emit(`  ${pad(c.key, 9)} ${pad(c.label, 10)} ${c.hint}${c.inherits ? '　[默认跟 ' + c.inherits + ']' : ''}`);
  });

  emit('\n【区块类型 block.kind】');
  E.blockKinds.forEach(b => {
    emit(`  ${pad(b.kind, 8)} ${pad(b.label, 10)}${b.single ? ' 只能有一个' : ' 可多个'}`);
  });

  /* --- 字段 --- */
  emit('\n【字段】');
  Object.keys(s.fields).forEach(group => {
    emit(`\n  ${group}`);
    Object.keys(s.fields[group]).forEach(k => {
      const f = s.fields[group][k];
      const bits = [];
      if (f.required) bits.push('必填');
      if (f.format) bits.push(f.format);
      if (f.enumSource) bits.push('取值见 enums.' + f.enumSource);
      else if (f.enum) bits.push(f.enum.join('|'));
      if (f.default !== undefined) bits.push('默认 ' + JSON.stringify(f.default));
      emit(`    ${pad(k, 14)} ${bits.length ? '[' + bits.join('] [') + '] ' : ''}${f.note || ''}`);
    });
  });

  /* --- 上限 --- */
  emit('\n【约束】');
  emit(`  每天最多 ${s.limits.maxSessionsPerDay} 场 · 行数 ${s.limits.minRows}~${s.limits.maxRows} · 画布最多延展到基准的 ${s.limits.maxGrow} 倍`);

  /* --- 错法 --- */
  emit('\n【常见错法】');
  s.pitfalls.forEach((p, i) => {
    emit(`  ${i + 1}. ${p.wrong}`);
    emit(`     → ${p.why}`);
  });

  emit('\n写文件的最小步骤：');
  s.howto.forEach(h => emit('  ' + h));

  return 0;
}

/* ---------------------------------------------------------------- enums */

function cmdEnums() {
  const s = build();
  const name = rest[0];
  if (!name) {
    emit('枚举名：' + Object.keys(s.enums).join(' / '));
    emit('用 node tools/wss.js enums <名字> 看具体值。');
    return 0;
  }
  if (!(name in s.enums)) {
    emit(`没有这个枚举：${name}`);
    emit('可用的：' + Object.keys(s.enums).join(' / '));
    return 2;
  }
  emit(JSON.stringify(s.enums[name], null, 2));
  return 0;
}

/* ---------------------------------------------------------------- example */

function cmdExample() {
  const docKey = rest[0] || 'weekly';
  if (!C.DOC_TYPES.some(d => d.key === docKey)) {
    emit(`没有这个文档类型：${docKey}`);
    emit('可用的：' + C.DOC_TYPES.map(d => d.key).join(' / '));
    return 2;
  }
  emit(JSON.stringify(example(docKey), null, 2));
  return 0;
}

/* ---------------------------------------------------------------- check */

/*
 * 校验分三层，因为"文件能不能用"和"内容写得好不好"是两件事：
 *
 *   ① 结构  —— 根本读不了（不是 JSON / 缺 days / doc 不认识）
 *              这一层不过，后面两层没有意义，直接停。
 *   ② 语义  —— 读得了，但某些值不合法（type 拼错、theme 改名）
 *              这些**不会崩**，会静默画成空白或退回默认值，
 *              所以必须单独报出来 —— 这正是"改了没反应"的来源。
 *   ③ 内容  —— 结构语义都对，但作为一张海报还不完善
 *              （整周休息、标题重复、字数过多）。直接复用 core.validate。
 *
 * 第 ② 层**不是这个文件实现的**，而是调 core.inspectImport()。
 * 界面上「导入 JSON」走的也是同一个函数 —— 所以 CLI 说没问题的文件，
 * 导进软件必然也没问题。规则只存在一处。
 *
 * 第 ③ 层同理用 core.validate，见文件头那段说明。
 */
function cmdCheck() {
  const file = rest[0];
  if (!file) { emit('用法：node tools/wss.js check <file.json>'); return 2; }

  const full = path.resolve(file);
  let raw;
  try {
    raw = fs.readFileSync(full, 'utf8');
  } catch (e) {
    emit(`读不到文件：${full}`);
    return 1;
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    emit(`✗ 不是合法 JSON：${e.message}`);
    return 1;
  }

  /* ---- ①②：结构与语义，全部来自 core ---- */
  const rep = C.inspectImport(data);

  if (rep.fatal.length) {
    emit('✗ 结构不对，先修这些：');
    rep.fatal.forEach(x => {
      emit(`  · ${x.where}　${x.msg}`);
      if (x.fix) emit(`    → ${x.fix}`);
    });
    emit('\n拿到一份能对的文件：node tools/wss.js example ' + (data && data.doc ? data.doc : 'weekly'));
    return 1;
  }

  /* ---- 迁移（和软件导入时走同一条路） ---- */
  let week;
  try {
    const got = C.adoptImport(data);
    week = got.week;
  } catch (e) {
    emit(`✗ 迁移数据时出错：${e.message}`);
    return 1;
  }

  const sem = rep.silent;

  /* ---- ③ 内容：用产品自己的校验器 ---- */
  const sizeId = String(hasFlag('--size') ? argv[argv.indexOf('--size') + 1] : '') || 'landscape';
  let issues = [];
  try {
    issues = C.validate(week, C.normSizeId(sizeId)).issues || [];
  } catch (e) {
    emit(`✗ 产品校验器报错：${e.message}`);
    return 1;
  }

  /* ---- 汇总 ---- */
  const errLevel = issues.filter(x => x.level === 'error');
  const warnLevel = issues.filter(x => x.level === 'warn');
  const infoLevel = issues.filter(x => x.level === 'info');

  const asJson = hasFlag('--json');
  if (asJson) {
    emit(JSON.stringify({
      ok: rep.ok && errLevel.length === 0,
      file: full,
      doc: week.doc,
      size: C.normSizeId(sizeId),
      fatal: rep.fatal,
      semantic: sem,
      notes: rep.notes,
      issues: issues
    }, null, 2));
    return (rep.ok && errLevel.length === 0) ? 0 : 1;
  }

  emit(`${path.basename(full)}　${C.docOf(week.doc).label} · ${week.start || '(无日期)'} · ${week.days.length} 条`);
  const totalSessions = week.days.reduce((n, d) => n + (d.sessions || []).length, 0);
  const filled = week.days.reduce((n, d) => n + (d.sessions || []).filter(s => s.title || s.time).length, 0);
  emit(`  场次 ${filled}/${totalSessions} 有内容 · 附加块 ${(week.blocks || []).filter(b => b.kind !== 'days').length} 个 · 礼物 ${(week.gifts || []).length} 条`);
  emit('');

  if (!sem.length && !errLevel.length && !warnLevel.length) {
    emit('✓ 通过。可以直接导入软件使用。');
    rep.notes.concat(infoLevel).forEach(x => emit('  · ' + x.msg));
    return 0;
  }

  if (sem.length) {
    emit(`语义问题 ${sem.length} 处（这些不会让程序崩溃，但会让图上显示不出来）：`);
    sem.forEach(x => {
      emit(`  ✗ ${x.where}`);
      emit(`    ${x.msg}`);
      if (x.fix) emit(`    → ${x.fix}`);
    });
    emit('');
  }

  if (errLevel.length) {
    emit(`错误 ${errLevel.length} 处：`);
    errLevel.forEach(x => emit('  ✗ ' + (x.dow != null ? `第 ${x.dow + 1} 天 ` : '') + x.msg));
    emit('');
  }

  if (warnLevel.length) {
    emit(`提醒 ${warnLevel.length} 处（不影响使用）：`);
    warnLevel.forEach(x => emit('  ! ' + (x.dow != null ? `第 ${x.dow + 1} 天 ` : '') + x.msg));
    emit('');
  }

  rep.notes.concat(infoLevel).forEach(x => {
    emit(`  i ${x.where ? x.where + '　' : ''}${x.msg}`);
  });
  if (rep.notes.length || infoLevel.length) emit('');

  const bad = sem.length + errLevel.length;
  emit(bad ? `✗ 有 ${bad} 处需要修。` : '✓ 没有阻断性问题，可以直接导入。');
  return bad ? 1 : 0;
}

/* ---------------------------------------------------------------- explain */

function cmdExplain() {
  const name = rest[0];
  if (!name) {
    emit('用法：node tools/wss.js explain <字段名>');
    emit('例如：explain colors / explain sessions / explain typeText');
    return 2;
  }
  const s = build();
  const hits = [];
  Object.keys(s.fields).forEach(group => {
    Object.keys(s.fields[group]).forEach(k => {
      if (k === name) hits.push({ group, k, f: s.fields[group][k] });
    });
  });

  if (!hits.length) {
    // 也允许查枚举
    if (s.enums[name]) {
      emit(name + ' 是一个枚举，取值：');
      emit(JSON.stringify(s.enums[name], null, 2));
      return 0;
    }
    emit(`没找到字段「${name}」。`);
    emit('用 node tools/wss.js schema 看全部字段。');
    return 2;
  }

  hits.forEach(h => {
    const f = h.f;
    emit(`${h.group}.${h.k}`);
    emit(`  ${f.note || '(无说明)'}`);
    if (f.required) emit('  必填。');
    if (f.format) emit(`  格式：${f.format}`);
    if (f.enum) emit(`  取值：${f.enum.join(' | ')}`);
    if (f.enumSource) {
      emit(`  取值见枚举 ${f.enumSource}：`);
      (s.enums[f.enumSource] || []).forEach(v => {
        const key = v.key || v.id;
        emit(`    ${pad(key, 12)} ${v.label || v.name || ''}`);
      });
    }
    if (f.default !== undefined) emit(`  默认：${JSON.stringify(f.default)}`);
    emit('');
  });
  return 0;
}

/* ---------------------------------------------------------------- text */

function cmdText() {
  const file = rest[0];
  if (!file) { emit('用法：node tools/wss.js text <file.json>'); return 2; }
  let data;
  try { data = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
  catch (e) { emit('读不了这个文件：' + e.message); return 1; }
  const week = C.migrateWeek(data);
  emit(C.buildPost(week));
  return 0;
}

/* ---------------------------------------------------------------- 分发 */

let code = 2;
switch (cmd) {
  case 'schema': code = cmdSchema(); break;
  case 'enums': code = cmdEnums(); break;
  case 'example': code = cmdExample(); break;
  case 'check': code = cmdCheck(); break;
  case 'explain': code = cmdExplain(); break;
  case 'text': code = cmdText(); break;
  default: code = usage();
}
process.exit(code);