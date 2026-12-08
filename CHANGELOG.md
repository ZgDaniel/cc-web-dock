# 更新日志

本文件记录 CC-Web Dock 的版本演进与关键变更。

## v1.0.1 (2026-12-08)

聚焦前端交互稳定性、对话阅读体验与 `agy` 默认 OAuth 启动兼容性的维护更新。

### 改进与修复

- **对话体验与排版重构**：助手同一轮的多段说明、思考过程、工具调用与子代理统一聚合为单轮一体化卡片（单头像、单主卡边框、内嵌轻量步骤条与整轮复制），底部唯一状态栏精确区分运行态与完成态，根治残留异步任务误显「生成中…」，同步修复移动端左右对齐与展开子项缩进错位。
- **指令宏与粘贴消息净化**：自动剥离 Claude Code 粘贴标签 `<pasted_content>`（含带属性闭合标签）与前导空行，同步净化左侧会话标题；增强指令宏对多行参数（`Shift+Enter`）与附件上传场景的折叠卡片识别。
- **弱网保活与防吞字加固（纯前端）**：连接层内建 25 秒定时心跳与 5 秒超时探活（对齐服务端 60 秒空闲回收），所有断线/超时统一走毫秒级收口通道消除 30 秒僵尸挂起；输入层改为单一发送守卫、确认送达后清空（Commit-on-Ack）与会话级状态隔离，断网或发送失败秒级解锁并完整保留草稿与附件。
- **移动端窄屏适配**：精简空白输入框与终端输入法占位文案并微调窄屏布局，确保 360px 手机竖屏与大字号下全状态单行完整显示。
- **`agy` 默认 OAuth 启动修复**：移除无 API 渠道启动 `agy` 时误读 `~/.gemini/settings.json` 的逻辑，改为仅传递纯净 `{ "altScreenMode": "default" }`，避免宿主机存在 Gemini CLI 配置时报错 `unknown setting "security"` 秒退。

## v1.0.0 (2026-12-07)

首个全栈一体化 Monorepo 正式版本，整合共享协议层、跨平台 Agent 守护进程、Hub 中继服务与新版 Web 工作台，原生支持 Windows PC 与 Linux 主机双平台托管，实现开箱即用的跨端协同与自托管部署。

### 架构与工程

- 重组为 Bun Workspace 四包全栈结构：`@claudedock/shared`、`@claudedock/agent`、`@claudedock/hub`、`@claudedock/web`。
- 统一版本真源至 `packages/shared/src/version.ts`（`APP_VERSION = "1.0.0"`、`DEFAULT_UPDATE_REPO = "ZgDaniel/cc-web-dock"`），各子包与打包工具链同步收敛。
- 纳入全套 Linux / Windows 打包脚本与部署模板（`tools/package/`、`deploy/`、`install-linux.sh`），修正临时目录（`.tmp/`）与发行产物目录（`release/`）路径约束，消除越级目录写入。
- 新增 Windows PowerShell 一键安装脚本 `install-windows.ps1`（UTF-8 BOM 编码兼容 PowerShell 5.1，支持 `-WithTerminal` / `-Mirror` / `-InstallDir` / `-NoPath`、SHA-256 校验、保留既有用户配置与幂等写入用户 `PATH`）及 Windows 绿色包中文指南 `使用说明.txt`。

### 核心能力与 Windows 全平台适配

- 端到端加密（E2EE）WebSocket 中继与零知识 Hub，支持手机浏览器 PWA、Web Push 通知及飞书 / Telegram 通道配置。
- 双引擎双平台会话托管：支持 Windows PC（ConPTY + Windows Terminal / `-wt` 便携终端）与 Linux 主机（POSIX PTY / tmux）运行 Claude Code 与 Antigravity (`agy`)，支持热/冷会话跨设备工作区同步、按需唤醒与历史 transcript 无损回填。
- 完成 Windows 实机 `agy` 深度适配：控制台自动开启 VT 输出与禁用自动换行回折防止 ConPTY 重绘叠字、自动发现 `%LOCALAPPDATA%\agy\bin\agy.exe` 并兼容包装 `.cmd`/`.bat` 批处理、生成绝对路径 `--from-env` 钩子配置，并补齐 Windows 文件策略/原子写入重试兼容。
- 新增 `agy` `ask_question` 手机/网页交互问答卡片，支持单选、多选、自定义输入与多题串联回写 PTY 按键，并与电脑终端双向抢答实时同步。
- 多 API 渠道切换器（`profiles/*.cfg`）与快捷指令凭据管理（默认 `~/.config/cc-web-dock/dev.json`，支持 `CLAUDEDOCK_DEV_CONFIG_PATH` 覆盖与原子写入）。
- 全新双栏 Web 工作台：4 套内置主题、代码语法高亮、HTML/SVG 沙箱预览、上下文窗口水位展示，并新增 Windows 逻辑盘符根浏览、新建会话/目录选择手动路径跳转以及桌面端实时终端鼠标滚轮/触控板逐行翻页。
- 文件抽屉「工作区目录」精简：移除外部目录平铺项，仅保留当前项目目录、常用工作目录与 Windows 盘符分组，并支持进入子目录时保持所属根目录高亮与完整路径提示。

### 检查更新与自动升级

- 新增全栈版本上报与语义化比对能力（`semver` 解析比较、`/healthz` 版本接口、Web 构建自动生成 `version.json` 与 Service Worker 激活热刷新）。
- 设置页内置 Web 前端 / Hub 服务端 / 本机 Agent 三端实时版本看板，支持每日首次静默检查、设置入口红点提醒、更新说明折叠展开，以及 Agent 离线时的三级远端检查降级（同源 Hub `/updates/` → GitHub Release `latest.json` → GitHub Releases API）。
- 实现 Windows 与 Linux 双端受控的网页一键升级本机 Agent（`update.check` / `update.apply` / `update.state`）：仅使用主机本地配置的仓库与镜像（忽略前端外部 URL）、强制 SHA-256 校验、同卷暂存并执行 `--version` 冒烟预检、自动备份与多文件事务替换、detached `__finish-update` 交接防自杀重启，启动或健康探测失败自动全量回滚且不中断活跃会话。
- 强化 Hub `/updates/` 白名单中转（`latest.json` 支持已配对浏览器只读访问，二进制下载严格校验 `DEVICE_TOKEN`），新增 Linux 服务端一键原子更新脚本 `deploy/update-hub.sh`（支持全量升级与 `--web-only`、自动备份、`/healthz` 探测与失败回滚）。
- 守护进程重启期保护与服务加固：延迟清理孤立临时运行目录以避开活跃会话重连窗口、Hub 静态服务对 `/version.json` 强制禁用缓存（`no-cache, no-store, must-revalidate`），以及 systemd 模板补齐 `KillMode=process` 保护活跃会话子进程。
