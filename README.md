# 周表工坊 · Weekly Schedule Studio

给主播用的周表（配信予定表）制作器。填完一周七天的安排，一键导出可以直接发到 B站动态、X 置顶、群公告的图片。

**一个 exe，386 KB，双击即用。** 免安装、不写注册表、不装浏览器内核、不起本地服务器。

---

## 为什么这么小

大部分「桌面版网页应用」会打包一整个 Chromium，动辄 150 MB 起步。这里不这么做：

| 做法 | 体积 |
| --- | --- |
| Electron 打包 Chromium | ~150–250 MB |
| Tauri（自带系统 WebView，但需 Rust 工具链） | ~3–8 MB |
| **本项目：原生 Win32 + 系统 WebView2 + 资源内嵌** | **386 KB** |

关键在于两点：

1. **复用系统自带的 Edge WebView2 运行时**。Win11 和较新的 Win10 都已预装，不随程序分发。
2. **前端资源编译进 exe**。HTML / CSS / JS 以 `RCDATA` 资源嵌入，运行时通过 `WebResourceRequested` 拦下 `https://app.local/` 的请求，直接从内存返回。**没有任何文件散落在磁盘上，也不需要本地 HTTP 服务。**

`WebView2LoaderStatic.lib` 静态链接，所以连 `WebView2Loader.dll` 都不用带——`dist/` 里就是干净的一个 exe。

---

## 功能

### 一周七天，八种字段

每天可设：开播时间、栏目类型（16 种预设）、内容标题、备注、休息 / 开播、重点标记。

- **栏目预设**：杂谈、歌回、游戏、联动、观影、绘画、树洞、舰长专场、盲盒、整活、读文、乐器、水友赛、挑战、随机掉落、休息
- **时间输入自动补冒号**：敲 `2000` 自动变 `20:00`
- **标题字数实时计数**，超过排版安全线会变红

### 四种导出尺寸，各自重新排版

| 尺寸 | 像素 | 主要用途 |
| --- | --- | --- |
| 16:9 横版 | 1920×1080 | B站动态、X 置顶、OBS 待机画面 |
| 4:5 竖版 | 1080×1350 | B站动态信息流占屏最高 |
| 9:16 全屏 | 1080×1920 | 手机壁纸、Story、抖音图文 |
| 1:1 方图 | 1080×1080 | 群公告、群头像位 |

**这不是把同一张图缩放。** 每个尺寸都走各自的 `computeBox()` 重新计算边距、行高、字号：

```
16:9 → 行高 101px、标题占行宽 84%、单行式
4:5  → 行高 151px、标题占行宽 94%、两行式
9:16 → 行高 215px、标题占行宽 94%、两行式
1:1  → 行高 121px、标题占行宽 66%、单行式
```

竖版行高被拉高后，横向塞不下「徽章 + 时间 + 标签 + 标题」，所以自动切换成两行式：上行星期与时间，下行标题占满整宽。这是按「行高 / 行宽」比例自动判断的，不用手动调。

### 三种版式

- **列表条** — 七行横条，扫读最快，信息密度最高。适合以固定档期为主的周表
- **宫格卡** — 左大格（2×2）+ 右侧 2 列 × 3 行，共 7 格。适合一周里有个别重点场次
- **极简排版** — 靠字号与网格撑场，几乎不用装饰。适合硬核游戏 / 竞技 / 技术流

### 六套主题

马卡龙（软甜治愈）、薄荷（清爽中性）、墨黑（冷峻毒舌）、霓虹竞技（硬核）、纸张（手账感）、撞色（Pop）。

每套主题带自己的背景质感（点阵 / 网格 / 扫描线 / 纸纹 / 放射线）、圆角、字体族。

### 立绘位

拖一张透明底 PNG 进去，横版会自动排在右侧（占宽 34%），竖版横置在上方（占高 24%）。等比缩放、底部对齐，不裁切主体。

### 排版自检

右侧面板实时检查排版问题，点一下能跳到出错那天：

- 开播日没填时间
- 标题超过 12 个中文字（会被截断）
- 立绘 + 宫格版式的冲突组合
- 未填写的必填项

有必填项没完成时，导出会被拦住，不会让你导出一张缺内容的图。

### 其他

- **复制上周** — 以上周为底稿，只改变动项
- **生成文案** — 自动拼出可以直接贴进 B站动态的文本
- **窗口位置记忆** — 下次打开还在老地方
- **自动保存** — 改动 1.2 秒后落盘，关窗也会存
- **快捷键** — `Ctrl+←/→` 切换周、`Ctrl+S` 保存、`Ctrl+E` 导出

---

## 数据存在哪

绿色便携优先：

```
WeeklyScheduleStudio.exe
data/
  .profile/      ← WebView2 的浏览器 profile
  exports/       ← 导出的 PNG
  window.ini     ← 窗口位置
```

数据落在 `exe 同目录的 data/`。如果这个位置不可写（比如放在 `C:\Program Files`），自动退回 `%LOCALAPPDATA%\WeeklyScheduleStudio\`。

**把整个文件夹拷到 U 盘就能带走。** 周表数据存在 WebView2 的 localStorage 里（即 `data/.profile/` 内），跟着文件夹一起走。

---

## 从源码构建

### 需要

- Windows 10 1809+ / Windows 11
- Visual Studio 2019 或 2022，带 **C++ 生成工具**（MSVC x64）
- Windows 10/11 SDK

不需要 Node.js，不需要 npm，不需要 Rust。

### 构建

```bat
build.bat
```

产物在 `dist\WeeklyScheduleStudio.exe`。

```
build.bat run     构建完直接启动
build.bat clean   清掉 .build 和 dist
```

首次构建会自动从 NuGet 拉 WebView2 SDK（约 10 MB）到 `.build/wv2`，之后复用。

构建脚本**不调用 `vcvars64.bat`**——那个脚本内部会调 `reg.exe`，在部分被安全策略锁死的机器上会失败。这里改成手工拼 `PATH` / `INCLUDE` / `LIB`，只依赖 `vswhere.exe` 定位工具链。

### 工程结构

```
weekly-schedule-studio/
├── build.bat                  构建脚本（纯 ASCII）
├── src/
│   ├── main.cpp               原生宿主：窗口、WebView2、资源服务、落盘
│   ├── app.rc                 资源脚本：把 web/ 编进 exe
│   ├── resource.h             资源 ID 表
│   ├── app.manifest           DPI / 主题 / 兼容性声明
│   └── app.ico                应用图标（7 种尺寸）
├── web/
│   ├── index.html             三栏界面骨架
│   ├── style.css              应用外壳样式
│   └── js/
│       ├── core.js            数据层：模型、布局计算、护栏、存储
│       ├── engine.js          渲染调度：预览与导出共用同一条路径
│       ├── painter.js         Canvas 2D 绘制层（关键）
│       └── ui.js              交互层：绑定、保存、导出、文案
├── tools/                     验证工具（可选，不影响构建）
│   ├── verify.js              CDP 端到端验收
│   ├── render-suite.js        批量渲染抽样
│   └── check_render.py        像素级区域断言
└── docs/
    ├── DESIGN.md              设计取舍与技术决策记录
    └── research.html          周表这件事的调研（项目起点）
```

### 验证（可选）

构建产物的正确性用程序化断言保证，不依赖肉眼看图。需要 Node.js 和 Python。

```bash
cd tools
npm install

# 端到端验收：启动 exe，用 CDP 连进去，21 项断言
node verify.js

# 像素级校验：10 组渲染，逐张检查区域
node render-suite.js
python check_render.py           # 需要 pip install pillow
```

断言口径不写死在测试里，而是从 `core.computeBox` 的实际输出取值——排版一改，断言自动跟着走。

输出（截图、渲染样张）落在 `tools/out/`，已在 `.gitignore` 里。

---

## 两个设计上的坑，以及怎么绕开的

### 1. PNG 导出为什么会失败：canvas 被污染

最初的实现用 SVG + `foreignObject` 做模板，界面写起来很舒服。但把这种 SVG 转成 `Image` 再 `drawImage` 到 canvas 后，canvas 会被标记为「tainted」：

```
SecurityError: Tainted canvases may not be exported
```

`toBlob()` 直接抛异常，一张图都导不出来。

试过的绕法都不行：`crossOrigin`、`img.decode()`、先转 `data:` URL 都改变不了污染状态，这是浏览器的安全模型，没有后门。

**最终方案：放弃 SVG 模板，改用 Canvas 2D 手绘**（`painter.js`）。麻烦一些，但换来了两个好处：

- 导出永远可用，没有任何污染风险
- **预览和导出走完全相同的绘制代码**，所见即所得，不会出现「预览好看、导出错位」

### 2. 多尺寸为什么要重新排版，而不是缩放

把 1920×1080 的图直接缩到 1080×1920，字会小到看不清。周表是要在手机上被扫一眼看懂的，字号有下限。

正确的做法是每个尺寸按自己的画布重新算一遍：

```js
// core.js
function computeBox(sizeId, week) {
  const W = size.w, H = size.h;
  const isPortrait = (H / W) > 0.85;
  const padX = Math.round(W * (isPortrait ? 0.058 : 0.055));
  const headerH = Math.round(isPortrait
    ? Math.min(contentH * 0.12, H * 0.085)   // 竖版头部别抢空间
    : Math.min(contentH * 0.20, W * 0.17));
  const rowH = Math.floor((tableH - rowGap * 6) / 7);
  ...
}
```

配套的排版护栏（`GUARD`）保证字不会小到不可读：

```js
const GUARD = {
  minFontAny: 34,       // 任何文字不低于 34px（1920 基准）
  minFontBody: 52,      // 正文字号下限
  titleMaxChars: 12,    // 标题最多 12 个中文字
  titleMaxLines: 2,
  marginRatio: 0.08     // 左右外边距不低于 8%
};
```

行填充率实测 99.4%–99.9%，不会有竖版下半截秃掉一大块的情况。

---

## 关于 WebView2 运行时

程序**不携带**浏览器内核，复用系统的：

- Win11：全部预装
- Win10：Edge 更新过的机器都有；极老旧的干净系统可能需要手动装一次

如果缺失，程序会弹窗提示并给出下载地址，不会静默失败：

<https://developer.microsoft.com/microsoft-edge/webview2/>
（选 Evergreen Standalone Installer 的 x64 版本）

---

## 许可

MIT，见 [LICENSE](LICENSE)。

字体不内嵌，使用系统字体栈：Noto Sans SC / Source Han Sans SC → PingFang SC → Microsoft YaHei UI。这样不增加体积，也不会因为字体授权产生麻烦。