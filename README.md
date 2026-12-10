<div align="center">

# 弹幕叠加 · danmaku-overlay

**画面交给小黄鸭补帧，弹幕交给这一层透明窗口自己画。**

[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%7C%2011-0078D4?logo=windows&logoColor=white)](#%E7%8E%AF%E5%A2%83%E8%A6%81%E6%B1%82)
[![Node](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](#%E7%8E%AF%E5%A2%83%E8%A6%81%E6%B1%82)
[![Runtime deps](https://img.shields.io/badge/runtime%20deps-0-success)](#%E7%8E%AF%E5%A2%83%E8%A6%81%E6%B1%82)
[![Renderer](https://img.shields.io/badge/renderer-DIB%20%2B%20UpdateLayeredWindow-blue)](#%E5%B7%A5%E4%BD%9C%E5%8E%9F%E7%90%86)

</div>

---

## 这是什么

抖音直播用 [Lossless Scaling](https://store.steampowered.com/app/993090/Lossless_Scaling/)（俗称「小黄鸭」）补帧时，
画面会越补越糊——因为它按**整屏变化率**推算运动，而滚动的网页弹幕把变化率顶得很高，
真正的视频画面反而被当成噪声处理掉了。

这个项目把两件事拆开：

1. 网页里的弹幕用 CSS 藏掉，DOM 还在更新，但**屏幕上不显示**；
2. 弹幕另开一条通道读出来，用一层**全屏透明、鼠标穿透、常驻置顶**的窗口自己画在画面之上。

于是补帧算法只看到干净的视频，弹幕由我们自己渲染——清晰度和流畅度都不再互相拖累。

## 特点

- **弹幕独立渲染**：网页弹幕隐藏，补帧只吃干净画面；弹幕层以 90 帧为目标合成，半屏能挂到 80 条左右
- **采集走 WebSocket 弹幕流**：旁听播放器自己的连接，聊天面板收起、F11 全屏都不影响
- **不需要任何第三方依赖**：Node 只用内置模块，渲染是裸 Win32 + GDI+，protobuf 解码是手写的 72 行
- **不设同屏条数上限**：能挂多少由轨道让位决定，而不是「超过 N 条就掐掉最旧的」
- **网页控制中心**：开浏览器、开始抓、开关弹幕窗、切区域/字号/透明度、加关键词过滤，全部一个页面搞定
- **两个进程靠文件通信**：采集端崩了弹幕窗照常显示，弹幕窗关掉采集端照常落盘
- **本地回环**：控制台只监听 `127.0.0.1`，采集到的弹幕只写本地文件，不向任何服务器发送数据

## 工作原理

```mermaid
flowchart LR
    A["Edge 直播间<br/>页面 + 播放器 WebSocket"] -->|CDP 旁听二进制帧| B["Node 采集端<br/>protobuf 解码 · 去重 · 关键词"]
    B -->|追加写| F[("runtime/danmaku.jsonl<br/>runtime/state.json")]
    F -->|每 120ms 增量读| C["DIB 弹幕窗<br/>PowerShell + C#"]
    C -->|UpdateLayeredWindow| D["全屏透明层<br/>置顶 · 穿透 · 非激活"]
    D --> E["屏幕：盖在小黄鸭输出之上"]
```

三句话概括：

- **采集**：用 Chrome DevTools Protocol 旁听页面的 `Network.webSocketFrameReceived`，只解 `WebcastChatMessage`——送礼、进场、点赞是别的 `method`，天然被排除，不需要拿正则猜「这句是人话还是提示」。
- **传输**：两个进程不直接通信，只认 `runtime/` 下两个文件——`state.json` 每秒覆盖写整体状态，`danmaku.jsonl` 只追加新弹幕。
- **渲染**：每条弹幕上屏时渲染一次（黑字 → 模糊成柔光晕 → 叠白字 → 预乘 alpha），之后每帧只是把预渲染好的图块贴到内存位图，再一次性提交给 DWM。

## 环境要求

| 项 | 说明 |
|---|---|
| 系统 | Windows 10 / 11（用到 GDI+、`UpdateLayeredWindow`、`RegisterHotKey`） |
| Node.js | 22 或更高（依赖全局 `fetch` 与 `WebSocket`） |
| 浏览器 | Microsoft Edge 或 Google Chrome（走调试端口 9222） |
| 补帧（可选） | Lossless Scaling 等任意补帧工具，本工具不依赖它，只是为了解决它带来的糊 |
| 其他 | 不需要装 .NET SDK / Visual Studio，C# 渲染器由 PowerShell 的 `Add-Type` 现场编译 |

## 快速开始

```bash
git clone https://github.com/yuanli88/-.git
```

1. 双击**仓库根目录**的 `控制中心.bat`
   （脚本会自动找 Node，必要时把 WorkBuddy 自带的 Node 加进 PATH；控制端在后台隐藏运行，
   日志写 `danmaku-overlay/runtime/server.log`——**那个黑窗口把面板打开后自己就关了**，不用手动关）
2. 在弹出的控制台里依次点：**打开抖音** → 在浏览器里挑一个直播间 → **开始抓弹幕** → **打开弹幕窗**
3. 弹幕层是全屏透明、鼠标穿透的，点不到也切不走焦点；关闭按 **`Ctrl + Alt + D`**
4. 想调区域或字号，直接在控制台里点——正在跑的弹幕窗会自动重启一次让设置生效；
   **透明度**不用重启，拖滑块时屏上的弹幕会跟着一起变淡/变实

> 代码都在 `danmaku-overlay/` 子目录里，根目录只放入口脚本和这个 README。

不想用控制台时还有两个备用入口：

| 入口 | 作用 |
|---|---|
| `danmaku-overlay/bin/弹幕叠加.bat` | 老用法：直接起采集端 + 弹幕层，不要控制台 |
| `danmaku-overlay/bin/钉弹幕窗.bat` | 把任意窗口置顶并加鼠标穿透（弹幕层被抢到后面时救急用） |

## 控制中心

| 按钮 | 作用 |
|---|---|
| 打开抖音 | 用独立配置目录起 Edge，开调试端口 9222（登录态单独保存，不污染日常浏览器） |
| 开始抓弹幕 | 强制接入**当前可见**的直播间并开始采集；再点一次暂停采集（弹幕窗保留） |
| 打开弹幕窗 | 起透明层；再点一次关闭 |
| 全部停止 | 关弹幕窗 + 停采集 |
| 退出控制端 | 关掉弹幕窗与采集，退出后台 Node |

页面上还能看到：采集状态、直播间 / 主播 / 分辨率、弹幕速率、累计条数、浏览器与弹幕窗状态，
以及一条**采集漏斗**（`流里解出 → 留下`，中间丢在重复和关键词两层）和弹幕窗自己回报的
`屏上 / 排队 / 轨道 / 丢弃 / 帧率`——「没抓到」和「抓到没显示」能一眼分开。

## 可调项

控制台里能改的（存 `danmaku-overlay/runtime/overlay-config.json`，下次启动沿用）：

| 项 | 取值 | 说明 |
|---|---|---|
| 弹幕区域 | `full` / `half` / `quarter` | 整屏 / 上 1/2 / 上 1/4，一律贴屏幕顶部；1080p + 字号 30 对应 21 / 11 / 5 条轨道 |
| 字号 | 18–60 | 滑块松手才提交，避免拖一下重启十次 |
| 透明度 | 20%–100% | 拖动时即时生效，屏上正在飘的弹幕不会被打断（弹幕窗每 0.5 秒读一次配置） |
| 关键词 | 最多 50 个、每个 ≤30 字 | 含这个词的弹幕不上屏（大小写不敏感），命中计数与最近一句会留在面板上 |

弹幕窗本身还有几个命令行参数（只影响观感，一般不用动）：

```powershell
powershell -NoProfile -STA -File app\danmaku-dib.ps1 `
  -Region half -FontSize 30 -Speed 180 -Margin 48 -Opacity 0.95 -MaxItems 0
```

`-Speed` 是每秒横移多少像素（默认 180，约 10 秒穿过 1920）；`-MaxItems 0` 表示不设上限；
加 `-Demo` 可以不接直播间、直接用假弹幕看效果。
`-Opacity` 只是初值——弹幕窗跑起来后会以 `overlay-config.json` 里的透明度为准（控制中心改的就是它），
所以单独用命令行时，改透明度要改那个文件、或者重开弹幕窗。

## 目录结构

```
danmaku-overlay/            ← 仓库根
├── 控制中心.bat             日常入口（双击这个）
├── start-bg.vbs            隐藏启动器：给控制端一个看不见的控制台
└── danmaku-overlay/
    ├── app/
    │   ├── server.js        采集端 + 控制台入口
    │   ├── control.html     控制台页面
    │   ├── DibOverlay.cs    DIB 渲染引擎（纯 C#，无外部依赖）
    │   ├── danmaku-dib.ps1  弹幕窗启动脚本（参数 + 编译 + 启动）
    │   ├── core/            采集与状态内核（config / state / cdp / protobuf / filter / collector / overlay）
    │   └── ui/              控制台 HTTP 层
    ├── bin/                 备用入口脚本
    ├── tools/               置顶工具与排查脚本
    ├── docs/CHANGELOG.md    开发记录（设计取舍、踩坑、实测数据）
    └── README.md            开发者文档（编码约束、环境敏感点）
```

## 已知限制

- **只在 Windows 上跑**：透明层是 Win32 窗口 + GDI+，没有跨平台版本。
- **依赖抖音的 protobuf 字段号**：那是抖音的实现细节，哪天改了就得跟着改 `decodeFrame()`。
  没有 DOM 兜底了——字段对不上就是零弹幕，用 `--wstest` 第一时间发现。
- **只读聊天，不读礼物**：`WebcastGiftMessage` / `WebcastMemberMessage` / `WebcastLikeMessage` 直接丢弃，
  画面上只有人说的话。
- **网页弹幕必须藏掉**：`--keep-danmaku` 可以关掉隐藏，但那样补帧又会糊，意义就不大了。
- **弹幕窗不回放历史**：只显示「打开弹幕窗之后」新抓到的弹幕，不会把上次的记录重播一遍。
- **粉色的礼物横幅藏不住**：它不在 `webcast-chatroom` 容器里，需要手动关一次。
- **浏览器别最小化**：最小化会被系统节流，采集速率掉到约 1/10。
- **极端刷屏会丢**：弹幕窗的等候队列上限 60 条，一瞬间涌进上百条时会丢最旧的。

## 排查

| 现象 | 处理 |
|---|---|
| 双击 bat 闪退 | 多半是 `.bat` 被存成了 LF 换行或 UTF-8。它必须是 **GBK + CRLF**，改坏了用 git 还原 |
| 控制端起不来 | 看 `danmaku-overlay/runtime/server.log`；或确认 8787 端口没被别的程序占着 |
| 双击后黑窗口没关 | 说明 `start-bg.vbs` 没生效，脚本已自动退回老方式（窗口会留着）。确认根目录还有这个 vbs，且系统没禁用 Windows Script Host |
| 抓不到弹幕但网页在滚 | 确认点了「开始抓弹幕」、且已经进入某个直播间；看控制台的采集状态与漏斗 |
| 漏斗在涨但屏上没有 | 看弹幕窗那行的「屏上 / 排队 / 丢弃」；`Ctrl+Alt+D` 是不是把窗口关掉了 |
| 突然一条都解不出 | `node app/server.js --wstest 8` 旁听 8 秒：0 条说明抖音改了字段号，需要更新 `protobuf.js` |
| 弹幕全挤成一条竖列 | 刚启动时同时上屏的正常现象；持续这样就调小字号或换更大的区域 |

## 开发

```bash
cd danmaku-overlay
node app/server.js --wstest 8        # 旁听 8 秒弹幕流，验证 protobuf 还能不能解
node app/server.js --runtime runtime/test --port 9222   # 隔离实例，不跟正在跑的抢文件
node --check app/core/collector.js   # 语法检查
```

改完 `server.js` 或 `core/` 下任一模块，**已在跑的控制端必须关掉重开**，否则页面和接口还是旧的。

⚠️ 编码有坑：`*.bat` 必须 GBK + CRLF，`*.ps1` / `*.cs` 必须 UTF-8 **带 BOM**，
`*.js` / `*.html` / `*.md` 用 UTF-8 无 BOM；`start-bg.vbs` 只写 ASCII，因为 wscript 按系统代码页
读文件，中文注释会随代码页变成乱码。原因写在
[`danmaku-overlay/README.md`](danmaku-overlay/README.md) 的「编码约束」一节——不按这个来，
cmd 会把批处理的行切错、PowerShell 5.1 会把中文读成乱码。

设计取舍、历次实测数据（帧率、CPU、轨道数、丢包层）都在
[`danmaku-overlay/docs/CHANGELOG.md`](danmaku-overlay/docs/CHANGELOG.md)，二十节，按时间累积。

## 声明

- 个人自用的观看辅助工具：不下载、不录制、不转发直播内容，不改动直播端的任何数据。
- 采集仅在本地进行，控制台只监听回环地址，弹幕只落到本地 `runtime/` 目录。
- 请自行遵守直播平台的服务条款；因使用本工具产生的账号风险由使用者承担。
