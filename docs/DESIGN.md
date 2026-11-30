# 设计说明

这份文档记录「周表工坊」在实现过程中的关键判断：为什么这样排版、为什么这样选技术栈、哪些看起来更好的方案被否决了、为什么。

---

## 一、周表到底是什么

做调研时最先要搞清楚的不是「表格怎么画」，而是「这张图在观众的观看路径里处于什么位置」。

结论是：**周表不是排期表，是一份对观众的承诺书。**

这个定性决定了后面所有的设计取舍：

| 如果把它当排期表 | 如果把它当承诺书 |
| --- | --- |
| 信息越全越好 | 信息要少而确定 |
| 可以写「待定」「TBD」 | 写了就要兑现，宁可不写 |
| 复杂的表格结构显得专业 | 简单到一眼能记住才是好 |
| 允许临时改 | 改了要重新发一张，并向观众交代 |

所以工具的设计目标不是「能填多少字段」，而是**帮你把这一周说得清楚、不留歧义**。这也是为什么自检会拦住「开播日没填时间」这种问题——那不是格式错误，那是承诺没兑现。

### 观众的实际观看路径

调研中反复确认的一点：

1. **在动态信息流里被扫到**（1–2 秒，图必须在小尺寸下可读）
2. **记住「哪天几点有我要看的」**（通常只关心 2–3 天）
3. **当天再回来看一次确认**

第 1 步决定了字号下限。手机上 B站动态信息流里，一张 1920×1080 的图会被压到约 390pt 宽。反推回来：如果希望正文在手机上还有 12pt 的观感，原图字号不能低于 ~56px。

这就是 `GUARD.minFontBody = 52` 的来源——不是拍脑袋，是从 390pt 手机屏反推的。

---

## 二、为什么多尺寸必须重新排版

这是整个项目里最容易做错的一件事，值得单独说。

**错误做法**：渲染一张 1920×1080，然后等比缩放到 1080×1920。

后果：1080 宽的画布上，原本 56px 的正文变成 `56 × (1080/1920) = 31.5px`。放到手机上，31.5px 在 1080 宽的图里，等比缩到 390pt 就是 **11.4pt**——刚好在可读性临界点上，中文笔画糊成一团。

而且 16:9 缩成 9:16 会有大量上下留白，或者被裁掉左右。

**正确做法**：每个尺寸按自己的画布重新计算布局参数。

```js
function computeBox(sizeId, week) {
  const W = size.w, H = size.h;
  const isPortrait = (H / W) > 0.85;

  const padX = Math.round(W * (isPortrait ? 0.058 : 0.055));
  const padY = Math.round(H * 0.046);
  const contentW = W - padX * 2;
  const contentH = H - padY * 2;

  // 竖版头部不能按内容高度取比例，否则 9:16 下会白掉一大块
  const headerH = Math.round(isPortrait
    ? Math.min(contentH * 0.12, H * 0.085)
    : Math.min(contentH * 0.20, W * 0.17));

  const rowGap = Math.round(H * (week.layout === 'card' ? 0.024 : 0.011));
  const rowH = Math.max(20, Math.floor((tableH - rowGap * 6) / 7));

  return { W, H, padX, padY, contentW, contentH, headerH,
           tableH, rowH, rowGap, font: {...} };
}
```

实测行填充率（七行总高 / 表格区高度）：

```
16:9  99.4%     4:5   99.5%
9:16  99.7%     1:1   99.4%
```

没有哪个尺寸出现下半截大片留白。

### 竖版的另一个坑：高瘦行

竖版为了填满 1920 的高度，行高被抬到 215px。但画布只有 1080 宽。

如果沿用横版的单行式布局（徽章 → 时间 → 标签 → 标题 → 备注一字排开），按行高 215px 等比放大的徽章约 133px、时间列约 300px，光这两块就吃掉六成宽度，**标题只剩 266px**——12 个中文字要 672px，只能显示 4 个字加省略号。

解决方案是**按「行高 / 行宽」比例自动切换布局**：

```js
function isTallRow(box) {
  return box.rowH > box.tableW * 0.14;
}
```

| 尺寸 | rowH / tableW | 布局 | 标题可用宽度 |
| --- | --- | --- | --- |
| 16:9 | 0.059 | 单行式 | 84% |
| 1:1 | 0.127 | 单行式 | 66% |
| 4:5 | 0.158 | **两行式** | 94% |
| 9:16 | 0.225 | **两行式** | 94% |

两行式：上行「徽章 + 时间 + 右侧栏目标签」，下行「标题占满整宽」。标题宽度从 28% 提到 94%。

---

## 三、渲染路径：为什么放弃 SVG，改用手绘 Canvas

这是本项目技术上的最大转折，也是花时间最多的地方。

### 最初的方案

用 SVG + `foreignObject` 做模板。好处很明显：布局能用 CSS 写，改起来快，`<div>` 套 `<div>` 就行，中文字体、折行、对齐全交给浏览器。

预览很顺利。**导出时全线崩溃**：

```
Uncaught SecurityError: Failed to execute 'toBlob' on 'HTMLCanvasElement':
Tainted canvases may not be exported.
```

### 根因

`foreignObject` 里包含 HTML，浏览器把它视为「不可信内容」。一旦把它画进 canvas，整个 canvas 就被标记为 tainted，`toBlob()` / `toDataURL()` / `getImageData()` 全部拒绝执行。

这是浏览器的**安全模型**，不是 bug，没有正常绕过路径。试过这些都不行：

- `crossOrigin="anonymous"` — 对外部资源有效，对 `foreignObject` 无效
- 先 `img.decode()` 再画 — 污染状态不变
- 转成 `data:` URL 再加载 — 仍然污染
- `canvas.toBlob()` 换 `toDataURL()` — 同样抛异常

有一个理论上可行但不可接受的方案：把整个页面改成用 WebView2 的 `CapturePreviewAsync` 截图。问题是那是**屏幕截图**，分辨率被窗口限制，而且拿不到真正的 2x 输出。

### 最终方案：Canvas 2D 手绘

新建 `painter.js`，所有绘制用 Canvas 2D API 完成：

```js
async function paint(canvas, week, options) {
  const box = C.computeBox(options.sizeId, week);
  canvas.width  = Math.round(box.W * scale);
  canvas.height = Math.round(box.H * scale);

  const ctx = canvas.getContext('2d');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);  // 用缩放矩阵，坐标仍按设计尺寸写

  drawBackground(ctx, box, theme);
  drawHeader(ctx, week, box, theme);
  // ... 按 layout 分发
  return { box, theme };
}
```

工作量确实大了（自己实现 `wrap` 折行、`fit` 截断、`roundRect`、文本基线），但换来三个确定性收益：

1. **导出永远可用**——没有污染来源，`toBlob` 稳定工作
2. **所见即所得**——预览和导出调用同一个 `paint()`，只是 `scale` 不同
3. **像素级可控**——不受浏览器实际排版引擎的差异影响，跨机器一致

第 2 点尤其重要。之前的 SVG 方案里，预览走 DOM、导出走序列化，两条路径迟早会分叉（字体回退、亚像素舍入、默认行高）。现在只有一条路径。

### 预览为什么要 2x

```js
await global.Painter.paint(canvas, week, { scale: isPreview ? 2 : 1, sizeId });
```

预览时内部按 2 倍分辨率绘制，再用 CSS 缩到显示尺寸。这样在 1.25 DPI 的屏幕上，中文字笔画边缘是清晰的，不会发虚。

导出时用 `scale: 2` 超采样，得到 3840×2160 的 PNG，之后平台二次压缩时有余量。

---

## 四、宿主选型：为什么不打包 Chromium

需求很明确：**绿色版、一个 exe、不要粗暴内置 chrome、不要另开服务器**。

### 候选方案

| 方案 | 体积 | 问题 |
| --- | --- | --- |
| Electron | 150–250 MB | 内置完整 Chromium，直接违反需求 |
| Tauri | 3–8 MB | 需要 Rust 工具链，本机没有 |
| NW.js | ~100 MB | 同 Electron |
| 打包一个精简 Chromium | 60–90 MB | 还是「内置 chrome」 |
| 本地起 HTTP 服务 + 浏览器 | ~1 MB | 违反「不要另开服务器」 |
| **原生 Win32 + 系统 WebView2** | **386 KB** | 依赖系统运行时（Win10+ 基本都有） |

选最后一个。

### 关键实现

**资源内嵌 + 虚拟主机拦截**：

```cpp
// app.rc —— 把前端文件编进 exe
IDR_INDEX      RCDATA "web/index.html"
IDR_CSS        RCDATA "web/style.css"
IDR_CORE_JS    RCDATA "web/js/core.js"
IDR_PAINTER_JS RCDATA "web/js/painter.js"
// ...
```

```cpp
// main.cpp —— 运行时按 URL 从内存取
g_webview->AddWebResourceRequestedFilter(L"*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL);
g_webview->add_WebResourceRequested(... ServeRequested(args, env) ...);
```

`ServeRequested` 把 `https://app.local/js/core.js` 映射到 `IDR_CORE_JS` 资源，用 `SHCreateMemStream` 包成 `IStream` 返回。

这样前端看起来是从一个正常的 https 源加载的（同源策略、localStorage 都正常工作），但实际上**没有任何文件和 HTTP 服务**。

**静态链接 Loader**：

```
WebView2LoaderStatic.lib
```

避免额外分发 `WebView2Loader.dll`。`dist/` 里就干净一个 exe。

**绿色数据目录**：

```cpp
static std::wstring DataDir() {
    std::wstring portable = ExeDir() + L"\\data";
    if (IsWritable(portable)) return portable;   // 便携优先
    // 退回 %LOCALAPPDATA%\WeeklyScheduleStudio
}
```

`IsWritable` 是真写一个探测文件再删掉，不是查属性——属性可写但实际不可写的情况（UAC 虚拟化、只读介质）很常见。

---

## 五、导出落盘：为什么不用 a[download]

网页里导出文件的常规写法：

```js
const a = document.createElement('a');
a.href = URL.createObjectURL(blob);
a.download = '周表.png';
a.click();
```

这在浏览器里没问题，但在 WebView2 里行为不确定——下载目标、是否弹窗、是否静默落到临时目录，都取决于宿主有没有实现 `DownloadStarting`。

用户会不知道文件去哪了。这在「绿色版」的预期里是不可接受的。

**改法**：把 PNG 转成 data URL，通过 `postMessage` 交给宿主，由 C++ 用 `CreateFileW` / `WriteFile` 写到 `data/exports/`，返回完整路径，前端弹一条带「打开所在文件夹」按钮的提示。

```js
const reply = await askHost(`EXPORT\n${filename}\n${dataUrl}`);
// reply: "OK\nC:\...\data\exports\周表_2026-12-07_16x9.png"
```

协议故意不用 JSON，用换行分隔的纯文本——少一层解析，少一类出错可能。

同时保留浏览器回退：如果 `window.chrome.webview` 不存在（直接双击 html 调试），退回 `a[download]`。这样开发时不用每次编译。

---

## 六、质量保障：在看不见画面前怎么验证

开发过程中图像预览工具不可用，所以不能靠肉眼检查。建立了两套程序化断言。

### 1. 布局断言（35 项 → 现 20 项）

用 CDP 连进运行中的 exe，执行 JS 断言：

- 四个脚本是否都注入成功（`window.Core` / `Engine` / `Painter` / `__wss`）
- 七张星期卡片是否渲染
- 4 尺寸 × 3 版式是否都按目标像素输出（不是缩放）
- 6 主题 × 4 尺寸绘制时有没有抛异常
- 切换尺寸 / 主题 / 版式 / 周是否真的生效
- 重载后数据是否持久化
- 导出 PNG 是否真的落到磁盘、是不是合法 PNG（检查文件头 `89 50 4E 47`）

### 2. 像素区域断言（check_render.py）

对渲染出的 PNG 做区域级检查：

- 画布尺寸是否与 `computeBox` 期望完全一致
- 四边安全边距内有没有墨迹（检测内容溢出）
- 头部标题区是否有字
- 七行内容区是否每行都有字（检测漏画）
- 列表版的七天徽章是否都有颜色
- 有没有过长的连续空白（检测排版塌陷）
- 画面颜色数是否足够（检测只画了背景的失败情况）

**关键设计**：布局参数不写死在测试里，而是从 `core.computeBox` 的实际输出传入（`boxes.json`）。这样排版一改，断言自动跟着走，不会出现「测试和实现各说各话」。

在断言口径的调整上踩过几次坑，值得记录：

- **行间隙会被误判为塌陷**。七行之间本来就有 gap，那里必然空白。改成按「连续空白长度」判断，不数散点。
- **极简版的留白是设计**。整行只有一行字，垂直居中后上下留白本来就大。极简版阈值放宽到一行高度，列表条收紧到 0.6 倍。
- **内容区起点不能按百分比猜**。徽章和时间列都按 `rowH` 定宽，起点必须跟着 `rowH` 走，否则窄行会切到字前面。

最终 10 组渲染（4 尺寸 × 3 版式 × 6 主题的抽样）**0 problems**。

---

## 七、被否决的想法

记录下来，避免以后重复讨论。

### 内嵌中文字体

想让不同机器上效果完全一致，试过下载 Noto Sans SC 内嵌。失败：

- `raw.githubusercontent.com` / `cdn.jsdelivr.net` 全部连不上（000 / 403）
- `npm pack @fontsource-variable/noto-sans-sc` 拿到 101 个 woff2 子集，拼不回去
- `pip install fonttools` 无可用分发

而且就算拿到了，完整中文字体 5–10 MB，会把 386 KB 的 exe 撑到十倍以上，违背「小而轻」的初衷。

**改为系统字体栈三级降级**：

```
"Noto Sans SC", "Source Han Sans SC", "PingFang SC",
"Microsoft YaHei UI", "Microsoft YaHei", sans-serif
```

绝大多数 Windows 机器落在微软雅黑，macOS 落在苹方，观感差异可接受。

### 让用户自己写 CSS / 模板

看起来「可定制性强」，但违背了「简单好用」。周表是每周都要做一遍的重复劳动，让用户每周调 CSS 是反人性的。

改成**六套预设主题 + 三种版式 + 少量强化开关**，组合已经有 18 种，够用了。

### 做成在线网站

用户明确要 exe。而且周表涉及个人排期，本地存储反而更省心——不用账号、不用同步、不怕服务关停。

### 支持自定义尺寸

想加「随便输宽高」。但每种宽高比都需要单独调排版参数，否则必然出现字号过小或大片留白。与其给出一个「能用但难看」的自由尺寸，不如给四个调好的。

---

## 八、还没做的

诚实列一下：

- **没有撤销 / 重做**。改动是即时生效的，误删只能重填。
- **没有多套周表模板管理**。目前是「复制上周」，不能保存几套常用排期。
- **立绘只能一张**。不支持多张切换（比如不同季节的皮套）。
- **没有导出 PDF / SVG**。PNG 已经覆盖主流用途。
- **文案生成只针对 B站**。其他平台的格式差异没有单独适配。
- **多语言界面**。目前只有简体中文。

这些都写在这里而不是藏着，方便后续判断优先级。