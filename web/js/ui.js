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
  let sizeId = '16x9';      // 当前预览尺寸
  let zoom = 1.0;
  let openDow = -1;         // 展开的星期；-1 = 全收起，-2 = 全展开，其余为某天索引
  let dirty = false;
  let saveTimer = null;
  let lastRender = null;

  /** 某一天的面板是否展开 */
  function isOpen(i) {
    return openDow === -2 || openDow === i;
  }

  const settings = C.loadSettings();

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
    const prev = JSON.parse(localStorage.getItem('wss.lastStyle') || 'null');
    week = C.createWeek(nu);
    // 保留样式设定，换周不该把主题重置掉
    if (prev) { week.theme = prev.theme; week.layout = prev.layout; week.accentTarget = prev.accentTarget; }
    openDow = -1;
    renderAll();
    markDirty();
  }

  function rememberStyle() {
    localStorage.setItem('wss.lastStyle', JSON.stringify({
      theme: week.theme, layout: week.layout, accentTarget: week.accentTarget
    }));
  }

  /* ---------------------------------------------------------------- 渲染 */

  function currentSize() {
    return C.SIZES.find(s => s.id === sizeId) || C.SIZES[0];
  }

  /** 算出预览宽度：先按可用区域撑满，再乘用户缩放 */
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

    const fitW = Math.min(availW, availH * (size.w / size.h));
    // 滑块 100 = 刚好撑满可用区域
    return Math.max(220, Math.round(fitW * zoom));
  }

  function renderAll() {
    renderWeekLabel();
    renderDayList();
    renderSizeTabs();
    renderLayouts();
    renderThemes();
    renderSegs();
    renderPortraitBox();
    renderGuard();
    renderCanvas();
    renderTopFields();
  }

  let renderSeq = 0;
  async function renderCanvas() {
    const host = $('#canvasHost');
    const w = previewWidth();
    const seq = ++renderSeq;
    const res = await E.render(host, week, sizeId, w);
    // 快速连续改动时，丢弃过期结果，避免闪烁与错序
    if (seq !== renderSeq) return;
    lastRender = res;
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

  function renderDayList() {
    const host = $('#dayList');
    host.innerHTML = '';
    let live = 0;

    week.days.forEach((d, i) => {
      const t = C.typeOf(d.type);
      if (!d.off) live++;

      const box = document.createElement('div');
      box.className = 'day'
        + (isOpen(i) ? ' open' : '')
        + (d.off ? ' is-off' : '')
        + (d.highlight ? ' hl' : '');

      const issues = C.dayIssues(d).filter(x => x.level === 'error');
      if (issues.length) box.classList.add('has-err');

      /* --- 头部 --- */
      const head = document.createElement('div');
      head.className = 'day-head';
      head.innerHTML =
        `<div class="day-badge">${C.WEEKDAY[i]}</div>
         <div class="day-summary ${d.off ? 'empty' : (d.title ? '' : 'empty')}">
           ${d.off
             ? '<span style="color:var(--ui-ink3)">休息</span>'
             : `<span class="t">${d.time || '--:--'}</span>${escapeHtml(d.title || t.text)}`}
         </div>
         ${d.highlight ? '<span class="day-flag">重点</span>' : ''}
         ${issues.length ? '<span class="day-warnmark" title="有必填项未完成">!</span>' : ''}
         <div class="day-switch">
           <button data-act="live" class="${d.off ? '' : 'on'}">播</button>
           <button data-act="off" class="${d.off ? 'on' : ''}">休</button>
         </div>
         <svg class="day-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      box.appendChild(head);

      /* --- 展开体 --- */
      const body = document.createElement('div');
      body.className = 'day-body' + (isOpen(i) ? '' : ' hidden');

      // 栏目
      const chips = document.createElement('div');
      chips.className = 'typechips';
      C.TYPES.forEach(ty => {
        if (ty.key === 'rest') return;
        const b = document.createElement('button');
        b.className = 'tchip' + (d.type === ty.key ? ' on' : '');
        b.textContent = ty.label;
        b.onclick = () => { d.type = ty.key; if (ty.key !== 'rest') d.off = false; touch(); };
        chips.appendChild(b);
      });
      body.appendChild(chips);

      // 时间 + 标题
      const row2 = document.createElement('div');
      row2.className = 'row2';
      const fTime = document.createElement('div');
      fTime.className = 'field';
      fTime.style.marginBottom = '0';
      fTime.innerHTML = `<label>开播时间</label>`;
      const iTime = document.createElement('input');
      iTime.className = 'input' + (d.off ? '' : (d.time ? '' : ' err'));
      iTime.placeholder = '20:00';
      iTime.value = d.time || '';
      iTime.maxLength = 5;
      iTime.oninput = e => {
        let v = e.target.value.replace(/[^\d:]/g, '');
        // 自动补冒号
        if (/^\d{3,4}$/.test(v)) v = v.slice(0, 2) + ':' + v.slice(2, 4);
        e.target.value = v;
        d.time = v;
        touch();
      };
      fTime.appendChild(iTime);
      row2.appendChild(fTime);

      const fNote = document.createElement('div');
      fNote.className = 'field';
      fNote.style.marginBottom = '0';
      fNote.innerHTML = `<label>备注 <span style="color:#c6ccd6">选填</span></label>`;
      const iNote = document.createElement('input');
      iNote.className = 'input';
      iNote.placeholder = '嘉宾 / 游戏名';
      iNote.value = d.note || '';
      iNote.maxLength = 20;
      iNote.oninput = e => { d.note = e.target.value; touch(); };
      fNote.appendChild(iNote);
      row2.appendChild(fNote);
      body.appendChild(row2);

      // 标题 + 字数
      const fTitle = document.createElement('div');
      fTitle.className = 'field';
      fTitle.style.marginBottom = '0';
      const len = C.charLen(d.title);
      fTitle.innerHTML = `<label style="display:flex;justify-content:space-between">
        <span>内容标题</span>
        <span class="charcount ${len > C.GUARD.titleMaxChars ? 'over' : ''}">
          ${Math.round(len * 10) / 10} / ${C.GUARD.titleMaxChars}
        </span></label>`;
      const iTitle = document.createElement('input');
      iTitle.className = 'input';
      iTitle.placeholder = d.off ? '休息' : '例：新作首发';
      iTitle.value = d.title || '';
      iTitle.maxLength = 30;
      iTitle.oninput = e => { d.title = e.target.value; touch(); };
      fTitle.appendChild(iTitle);
      body.appendChild(fTitle);

      // 提示
      const hint = document.createElement('div');
      const hIssues = C.dayIssues(d);
      if (hIssues.length) {
        hint.className = 'hintline ' + (hIssues.some(x => x.level === 'error') ? 'bad' : 'warn');
        hint.textContent = (hIssues[0].level === 'error' ? '✕ ' : '! ') + hIssues[0].msg;
      } else {
        hint.className = 'hintline';
        hint.textContent = '✓ 这一行没问题';
      }
      body.appendChild(hint);

      // 重点
      const hi = document.createElement('label');
      hi.className = 'checkrow';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!d.highlight;
      cb.onchange = e => { d.highlight = e.target.checked; touch(); };
      hi.appendChild(cb);
      hi.appendChild(document.createTextNode('标记为重点（加粗强调条）'));
      body.appendChild(hi);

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
          d.off = wantOff;
          if (wantOff) { d.type = 'rest'; d.highlight = false; }
          else if (d.type === 'rest') { d.type = 'game'; }
          touch();
        };
      });

      host.appendChild(box);
    });

    $('#dayCounter').textContent = `播 ${live} 天 · 休 ${7 - live} 天`;

    const ta = $('#btnToggleAll');
    if (ta) ta.textContent = (openDow === -2) ? '收起全部' : '展开全部';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ---------------------------------------------------------------- 尺寸 / 版式 / 主题 */

  function renderSizeTabs() {
    const host = $('#sizeTabs');
    host.innerHTML = '';
    C.SIZES.forEach(s => {
      const b = document.createElement('button');
      b.textContent = s.id;
      b.title = `${s.w}×${s.h}　${s.note}`;
      b.className = s.id === sizeId ? 'on' : '';
      b.onclick = () => {
        sizeId = s.id;
        settings.lastSize = s.id;
        C.saveSettings(settings);
        renderSizeTabs();
        renderCanvas();
      };
      host.appendChild(b);
    });
  }

  function renderLayouts() {
    const host = $('#layoutList');
    host.innerHTML = '';
    C.LAYOUTS.forEach(l => {
      const b = document.createElement('button');
      b.className = 'layout' + (week.layout === l.id ? ' on' : '');
      b.innerHTML =
        `<div class="layout-ico">
           ${l.id === 'list' ? '<i class="a"></i><i></i><i></i><i></i>' : ''}
           ${l.id === 'card' ? '<i class="a"></i><i></i><i class="a"></i>' : ''}
           ${l.id === 'minimal' ? '<i></i><i class="a" style="width:60%"></i><i></i>' : ''}
         </div>
         <div class="layout-txt"><b>${l.name}</b><span>${l.desc}</span></div>`;
      b.onclick = () => { week.layout = l.id; rememberStyle(); touch(); };
      host.appendChild(b);
    });
  }

  function renderThemes() {
    const host = $('#themeList');
    host.innerHTML = '';
    C.THEMES.forEach(t => {
      const b = document.createElement('button');
      b.className = 'theme' + (week.theme === t.id ? ' on' : '');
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
      b.onclick = () => { week.theme = t.id; rememberStyle(); touch(); };
      host.appendChild(b);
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
      b.onclick = () => { week.showPortrait = (b.dataset.v === '1'); touch(); };
    });
  }

  function renderPortraitBox() {
    const host = $('#portraitBox');
    host.innerHTML = '';
    if (!week.showPortrait) return;

    if (week.layout === 'card') {
      host.innerHTML = '<div class="hintline warn">! 宫格版式不支持立绘位，切回列表条或极简即可</div>';
      return;
    }

    if (week.portraitDataUrl) {
      const box = document.createElement('div');
      box.className = 'portrait-prev';
      box.innerHTML = `<img src="${week.portraitDataUrl}" alt="">
        <div style="font-size:11px;color:var(--ui-ink2)">已放入立绘<br>
        <span style="color:var(--ui-ink3);font-size:10px">建议透明底 PNG</span></div>
        <button class="x" title="移除">×</button>`;
      box.querySelector('.x').onclick = () => {
        week.portraitDataUrl = '';
        touch();
      };
      host.appendChild(box);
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

  function readPortrait(file) {
    if (!file.type.startsWith('image/')) { toast('需要图片文件'); return; }
    if (file.size > 8 * 1024 * 1024) { toast('图片超过 8MB，建议压缩后再拖入'); return; }
    const r = new FileReader();
    r.onload = () => {
      week.portraitDataUrl = r.result;
      touch();
      toast('立绘已放入');
    };
    r.readAsDataURL(file);
  }

  /* ---------------------------------------------------------------- 自检 */

  function renderGuard() {
    const host = $('#guardList');
    const res = C.validate(week);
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
    nodes.forEach((node, i) => {
      const d = week.days[i];
      const t = C.typeOf(d.type);
      const sum = node.querySelector('.day-summary');
      sum.className = 'day-summary' + (d.off || !d.title ? ' empty' : '');
      sum.innerHTML = d.off
        ? '<span style="color:var(--ui-ink3)">休息</span>'
        : `<span class="t">${d.time || '--:--'}</span>${escapeHtml(d.title || t.text)}`;
      node.classList.toggle('is-off', !!d.off);
      node.classList.toggle('hl', !!d.highlight);
      const errs = C.dayIssues(d).filter(x => x.level === 'error').length;
      node.classList.toggle('has-err', errs > 0);
    });
    const live = week.days.filter(d => !d.off).length;
    $('#dayCounter').textContent = `播 ${live} 天 · 休 ${7 - live} 天`;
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

  function save(silent) {
    const all = C.loadAll();
    const idx = all.findIndex(w => w.start === week.start);
    const payload = JSON.parse(JSON.stringify(week));
    if (idx >= 0) all[idx] = payload; else all.push(payload);
    all.sort((a, b) => (a.start < b.start ? 1 : -1));
    C.saveAll(all);
    localStorage.setItem('wss.activeWeek', week.start);
    dirty = false;
    $('#saveState').textContent = '已保存';
    $('#saveState').style.color = '';
    if (!silent) toast('已保存到本机');
  }

  function loadOrCreate() {
    const all = C.loadAll();
    const today = C.isoDate(C.mondayOf(new Date()));

    // 1) 上次在编辑的那一周（换周后重开应停在原地，而不是弹回本周）
    const remembered = localStorage.getItem('wss.activeWeek');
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
      target.days[i].time = d.time;
      target.days[i].type = d.type;
      target.days[i].off = d.off;
    });
  }

  /* ---------------------------------------------------------------- 与宿主通信 */

  // 在 exe 里运行时，window.chrome.webview 由 WebView2 注入。
  // 直接用浏览器打开 html 调试时它是 undefined，此时退回 a[download]。
  const host = (window.chrome && window.chrome.webview) || null;

  const hostWaiters = [];
  if (host) {
    host.addEventListener('message', e => {
      const pending = hostWaiters.shift();
      if (pending) pending(String(e.data));
    });
  }

  /** 给宿主发一条消息并等回复 */
  function askHost(msg) {
    return new Promise(resolve => {
      if (!host) { resolve('NOHOST'); return; }
      hostWaiters.push(resolve);
      host.postMessage(msg);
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

  /* ---------------------------------------------------------------- 导出 */

  let lastExportPath = '';

  async function exportPng() {
    const btn = $('#btnExport');
    const res = C.validate(week);
    const errs = res.issues.filter(i => i.level === 'error');
    if (errs.length) {
      toast(`还有 ${errs.length} 处必填没完成，先在右侧自检里处理`);
      return;
    }

    btn.disabled = true;
    btn.textContent = '导出中…';
    try {
      const size = currentSize();
      // 用 Canvas 2D 按目标尺寸重新绘制（不是把预览截图放大）
      const { blob } = await E.toPng(week, size.id, 2);
      const filename = `周表_${week.start}_${size.id}.png`;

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
    } catch (e) {
      console.error(e);
      toast('导出失败：' + e.message, 3200);
    } finally {
      btn.disabled = false;
      btn.textContent = '导出 PNG';
    }
  }

  /** 导出成功后给一条可点开目录的提示 */
  function showExported(fullPath, size) {
    const t = $('#toast');
    t.innerHTML =
      `<span>已导出 ${size.w}×${size.h}</span>` +
      `<button class="toast-act" id="toastOpen">打开所在文件夹</button>`;
    t.classList.add('show', 'rich');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show', 'rich'), 6000);
    const b = $('#toastOpen');
    if (b) b.onclick = () => { askHost('OPENEXPORT'); t.classList.remove('show', 'rich'); };
    console.log('[export] ' + fullPath);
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
      portraitDataUrl: week.portraitDataUrl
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

    const ta = $('#btnToggleAll');
    if (ta) {
      ta.onclick = () => {
        openDow = (openDow === -2) ? -1 : -2;
        renderDayList();
      };
    }
    $('#btnSave').onclick = () => save(false);
    $('#btnExport').onclick = exportPng;
    $('#btnPost').onclick = openPost;

    $('#postClose').onclick = () => $('#postMask').classList.remove('show');
    $('#postClose2').onclick = () => $('#postMask').classList.remove('show');
    $('#postCopy').onclick = copyPost;
    $('#postMask').onclick = e => {
      if (e.target.id === 'postMask') e.target.classList.remove('show');
    };

    const z = $('#zoom');
    z.oninput = () => {
      zoom = z.value / 100;
      $('#zoomVal').textContent = z.value + '%';
      renderCanvas();
    };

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
    sizeId = settings.lastSize || '16x9';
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
    exportPng: exportPng,
    save: save
  };
})();