# CC-Web Dock

基于开源项目 `carroxaitech/claude-dock` 衍生的四合一全栈远程协同工作台。本仓库将端到端加密通信协议（`@claudedock/shared`）、跨平台主机 Agent 守护进程（`@claudedock/agent`）、零知识 Hub 中继服务端（`@claudedock/hub`）与双栏工作台级 Web / PWA 前端（`@claudedock/web`）整合为单一独立 Monorepo，原生支持 **Windows PC（ConPTY + Windows Terminal）与 Linux 主机（POSIX PTY / tmux）双平台托管**，单仓即可完成开发、构建、打包与自托管部署，为桌面与移动端提供统一的 Claude Code 与 Antigravity (`agy`) 远程工作台。

## 界面预览

<p align="center">
  <strong>桌面端双栏工作台（和风暖色主题）</strong><br /><br />
  <img src="docs/screenshots/desktop-main.png" alt="桌面端双栏工作台（和风暖色主题）" width="720" />
</p>

<p align="center">
  <strong>夜间深色模式与行级 Diff / HTML 沙箱预览</strong><br /><br />
  <img src="docs/screenshots/desktop-dark.png" alt="夜间深色模式与行级 Diff / HTML 沙箱预览" width="720" />
</p>

<p align="center">
  <strong>多 API 渠道管理（清透青蓝主题）</strong><br /><br />
  <img src="docs/screenshots/desktop-profiles.png" alt="多 API 渠道管理（清透青蓝主题）" width="720" />
</p>

<table align="center">
  <tr>
    <th align="center">手机端对话界面</th>
    <th align="center">手机端会话抽屉与分组</th>
    <th align="center">飞书 / Telegram 通道配置</th>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/mobile-chat.jpg" alt="手机端对话界面" width="250" /></td>
    <td align="center"><img src="docs/screenshots/mobile-drawer.jpg" alt="手机端会话抽屉与分组" width="250" /></td>
    <td align="center"><img src="docs/screenshots/mobile-channels.jpg" alt="飞书 / Telegram 通道配置" width="250" /></td>
  </tr>
</table>

## 架构

```text
+-----------------------------------+
|  Browser / PWA                    |  CC-Web Dock (React 18 / IndexedDB / Web Push)
+-----------------+-----------------+
                  ^
                  |  HTTPS / WSS (/ws) / HTTP (/api/push/, /updates/, /version.json)
                  v
+-----------------+-----------------+
|  Nginx (optional)                 |  独立静态托管或反代 /ws、/agent、/api/push/、/updates/、/healthz
+-----------------+-----------------+
                  ^
                  |  127.0.0.1:3091
                  v
+-----------------+-----------------+
|  claudedock-hub (:3091, Linux)    |  E2EE 盲中继 + 内置 Web 托管 (WEB_ROOT) + /updates/ 白名单中转
+-----------------+-----------------+
                  ^
                  |  WSS /agent (协议 v1，AES-256-GCM 端到端加密)
                  v
+-----------------+-----------------+
|  claudedock Agent                 |  Windows PC (ConPTY + Windows Terminal) / Linux (POSIX PTY / tmux)
|                                   |  会话宿主、工作区同步、文件传输、多通道与双端自更新
+--------+-----------------+--------+
         |                 |
         v                 v
  +------------+    +------------+
  |   claude   |    |    agy     |  Claude Code / Antigravity (agy) CLI
  +------------+    +------------+
```

- **端到端加密盲中继**：全栈共享协议 v1 与 `AES-256-GCM`（32 字节密钥 + `deviceId` AAD）加密实现；配对密钥仅存在于 URL fragment（`#t=...&k=...`）和浏览器本地存储中，Hub 仅转发密文而不持有明文与密钥。
- **Windows / Linux 双平台原生托管**：Windows 侧内置新版 ConPTY（`conpty.dll` + `OpenConsole.exe`），兼容系统 Windows Terminal 与 `-wt` 随包便携版终端，免开公网入站端口；Linux 侧基于原生 POSIX PTY / tmux 托管，支持全天候云端 VPS 守护运行。
- **跨设备工作区同步**：会话分组、自定义别名、置顶目录与冷会话书签经加密信道持久化至主机工作区状态文件（Linux：`~/.claudedock/state/workspace.json`；Windows：安装目录 `state\workspace.json`），多端浏览器登录同一设备时实时同步。
- **单仓四包一体化**：通过 Bun Workspaces 统一管理 `shared` / `agent` / `hub` / `web` 四个子包与版本真源（`packages/shared/src/version.ts`），支持编译 Linux / Windows 单文件二进制与完整 GitHub Release 产物。

## 核心特性

- **双引擎统一工作台与 Windows 目录浏览**：桌面端双栏常驻，移动端提供全屏手势抽屉与双行顶栏（实时状态计时、上下文窗口水位、目录与渠道徽章）；侧栏支持按全部 / `agy` / `Claude` 筛选；新建会话与目录选择器（`DirPickerModal`）支持目录置顶、Linux 多级路径浏览，以及 **Windows 逻辑盘符根浏览与手动路径直达跳转**。
- **Windows 实机 `agy` 深度适配**：自动开启 Windows 控制台 VT 输出与禁用自动换行回折（防 ConPTY 重绘叠字/错行），按优先级自动发现 `%LOCALAPPDATA%\agy\bin\agy.exe`、`.cmd` 与全局安装路径并自动包装 `.cmd`/`.bat` 批处理（规避 CreateProcessW 错误），同时为 Windows 生成绝对路径 `--from-env` 钩子配置，确保 `agy` 在任意工作目录下零干扰运行。
- **`agy` 双向交互问答与实时终端**：`DecisionDock` 统一处理权限审批、计划审批与 **`agy` `ask_question` 手机/网页交互问答卡片**（支持单选、多选、自定义输入与多题串联，回写 PTY 按键序列），与电脑终端双向抢答同步——任一端作答后另一端自动收起；内置 Canvas 实时终端（`TerminalPane`）支持**桌面端鼠标滚轮与触控板逐行翻页**（`terminal.scroll`）及移动端三标签虚拟键盘（`KeyboardPanel`）。
- **热/冷会话与并发护栏**：支持自定义分组、拖拽归组、重命名、运行中状态脉动、待审批红点与未读提醒；支持一键休眠释放终端进程并保留历史书签，冷会话发消息自动原位唤醒回填历史，内置推荐并发提示（默认 `4` 个活跃终端）。
- **工程化消息渲染**：集成 `react-markdown`（GFM）、`highlight.js` 代码高亮、`diff` 行级变更视图、HTML / SVG 独立 `iframe` 沙箱预览（`sandbox="allow-scripts"`）、思考过程折叠、连续步骤聚合、Subagent 嵌套卡片、顶部任务清单、轮次导航、`react-virtuoso` 虚拟滚动与前端 Canvas 图片自动压缩（超 450 KB 自动缩放至 1920 px 以内）。
- **多 API 渠道与凭据配置**：统一读写主机 `profiles/*.cfg`（POSIX 下 `0700/0600` 权限，前端脱敏展示），支持按引擎筛选与会话内原地切换；提供斜杠命令与前端指令宏补全（内置 `/cf`、`/github`、`/ssh`）及 `DevConfigModal` 凭据管理窗口（默认 `~/.config/cc-web-dock/dev.json`，`0600` 原子写入，支持 `CLAUDEDOCK_DEV_CONFIG_PATH` 覆盖）。
- **文件抽屉、离线缓存与多通道通知**：支持 E2EE 双向分片传输（上限 50 MiB）、多文件 ZIP 打包、在线文本/图片预览；基于 IndexedDB（`cd-cache`）与 Service Worker 支持离线浏览、PWA 安装与 VAPID Web Push 推送，并在设置页直接配置飞书 / Telegram 机器人热加载启停与绑定码管理。
- **全栈检查更新与双端自动回滚**：设置页展示 Web / Hub / Agent 三端实时版本看板，支持每日首次静默检查与设置红点提醒；静态 `version.json` 联动 Service Worker 实现新版前端热刷新；**Windows 与 Linux 编译版 Agent 均支持网页受控一键升级**（SHA-256 校验、`--version` 冒烟预检、自动备份、detached 交接防自杀与启动异常全量自动回滚）；Linux Hub 服务端配套 `deploy/update-hub.sh` 一键原子升级。
- **主题与排版**：内置 4 套主题——和风暖色（`Washi Warm`，默认）、清透青蓝（`CoolVibe Light`）、编辑部米砂（`Editorial Sand`）、夜间深色（`Midnight Dark`），支持 3 档字号与移动端回车换行切换。

## 快速开始

### 从发行版安装（推荐）

默认从 `ZgDaniel/cc-web-dock` GitHub Releases 拉取经 SHA-256 校验的预编译产物。

#### 1. Windows x64 客户端（PC 本地托管）

方式 A：PowerShell 一键安装（支持 Windows PowerShell 5.1 与 PowerShell 7+，自动校验 SHA-256、保护已有 `config.json`/`profiles\`/`state\` 并幂等写入用户 `PATH`）：

```powershell
# 标准版（适合已安装 Windows Terminal 的电脑，默认安装到 %LOCALAPPDATA%\CCWebDock）
irm https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/install-windows.ps1 | iex

# 含便携 Windows Terminal 版（-WithTerminal，适合未安装 Windows Terminal 的电脑）
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/install-windows.ps1))) -WithTerminal

# 使用加速镜像前缀（示例，同时支持 -InstallDir 与 -NoPath）
& ([scriptblock]::Create((irm https://ghfast.top/https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/install-windows.ps1))) -WithTerminal -Mirror https://ghfast.top/
```

方式 B：直接下载绿色包解压即用：

1. 前往 [GitHub Releases](https://github.com/ZgDaniel/cc-web-dock/releases/latest) 下载 `claudedock-v1.0.1-win-x64.zip`（标准版）或 `claudedock-v1.0.1-win-x64-wt.zip`（内置便携 Windows Terminal Preview）。
2. 解压至固定目录后双击 `start.bat` 进入交互菜单，按 `[h]` 配置 Hub 地址与设备令牌，按 `[q]` 扫码配对（详细指引见随包 `使用说明.txt`）。

#### 2. Linux x86_64 客户端（VPS / 服务器托管）

```bash
# 直连 GitHub 安装
curl -fsSL https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/install-linux.sh | bash

# 使用加速镜像前缀（示例）
curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/install-linux.sh \
  | CLAUDEDOCK_MIRROR=https://ghfast.top/ bash
```

#### 3. Linux Hub / Web 服务端部署与升级

`deploy/update-hub.sh` 面向 Linux x86_64 服务端，支持首次部署、全量原子升级及 `--web-only` 仅更新前端（自动校验 SHA-256、备份、`/healthz` 健康探测与失败回滚）：

```bash
# 直连 GitHub 部署或升级 Hub + Web 前端
curl -fsSL https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/deploy/update-hub.sh | bash

# 使用加速镜像前缀（示例）
curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/ZgDaniel/cc-web-dock/main/deploy/update-hub.sh \
  | bash -s -- --mirror https://ghfast.top/
```

### 从源码开发与构建

前置要求：Bun 1.4+（建议在目标主机提前安装 `claude` 和/或 `agy` CLI）。

```bash
git clone https://github.com/ZgDaniel/cc-web-dock.git
cd cc-web-dock
bun install

# 按需复制本地环境变量配置
cp .env.example .env.local

# 启动前端开发服务器（自动反代 /ws、/api、/healthz、/updates 至 VITE_HUB_TARGET）
bun run dev

# 全栈校验（版本一致性 + 类型检查 + 全部单元测试）
bun run verify

# 构建 Web 静态产物（输出至 packages/web/dist/，自动生成 version.json）
bun run build

# 编译 Windows 客户端绿色包（标准版 + -wt 便携终端版）并校验包完整性
bun run package:agent
bun run package:verify

# 编译 Linux 单文件 Hub 发行包（含内嵌 web 与 deploy 模板）
bun run package:hub

# 构建完整多端 GitHub Release 资产与 latest.json
bun run package:release
```

## 生产部署

Hub 二进制运行于 Linux 服务端，支持通过 `WEB_ROOT`（见 `deploy/hub.env.example` 与 `deploy/claude-dock-hub.service`）直接内置托管前端静态页，可搭配 `deploy/nginx-claude-dock.conf` 单层反代使用；若希望由 Nginx 独立托管静态前端（推荐，支持精细缓存控制），可使用 `deploy/nginx-cc-web-dock.conf`：

```nginx
server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name ccd.example.com;

    ssl_certificate     /etc/nginx/ssl/ccd.example.com/fullchain.pem;
    ssl_certificate_key /etc/nginx/ssl/ccd.example.com/privkey.pem;

    root  /opt/cc-web-dock/web;
    index index.html;

    # 版本探测与 PWA 入口禁用强缓存，确保发版后浏览器立即感知更新
    location ~ ^/(version\.json|sw\.js|theme-init\.js|index\.html)$ {
        add_header Cache-Control "no-cache, no-store, must-revalidate" always;
        try_files $uri =404;
    }

    location /assets/ {
        add_header Cache-Control "public, max-age=31536000, immutable" always;
        try_files $uri =404;
    }

    location /ws {
        proxy_pass http://127.0.0.1:3091;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location /agent {
        proxy_pass http://127.0.0.1:3091;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location /api/push/ {
        proxy_pass http://127.0.0.1:3091;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /updates/ {
        proxy_pass http://127.0.0.1:3091;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }

    location = /healthz {
        proxy_pass http://127.0.0.1:3091;
        proxy_http_version 1.1;
        add_header Cache-Control "no-store" always;
    }

    location / {
        try_files $uri $uri/ /index.html;
    }
}
```

**配对与 PWA 安装**：

1. 部署好 Linux Hub（参考 `deploy/hub.env.example` 与 `deploy/claude-dock-hub.service`）及 Windows 或 Linux 主机 Agent 后，在 Windows 双击 `start.bat` 按 `[q]`（或在 Linux 执行 `claudedock pair --qr`）获取配对二维码与访问链接。
2. 在浏览器扫码或粘贴含 `#t=...&k=...` 的完整链接，页面会自动转存密钥至本地并清除地址栏片段。
3. 移动端浏览器选择「添加到主屏幕」即可作为独立 PWA 使用；iOS 设备需先安装至主屏幕并从桌面图标启动后方可开启 Web Push 通知。

## 检查更新与自动升级

| 组件 | 版本检测方式 | 升级方式 | 安全与回滚护栏 |
| --- | --- | --- | --- |
| Web 前端 | 每次构建自动生成 `/version.json`（含 `version` 与 `buildId`），结合每日首次静默检查与设置页手动检查 | 检测到站点部署新版前端后提示「立即刷新」，通知 Service Worker 激活新版本并热重载 | 远端查询在 Agent 离线时自动三级降级（Hub `/updates/` → GitHub `latest.json` → GitHub API），入口文件 `no-cache` 杜绝旧缓存卡死 |
| 本机 Agent（Windows / Linux 编译发行版） | 经 E2EE 通道向 Agent 发送 `update.check`（60 秒缓存合并），实时回推版本、发布说明与升级进度 | 设置页点击一键升级（`update.apply`），或在主机菜单按 `[u]` / 执行 `claudedock update` | 严禁前端传入外部 URL，仅使用主机本地仓库与镜像配置；强制 SHA-256 校验、同卷暂存并执行新二进制 `--version` 冒烟预检、自动备份（Windows 事务替换 `claudedock.exe`/`conpty.dll`/`OpenConsole.exe`，Linux 原子 rename）、detached `__finish-update` 交接防自杀，启动或健康探测失败全量自动回滚且不中断活跃会话；源码运行模式自动拒绝原地替换 |
| Hub 服务端（Linux） | 通过握手 `hubVersion` 字段与 `/healthz` 接口实时上报运行版本 | Linux 服务端执行 `deploy/update-hub.sh`（支持 `--web-dir` 同步独立前端或 `--web-only` 仅更新前端） | 强制校验更新包 SHA-256，替换前自动备份旧二进制与前端目录，重启后轮询 `/healthz` 验证健康，异常自动回滚恢复服务 |

Hub 内置的 `/updates/` 中转仅放行白名单仓库（默认 `ZgDaniel/cc-web-dock`，可通过 `UPDATE_ALLOW_REPOS` 配置或设 `none` 关闭）；`latest.json` 允许已配对浏览器凭有效 `accessToken` 读取，二进制 zip 下载严格校验 `DEVICE_TOKEN`。

## 项目结构

```text
cc-web-dock/
├── packages/
│   ├── shared/                # 共享协议 v1、AES-256-GCM 加密、SemVer 比对与统一版本真源
│   ├── agent/                 # Windows/Linux 守护进程、ConPTY/POSIX PTY 会话宿主、通道与双端自更新
│   ├── hub/                   # Linux 零知识 WebSocket 中继、Web Push、静态托管与 /updates/ 白名单中转
│   └── web/                   # 双栏 Web / PWA 工作台（React 18 + Vite 8 + 4 套主题）
├── tools/                     # 打包脚本（build-agent / build-hub / build-github-release / verify-package）与版本校验
├── deploy/                    # Linux systemd 单元、Nginx 模板、hub.env.example 与服务端 update-hub.sh
├── docs/screenshots/          # 桌面与移动端脱敏界面截图
├── install-windows.ps1        # Windows x64 客户端 PowerShell 一键安装脚本（UTF-8 BOM）
├── install-linux.sh           # Linux x86_64 Agent 一键安装脚本
├── 使用说明.txt               # Windows 客户端绿色包随包中文使用说明
├── CHANGELOG.md               # 版本演进记录（与 version:check 校验联动）
└── .env.example               # 前端开发环境变量模板
```

## 常用命令与配置

| 类别 | 命令 / 配置项 | 说明 |
| --- | --- | --- |
| 开发测试与打包 | `bun run dev`<br>`bun run verify`<br>`bun run build`<br>`bun run package:agent`<br>`bun run package:verify`<br>`bun run package:hub`<br>`bun run package:release` | 启动前端开发与反代；执行版本校验、全仓类型检查与单元测试；构建 Web 静态产物；打包 Windows 客户端绿色包（含 `-wt`）并校验完整性；打包 Linux Hub 单文件发行包；生成完整多端 Release 资产与 `latest.json` |
| 交互菜单热键（`start.bat` / `claudedock menu`） | `[1]..[N]` / `[a]` / `[p]` / `[c]`<br>`[e]` / `[u]` / `[m]`<br>`[q]` / `[r]` / `[h]`<br>`[s]` / `[d]` / `[x]` | 打开常用目录 / 添加目录 / 输入路径打开 / 继续上次会话；切换默认引擎（Claude Code / `agy`）/ 检查更新 / 绑定飞书与 Telegram；显示配对二维码 / 更换访问链接 / 配置远程 Hub 与镜像；开关开机自启 / 全链路诊断 / 退出菜单 |
| 环境变量 | `VITE_HUB_TARGET` / `VITE_DEV_CONFIG_PATH` / `VITE_UPDATE_REPO`<br>`DEVICE_TOKEN` / `WEB_ROOT` / `UPDATE_ALLOW_REPOS`<br>`CLAUDEDOCK_HOME` / `CLAUDEDOCK_DEV_CONFIG_PATH` | 前端 `.env.local` 开发反代、凭据默认路径与检查仓库；Hub `hub.env` 设备令牌、内置静态目录与更新中转白名单；Agent 数据目录覆盖与自定义凭据文件路径 |
| Agent 与服务端命令行 | `claudedock pair [--qr] [--rotate]`<br>`claudedock update [--check] [--mirror <url>]`<br>`claudedock doctor`<br>`deploy/update-hub.sh [--check] [--web-only] [--web-dir <dir>] [--mirror <url>]` | 生成或轮换配对链接；本机检查或升级 Agent（Windows / Linux 通用）；全链路运行诊断；Linux 服务端检查或一键原子升级 Hub 与前端 |
| 输入交互与内置宏 | `Enter` / `Shift+Enter`<br>`/` + `↑` `↓` `Tab`<br>`/cf` `/github` `/ssh`<br>桌面终端鼠标滚轮 / 拖拽文件或粘贴图片 | 桌面端回车发送、Shift+Enter 换行（移动端默认回车换行可切换）；触发原生命令与前端指令宏补全；关联凭据路径展开提示词；终端历史逐行翻页与图片自动压缩分片上传 |
| 主机与浏览器存储 | Linux：`~/.claudedock/{config.json,profiles/*.cfg,state/workspace.json}`<br>Windows：`<安装目录>\{config.json,profiles\*.cfg,state\workspace.json}`（默认 `%LOCALAPPDATA%\CCWebDock\`）<br>凭据文件：`~/.config/cc-web-dock/dev.json`（Windows 为 `%USERPROFILE%\.config\cc-web-dock\dev.json`）<br>浏览器：`IndexedDB: cd-cache` / `localStorage: cd.auth` | 主机侧配置、API 渠道、跨设备工作区同步与默认凭据文件（POSIX 下 `0600` 权限）；浏览器离线消息块缓存与本地配对凭据 |

## 许可证与致谢

本项目基于 [MIT](./LICENSE) 许可证开源。核心端到端加密协议、会话守护进程与 Hub 中继架构衍生自上游开源项目 [carroxaitech/claude-dock](https://github.com/carroxaitech/claude-dock)，同时在 Windows 真机适配 Antigravity (`agy`) CLI 方面吸收了 [carroxaitech/carrox-dock](https://github.com/carroxaitech/carrox-dock) 的实践经验，特此致谢。
