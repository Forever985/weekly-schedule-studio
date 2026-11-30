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
    const box = C.computeBox(sizeId, week);
    const theme = C.THEMES.find(t => t.id === week.theme) || C.THEMES[0];

    container.innerHTML = '';

    const canvas = document.createElement('canvas');
    canvas.className = 'canvas';
    canvas.dataset.sizeId = sizeId;
    canvas.style.display = 'block';

    // 预览用 2x 内部分辨率，保证 CSS 缩小后文字锐利
    const isPreview = !!displayW;
    await global.Painter.paint(canvas, week, {
      scale: isPreview ? 2 : 1,
      sizeId
    });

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

    container.appendChild(canvas);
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
  async function toPng(week, sizeId, sf) {
    const factor = sf || 2;
    const box = C.computeBox(sizeId, week);

    const canvas = document.createElement('canvas');
    canvas.dataset.sizeId = sizeId;
    await global.Painter.paint(canvas, week, { scale: factor });

    return await new Promise((res, rej) => {
      canvas.toBlob(b => b ? res({ blob: b, box }) : rej(new Error('PNG 编码失败')), 'image/png');
    });
  }

  global.Engine = { render, toPng, alpha, isDark };
})(typeof globalThis !== 'undefined' ? globalThis : this);