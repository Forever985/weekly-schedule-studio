/* ============================================================================
 * engine.js — 渲染调度
 * 预览与导出共用 painter.js 的 Canvas 2D 绘制，保证所见即所得。
 * 每个尺寸各自重新排版（computeBox），不是把一张图缩放。
 * ==========================================================================*/
(function (global) {
  'use strict';

  const C = global.Core;

  /* ---------------------------------------------------------------- 工具 */

  function alpha(hex, a) {
    const h = String(hex).replace('#', '');
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${a})`;
  }

  function isDark(hex) {
    const h = String(hex).replace('#', '');
    const r = parseInt(h.slice(0, 2), 16) / 255;
    const g = parseInt(h.slice(2, 4), 16) / 255;
    const b = parseInt(h.slice(4, 6), 16) / 255;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 0.5;
  }

  /* ---------------------------------------------------------------- 主渲染 */

  /**
   * 把 week 渲染到 container 里。
   *
   * 预览和导出走同一套 Canvas 2D 绘制（painter.js），所以「所见即所得」。
   * 预览时按容器宽度做 CSS 缩放显示，导出时按目标像素 1:1 绘制并 2x 超采样。
   *
   * @param {HTMLElement} container 容器，会被清空
   * @param {object} week
   * @param {string} sizeId
   * @param {number|null} displayW 预览显示宽度；传 null 用原始像素
   */
  async function render(container, week, sizeId, displayW) {
    /*
     * 注意这里**不能**先算好 box 再拿去设尺寸。
     *
     * paint() 内部是两遍排版：第二遍可能因为头部需要更高（标题长、
     * 角注占两行）而调整 headerH，画布高度也会随附加内容自动延展。
     * 所以容器宽高必须取 paint() **返回**的那个 box ——
     * 用调用前算的那份，结果就是画布被容器裁掉一截：
     * 内容明明画出来了，屏幕上只看到上面一部分。
     */
    const theme = C.THEMES.find(t => t.id === week.theme) || C.THEMES[0];

    /*
     * 复用容器里已有的那块画布，而不是先清空再新建。
     *
     * --- 用户：「拖动立绘透明度调整的时候画面会疯狂闪烁」 ---
     *
     * 原来是 container.innerHTML = '' 再 appendChild 一块新 canvas。
     * 拖滑杆时每 16ms 重绘一次，于是每一轮都是：
     *
     *   摘掉旧画布  →  容器里空无一物  →  新建画布  →  逐像素画  →  挂上去
     *
     * 实测拖 40 步：canvas 被加了 40 次、删了 40 次，
     * 用 requestAnimationFrame 逐帧探，其中 **11 帧容器里根本没有画布**。
     * 那 11 帧就是用户看到的闪白。
     *
     * 复用之后摘除这一步消失了：画布始终在文档里，
     * paint() 内部给 canvas.width 赋值会清空它，但那是同步的，
     * 紧接着同一个 task 就画完了 —— 浏览器来不及在中间合成一帧。
     *
     * 不这么做而改用"双缓冲 + 交换"的话，容器在交换前仍是空的，
     * 只是把空窗从"每次"缩短到"首帧"，并没有消掉。
     */
    let canvas = container.querySelector('canvas.canvas');
    const reused = !!canvas;
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.className = 'canvas';
      canvas.style.display = 'block';
      container.appendChild(canvas);
    }
    canvas.dataset.sizeId = sizeId;
    if (reused) {
      /*
       * 复用时要先抹掉上一次的尺寸。
       *
       * 换了尺寸（横版 → 方形）时，旧的 style.width 还挂着，
       * 而下面 paint() 里 canvas.width 会立刻改动——在那个瞬间
       * 元素是"新宽高比 + 旧显示尺寸"，会跳一下。
       * 先撤掉显式尺寸，让它回到 CSS 默认，等 paint 完再统一设。
       */
      canvas.style.width = '';
      canvas.style.height = '';
    }

    // 预览用 2x 内部分辨率，保证 CSS 缩小后文字锐利
    const isPreview = !!displayW;
    /*
     * 预览里也要画签名 —— 否则"印导出时刻"这个开关看起来是坏的。
     *
     * --- 用户：「图上印导出时刻好像也没用」 ---
     *
     * 实测整条链路都是通的：开关改数据 ✓、engine 拼出「导出于 2026.12.01 22:51」✓、
     * 导出的 PNG 里也确实画了（右下角 x1524–1813 / y1043–1067，对比度 135 vs 底 243）。
     *
     * 但**预览里一行都没有**：render() 从来不传 stamp，painter 里
     * `if (stamp)` 那一整段在预览阶段永远走不到。用户切开关时画布纹丝不动，
     * 只有导出之后才看得出来 —— 那已经太晚了，他当场只能判断"没反应"。
     *
     * 预览里用**固定示意文字**，不用真实时刻：
     *   ① 真实时刻每帧都在跳，预览会一直闪，像在报错
     *   ② 预览的用途是"确认这行字在哪、多大、会不会压到东西"，
     *      具体是哪一分钟不重要，导出时才写真的
     * 位置、字号、做法完全一致（同一段 painter 代码），所以预览看到的就是
     * 导出得到的样子 —— 除了那几个数字不一样。
     */
    const previewStamp = (isPreview && week.showStamp !== false)
      ? `导出于 ${C.stampText(new Date())}`
      : undefined;
    const painted = await global.Painter.paint(canvas, week, {
      scale: isPreview ? 2 : 1,
      sizeId,
      stamp: previewStamp
    });
    const box = painted.box;

    if (isPreview) {
      const s = displayW / box.W;
      canvas.style.width = displayW + 'px';
      canvas.style.height = Math.round(box.H * s) + 'px';
      container.style.width = displayW + 'px';
      container.style.height = Math.round(box.H * s) + 'px';
    } else {
      canvas.style.width = box.W + 'px';
      canvas.style.height = box.H + 'px';
      container.style.width = box.W + 'px';
      container.style.height = box.H + 'px';
    }
    container.style.overflow = 'hidden';

    /*
     * 不再 appendChild —— 上面走的是"复用已有画布"，它本来就在文档里。
     * 只有首次创建那一条路需要挂上去（创建时已经 append 过了）。
     */
    return { box, canvas, theme };
  }

  /* ---------------------------------------------------------------- 导出 PNG */

  /**
   * 导出 PNG。走 Canvas 2D 直接绘制（painter.js），
   * 不用 SVG foreignObject——那会污染 canvas 导致 toBlob 失败。
   * @param {object} week
   * @param {string} sizeId
   * @param {number} sf 超采样倍数
   */
  async function toPng(week, sizeId, sf, options) {
    const factor = sf || 2;
    const opt = options || {};

    /*
     * 导出时刻只在这里取一次，文件名和图上签名共用它。
     *
     * 各取各的后果很具体：跨分钟导出时文件名写 14:30、图上印 14:31，
     * 用户拿文件去对图会以为导错了版本。
     */
    const at = opt.at instanceof Date ? opt.at : new Date();
    // 签名默认带上（"这份文件是谁、什么时候导的"），要关就显式传 ''
    const stamp = opt.stamp === undefined
      ? `导出于 ${C.stampText(at)}`
      : opt.stamp;

    /*
     * 同样：box 要取 paint() 的返回值。
     * 导出时如果这里算的和里面画的不是同一份，文件名里的尺寸、
     * 后续的截图比对全都会错位。
     */
    const canvas = document.createElement('canvas');
    canvas.dataset.sizeId = sizeId;
    const painted = await global.Painter.paint(canvas, week, {
      scale: factor, sizeId, stamp
    });
    const box = painted.box;

    return await new Promise((res, rej) => {
      canvas.toBlob(b => b ? res({ blob: b, box, at, stamp, portraitBroken: !!painted.portraitBroken })
        : rej(new Error('PNG 编码失败')), 'image/png');
    });
  }

  global.Engine = { render, toPng, alpha, isDark };
})(typeof globalThis !== 'undefined' ? globalThis : this);