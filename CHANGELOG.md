# 更新日志

本文件记录 CC-Web Dock 的版本演进与关键变更。

## v1.0.0 (2026-12-07)

首个全栈一体化 Monorepo 正式版本，整合共享协议层、Agent 守护进程、Hub 中继服务与新版 Web 工作台，实现开箱即用的跨端协同与自托管部署。

### 架构与工程

- 重组为 Bun Workspace 四包全栈结构：`@claudedock/shared`、`@claudedock/agent`、`@claudedock/hub`、`@claudedock/web`。
- 统一版本真源至 `packages/shared/src/version.ts`（`APP_VERSION = "1.0.0"`、`DEFAULT_UPDATE_REPO = "ZgDaniel/cc-web-dock"`），各子包与打包工具链同步收敛。
- 纳入全套 Linux/Windows 打包脚本与部署模板（`tools/package/`、`deploy/`、`install-linux.sh`），修正临时目录（`.tmp/`）与发行产物目录（`release/`）路径约束，消除越级目录写入。

### 核心能力

- 端到端加密（E2EE）WebSocket 中继与零知识 Hub，支持手机浏览器 PWA、Web Push 通知及飞书/Telegram 通道配置。
- 双引擎会话托管（Claude Code 与 Antigravity `agy`），支持热/冷会话跨设备工作区同步、按需唤醒与历史 transcript 无损回填。
- 多 API 渠道切换器（`~/.claudedock/profiles/*.cfg`）与快捷指令凭据管理（默认 `~/.config/cc-web-dock/dev.json`，支持 `CLAUDEDOCK_DEV_CONFIG_PATH` 覆盖与 `0600` 原子写入）。
- 全新双栏 Web 工作台：4 套内置主题、代码语法高亮、HTML/SVG 沙箱预览、文件浏览器与上下文窗口水位展示。

### 检查更新与自动升级

- 新增全栈版本上报与语义化比对能力（`semver` 解析比较、`/healthz` 版本接口、Web 构建自动生成 `version.json` 与 Service Worker 激活热刷新）。
- 设置页内置 Web 前端 / Hub 服务端 / 本机 Agent 三端实时版本看板，支持每日首次静默检查、设置入口红点提醒、更新说明折叠展开，以及 Agent 离线时的三级远端检查降级（同源 Hub `/updates/` → GitHub Release `latest.json` → GitHub Releases API）。
- 实现受控的网页一键升级本机 Agent（`update.check` / `update.apply` / `update.state`）：仅使用主机本地配置的仓库与镜像（忽略前端外部 URL）、强制 SHA-256 校验、执行 `--version` 冒烟预检、自动备份与 detached 交接重启，启动异常自动回滚且不中断活跃会话。
- 强化 Hub `/updates/` 白名单中转（`latest.json` 支持已配对浏览器只读访问，二进制下载严格校验 `DEVICE_TOKEN`），新增服务端一键原子更新脚本 `deploy/update-hub.sh`（支持全量升级与 `--web-only`、自动备份、`/healthz` 探测与失败回滚）。
