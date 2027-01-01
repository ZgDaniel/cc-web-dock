# 更新日志

本文件记录 CC-Web Dock 的版本演进与关键变更。

## v1.1.0 (2027-01-01)

新增 OpenAI Codex CLI 第三引擎全栈集成，修复 `agy >= 1.6.7` Hook 权限弹窗/超时与会话清屏回填问题，并加固大帧同步、产物追踪与 Windows 设备指纹容错。

### 新功能

- **OpenAI Codex CLI (`codex`) 引擎全栈集成**：
  - 全链路接入共享协议、Agent 守护进程与 Web 工作台，支持自动发现本机 `codex` 可执行文件（含 Windows `.exe`/`.cmd` 优先识别与批处理包装）、新建/续接（`resume --last` / `resume <id>`）与 `doctor` / CLI / 菜单管理。
  - 通过会话级 `-c hooks.<Event>=...`、`--dangerously-bypass-hook-trust` 与 `-c mcp_servers.claudedock=...` 动态注入生命周期 Hook 及 `send_file` MCP，零修改全局 `~/.codex/hooks.json` 与 `~/.codex/config.toml`；在 `hook-forward` 中自动剥离 Codex 尚不支持的权限扩展字段防止 fail-closed。
  - 支持多 API 渠道隔离启动（独立 `model_provider` + `env_key` 与 ChatGPT 官方 OAuth 登录态切换共存）、Codex rollout JSONL 思考/正文/上下文窗口解析与 `apply_patch` 补丁产物提取，并在开启 bracketed paste 时自动使用括号粘贴避免单行长输入触发 `paste_burst` 吞掉回车。
  - Web 工作台新增三引擎选择卡片、Codex 图标与徽章、按引擎筛选渠道及 `/new`、`/review`、`/diff`、`/permissions` 斜杠命令补全。

### 改进与修复

- **修复 `agy >= 1.6.7` `PreToolUse` Hook 触发子代理弹窗与超时**：将 `agyHookStdoutResponse` 中 `PreToolUse` 缺省与异常兜底返回值由 `{"decision":"ask"}` 调整为透传 `{"decision":"allow"}`，并将 `hook-forward` 无 `CLAUDEDOCK_HOOK_URL` 及 `hook.sh` / `hook.cmd` 兜底统一为 `{}`（`Stop` 保持 `{"decision":"stop"}` 不变），解决免审批模式下子代理调用 `invoke_subagent` / `send_message` / `manage_task` 强制单次弹窗及 60 秒超时失败的问题，同时保持普通审批模式安全性与独立运行零干扰。
- **修复 `agy` 清屏、完整日志回填与排队追问**：新增 `transcript.jsonl` 到 `transcript_full.jsonl` 自动归一化与无缝升级去重（避免截断长回复及重复回放），补齐唤醒冷会话后 `/clear` 与网页端本地清屏衔接重置，并修复回合内排队追问被误去重吞消息的问题。
- **大帧分片同步与切换会话防串屏**：`HubLink` 对超长 `blocks` 同步/回填帧按 256KB 明文上限顺序分片发送（按 `seq` 升序保证断点续传无损），避免触发 Hub 1MB 帧上限导致丢帧；Web 端 `Virtuoso` 列表按 `sessionId` 重建状态，消除切换会话时的滚动残留。
- **产物文件识别增强**：`ArtifactTracker` 与前端 `matchMentionedArtifacts` 新增对 Markdown 相对路径/`file://` 链接、反引号相对路径、URL 百分号编码文件名及补丁文件目标的解析提取，使相对路径引用的文档也能准确生成可预览产物卡片。
- **Windows 设备指纹容错加固**：设备指纹采集新增可靠度判定与退化候选集，Windows 下 `reg` / `whoami` 偶发失败退化为环境变量时不再静默重置 `deviceId` 与配对凭据，待探针恢复正常后自动平滑升级。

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
