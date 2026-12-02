// probe_grid_geom.js — 打印各尺寸下 days 块的几何，供 grid_scan.py 使用
const C = require('../web/js/core.js');
const out = {};
C.SIZES.forEach(s => {
  ['weekly', 'notice', 'promo', 'life', 'list'].forEach(key => {
    const w = C.createWeek(new Date(2026, 11, 1), key);
    const b = C.computeBox(s.id, w);
    const days = (b.layoutBlocks || []).find(x => x.kind === 'days');
    out[`${s.id}/${key}`] = {
      left: Math.round(b.padX), top: Math.round(b.tableTop),
      w: Math.round(b.tableW), h: Math.round((days ? days.h : b.tableH) - (b.tailSpace || 0)),
      gap: Math.round(b.rowGap), rows: w.days.length,
      W: b.W, H: b.H, tail: b.tailSpace,
      daysTop: days ? Math.round(days.top) : null,
      daysH: days ? Math.round(days.h) : null
    };
  });
});
const arg = process.argv[2];
if (arg) {
  const g = out[arg];
  if (!g) { console.error('没有这个键。可用：' + Object.keys(out).join(', ')); process.exit(1); }
  console.log(JSON.stringify(g));
} else {
  Object.entries(out).forEach(([k, v]) => {
    console.log(k.padEnd(16), `格区 ${v.w}x${v.h} gap=${v.gap} rows=${v.rows} daysTop=${v.daysTop} tail=${v.tail}`);
  });
}
