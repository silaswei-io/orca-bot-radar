# Bot 任务台 · Bot Deck (`orca-bot-radar`)

<p align="center">
  <img src="assets/cover.png" alt="Bot 任务台 · Bot Deck Cover" width="100%" />
</p>

**Bot 任务台 · Bot Deck**（`v2.18.0`）是一款跨平台（macOS / Windows / Linux）Orca 多 Bot 任务调度台插件：提供主/子会话分离视图、父子任务层级 M/N 聚合、250k 上下文红线与 6 格 Token 缓存命中监测、定时等待倒计时、异常一键重试、安全批量清理，以及完整的中英双语界面支持。

**Bot 任务台 · Bot Deck** (`v2.18.0`) is a cross-platform (macOS / Windows / Linux) multi-Bot task deck plugin for Orca, featuring Home/Sub scope separation, parent-child M/N subtask aggregation, 250k context redline & 6-tile Token cache telemetry, scheduled wait countdowns, one-click interrupted retries, safe batch cleanup, and full Simplified Chinese / English i18n.

---

## 核心能力 · Core Features

- **主会话 / 子会话分离 & 互斥状态分段 · Home / Sub Scopes & Mutually Exclusive Filters**
  独立的「主会话 / Home」与「子会话 / Sub-chats」切换栏，配合互斥状态分段（`异常 / Alerts`、`待确认 / Needs You`、`进行中 / Active`、`新完成 / Done`、`可关闭 / Closable`），零重复计数、一眼定位需要处理的会话。
- **父子多 Bot 层级聚合 · Parent-Child M/N Subtask Aggregation**
  折叠态以 `M/N 进行中 →` / `M/N active →` 子任务条直观汇总活跃子进度并一键直达最近活跃子会话；展开态原地平铺完整子任务链路，无需弹窗遮挡。
- **上下文红线 & 6 格 Token 缓存命中监测 · 250k Context Redline & 6-Tile Token Telemetry**
  内置关注 / 偏高 / `250k` 红线三重上下文预警；展开详情与宽屏面板实时呈现 **6 格指标卡**（本次耗时 / 上下文 / 轮次 + 本轮消耗 / 缓存命中 / 会话累计）。
- **定时等待、异常恢复与安全批量清理 · Scheduled Waits, Recovery & Safe Batch Cleanup**
  - 青绿 `定时等待 HH:mm` / `Scheduled HH:mm` 徽章与预计触发倒计时；
  - 可选桌面通知、异常中断一键重试、残留任务阻断一键删除；
  - 二次确认批量清理（默认仅勾选已完成子会话，永不误清常驻主会话）。
- **完整中英文双语支持 · Full Bilingual i18n (`auto` / `zh` / `en`)**
  默认自动跟随 Orca 界面语言（`orca.locale`），也可在面板右上角「设置与更新 / Settings & Updates」顶部随时手动切换 `自动跟随 Orca (Auto)`、`简体中文` 或 `English`，切换保存后面板、状态栏与通知文案实时生效，无需重启插件。
- **原生精工视觉 · Native Light/Dark & Responsive Layout**
  原生纯扁平微质感界面，自动适配浅色 / 暗黑双主题；窄侧栏原地展开详情，宽屏（`>= 560px`）自动切换 Master-Detail 双栏协同视图。

---

## 实机预览 · Screenshots

| 浅色实机主览 · Light Overview | 原地展开详情与 6 格指标 · Inline Detail & Telemetry |
| :---: | :---: |
| ![浅色实机主览](assets/screenshot-light.png) | ![原地展开详情](assets/screenshot-detail.png) |

<p align="center">
  <img src="assets/screenshot-dark-wide.png" alt="暗黑模式宽屏双栏 · Dark Wide Master-Detail" width="92%" />
</p>

---

## 安装与更新 · Install & Update

### 一键安装（无需手动克隆 / No Clone Required）

```bash
orca plugin install https://github.com/silaswei-io/orca-bot-radar.git
```

首次安装若提示权限确认，按终端输出的 `--approve ap1-...` 命令授权即可。

### 更新插件 · Update

```bash
orca plugin update local.bot-radar
```

或在插件右上角「设置与更新 / Settings & Updates」面板中一键检查并热更新。

---

## 开源协议 · License

[MIT](./LICENSE) © 2026 silaswei
