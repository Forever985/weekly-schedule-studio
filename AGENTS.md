# 给 AI 的说明

你要改的是**周表工坊**的数据文件。这份文档只讲一件事：怎么把一份 JSON 改对。

不用读源码，不用点界面。有三条命令就够。

---

## 三十秒上手

```bash
# 1. 拿一份能用的底稿（weekly / notice / promo / life / list）
node tools/wss.js example weekly > my.json

# 2. 改它。字段说明见下，或者：
node tools/wss.js schema

# 3. 确认改对了
node tools/wss.js check my.json
```

`check` 退出码 `0` = 能直接导入；`1` = 有问题，按输出改；`2` = 命令用错了。

改完交给用户，他在软件里点「数据 → 导入」粘进去。也可以用
`window.__wss.setJson(文本)` 直接塞进去（见文末）。

---

## 一份数据长什么样

下面是**结构示意**，用 `// …` 省略了重复的行。真正能跑的完整示例见本节末尾。

```jsonc
{
  "doc": "weekly",              // 文档类型，决定画成什么
  "start": "2026-12-07",        // 这一周的周一
  "title": "本周周表",
  "handle": "@你的频道",
  "theme": "macaron",           // 主题（配色）
  "layout": "card",             // 版式
  "colors": {},                 // 单项颜色覆盖，见「改颜色」
  "event": {                    // 整期活动，可以没有
    "key": "birthday",
    "dayDow": 5                 // 放在第几行，0 = 周一
  },
  "gifts": [],                  // 礼物/福利，可以没有
  "blocks": [                   // 版面里有哪几块，顺序就是上下顺序
    { "id": "days", "kind": "days" }
  ],
  "days": [                     // 一行一条
    {
      "dow": 0,
      "off": false,             // true = 休息日（只有周表用）
      "sessions": [             // 一天可以有 1~4 场
        {
          "time": "20:00",
          "endTime": "22:00",   // 可以空着，只写开播
          "type": "game",
          "typeText": "",       // 填了就覆盖 type 的显示文字
          "title": "新作首发",
          "note": "",           // 小字备注
          "highlight": false    // true = 重点场次，会加强调色
        }
      ]
    }
    // … 其余各行同构
  ]
}
```

完整字段表：`node tools/wss.js schema`

### 一份能直接跑的完整示例

存成 `my.json`，`check` 应该返回 0。照它改最省事。

```jsonc
// @full —— 这一块会被 tools/doc-schema.js 拿去实际校验
{
  "doc": "weekly",
  "start": "2026-12-07",
  "title": "本周周表",
  "handle": "@你的频道",
  "theme": "macaron",
  "layout": "card",
  "colors": { "accent": "#ff6b6b", "time": "#00a0ff" },
  "event": { "key": "birthday", "dayDow": 5 },
  "gifts": [{ "tier": "captain", "item": "限定舰长礼", "deadline": "2026-12-20" }],
  "blocks": [
    { "id": "days", "kind": "days" },
    { "id": "say", "kind": "text", "title": "想说点话",
      "body": "这月想多开几次歌回。", "tone": "quote",
      "weight": 2.4, "align": "left", "showTitle": true },
    { "id": "gift", "kind": "gift", "title": "礼物与福利", "weight": 3 }
  ],
  "days": [
    { "dow": 0, "off": false, "sessions": [{ "time": "20:00", "endTime": "22:00", "type": "game", "title": "新作首发" }] },
    { "dow": 1, "off": false, "sessions": [{ "time": "20:00", "type": "talk", "typeText": "公告", "title": "下周起改点" }] },
    { "dow": 2, "off": false, "sessions": [{ "time": "20:00", "type": "sing", "title": "歌回" }] },
    { "dow": 3, "off": false, "sessions": [{ "time": "21:00", "type": "game", "title": "继续" }] },
    { "dow": 4, "off": false, "sessions": [{ "time": "20:00", "type": "talk", "title": "杂谈" }] },
    { "dow": 5, "off": false, "sessions": [{ "time": "20:00", "type": "talk", "title": "生日回", "highlight": true }] },
    { "dow": 6, "off": true,  "sessions": [{ "type": "rest", "title": "休息" }] }
  ]
}
```

---

## 六件最容易做错的事

这六条不是"注意事项"，是**真踩过的坑**。每一条的表现都是"程序不报错，但图上没有"。

### 1. 行数不对

`weekly` 必须有 **7** 条 `days`，其它类型见 `doc` 的默认行数
（`notice` 4 / `promo` 4 / `life` 4 / `list` 6）。

少写了会补空行，多写了会多画出来 —— 都不报错。

### 2. 内容放错了层

```jsonc
// 错：day 上直接挂 time/title，会被整个忽略
{ "dow": 0, "time": "20:00", "title": "杂谈" }

// 对：全都在 sessions 里
{ "dow": 0, "sessions": [{ "time": "20:00", "type": "talk", "title": "杂谈" }] }
```

### 3. 编造枚举值

`type`、`theme`、`layout`、`event.key`、`gift.tier`、`block.kind`、`colors` 的键
**都只认固定的值**。拼错不会报错，会静默退回默认值。

想知道有哪些值：

```bash
node tools/wss.js enums types      # 栏目
node tools/wss.js enums events     # 活动
node tools/wss.js enums themes     # 主题
```

要做"这个类型但换个说法"的标签，用 `type` + `typeText`，不要编新的 `type`：

```jsonc
{ "type": "talk", "typeText": "公告", "title": "下周起改点" }
```

### 4. 时间写成一位数

必须是 `HH:MM` 两位补零：`08:00` 对，`8:00` 错。

`sessions[].time` 只有 `weekly` 和 `promo` 会画出来。别的类型写了不报错，只是不显示。

### 5. 填了礼物却没有礼物块

`gifts` 有内容时，`blocks` 里必须有 `{"kind": "gift"}`，否则图上看不到礼物区。

```jsonc
"gifts": [{ "tier": "captain", "item": "限定舰长礼", "deadline": "2026-12-20" }],
"blocks": [
  { "id": "days", "kind": "days" },
  { "id": "gift", "kind": "gift" }
]
```

### 6. 区块 id 重复

`blocks[]` 里每个 `id` 必须唯一。重复的话，"上移 / 删除"会作用到错的那一块。

---

## 改颜色

颜色有 10 个槽位，只写你想改的，其余跟主题走。

```jsonc
"colors": {
  "accent": "#ff6b6b",   // 强调色
  "time": "#00a0ff",     // 时间
  "title": "#222222"
}
```

键名错了**不报错但整条被忽略**（表现是"改了没反应"）。可用键名：

```bash
node tools/wss.js enums colorSlots
```

三个槽位有继承关系：`title` / `time` / `day` 没设时分别跟随 `ink` / `accent` / `ink`。
所以只改 `accent`，时间颜色会一起变 —— 这是有意的，不是 bug。

---

## 加内容块

`blocks` 控制版面里有哪几块、谁在上面。`days` 块必须有一个，且只有一个。

```jsonc
"blocks": [
  { "id": "days", "kind": "days" },
  { "id": "say", "kind": "text", "title": "想说点话",
    "body": "这月想多开几次歌回。", "tone": "quote",
    "weight": 2.4, "align": "left", "showTitle": true },
  { "id": "gift", "kind": "gift", "title": "礼物与福利", "weight": 3 }
]
```

- `weight` 是相对高度，一行排期约 = 1。文本块常用 1.8~3.2。
- `tone`：`plain` / `quote` / `list`
- 内容多了画布会自动往下长，不需要你算高度。

---

## 导入

三条路，效果一样：

1. 软件里点「数据 → 导入」粘贴
2. 软件里点「数据 → 导入 → 选文件」
3. 脚本里 `window.__wss.setJson(JSON.parse(文本))`（CDP）

导入**替换当前这一份**，不动别的周。

---

## 常见报错的含义

| 输出 | 意思 |
|---|---|
| `✗ 结构不对` | 连对象都不是，或者缺 `doc` / `days`。先修这个，别的不用看 |
| `语义问题 N 处` | 读得了，但那些字段**不会显示**。这是最要紧的一档 |
| `错误 N 处` | 内容还不完整（没填时间之类），导出时会被拦 |
| `提醒 N 处` | 不影响使用，但可能是你忘了改（标题全一样、礼物没截止日） |

`check --json` 给机器读的结构化结果。

---

## 别做的事

- **不要**给 `days[]` 加自定义字段指望它显示。不认识的字段会被丢弃。
- **不要**靠 `title` 里写"生日回"来表示活动。活动有专门字段，写标题里只是文字，
  不会出现角标。`check` 会提醒这一点。
- **不要**为了让 JSON 短就省略 `sessions` 里的字段。缺的会补默认值，
  但你没写的 `type` 会变成「杂谈」，不是"没设置"。
- **不要**直接改 `data/` 下的存档文件。走导入，存档格式不保证稳定。

---

## 数据文件在哪

数据在 **exe 同目录的 `data/`** 下（便携；目录不可写时退回
`%LOCALAPPDATA%\WeeklyScheduleStudio\`）。不再是 localStorage。

| 文件 | 内容 |
| --- | --- |
| `data/weeks.json` | 全部周表（**要备份就备这一个**，纯 JSON） |
| `data/settings.json` | 主题 / 尺寸 / 版式 |
| `data/durations.json` | 常用时长记忆 |
| `data/templates.json` | 模板 |
| `data/active-week.txt` | 上次停在哪一周 |
| `data/host.log` | 宿主日志（资源 404、存盘失败都记这里，300KB 轮转） |

注意 `data/weeks.json` 是**数组**（装着所有周），而 `check` 只吃**单份**对象。
要先从里面取一份出来：

```bash
# 取第一份到临时文件，再校验
node -e "const a=require('./dist/data/weeks.json');require('fs').writeFileSync('one.json',JSON.stringify(a[0],null,2))"
node tools/wss.js check one.json
node tools/wss.js text  one.json
```

界面里的「数据 → 导出 JSON」导出的就是这种单份格式，直接喂给 `check` 即可。

`host.log` 是排查宿主侧问题的唯一入口 —— exe 没有控制台，
`OutputDebugString` 看不到。界面空白、资源加载失败先看它。

---

## 全部命令

```bash
node tools/wss.js schema                # 字段说明（--json 取原文）
node tools/wss.js enums [名字]          # 枚举值
node tools/wss.js example <doc>         # 生成样例
node tools/wss.js check <file>          # 校验（--json / --size）
node tools/wss.js explain <字段>        # 查某个字段
node tools/wss.js text <file>           # 生成发布文案
```

`wss.js` 零依赖，只要有 Node 就能跑。它和界面共用 `web/js/core.js`
里的同一份校验逻辑 —— 所以 `check` 说没问题，导进去必然也没问题。