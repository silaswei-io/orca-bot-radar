# Bot Radar (`orca-bot-radar`)

<p align="center">
  <img src="assets/cover.png" alt="Bot Radar 封面" width="100%" />
</p>

**Bot Radar** 是一款跨平台（macOS / Windows / Linux）Orca 多 Bot 实时任务雷达插件：提供主/子会话分离视图、父子任务层级 M/N 聚合、250k 上下文红线与 6 格 Token 缓存命中监测、定时等待精确倒计时，以及一键异常重试与安全批量清理。

**Bot Radar** is a cross-platform (macOS / Windows / Linux) multi-Bot task radar plugin for Orca, featuring Home/Sub scope separation, parent-child M/N subtask aggregation, 250k context redline & 6-tile Token cache monitoring, scheduled wait countdowns, one-click interrupted retries, and safe batch cleanup.

---

## 核心能力 · Core Features

- **主会话 / 子会话分离 & 互斥精准状态分段**
  独立的「主会话」与「子会话」切换栏，配合互斥状态分段（`异常` / `待确认` / `进行中` / `新完成` / `可关闭`），零重复计数、一眼定位需要处理的会话。
- **父子多 Bot 层级聚合**
  折叠态以 `M/N 进行中 →` 子任务条直观汇总活跃子进度并一键直达最近活跃子会话；展开态原地平铺完整子任务链路，无需弹窗遮挡。
- **上下文红线 & 6 格 Token 缓存命中监测**
  内置关注 / 偏高 / `250k` 红线三重上下文预警；展开详情与宽屏面板实时呈现 **6 格指标卡**（本次耗时 / 上下文占用 / 轮次 + 本轮消耗 / 缓存命中率 / 会话累计）。
- **定时等待、异常恢复与安全批量清理**
  - 青绿 `定时等待 HH:mm` 徽章与 `预计 HH:mm 触发（约 X 分钟后）` 精确倒计时；
  - 可选桌面通知、异常中断一键重试、残留任务阻断一键删除；
  - 二次确认批量清理（默认仅勾选已完成子会话，永不误清常驻主会话）。
- **原生精工视觉 · 双主题与宽窄自适应**
  原生纯扁平微质感界面，自动适配浅色 / 暗黑双主题；窄侧栏原地展开详情，宽屏（`>= 560px`）自动切换 Master-Detail 双栏协同视图。

---

## 实机预览 · Screenshots

| 浅色主览（主/子会话分离 · 状态分段 · 250k 红线） | 展开态详情（6 格 Token 缓存 · 平铺链路 · 定时倒计时） |
| :---: | :---: |
| ![浅色主览](assets/screenshot-light.png) | ![展开态详情](assets/screenshot-detail.png) |

<p align="center">
  <img src="assets/screenshot-dark-wide.png" alt="暗黑模式宽屏双栏协同视图" width="92%" />
</p>

---

## 安装与更新 · Install & Update

### 一键安装（无需手动克隆 / No Clone Required）

```bash
orca plugin install https://github.com/silaswei-io/orca-bot-radar.git
```

首次安装若提示权限确认，按终端输出的 `--approve ap1-...` 命令授权即可。

### 更新插件

```bash
orca plugin update local.bot-radar
```

或在插件右上角「设置与更新」面板中一键检查并热更新。

---

## 开源协议 · License

[MIT](./LICENSE) © 2026 silaswei
