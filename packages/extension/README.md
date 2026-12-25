<p align="center"><img src="https://raw.githubusercontent.com/izrio/dsh-vscode-copilot/HEAD/packages/extension/media/icon.png" width="96" alt="Halo"></p>

# Halo

编程代理（coding agent）的 VS Code 对话面板：侧边栏对话、逐字流式回复、紧凑的工具活动行、审批与提问、用 VS Code Diff 查看每次改动。

面板背后的「底层」可以切换：

- **DeepSeek**（原生，即 dsh）：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。功能最全，会话和 dsh Web UI、DeepSeek Desktop 共用。
- **Claude Code**（原生）：Anthropic [Claude Code](https://docs.anthropic.com/en/docs/claude-code)（以 `claude -p` 双向 `stream-json` 原生对接），与终端 Claude Code 共用登录与 `~/.claude/projects` 历史会话。
- **Codex**（原生）：OpenAI [Codex](https://developers.openai.com/codex)（以 `codex app-server` 双向 JSON-RPC 原生对接），支持模型与推理等级切换、运行中插队、提问卡片与子代理，与终端 Codex 共用登录与历史会话。
- **CodeBuddy**（原生）：腾讯 [CodeBuddy](https://www.codebuddy.ai/cli)（以 `codebuddy -p` 双向 `stream-json` 原生对接），支持多标签并发运行、子代理、订阅额度与 `~/.codebuddy/projects` 本地历史会话。
- **Pi**（原生）：[Pi Coding Agent](https://pi.dev)（以 `pi --mode rpc` 原生对接），支持多家模型提供方、思考档位与运行中 `steer` 插队。
- **ZCode**（原生）：智谱 [ZCode](https://zcode.z.ai/)（`zcode app-server --stdio` 原生对接），支持逐字流式、推理、工具行、审批、提问卡片与消息插队。
- **ACP 代理**：任何支持 [Agent Client Protocol](https://agentclientprotocol.com) 的代理。内置了 [OpenCode](https://opencode.ai)（`opencode acp`）与 Google Antigravity（`agy acp --process-per-session`），也可以自己加（例如 Gemini CLI）。

Agent 能力（读写文件、执行命令、审批、会话、模型）都由底层提供；插件负责启动和连接底层、显示界面，并补上 VS Code 的集成。这个插件以前叫 **DSH Copilot**。

[English](#english) below.

## 准备

**用 DeepSeek（dsh）**

1. 安装 dsh（`0.2.1-rc.5` 及以上，已测试到 `0.2.2-rc.5`），任选一种：
   - 安装 [DeepSeek Desktop](https://www.deepseek.com/en/download/)，在它的菜单「管理 dsh 命令…」中安装 `dsh` 命令；
   - 或执行 `npm install -g @deepseek-ai/dsh`（需要 Node ≥ 24.9）。

   插件在 `PATH` 里查找 `dsh`，也可以在设置 `harnessDeck.dsh.path` 中指定路径。
2. 第一次打开对话时按提示配置 DeepSeek API Key（保存到 dsh 的凭据存储，不会写进工作区）。

**用 Pi**

1. 执行 `npm install -g @earendil-works/pi-coding-agent`（或在设置页一键安装），确认终端里 `pi --version` 能运行，也可在设置 `harnessDeck.pi.path` 中指定路径。
2. 在终端运行 `pi` 输入 `/login` 配置模型提供方，或在插件「设置 → 服务商」里直接为 Pi 绑定服务商。
3. 在对话面板「设置 → 智能体」或「切换智能体」命令里选 **Pi**（插件以 `pi --mode rpc` 原生运行它）。

**用 CodeBuddy**

1. 执行 `npm install -g @tencent-ai/codebuddy-code`（或在设置页一键安装），确认终端里 `codebuddy --version` 能运行，也可在设置 `harnessDeck.codebuddy.path` 中指定路径。
2. 在终端运行一次 `codebuddy` 完成账号登录（与终端共用凭证与 `~/.codebuddy/projects` 会话），或在插件「设置 → 服务商」里直接为 CodeBuddy 绑定 OpenAI Chat 兼容服务商。
3. 在对话面板「设置 → 智能体」或「切换智能体」命令里选 **CodeBuddy**（插件以 `codebuddy -p` 原生流式 JSON 模式按会话独立运行，支持多标签并发）。

**用 Claude Code**

1. 执行 `npm install -g @anthropic-ai/claude-code`（或在设置页一键安装），确认终端里 `claude --version` 能运行，也可在设置 `harnessDeck.claude.path` 中指定路径。
2. 在终端运行 `claude` 输入 `/login` 登录（与终端共用会话与凭证），或在插件「设置 → 服务商」里直接为 Claude Code 绑定服务商。
3. 在对话面板「设置 → 智能体」或「切换智能体」命令里选 **Claude Code**（插件以 `claude -p` 流式 JSON 模式原生运行它）。

**用 Codex**

1. 执行 `npm install -g @openai/codex`（或在设置页一键安装），确认终端里 `codex --version` 能运行，也可在设置 `harnessDeck.codex.path` 中指定路径。
2. 在终端运行 `codex login` 登录 ChatGPT 账号（与终端共用会话与凭证），或在插件「设置 → 服务商」里直接为 Codex 绑定 OpenAI Responses / Chat 兼容服务商。
3. 在对话面板「设置 → 智能体」或「切换智能体」命令里选 **Codex**（插件以 `codex app-server` 原生运行它）。

**用 OpenCode**

1. 执行 `npm install -g opencode-ai`（或在设置页一键安装），确认终端里 `opencode --version` 能运行。
2. 在终端运行 `opencode auth login`（或在 `opencode` 中输入 `/connect`）配置模型提供方与 API Key。
3. 在对话面板的设置页或「切换智能体」命令里选 **OpenCode**。支持 Build / Plan 模式与模型切换。

**用 ZCode**

1. 安装 [ZCode 桌面端](https://zcode.z.ai/)（自动识别内置 `zcode.cjs`），或执行 `npm install -g zcode-app-cli` 安装命令行，也可在设置 `harnessDeck.zcode.path` 中指定路径。
2. 在 ZCode 桌面端或终端运行 `zcode` 登录智谱 BigModel / Z.ai Coding Plan 账号（凭证保存在 `~/.zcode`）。
3. 在对话面板的设置页或「切换智能体」命令里选 **ZCode**。

**其他 ACP 代理**：在设置 `harnessDeck.backends` 里加一项，写上名称和以 ACP 模式启动它的命令。`id` 和内置 ACP 项相同（`opencode`、`antigravity`）时替换内置项，例如写上完整路径或环境变量：

```json
"harnessDeck.backends": [
  { "name": "Gemini CLI", "command": "gemini", "args": ["--experimental-acp"] },
  { "id": "opencode", "name": "OpenCode", "command": "/usr/local/bin/opencode", "args": ["acp"] }
]
```

两种底层都需要**信任工作区**：代理会在工作区里读写文件、执行命令。

## 使用

- **打开对话**：右侧辅助侧边栏（Secondary Side Bar）里的 Halo 视图，或命令「Halo: 打开对话」。Enter 发送，Shift+Enter 换行；回复时继续发送的消息会排队。
- **切换底层**：第一次打开面板时会让你选底层（显示每个底层是否已安装、没装时的安装命令）；之后在首页点底层标签，或「…」→「底层」切换。同一时间运行一个底层，每个底层的会话分开保存。
- **上下文**：输入框上方显示当前编辑器——有选区时附带选中的代码和行号，否则只附带文件路径。点一下标签这条消息就不附带。
- **标签**：顶部标签可以拖动调整顺序；右键标签可关闭当前、左侧、右侧、其他或全部标签。关闭只是收起标签，会话仍保留，可从会话列表重新打开。
- **产物**：工作台「产物」模块（位于「定时任务」上方）汇总项目里的文档、幻灯片、网页、画布和表格产物，支持类型/项目/搜索/「有改动」筛选、卡片查看器内预览、重命名与导入文件或文件夹；移入「最近删除」的产物保留 30 天，不改变磁盘原文件。
- **删除会话**：工作台「会话」按项目分组列出历史会话；悬停条目右侧的删除按钮，或右键选择「删除会话」，确认后从列表移除并关闭对应标签（运行中的会话需要结束后才能删除）。删除只影响面板列表，不会删除底层（`~/.claude`、`~/.codebuddy` 等）的历史文件。
- **会话排序**：项目内的会话按首次创建时间倒序排列；之后无论哪个会话有新活动，列表位置都不再变化。
- **`@` 引用文件、`/` 命令**：`/explain`、`/fix`、`/test`、`/new`，以及底层自己的命令。
- **编辑器右键「Halo」**：解释、修复、写测试、添加到对话。
- **图片**：在输入框里粘贴截图或图片（底层支持时）。
- **改动**：修改文件的那一行显示增删行数，点击在 Diff 编辑器里查看。
- **审批**：底层要执行需要确认的操作时，对话末尾出现审批卡片。
- **模型、模式**：输入框工具条切换模型（上方选择模型、下方滑动调整思考等级）和权限 / 模式。ACP 底层的模型是按会话设置的：新对话沿用你上次选的模型和思考等级，已有会话保持自己的。
- **官方账号与渠道管理**：在「设置 → Agent → 账号」中可为 Claude Code、Codex、CodeBuddy、Antigravity、Pi、OpenCode、DeepSeek 等智能体登录并管理多个官方渠道账号（支持原生目录隔离 / 独立凭据槽、可选独立会话历史与按账号查询订阅额度），并可在设置页、模型选择器顶部或命令面板随时将智能体在「官方账号」与「第三方服务商」之间一键切换。Antigravity 等支持按账号隔离配置目录与常驻进程的底层，在多会话、多账号间切换时复用已就绪的热进程而无需整机重启；需要回填授权码的官方登录会在浏览器授权后提示粘贴授权码（或回调页完整网址），提交后才算登录成功。
- **外观、字体和排版**：设置 → 外观中可切换浅色 / 深色 / 跟随系统主题，以及阅读与聊天排版参数。
- **滚动到底部**：往上翻看历史时右下角出现「↓」按钮，有新内容时带提示点，点一下回到底部并继续跟随。

### 不同底层的差别

| 功能 | DeepSeek | Pi | ZCode | Claude | Codex | CodeBuddy | ACP（OpenCode / Antigravity） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 流式回复、推理、工具行、审批、待办、停止 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 文件修改的增删行数和 Diff | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 切换模型、思考等级、模式（计划模式） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅（视代理而定） |
| 会话列表、重新打开历史会话 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 图片 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 同时在几个会话里回复 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 多开标签（后台会话继续回复） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 会话改动栏（本会话改过的文件，点开看累计 Diff） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 每轮改动汇总，以及命令（如 `sed`、脚本）造成的改动 | ✅ | — | — | — | — | — | — |
| 消息插队 | ✅ | ✅ | ✅ | — | ✅ | — | — |
| 子代理卡片 | ✅ | — | — | — | ✅ | ✅ | — |
| 提问卡片 | ✅ | — | ✅ | — | ✅ | — | — |
| `/goal` | ✅ | — | — | — | — | — | — |
| 在浏览器打开底层 Web UI | ✅ | — | — | — | — | — | — |
| 订阅额度 | — | — | — | ✅ | — | ✅ | Antigravity |
| 回合级回滚 | 文件（不回溯对话） | —（暂不支持） | —（暂不支持） | —（暂不支持） | —（暂不支持） | —（暂不支持） | —（暂不支持） |
| 独立 worktree 会话 | ✅（串行单工作区） | ✅（串行单工作区） | ✅（串行单工作区） | ✅（串行单工作区） | ✅（串行单工作区） | ✅（串行单工作区） | ✅（串行单工作区） |

能力由 [`packages/shared/src/capabilities.ts`](../shared/src/capabilities.ts) 的能力描述符统一声明；界面只读描述符，不再按底层 id 判断。新增或调整底层能力时，先改描述符，再同步这张表。

DeepSeek 的「恢复本轮文件」按记录的工具片段把最后一轮改过的文件写回本轮开始前；对话不会回退，操作前会弹窗确认，且不会覆盖有未保存内容的文件。其他底层暂不提供回合级回滚。

CodeBuddy 通过原生 `codebuddy -p` 流式协议接入，按活跃会话独立运行子进程，支持多标签并发回复，并直接扫描 `~/.codebuddy/projects` 回放历史会话。

OpenCode 支持 Build / Plan 模式与模型切换；Antigravity 只能用账号登录（不能绑定第三方服务商），并支持查询订阅额度。

## 设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| `harnessDeck.backends` | 空 | 额外的 ACP 底层：`name`、`command`、`args`、`env`、`installHint`；`id` 与内置 ACP 项（`opencode`、`antigravity`）相同时替换内置项 |
| `harnessDeck.dsh.path` | 空 | dsh 可执行文件路径；为空时在 `PATH` 中查找 |
| `harnessDeck.dsh.profile` | `web` | 启动 dsh 用的 profile，默认与你自己运行的 `dsh web` 共用设置 |
| `harnessDeck.claude.path` | 空 | Claude Code（`claude`）可执行文件路径；为空时自动查找 |
| `harnessDeck.codex.path` | 空 | OpenAI Codex（`codex`）可执行文件路径；为空时自动查找 |
| `harnessDeck.codebuddy.path` | 空 | CodeBuddy（`codebuddy` / `cbc`）可执行文件路径；为空时自动查找 |
| `harnessDeck.pi.path` | 空 | Pi（`pi`）可执行文件路径；为空时自动查找 |
| `harnessDeck.zcode.path` | 空 | ZCode 可执行文件或 `zcode.cjs` 路径；为空时自动查找 |
| `harnessDeck.context.includeActiveEditor` | `true` | 发送时默认附带当前编辑器 |
| `harnessDeck.ui.language` | `auto` | 界面语言：跟随 VS Code，或固定 `zh` / `en` |
| `harnessDeck.ui.fontSize` | `0` | 对话面板字号（px）；`0` 表示比 VS Code 工作台字号大 1px |
| `harnessDeck.ui.fontFamily` | 空 | 对话面板字体 |
| `harnessDeck.ui.theme` | `dark` | 界面主题：`dark`（深色，默认）、`light`（浅色）、`system`（跟随系统 / VS Code） |
| `harnessDeck.ui.motion` | `system` | 界面动效：`system`（跟随系统，默认）、`on`（始终开启，适合云桌面 / 远程桌面）、`reduced`（减弱动效） |
| `harnessDeck.ui.codeFontFamily` | 空 | 代码、文件路径和命令输出的字体 |
| `harnessDeck.ui.showTurnChanges` | `false` | 每轮回复结束时在对话里显示改动文件卡片（dsh） |
| `harnessDeck.quota.enabled` | `true` | 自动探测并展示官方订阅用量/额度；关闭后不调用任何额度接口 |
| `harnessDeck.sessions.expirationDays` | `7` | 会话列表过期天数；超过设定天数未活跃的会话不展示在会话列表中（`0` 表示永不过期，不删除底层历史文件） |

从 DSH Copilot 升级时，原来的 `dsh.*` 设置会在第一次启动时自动搬到 `harnessDeck.*` 下。DSH Copilot 是另一个扩展 id，升级后可以把它卸载。

## 常见问题

- **右键菜单里还有「DSH」、侧边栏多一个面板**：旧版扩展 DSH Copilot 还装着。Halo 启动时会提示卸载，也可以在扩展视图里搜索 DSH Copilot 卸载。
- **「找不到 dsh / omp / codebuddy / claude-agent-acp」**：确认终端里能运行；VS Code 从图形界面启动时可能读不到 shell 里设置的 `PATH`，这时写完整路径（`harnessDeck.dsh.path`，或在 `harnessDeck.backends` 里用相同 `id` 覆盖内置项，写上 `command` 的完整路径）。
- **启动失败**：「…」→「查看日志」看插件日志；底层自己的输出在输出面板的「Halo: Backend」里（令牌和 Key 已脱敏）。
- **oh-my-pi 回复报错**：多半是模型提供方没配好，在终端里运行 `omp` 先确认能对话。
- **Claude 提示需要登录**：在终端运行 `claude` 并输入 `/login`，或给内置的 `claude` 配置 `ANTHROPIC_API_KEY`（见上面的「用 Claude」）。
- **CodeBuddy 登录**：取消了登录方式选择或进度，下次发消息时会再问。浏览器登录不方便时用 `CODEBUDDY_API_KEY`（见上面的「用 CodeBuddy」）。

## 手机端远程互通（PWA + 局域网 / 快速公网 / Tailscale / 自建中转 / 隧道）

- **开启与扫码自动配对**：在「设置 → 远程互通」、顶部标题栏远程快捷入口或命令面板（「Halo: 开启/关闭手机端远程互通」）启用宿主内嵌 HTTP/WS 桥接（默认关闭）；扫码打开后自动完成配对，一次性短效配对码通过 URL `#fragment` 传递并在换取 `HttpOnly` 设备 Cookie 后立即作废。
- **跨网、公网与无缝切换**：支持局域网多网卡选择、一键启动本机 `cloudflared` 临时公网 HTTPS 隧道（`*.trycloudflare.com`，零账号开箱即用）、`tailscale serve` MagicDNS HTTPS、**自部署中转服务**或自带 HTTPS 隧道；手机端在不同入口间切换时通过 90 秒一次性 `#handoff=` 票据自动续签登录态，无需重新扫码。
- **自部署中转服务（Self-hosted Relay，Docker / Node）与端到端加密（E2EE）**：仓库内置轻量零数据库反向隧道服务端（`packages/relay`，含 `Dockerfile`、`docker-compose.yml` 与 Caddy/Nginx HTTPS 示例）。在自有服务器启动中转并设置 `RELAY_TOKEN` 后，在 Halo「设置 → 远程互通 → 手机网页 → 自建中转」填入服务器地址与密钥即可出站建连（兼容企业代理与 WSL2）；默认支持单机根路径直出，设置 `RELAY_BASE_DOMAIN` 后也支持多开发机按子域名隔离。配对码、宿主 ECDH 公钥指纹（`#ek=` 片段钉扎）、AES-256-GCM 端到端加密会话、设备 Cookie 与 `ScopeGuard` 安全边界完全留在端侧与开发机本地（中转仅透传密文）。
- **权限、设备管理与安全边界**：支持 `read-only`（只读查看会话与 Diff）和 `operate`（对话、审批、Git 提交/推送/PR）两种作用域，已配对设备支持随时重命名、实时切换权限（立即对活跃 WebSocket 生效）及单独吊销或全部断开；安装底层、修改服务商/MCP/技能/远程管理等高危操作在远程默认屏蔽。
- **离线容错与主流 IM 推送**：内置断网/切后台幂等消息暂存队列（重连后按序自动补发）、响应式布局、PWA 主屏安装、内嵌 Diff 审阅、本地 VAPID Web Push，以及飞书、企业微信、钉钉、Telegram、Slack、Discord、Bark、ntfy 与自定义 Webhook 推送（携带可直达对应会话的完整链接，桌面 IDE 聚焦时默认静默）。
- **独立守护进程与云端 / SSH 远程开发环境（Google Colab / 远端 Linux / SSH 主机）**：
  - 在云端机器运行 `node dist/sidecar.cjs --headless-server <configRoot> <projectPath> --cloud`（自动启用 `owner` 拥有者作用域并拉起 `cloudflared` 隧道，或传 `--public-url <url>` 绑定固定域名），即可在终端打印一次性配对链接。
  - 在本地 VS Code / JetBrains / Halo Desktop 左下角「切换项目」弹出层或「设置 → 项目 → 云端开发环境」粘贴配对链接，或直接选择 **SSH 远程主机**（自动 SSH 隧道与远端 Sidecar 引导），即可像本地项目一样在本地项目与远端环境间原地一键切换（支持远端 AI CLI、文件预览、内嵌 Diff、Git 提交/分支与远端终端）。仓库内附 Google Colab 一键模板：`docs/colab/halo-colab.ipynb`。

## 多智能体协作与效率增强

- **浏览器元素 & Markdown 选区批注**：在内置浏览器审查模式下点击元素可截取局部 PNG 截图并附带批注回传对话；在 Markdown / 计划预览中划选文本可直接添加行内批注或回填计划修改意见。
- **单会话多智能体协作（Orchestration）**：无需离开当前主会话，既可从输入框「委派子智能体」选择其他底层或自定义智能体并发分派子任务（支持独立权限预设、结果自动/手动回传主对话，主会话继续运行不中断），也可由主会话通过内置 `halo-agents` MCP（`list_agents`、`start_session`、`get_session`、`wait_session`、`stop_session`，支持 `after` 依赖链与级联停止）自主编排子会话协作；实时子会话看板收口在输入框上方 `StatusDock` 及侧边栏父会话缩进子行中，并可在「设置 → 智能体 → 智能体启动的子会话」调整开关、权限上限策略与并发上限。
- **跨底层上下文交接（Context Handoff）**：在任意回合菜单选择交接至其他智能体底层，自动整理结构化目标、改动文件与工具摘要，支持一键发送或预填到输入框再编辑。
- **5 维 Token 构成 & 键盘审批流**：上下文环展示 Cache Read / Cache Write / Input / Output / Reasoning 五维分布；审批卡片支持 `Enter`/`Y`（允许）、`A`（始终允许）、`Esc`/`N`（拒绝）、`P`（预览 Diff）快捷键。
- **远程 MCP 一键 OAuth 2.1**：支持 RFC 9728 / 8414 自动发现、RFC 7591 动态客户端注册与本地回环 PKCE（S256）授权，令牌仅存入宿主 `SecretStore` 并在临近过期时自动刷新。
- **2–4 窗格异构分屏 & 终端 Scrollback 持久化**：宽屏/桌面端支持 2–4 窗格自由分屏，次级槽位可独立切换为对话 / Diff 审阅 / 终端 / 内置浏览器（支持从 Diff、终端、浏览器一键停靠到分屏）；内置终端的环形缓冲自动落盘并在重启后恢复上下文。
- **仓库级声明式 Worktree 配置与完整生命周期**：支持读取仓库根目录 `.halo/worktree.yaml`、`halo.yaml`、`orca.yaml`（兼容映射）与 `.worktreeinclude`，与本机配置自动合并；执行初始化/验收/归档脚本及终端启动时自动注入 `HALO_ROOT_PATH`、`HALO_WORKTREE_PATH`、`HALO_WORKTREE_BRANCH`、`HALO_PORT_OFFSET`（含 `ORCA_*` 兼容别名），支持 `wait-for-setup` / `parallel` 启动策略、归档前清理钩子与脏工作区强制移除二次确认。
- **PR / CI / Issue 闭环与深度 Diff 审阅**：Git 工作台支持「工作区改动」与「相对基线分支（`merge-base`）聚合 Diff」一键切换；图片 Diff 支持 **Side-by-Side / Swipe 滑块擦除 / Onion-Skin 洋葱皮** 三种对比模式；PR 状态条支持一键拉取失败 CI 日志或 PR 评审评论回灌给智能体修复，并支持按 GitHub/GitLab Issue 或 PR 编号/URL 一键拉起隔离 Worktree。
- **Agent-Native `halo` CLI 控制面与无头远端服务（`halo serve`）**：内置面向开发者与终端智能体的 `halo` CLI（全部子命令支持 `--json`，涵盖 `status`、`worktree`、`session`、`terminal`、`browser`、`serve`），可在「设置 → 高级」一键安装/卸载至系统 `PATH`（兼容 macOS/Linux/WSL2/Windows）；支持 `halo serve` 无头常驻启动及 `print-systemd` / `install-systemd` / `print-launchd` 托管模板。
- **事件驱动自动化与多 Worktree 活跃端口聚合**：定时任务统一扩展为「定时 + 事件驱动」（支持 Webhook HMAC 校验、本地 Git Hook、GitHub/GitLab PR 评论与 CI 失败轮询），并支持 `always` / `on-findings` / `silent` 三档通知策略；顶栏与状态栏自动汇总所有终端与 Worktree 的活跃本地开发端口，支持一键在内置浏览器打开、外部打开或复制地址。
- **团队协作圈（Halo Circle）双环自进化工作台**：支持公网/内网自托管多圈子 Hub（内置真实 Cron 调度、Bot 运行历史与启停、WS 心跳保活与指数退避自动重连、自定义频道与精准未读游标）；跨端 `@队友AI` 严格按机主 L0–L4 信任等级隔离 Worktree 执行（含真实合并清理、分支自动 commit/push 提 GitLab MR、运行阶段实时流式进度、取消/重试及真·反假绿基线覆盖验真）；支持 Thread 内双向 `@` 续跑 ChatOps、8 工具 `halo-circle` MCP（含 `circle_wait_task` 事件等待、`circle_get_task`、`circle_list_routes`、`circle_record_lesson`）、智能悬浮输入框（`@mention` 键盘补全、`/` Playbooks 模板、目标仓库选择）、彩色统一 Diff / 探针证据条、全功能抽屉内直接拍板、本地 Git 返工打捞与三振硬门禁派单、以及 `LESSONS.md` 一键导出。
- **开放第三方声明式插件体系**：除官方内置插件（如 Halo Circle）外，支持从 `~/.halo/plugins/<id>/halo-plugin.json` 与 `<workspace>/.halo/plugins/<id>/halo-plugin.json` 动态加载声明式插件（或通过市场一键安装 Linear / GitHub Issues 连接器模板、本地目录或 JSON 清单），支持权限声明审查、`SecretStore` 隔离密钥（`${secret:KEY}` 注入 MCP）、自定义斜杠命令与卡片/沙盒 iframe 侧边栏面板。

### 宿主级新增能力在各底层的支持情况

| 能力 | DeepSeek | Pi | ZCode | Claude | Codex | CodeBuddy | ACP（OpenCode / Antigravity / 自定义） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 仓库级 Worktree 配置 / `halo` CLI / `halo serve` / 活跃端口 / 异构分屏 / `merge-base` & 图片 Diff / PR-CI-Issue 闭环 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 |
| 事件驱动自动化（Webhook / Git Hook / PR & CI 轮询） | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 |
| 第三方插件面板、斜杠命令与 MCP 注入 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持 | ✅ 支持（不声明 MCP 能力的自定义 ACP 降级为面板/命令） |

## 隐私

插件本身不发网络请求：模型请求都由底层发出。随消息附带的上下文是你在输入框上方看到的那些标签，可以逐条关闭。

---

## English

A VS Code chat panel for coding agents: streaming replies, compact tool rows, approvals, questions, and VS Code diffs for every change. The agent behind the panel is switchable: native **DeepSeek** (`dsh`), **Claude Code** (`claude -p`), **Codex** (`codex app-server`), **CodeBuddy** (`codebuddy -p`), **Pi** (`pi --mode rpc`), and **ZCode** (`zcode app-server --stdio`), plus any [Agent Client Protocol](https://agentclientprotocol.com) (ACP) agent — **OpenCode** (`opencode acp`) and **Antigravity** (`agy acp --process-per-session`) are built in. Formerly **DSH Copilot**.

**Setup**: install at least one backend (via npm or one-click install in Settings → Agents) and sign in with its CLI or bind a model provider in Settings → Providers:

- **DeepSeek (`dsh`)**: DeepSeek Desktop → "Manage dsh command…", or `npm install -g @deepseek-ai/dsh`.
- **Claude Code**: `npm install -g @anthropic-ai/claude-code`, then `claude` → `/login` (or set `harnessDeck.claude.path`).
- **Codex**: `npm install -g @openai/codex`, then `codex login` (or set `harnessDeck.codex.path`).
- **CodeBuddy**: `npm install -g @tencent-ai/codebuddy-code`, then run `codebuddy` to sign in (or set `harnessDeck.codebuddy.path`). Runs natively via `codebuddy -p` with concurrent multi-session tabs and `~/.codebuddy/projects` history replay.
- **Pi**: `npm install -g @earendil-works/pi-coding-agent`, then `pi` → `/login` (or set `harnessDeck.pi.path`).
- **ZCode**: install ZCode Desktop or `npm install -g zcode-app-cli` (or set `harnessDeck.zcode.path`).
- **ACP agents**: **OpenCode** (`npm install -g opencode-ai`) and **Antigravity** (`agy acp`) are built in; add more in `harnessDeck.backends` (`name`, `command`, `args`, `env`). The workspace must be trusted.

**Differences**: all backends support streaming, tool rows, approvals, to-dos, stop, diffs, models/modes, session history, concurrent multi-tab sessions, session changes bar, and serial worktree sessions. Message steering is supported on DeepSeek, Pi, ZCode, and Codex; subagent cards on DeepSeek, Codex, and CodeBuddy; question cards on DeepSeek, ZCode, and Codex; subscription quota on Claude Code, CodeBuddy, and Antigravity; per-turn file rollback, `/goal`, and the browser Web UI link are DeepSeek-only.

**Settings**: `harnessDeck.backends`, `harnessDeck.accounts`, `harnessDeck.backendChannels`, `harnessDeck.providers`, `harnessDeck.dsh.path`, `harnessDeck.dsh.profile`, `harnessDeck.claude.path`, `harnessDeck.codex.path`, `harnessDeck.codebuddy.path`, `harnessDeck.pi.path`, `harnessDeck.zcode.path`, `harnessDeck.context.includeActiveEditor`, `harnessDeck.ui.language`, `harnessDeck.ui.fontSize`, `harnessDeck.ui.fontFamily`, `harnessDeck.ui.codeFontFamily`, `harnessDeck.ui.showTurnChanges`, `harnessDeck.quota.enabled`, `harnessDeck.sessions.expirationDays`, `harnessDeck.orchestration.enabled`, `harnessDeck.orchestration.permissionPolicy`, `harnessDeck.orchestration.maxConcurrency`.

**Official Accounts & Channel Switching**: manage multiple official accounts per agent under Settings → Agent → Accounts (isolated config directories / credential slots / official API keys with optional isolated sessions and per-account subscription quota) and switch any agent between official accounts and third-party providers from Settings, the Model Picker header, or the Command Palette (`Switch Model Channel / Official Account`). Antigravity isolates non-system accounts via `--gemini-dir` + `--app-data-dir` and pools warm `agy acp --process-per-session` processes per account/channel so switching sessions or accounts does not restart active backends. For sign-ins that require pasting an authorization code (e.g. Antigravity), the sign-in dialog asks for the code (or the callback page URL) after browser authorization and only reports success once it is submitted.

**Mobile Remote Access (PWA + LAN / Quick Tunnel / Tailscale / Relay E2EE / BYO Tunnel)**: disabled by default. Enable from Settings → Mobile Remote, the IDE header remote popover, or `Halo: Toggle Mobile Remote Access`; scanning the 5-minute single-use QR link (`#code=` + `#ek=` fragment-pinned host ECDH key) auto-pairs your phone browser or installed PWA with WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM end-to-end encryption over WebSocket. Supports one-click `cloudflared` Quick Tunnel (`*.trycloudflare.com`), Tailscale `serve`, self-hosted Relay, custom HTTPS tunnels, seamless cross-route session handoff (`#handoff=` single-use ticket), offline idempotent outbox queuing during reconnects, live `read-only` / `operate` scope switching and device renaming, per-device revocation, in-app Diff review, local VAPID Web Push, and IM Webhooks (Feishu, WeCom, DingTalk, Telegram, Slack, Discord, Bark, ntfy, custom) with deep links directly to the active session. Standalone headless, **Cloud Environments (Google Colab / Remote Linux)**, and **SSH One-Click Remote Host**: connect via pairing URL or direct SSH tunnel with automatic remote sidecar bootstrapping from the **Switch project → Connect cloud environment** menu (or Settings → Projects → Cloud Environments).

**Collaboration & Productivity**: includes visual browser DOM element annotation (with cropped PNG screenshots) & Markdown/plan selection annotation, **single-session multi-agent collaboration** (composer sub-agent delegation picker + live `StatusDock` sub-session board + sidebar nested rows + built-in `halo-agents` MCP with `after` DAG dependencies, cascade stop, concurrency cap, and `Settings → Agents → Sessions agents start` permission controls), cross-backend **Context Handoff**, 5-dimension Token Breakdown (`Cache Read / Cache Write / Input / Output / Reasoning`) with keyboard-driven approval shortcuts (`Enter`/`Y`, `A`, `Esc`/`N`, `P`), one-click **Remote MCP OAuth 2.1** (RFC 9728/8414 discovery, RFC 7591 DCR, loopback PKCE `S256`, `SecretStore` token storage & auto-refresh), **Heterogeneous 2–4 Split Panes ("Split Anything")** (dock Chat, Diff, Terminal, or Browser side-by-side) with persistent terminal scrollback, **Repo-Level Declarative Worktree Config** (`.halo/worktree.yaml` / `halo.yaml` / `orca.yaml` + `.worktreeinclude`, `HALO_*`/`ORCA_*` env & `HALO_PORT_OFFSET` injection, `wait-for-setup`/`parallel` startup policies, archive hooks & force-remove confirmation), **PR/CI/Issue Workflow Loop** (one-click failing CI logs & PR review comments to agent, Issue/PR → Worktree) + **`merge-base` Combined Branch Diff & Side-by-Side/Swipe/Onion-Skin Image Diff**, **Agent-Native `halo` CLI & Standalone `halo serve`** (with `--json`, PATH installer, and `systemd`/`launchd` service generators), **Event-Driven Automations** (Webhook HMAC, Git hooks, PR/CI pollers + `always`/`on-findings`/`silent` notification policies), **Multi-Worktree Active Ports Popover**, and an **Open Declarative Third-Party Plugin System** (`~/.halo/plugins`, `<workspace>/.halo/plugins`, Linear & GitHub Issues templates, `SecretStore`-isolated `${secret:KEY}` MCP injection, slash commands, and sandboxed panels — supported across all backends, degrading to commands/panels only on custom ACP agents without MCP).

**Privacy**: the extension itself makes no network requests; the backend makes all model requests. Only the context chips you see above the input box are attached to a message.
