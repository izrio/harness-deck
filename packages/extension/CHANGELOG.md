# 更新记录 / Changelog

## 0.34.1

### 中文

- **本机跨客户端实时双向同步（`~/.halo/shared`）**：新增 `SyncedSettingsStore`、`SyncedKeyValueStore` 与共享 `MemoryStore` 实时同步引擎，在 VS Code、Electron 桌面端、JetBrains Sidecar 与无头调度进程间实时同步全局配置、会话注册表、定时规则、自定义智能体、长期记忆及防重入调度锁（支持 `HARNESS_DECK_SHARED_DIR` 覆盖与 `HARNESS_DECK_DISABLE_LOCAL_SYNC=1` 禁用）；首次接入按 id/path 无损合并历史数据与旧版记忆迁移，采用按键值回声抑制防回环、`rule.nextRunAt` 计划槽位锁防跨分钟边界重跑及非 `EEXIST` 降级放行，并在共享记忆模式下完整同步容量淘汰与他端删除操作。
- **零知识加密同步新增「本机共享目录」与删除传播（Tombstone）**：跨设备加密配置同步新增内置「本机共享目录（`__local_shared__`）」目标，无需配置云盘即可在 VS Code 与桌面端之间以 `scrypt + AES-256-GCM` 实时双向加密同步服务商、账号、主密钥/密钥池与账号凭据；同步负载升级为带条目时间戳与逻辑删除记录（tombstone）的 LWW-Element-Set 合并语义，搭配单端仅存哈希的持久化基线，彻底解决服务商、账号及密钥删除后在双向同步中复活的问题。
- **桌面端原生浏览器与无头 Chromium CDP 稳定性修复**：修复 Electron `WebContentsView` 在首次导航前直接附着 debugger 导致 `Page.enable` 永久挂起超时的问题，改为先加载 `about:blank` 再暴露本地 CDP 桥接并在 `detach` 或启动失败时自动重连/清理原生视图；Windows（含 WSL2 启动宿主机 `.exe`）无头浏览器启动补齐防后台节流与 `--disable-gpu` 参数，并优先筛选普通网页/空白页 target 跳过 `edge://`、`chrome-untrusted://` 等内部页面。
- **VS Code 视图容器标题本地化修复**：修复 `package.nls.json` 与 `package.nls.zh-cn.json` 中重复逗号导致的 JSON 解析失败（侧边栏标题显示为 `%container.title%` 的问题），并新增自动化测试校验 NLS 文件语法与 `package.json` 全部占位符覆盖率。

### English

- **Local Cross-Client Real-Time Sync (`~/.halo/shared`)**: Added `SyncedSettingsStore`, `SyncedKeyValueStore`, and shared `MemoryStore` sync across VS Code, Electron Desktop, JetBrains Sidecar, and headless schedulers for global settings, session registry, schedules, custom agents, long-term memory, and cross-process schedule locks (configurable via `HARNESS_DECK_SHARED_DIR` and `HARNESS_DECK_DISABLE_LOCAL_SYNC=1`); includes lossless first-sync merging and one-time legacy memory migration, value-matched echo suppression without counter leaks, `rule.nextRunAt` schedule claim slots with non-`EEXIST` fallback, and shared-mode memory eviction and cross-process delete synchronization.
- **Encrypted Config Sync Local Shared Folder & Tombstone Deletion Propagation**: Added a built-in Local Shared Folder (`__local_shared__`) target to zero-knowledge encrypted config sync (`scrypt + AES-256-GCM`) for real-time provider, account, key-pool, and credential sync between VS Code and Desktop without cloud storage; upgraded merge sync to LWW-Element-Set with item timestamps, tombstones, and a local hash-only persisted baseline so deleted providers, accounts, and secrets propagate cleanly and never resurrect.
- **Desktop Native Browser & Headless Chromium CDP Stability Fixes**: Fixed Electron `WebContentsView` hanging on `Page.enable` by completing initial `about:blank` navigation before attaching the CDP bridge, re-attaching/closing cleanly on `detach` or launch errors, adding anti-throttling and `--disable-gpu` flags for Windows/WSL2 headless Chromium launches, and selecting normal/blank page targets while skipping internal `edge://` / `chrome-untrusted://` pages.
- **VS Code View Container Title Localization Fix**: Removed a stray duplicate comma in `package.nls.json` and `package.nls.zh-cn.json` that prevented VS Code from parsing NLS files (causing `%container.title%` to render literally), and added an automated test validating NLS JSON syntax and 100% placeholder coverage.

## 0.34.0

### 中文

- **跨底层长期记忆系统（Memory）与内建 `halo-memory` MCP**：新增零原生依赖、透明可编辑的本地长期记忆存储（`MemoryStore`、`MemorySearch`、`MemoryMcpServer`）与设置页 `MemorySettings`，支持 `global` 与按项目路径隔离的 `project` 双作用域、自动相关检索注入、无痕模式（`incognito`）隔离、重复与陈旧条目清理，并通过内建 `halo-memory` MCP 向全部智能体开放 `memory_search` / `memory_save` / `memory_list` / `memory_delete`。
- **Chrome Browser Relay 扩展与真实浏览器复连**：新增 Manifest V3 浏览器插件 `packages/chrome-extension`（随 VSIX / Sidecar / 桌面端自动分发）与宿主侧 `ChromeRelayBridge`、引导卡片 `ChromeRelayGuideCard`，支持按会话隔离 Tab Group（`Halo`、`Halo 2`...）后台操作而不抢占当前标签页焦点，复用用户真实浏览器登录态并采用 `127.0.0.1` 回环绑定、256-bit 令牌常量时间校验与 `chrome-extension://` Origin 白名单。
- **多智能体战前简报、编队预设、Prompt Apps 与运行中防休眠**：新增编排预设（`FormationPresets`）与战前简报/文件冲突预检器（`BriefingPlanner` + `BriefingConfirmDialog`），通过拓扑排序与写入路径重叠检测在启动前提供归属指定或自动串行化消解；新增参数化斜杠命令表单运行器 Prompt Apps（`PromptAppRunnerDialog`，支持 `{{placeholder}}` 模板校验与单遍渲染）；新增跨平台运行中防系统空闲休眠（`KeepAwakeManager` / `harnessDeck.power.keepAwakeWhileRunning`，支持原生 `powerSaveBlocker` 与 `caffeinate` / `systemd-inhibit` / PowerShell 降级）。
- **Cloudflare Serverless Relay、多路由竞速（HedgedDial）与帧内压缩**：新增 `packages/relay/cloudflare`（Cloudflare Workers + Durable Objects）一键边缘部署中继；移动端与远程连接接入 `HedgedDial` 多路由阶梯竞速选路（`lan` / `tailscale` / `quick-tunnel` / `relay`）与有界断链诊断日志，并新增带 Zip Bomb 防护的同构帧内压缩（`relayCompression`）。
- **消息状态账本（ThreadStateLedger）与全链路性能优化**：引入跨端唯一消息状态账本与防消失守卫（`ThreadStateLedger` / `VanishGuard`），消除滞后快照覆盖实时流式消息或导致已删条目复活的问题；系统性优化后端流式投影、虚拟列表（`useVirtualThread`）、传输层、宿主广播、工作台文件/Git 面板、JetBrains JCEF 桥接、Electron 桌面端及 Rust `halo-daemon` 网关与 IPC 吞吐；同时沉淀 `docs/postmortem/` 事故复盘库与自动化提交前反模式扫描脚本（`scripts/postmortem-check.mjs`）。

### English

- **Cross-Backend Long-Term Memory & Built-in `halo-memory` MCP**: Added zero-native-dependency, human-editable local memory storage (`MemoryStore`, `MemorySearch`, `MemoryMcpServer`) and `MemorySettings` UI with `global` and per-project scopes, automatic relevance retrieval, incognito isolation, deduplication/pruning, and the built-in `halo-memory` MCP server (`memory_search`, `memory_save`, `memory_list`, `memory_delete`) across all backends.
- **Chrome Browser Relay Extension**: Added the Manifest V3 Chrome extension (`packages/chrome-extension`, automatically staged into VSIX, Sidecar, and Desktop packages), host `ChromeRelayBridge`, and `ChromeRelayGuideCard`, enabling agents to reuse real browser login sessions in isolated per-session Tab Groups (`Halo`, `Halo 2`, ...) without stealing focus, secured by `127.0.0.1` loopback binding, 256-bit constant-time token verification, and `chrome-extension://` origin checks.
- **Orchestration Pre-Flight Briefing, Formation Presets, Prompt Apps & Keep Awake**: Added `FormationPresets`, `BriefingPlanner`, and `BriefingConfirmDialog` for topological wave planning, write-path conflict detection, and owner/serialization conflict resolution before multi-agent runs; added parameterized Prompt Apps (`PromptAppRunnerDialog`) with single-pass `{{placeholder}}` rendering and field validation; added cross-platform `KeepAwakeManager` (`harnessDeck.power.keepAwakeWhileRunning`) using native `powerSaveBlocker` or `caffeinate` / `systemd-inhibit` / PowerShell fallbacks.
- **Cloudflare Serverless Relay, HedgedDial Multi-Route Racing & Frame Compression**: Added `packages/relay/cloudflare` (Cloudflare Workers + Durable Objects) for serverless edge relay deployment; added `HedgedDial` staggered multi-route racing (`lan`, `tailscale`, `quick-tunnel`, `relay`) with bounded drop telemetry and isomorphic payload frame compression (`relayCompression`) with zip-bomb protection.
- **ThreadStateLedger, End-to-End Performance & Postmortem Guardrails**: Introduced `ThreadStateLedger` and `VanishGuard` to prevent stale snapshots from erasing live streaming messages or resurrecting deleted entries; delivered broad performance optimizations across backend projections, virtualized chat threads (`useVirtualThread`), transport, host streaming, workbench/Git views, JetBrains JCEF bridge, Electron desktop, and Rust `halo-daemon`; added the `docs/postmortem/` incident archive and automated anti-pattern checker (`scripts/postmortem-check.mjs`).

## 0.33.2

### 中文

- **Rust `halo-daemon`、沙盒与隐私网关纵深安全加固**：隐私脱敏网关改用进程随机主密钥按会话派生 HMAC 密钥，严格隔离跨会话占位符并在会话退出时自动吊销映射，新增路径遍历与超大请求体拦截及多字节 UTF-8 安全处理；IPC 改用限长行读取防内存耗尽并避免对已退出会话/PTY 泄漏订阅协程；`halo-supervisor`、`halo-pty`、`halo-sandbox` 与 `halo-vault` 补强进程组彻底终止、已退出 PTY 淘汰、子进程继承 stdout 时及时吊销令牌、Linux 私有随机掩码目录、macOS SBPL 真实路径规范化与上游地址严格校验。
- **CodeBuddy 并发 OAuth 凭据交接与账号隔离**：新增 `CodebuddyAuthHandover` 三层防护（只读 `0600` 内存快照无 `refreshToken` 交接、进程内与跨进程锁单飞续期、FIFO 串行租约降级），防止并发运行多个 CodeBuddy CLI 进程触发服务端 refresh token 重用检测导致会话 401 吊销；`AccountIsolation` 补齐磁盘认证锁与同账号/新旧快照校验。
- **远程中继、E2EE 与跨端（Desktop / JetBrains）安全边界加固**：`relay` 服务端与远程隧道新增非回环强制鉴权、WS/HTTP 并发与缓冲区上限以及严格头/路径校验，移动端与宿主 E2EE 新增连接周期与单调递增序号（`seq`）防重放；Electron 桌面端补强主窗口来源 IPC 鉴权、外链协议白名单、导航拦截、CDP 桥接常量时间令牌比对与退出时清理子进程树；JetBrains 插件补强 JCEF 导航/弹窗白名单、资源服务路径规范化、终端环境变量安全转义、WSL2 `/mnt/*` 路径过滤与焦点/状态监听器释放。
- **宿主服务、工作台与 Webview 稳定性修复**：补齐 Git / PR 工作流外网命令代理透传、技能按底层隔离暂存（`stageSkillsForBackend`）、文件预览 4MB 上限以及 Circle Hub / 子智能体编排 / 云端存储与无头运行器健壮性加固；Webview 修复异构分屏槽位同步、浏览器网络响应缓存上限与非活跃标签事件隔离、拖拽监听器卸载清理、移动端审批按钮触控尺寸及底层能力别名统一判定。

### English

- **Rust `halo-daemon`, Sandbox & Privacy Gateway Security Hardening**: Derived per-session privacy HMAC keys from a random gateway secret with strict cross-session placeholder isolation, automatic mapping revocation on session exit, traversal/oversized-body rejection, and safe multibyte UTF-8 handling; added bounded IPC line reading and stopped spawning subscribers for exited sessions/PTYs; hardened `halo-supervisor`, `halo-pty`, `halo-sandbox`, and `halo-vault` with process-group termination, exited PTY eviction, prompt token revocation even with inherited stdout, randomized Linux private mask directories, canonical macOS SBPL paths, and strict upstream base URL validation.
- **CodeBuddy Concurrent OAuth Credential Handover & Account Isolation**: Added `CodebuddyAuthHandover` with three-layer concurrency protection (read-only `0600` in-memory snapshot handover without `refreshToken`, in-process + cross-process single-flight refresh locking, and FIFO serial lease fallback) to prevent concurrent CodeBuddy CLI runs from triggering refresh-token reuse revocation (401s), alongside disk auth locking and snapshot freshness/account matching in `AccountIsolation`.
- **Relay, E2EE & Cross-Surface (Desktop / JetBrains) Hardening**: Enforced non-loopback auth tokens, concurrency/buffer caps, and strict header/URL checks on `packages/relay` and tunnel clients, and added connection-epoch monotonic `seq` replay protection to mobile/host E2EE; hardened Electron desktop with main-window IPC sender verification, safe external URL & navigation guards, constant-time CDP bridge token verification, and child process-tree cleanup on exit; hardened JetBrains with JCEF browse/popup allowlists, normalized resource serving, safe terminal env escaping, WSL2 `/mnt/*` filtering, and listener disposal.
- **Host Services, Workbench & Webview Stability Fixes**: Threaded HTTP proxy settings through Git/PR CLI actions, added per-backend skill staging (`stageSkillsForBackend`) and a 4MB text preview cap, and hardened Circle Hub, sub-session orchestration, cloud storage, and headless runners; fixed split-pane slot reconciliation, browser network body bounds and inactive tab event isolation, drag-listener cleanup on unmount, mobile interaction button sizing, and unified backend capability alias resolution.

## 0.33.1

### 中文

- **Windows 桌面端与 `halo-daemon` 进程启动修复**：Windows 桌面端可执行文件名调整为 `HaloDesktop`（保持应用显示名、快捷方式与安装包名为 `Halo`），避免被 Windows GameDVR / Xbox Game Bar 误判为《光环》游戏而弹出 `ms-gamingoverlay` 提示；`halo-daemon` / `halo-sandbox` 与托管子进程通道新增 `windowsVerbatimArguments` 透传（Windows 侧使用 `raw_arg`），修复经由 `cmd.exe` 启动 `.cmd` 智能体 CLI 时的参数转义问题，同时统一启用 `CREATE_NO_WINDOW` / `windowsHide: true` 消除黑框闪烁、修复 Windows 环境变量大小写重复覆盖问题，并在子进程环境中默认剥离继承自 Electron Sidecar 的 `ELECTRON_RUN_AS_NODE`。
- **WSL2 代理容错与 VS Code 代理劫持绕过**：`proxyFetch` 底层直连、HTTP 代理与隧道套接字请求改用 `new http.ClientRequest` 配合独立 Agent，绕过 VS Code Remote-WSL 下 `@vscode/proxy-agent`（`http.proxySupport = "override"`）将回退直连再次劫持到不可达本地代理的问题；不可达的 WSL2 自动探测 Windows 宿主机代理在回退直连成功后缓存 30 秒跳过重复等待超时，并优化 `describeFetchError` 避免重复拼接错误原因。
- **ZCode 启动诊断与 Figma MCP 市场条目更新**：`ZcodeClosedError` 保留退出码、信号与进程退出时未换行的尾部 `stderr`，便于排查 ZCode 启动阶段提前退出原因；MCP 市场中的官方 Figma 条目切换至远程端点 `https://mcp.figma.com/mcp`（支持 OAuth 登录），移除本地 `127.0.0.1:3845` 硬编码覆盖。

### English

- **Windows Desktop & `halo-daemon` Process Spawning Fixes**: Renamed the Windows desktop executable to `HaloDesktop` (keeping the product name, shortcuts, and installer as `Halo`) to prevent Windows GameDVR / Xbox Game Bar from misidentifying `Halo.exe` as the game Halo and popping up `ms-gamingoverlay`; added `windowsVerbatimArguments` pass-through across `halo-protocol`, `halo-daemon`, `halo-sandbox` (`CommandExt::raw_arg`), and `RuntimeBridge` / `NodeProcessSpawner` to fix `.cmd` CLI argument quoting via `cmd.exe`, enabled `CREATE_NO_WINDOW` / `windowsHide: true` to stop console window flashes, made Windows child environment merging/stripping case-insensitive, and stripped inherited `ELECTRON_RUN_AS_NODE` from spawned child processes and detached daemons.
- **WSL2 Proxy Fallback & VS Code Proxy-Agent Bypass**: Switched direct, HTTP proxy, and tunneled socket requests in `proxyFetch` to `new http.ClientRequest` with dedicated agents so VS Code Remote-WSL's `@vscode/proxy-agent` (`http.proxySupport = "override"`) cannot hijack fallback connections back to unreachable loopback proxies; cached unreachable auto-detected WSL2 Windows proxies for 30s after successful direct fallback, and deduplicated `describeFetchError` messages.
- **ZCode Startup Diagnostics & Official Figma Remote MCP**: Preserved exit code, signal, and trailing unflushed `stderr` on `ZcodeClosedError` for clearer startup failure diagnostics; updated the curated/built-in Figma MCP marketplace entry to Figma's official remote endpoint (`https://mcp.figma.com/mcp` with OAuth) and removed the hardcoded `127.0.0.1:3845` local override.

## 0.33.0

### 中文

- **多智能体可视化编排画布与内联编排流**：新增右侧工作区与全屏「智能体编排画布」（`AgentCanvasView`），以拓扑节点胶囊、实时光导数据流连线与底部悬浮检视抽屉呈现主/子智能体的输入 Prompt、实时输出与数据流；输入框上方新增紧凑「多智能体编排流条」（`WorkflowPipelineBar`），支持主控编排（`guided`）与直跑 DAG（`direct`）双模式、串/并行拓扑节点配置及内置/自定义工作流配方（`harnessDeck.orchestration.recipes`）保存与一键载入。
- **2–4 窗格异构分屏、终端 Scrollback 持久化与活跃端口聚合**：`SplitPaneWorkspace` 升级为异构分屏（"Split Anything"），次级槽位可独立切换或从右侧面板一键停靠对话、Diff 审阅、终端与内置浏览器；内置终端环形缓冲自动落盘并在重启后恢复上下文（`scrollbackStore`）；新增多 Worktree / 终端活跃端口聚合（`ActivePortsAggregator` + `PortsPopover`），顶栏一键打开内置浏览器、外部打开或复制地址。
- **仓库级声明式 Worktree 配置、PR / CI / Issue 闭环与深度 Diff 审阅**：支持读取并合并仓库根目录 `.halo/worktree.yaml`、`halo.yaml`、`orca.yaml`（兼容映射）与 `.worktreeinclude`，执行脚本与终端启动自动注入 `HALO_ROOT_PATH` / `HALO_WORKTREE_PATH` / `HALO_WORKTREE_BRANCH` / `HALO_PORT_OFFSET`（含 `ORCA_*` 别名），支持 `wait-for-setup` / `parallel` 启动策略、归档前清理钩子与脏工作区强制移除确认；Git 工作台支持 `merge-base` 分支聚合 Diff 切换与图片 Diff 三模式对比（Side-by-Side / Swipe 滑块擦除 / Onion-Skin 洋葱皮）；新增 PR / CI / Issue 闭环，支持一键将失败 CI 日志或 PR 评审评论回灌给智能体修复，并按 Issue / PR 编号或 URL 一键拉起隔离 Worktree。
- **Agent-Native `halo` CLI、无头常驻服务（`halo serve`）、事件驱动自动化与第三方插件体系**：新增面向开发者与终端智能体的 `halo` CLI 控制面（全子命令支持 `--json`，涵盖 `status`、`worktree`、`session`、`terminal`、`browser`、`serve`），可在「设置 → 高级」一键安装/卸载至系统 `PATH`（兼容 macOS / Linux / WSL2 / Windows），支持 `halo serve` 无头常驻服务与 `systemd` / `launchd` 服务模板；定时任务扩展为「定时 + 事件驱动自动化」（Webhook HMAC 校验、本地 Git Hook、GitHub/GitLab PR 评论与 CI 失败轮询及 `always` / `on-findings` / `silent` 通知策略）；开放声明式第三方插件体系（`~/.halo/plugins` 与 `<workspace>/.halo/plugins`、Linear / GitHub Issues 连接器模板、权限审查、`SecretStore` 隔离 `${secret:KEY}` MCP 注入、自定义斜杠命令与沙盒面板）。
- **Halo Circle v2 协作工作台与 `halo-daemon` 安全加固**：Halo Circle 升级为双环自进化协作工作台，内置真实 Cron 调度、Bot 运行历史与启停、WS 心跳保活与退避重连、自定义频道与精准未读游标、8 工具 `halo-circle` MCP（新增 `circle_wait_task` / `circle_get_task` / `circle_list_routes` / `circle_record_lesson`）、Thread 双向 `@` 续跑、智能悬浮输入框（`CircleComposer`）、彩色统一 Diff 预览与探针证据条、真·反假绿基线验真及 `LESSONS.md` 导出；Rust `halo-daemon` / `halo-vault` / `halo-sandbox` 补强 TCP IPC 恒定时间令牌鉴权、单会话隐私映射防串话、已退出会话淘汰清理、Linux `0600` 挂载目标权限与进程树终止逻辑。
- **桌面端内置 stdio Sidecar、CodeBuddy 每日签到与体验打磨**：Electron 桌面端改为内置 stdio JSON-RPC 2.0 `DesktopSidecarBridge` 直连打包的 `sidecar.cjs`（免 HTTP 端口与配对流程），接入 `safeStorage` 硬件加密凭据与原生文件选择/剪贴板；新增 CodeBuddy / WorkBuddy 每日自动与手动签到、终端引导登录凭据即时检测及 JetBrains 切换账号/登录/签到快捷动作；重做支持缩放平移旋转与多图切换的大图灯箱（`Images`），新增 `harnessDeck.ui.motion` 动效偏好设置并优化远程移动端摘要条与 CodeMirror 编辑器体验。

### English

- **Visual Agent Orchestration Canvas & Inline Pipeline Bar**: Added the right-panel and fullscreen `AgentCanvasView` with topological node pills, live glowing data-flow edges, and an inspection drawer for prompts, live output, and stream events; added the compact `WorkflowPipelineBar` above the composer supporting `guided` (coordinator) and `direct` (DAG) modes, serial/parallel step editing, and reusable built-in/custom workflow recipes (`harnessDeck.orchestration.recipes`).
- **Heterogeneous 2–4 Split Panes ("Split Anything"), Persistent Terminal Scrollback & Active Ports Popover**: Upgraded `SplitPaneWorkspace` so secondary slots can host Chat, Diff review, Terminal, or Embedded Browser (with one-click dock-to-split actions); persisted terminal scrollback ring buffers across restarts (`scrollbackStore`); added multi-worktree/terminal active local port aggregation (`ActivePortsAggregator` + `PortsPopover`) with one-click open in embedded browser, external browser, or copy URL.
- **Repo-Level Declarative Worktree Config, PR / CI / Issue Loop & Enhanced Diff Review**: Added parsing and merging of repo-level `.halo/worktree.yaml`, `halo.yaml`, `orca.yaml` (compatibility mapping), and `.worktreeinclude` with automatic `HALO_ROOT_PATH`, `HALO_WORKTREE_PATH`, `HALO_WORKTREE_BRANCH`, and `HALO_PORT_OFFSET` (plus `ORCA_*` aliases) injection, `wait-for-setup` / `parallel` startup policies, pre-archive cleanup hooks, and dirty worktree force-remove confirmation; added `merge-base` combined branch diff toggling, 3-mode image diff (`Side-by-Side`, `Swipe`, `Onion-Skin`), one-click failing CI logs / PR review comments back into the agent, and Issue/PR → Worktree creation.
- **Agent-Native `halo` CLI, Standalone `halo serve`, Event-Driven Automations & Open Third-Party Plugin System**: Added the `--json`-capable `halo` CLI control plane (`status`, `worktree`, `session`, `terminal`, `browser`, `serve`) with one-click cross-platform `PATH` install/uninstall in Settings → Advanced and `systemd` / `launchd` service generators; expanded Schedules into time + event-driven automations (HMAC-verified Webhooks, local Git hooks, GitHub/GitLab PR comment & CI failure pollers, and `always` / `on-findings` / `silent` notification policies); introduced declarative third-party plugins (`~/.halo/plugins` & `<workspace>/.halo/plugins`, Linear & GitHub Issues templates, permission review, `SecretStore`-isolated `${secret:KEY}` MCP injection, custom slash commands, and sandboxed panels).
- **Halo Circle v2 Collaborative Workbench & Rust `halo-daemon` Security Hardening**: Upgraded Halo Circle with real hub Cron scheduling, bot run history & toggle, WebSocket heartbeat/backoff reconnect, custom channels & unread cursors, an 8-tool `halo-circle` MCP (`circle_wait_task`, `circle_get_task`, `circle_list_routes`, `circle_record_lesson`), bidirectional `@` Thread ChatOps, `CircleComposer`, colorized unified Diff & probe verification cards, anti-false-green baseline verification, and `LESSONS.md` export; hardened `halo-daemon`, `halo-vault`, and `halo-sandbox` with constant-time TCP IPC auth tokens, strict per-session privacy mapping isolation, exited-session eviction, `0600` Linux bind-mount targets, and process-tree termination fixes.
- **Desktop Native stdio Sidecar, CodeBuddy Daily Check-in & UX Polish**: Switched Electron desktop to a bundled stdio JSON-RPC 2.0 `DesktopSidecarBridge` (eliminating loopback HTTP ports and pairing) backed by OS `safeStorage` credential encryption and native file dialogs; added automatic/manual CodeBuddy/WorkBuddy daily check-in, immediate terminal-login credential probing, and JetBrains account/login/check-in actions; rebuilt the image lightbox with cursor-anchored zoom, pan, pinch, rotate, and multi-image gallery navigation; added `harnessDeck.ui.motion` motion preference plus remote summary strip and CodeMirror polish.

## 0.32.0

### 中文

- **命名路由组、多 API Key 槽位池与隐私脱敏分级治理**：新增命名路由组引擎（`RoutingGroupEngine`），支持 `smart`（EWMA 延迟+权重）/ `order` / `rotate` / `usage` / `pace` 五种路由策略、会话级 Prompt Cache 粘性保护、冷却期自动跳过与决策轨迹，`ModelPicker` 支持直接选用 `group/<id>` 虚拟模型；新增单服务商多 API Key 槽位池（`ProviderKeyPool`）与独立 429/5xx 冷却退避；端侧隐私脱敏升级为按敏感类别（密钥与数据库连接串 / 邮箱 / IP / 自定义词）独立配置 `mask / warn / block / off` 分级动作，新增实时脱敏沙盒预览与脱敏审计记录，并全面升级服务商表单、卡片与用量账本界面。
- **一键场景方案（Scene Profile）与账号池驾驶舱重构**：新增一键场景方案（`SceneProfileStore`）与 VS Code / JetBrains 快捷切换命令，可将多底层渠道路由、模型、推理强度与隐私脱敏开关打包为场景方案一键原子切换并支持回退；账号设置页重构为按底层聚合的账号池驾驶舱（摘要条、额度对比表、进度条与统一操作菜单），支持隐藏/恢复系统默认账号并自动清理关联引用。
- **内置浏览器会话级隔离与多标签 MCP 控制**：`halo-browser` MCP 为每个聊天会话自动绑定独立浏览器作用域，支持多会话并行查看与验证页面互不干扰；新增 `browser_new_tab`、`browser_list_tabs`、`browser_close_tab` 多标签管理能力并优化浏览器发现与推流管线。
- **底层独立托管版本管理、子智能体模型覆盖与对话体验打磨**：支持通过 Halo 独立安装、切换与还原底层 CLI 托管版本（自动滤除平台后缀子版本并兼容 WSL 路径隔离）；`halo-agents` 编排增强 `list_agents` 返回可用模型列表，`start_session` 与 `SubSessionOrchestrator` 支持显式指定或继承 `model` 与 `reasoningEffort`；优化思维链/活动轨迹时间轴（`ThinkingTrace`、`ActivityRows`、`AssistantMessage`）、`Composer`、`TabBar` 与附件菜单交互细节。

### English

- **Named Routing Groups, Multi-Key Pools & Tiered Privacy Governance**: Added `RoutingGroupEngine` with five routing strategies (`smart` EWMA latency + weight, `order`, `rotate`, `usage`, `pace`), session-level prompt-cache stickiness, automatic cooldown skipping, decision traces, and virtual `group/<id>` models in `ModelPicker`; added per-provider multi-API-key slot pools (`ProviderKeyPool`) with independent 429/5xx cooldowns; upgraded privacy masking with per-category `mask / warn / block / off` actions (including database connection secrets), a live masking preview sandbox, audit logs, and redesigned provider/usage ledger views.
- **One-Click Scene Profiles & Account Pool Cockpit Overhaul**: Added `SceneProfileStore` plus VS Code / JetBrains quick-switch commands to bundle multi-backend channels, models, reasoning efforts, and privacy masking toggles into atomically switchable scene profiles with rollback; rebuilt Account Settings into a grouped account-pool cockpit (summary strip, quota comparison table, quota bars, and unified actions menu) with hide/restore support for system default accounts.
- **Per-Session Isolated Embedded Browser & Multi-Tab MCP Tools**: `halo-browser` MCP now binds each chat session to an isolated browser scope so concurrent sessions can inspect and verify pages without interfering; added `browser_new_tab`, `browser_list_tabs`, and `browser_close_tab` tools alongside browser discovery and screencast improvements.
- **Halo-Managed Backend CLI Versions, Sub-Session Model Overrides & Chat UX Polish**: Added isolated install, switch, and restore flows for Halo-managed backend CLI versions (filtering platform-suffixed sub-versions with WSL path isolation); enhanced `halo-agents` `list_agents` with known models and added `model` / `reasoningEffort` overrides (and agent-profile inheritance) to `start_session` and `SubSessionOrchestrator`; refined `ThinkingTrace`, `ActivityRows`, `AssistantMessage`, `Composer`, `TabBar`, and attachment menu styling.

## 0.31.0

### 中文

- **Rust `halo-daemon` 守护进程、系统级账号隔离与原生 PTY**：新增 Cargo 工作区（`halo-protocol`、`halo-vault`、`halo-sandbox`、`halo-pty`、`halo-daemon`），提供带环形回放缓冲的持久会话托管、零明文凭证保险库与流式本地网关、Linux/WSL2 非特权命名空间与 Landlock 写入白名单、macOS Seatbelt、Windows Job Object 隔离及 `portable-pty` 原生终端；无缝接入全部 7 个底层并在缺失原生二进制时自动平滑降级至 Node。
- **Halo Circle 多人多仓协作中枢**：新增 Halo Circle Hub 服务端、Bot Runner、Docker Compose 一键部署配置、内建 `halo-circle` MCP 服务器、验证凭证（Verification Proof）与工作台 Circle 协作视图，支持跨仓库智能体委派、经验教训（LESSONS）共享与团队群聊协同。
- **模型网关治理与隐私脱敏**：在 TypeScript 与 Rust `halo-daemon` 双端实现流式隐私脱敏与实时还原（确定性占位符、密钥/邮箱/IP/自定义词规则与豁免列表）；新增用量账本与模型计费统计、服务商故障转移池（Failover Pool）、多协议转换与流式断点续传，并在设置页提供完整的隐私脱敏与用量账本管理界面。
- **配置同步、会话迁移与市场插件详情**：新增原子化配置写入、多端配置同步（`ConfigSyncService`）与跨路径会话迁移（`SessionRelocationService`）；重设计类 Kettu 产物查看器（交互画布缩放平移、Markdown 大纲、HTML 多视口预览），扩展 MCP 市场至官方 Registry 分页浏览并新增插件注册表与详情弹窗。
- **启动提速与核心体验打磨**：新增目录预热缓存、冷启动发消息自动排队与失败回填草稿、额度 SWR 刷新机制；全面优化 Composer、TabBar、ContextRing、ModelPicker、RunStatus、SessionLoading 交互与多底层上下文占用/速率投影，修复 Webview 复制与侧边栏截断问题。

### English

- **Rust `halo-daemon` for OS-Level Session/Account Isolation & Native PTY**: Added a Rust Cargo workspace (`halo-protocol`, `halo-vault`, `halo-sandbox`, `halo-pty`, `halo-daemon`) delivering persistent session supervision with replay ring buffers, a zero-plaintext credential vault and streaming loopback gateway, Linux/WSL2 unprivileged namespace bind-mounts + Landlock write allowlists, macOS Seatbelt, Windows Job Objects, and `portable-pty` native terminals; integrated across all 7 backends with automatic Node fallback.
- **Halo Circle Multi-Repo Collaboration Hub**: Added the Halo Circle Hub server, Bot Runner, Docker deployment stack, built-in `halo-circle` MCP server, verification proofs, and the Workbench Circle UI for cross-repository agent delegation, shared team LESSONS, and collaborative channels.
- **Model Gateway Governance & Privacy Masking**: Implemented streaming privacy masking and restoration in both TypeScript and Rust `halo-daemon` (deterministic placeholders, secret/email/IP/custom rules, and allowlists); added a usage ledger with model pricing, provider failover pool, protocol translation, and stream continuation, complete with settings UI panels.
- **Config Sync, Session Relocation & Kettu Artifact / Marketplace Upgrades**: Added atomic config persistence, `ConfigSyncService`, and `SessionRelocationService`; redesigned the Artifact Viewer after Kettu (pan/zoom canvas, Markdown outline, responsive HTML preview), expanded the MCP Marketplace with paginated Official Registry v0.1 browsing, and added a plugin registry and detail dialog.
- **Startup Performance & UX Polish**: Added warm catalog caching, cold-send queuing with draft rollback on startup failure, and quota SWR refresh; polished Composer, TabBar, ContextRing, ModelPicker, RunStatus, SessionLoading, and multi-backend context/usage projections, plus clipboard and layout fixes.

## 0.30.0

### 中文

- **跨底层原生上下文压缩与高水位提醒**：通过能力描述符（`compact: 'native' | 'dynamic' | 'none'`）统一适配 dsh、Claude Code、Codex（`thread/compact/start`）、Pi（原生 `compact` RPC）、CodeBuddy、ZCode 与支持 `/compact` 的 ACP 代理；支持从上下文占比浮层（含可选「保留重点」输入）、`/compact` 斜杠命令、应用内命令面板与 VS Code 命令触发；上下文达到 85% 时在输入框上方自动弹出可收起的高水位一键压缩提醒条，并实时展示压缩中状态与压缩完成通知。
- **跨平台真 PTY 内置终端全面重构**：按优先级自动接入原生 `node-pty`（含 VS Code 自带预编译模块）、Windows 零外部依赖原生 ConPTY 桥接（`CreatePseudoConsole` / `ResizePseudoConsole`）、增强版 Unix Python3 PTY（开启 `IUTF8` 与 `VERASE=\x7f`）及带本地行编辑缓冲的管道兜底，彻底修复 Windows / 非 PTY 下退格键无法删除字符的问题；接入 DSR 光标查询自动应答、活体 `xtermRegistry` 实例池（`convertEol: false`，切标签不销毁重放）与终端键盘/防重复粘贴协调器。
- **桌面端原生 `WebContentsView` 内置浏览器、清晰度优化与多标签隔离**：Electron 桌面端接入原生 `WebContentsView` 与本地令牌化 CDP 桥接（100% 原生清晰度，弹层/拾取自动无损垫底切换）；全端 CDP 推流升级为静止无损 PNG 补帧、88 实时画质、WSL2 2x 与最高 3x HiDPI 原生对齐；右侧栏多开浏览器标签按 `tabId` 实现宿主实例、状态与画面帧完全隔离。
- **工作台「市场」「总览 v2」「产物」与子智能体编排**：新增工作台一级「市场」模块（直连官方 MCP Registry 25 个精选服务与 12 个官方/社区 GitHub 技能仓库，内置全离线品牌与技能图标块，技能/MCP 默认对全部智能体生效）并移除设置页中的「扩展」分组；总览重构为「待评审 / 全景 / 已处理」三视角与按需系统提醒条；侧边栏顶部新增「新建会话」按钮；集成「产物」模块与内置 `halo-agents` 多智能体编排与子会话看板。
- **移动端操作全面增强与核心体验修复**：全站 25+ 复制入口统一支持非 HTTPS 局域网 `execCommand('copy')` 降级；触屏设备放行系统原生选字复制长按菜单，并新增移动端选区浮动操作条（一键复制选中 / 引用回复）；手机端软键盘回车默认换行避免误发、附件快捷菜单支持一键插入 `@` / `/` / 图片 / 委派、触屏下默认显示常用操作按钮；同步修复连续点击新建会话持续新增空标签，以及插件底部项目始终跟随当前 VS Code 工作区目录。

### English

- **Native Cross-Backend Context Compaction & High-Watermark Reminder**: Unified native compaction via `capabilities.compact` (`'native' | 'dynamic' | 'none'`) across dsh, Claude Code, Codex (`thread/compact/start`), Pi (native `compact` RPC), CodeBuddy, ZCode, and ACP agents advertising `/compact`; triggerable from the `ContextRing` popover (with optional focus instructions), `/compact`, the in-app Command Palette, and VS Code commands; automatically displays a dismissible high-watermark reminder banner at ≥ 85% context usage with one-click compact and live compacting feedback.
- **Cross-Platform Real PTY Terminal Overhaul**: Introduced a 4-tier PTY transport (`node-pty` including VS Code's bundled prebuild, zero-dependency Windows ConPTY `CreatePseudoConsole` bridge, hardened Unix Python3 PTY with `IUTF8` and `VERASE=\x7f`, and a local line-editing pipe fallback), fixing broken Backspace deletion on Windows; added `TerminalDsrResponder`, live `xtermRegistry` pooling (`convertEol: false`, preserving scroll/buffer across tab switches), and a terminal key/paste controller.
- **Desktop Native `WebContentsView` Browser, Clarity Upgrades & Multi-Tab Isolation**: Electron desktop now renders embedded browsers via native `WebContentsView` with a local tokenized CDP bridge; CDP screencast across all surfaces upgraded to lossless PNG crisp frames, quality 88 streaming, WSL2 2x and up to 3x HiDPI alignment; multiple right-panel browser tabs are now isolated per `tabId` across host instances, state, and frames.
- **Marketplace, Overview v2, Artifacts & Agent Orchestration**: Added the top-level Marketplace module backed by the official MCP Registry and 12 official/curated GitHub skill repositories with offline brand/skill tiles and all-agent defaults (removing Settings → Extensions); rebuilt Overview into Open / Panorama / Resolved views with an on-demand system alert strip; added a sidebar top New Session button, the Artifacts module, and `halo-agents` sub-session orchestration.
- **Mobile Operations & Core Fixes**: Added non-HTTPS LAN clipboard fallback (`execCommand('copy')`) across 25+ copy actions, restored native touch long-press selection menus, and added a floating `MobileSelectionBar` (one-tap Copy & Quote reply); mobile soft-keyboard Enter now inserts newlines, mobile attach popover provides quick `@` / `/` / Image / Delegate actions, and touch devices show hover-only controls; fixed repeated New Session tab creation and VS Code active workspace folder auto-follow.

## 0.29.2

### 中文

- **重新构建与跨平台测试修复**：修复代理相关测试在 macOS / Windows 上绑定 `127.0.0.2` 环回别名导致的 `EADDRNOTAVAIL` 失败，改用可移植方式覆盖 WSL2 网关回退分支；随版本重新构建 VS Code、JetBrains 与桌面端发布产物。

### English

- **Rebuild & Cross-Platform Test Fix**: Fixed the proxy tests failing with `EADDRNOTAVAIL` on macOS / Windows due to binding the `127.0.0.2` loopback alias, covering the WSL2 gateway fallback branch portably; rebuilt VS Code, JetBrains, and desktop release artifacts for this version.

## 0.29.1

### 中文

- **修复内置浏览器空白首页输入网址偶发不提交**：地址栏同步 `browser.url` 的 effect 此前在首次挂载时也会重置输入值，存在竞态覆盖用户刚输入的网址，导致按 Enter 不触发 `browserLaunch` / `browserNavigate`；现仅在 URL 实际发生变化时同步，彻底消除该竞态。

### English

- **Fix intermittent failure to submit URL on the embedded browser blank home page**: The `browser.url` sync effect previously reset the input value on initial mount too, racing with user input and causing Enter not to trigger `browserLaunch` / `browserNavigate`; it now syncs only when the URL actually changes, eliminating the race.

## 0.29.0

### 中文

- **工作台总览、定时任务与会话列表全面升级**：总览模块重构为三栏收件箱（待处理 / 消息 / 已处理历史 + 任务上下文面板），支持在总览内直接审批、回答提问、审阅计划、处理工作流人工门控与任务验收，提供批量安全授权、稍后处理、运行中抽屉与停止操作；恢复独立「定时任务」模块并支持 5 字段 Cron、权限范围（只读 / 编辑项目 / 编辑并运行命令 + 联网开关）、单次运行限时、手动取消、接下来三次触发预览、运行历史与 6 个开箱模板；会话侧栏改为按项目文件夹分组、单行展示智能体图标与三态状态指示、折叠聚合状态与项目内新建。
- **文件工作区、内容搜索与行级审阅**：右侧「文件」模块升级为多标签文件阅读 / 编辑舞台，支持目录树懒加载与 `fs.watch` 实时刷新、文件名子序列模糊搜索、`?` / 内容全文搜索（`git grep` 优先，非 Git 回退 Node 扫描）、本轮改动过滤、图片 / SVG 预览与缩放、内联新建 / 重命名 / 删除、乐观并发保存冲突提示与强制覆盖、在 IDE 中打开及相对路径复制；新增跨文件行级审阅批注停靠栏与 `Mod+L` / 选区引用到对话。
- **终端与内置浏览器增强**：内置终端新增 512KB UTF-8 安全回放缓冲、5ms 输出合包、OSC 标题 / Bracketed Paste / 备用屏幕探测、本地 dev-server URL 一键在内置浏览器打开、前台命令忙态与自动标题、手动重命名、水平分屏、后台未读标记、零依赖缓冲区查找（大小写 / 正则）、选区发给智能体、批量关闭与关闭忙终端二次确认；内置浏览器新增页内查找（CSS Custom Highlight）、平板视口预设、单元素标注锁定与选中边框同步、页面刷新 / 跳转自动清理选中与标注、空白启动地址输入页，并统一使用内置 Elements / Console / Network 调试面板。
- **多会话隔离、单进程 Pi 与资源清理**：Pi 底层改为按会话独立 `pi --mode rpc` 子进程，支持多会话 / 多项目真正并行；各底层启动配置（MCP / Skills / ZCode / dsh patch）改为按次隔离临时目录并在退出 / 失败 / 停止时清理；`ProviderProxy` 按作用域复用的独立令牌与审批 / 提问 / 中断消息 `backendId` / `sessionId` 路由，避免跨会话串号；增量消息携带 `sessionKey` 防止延迟更新污染当前会话；修复文件操作符号链接逃逸、`.git` 重命名保护与跨项目检查点工作区错位问题。

### English

- **Workbench Overview, Schedules & Session List Overhaul**: Rebuilt Overview as a three-column inbox (open / messages / done history + task context panel) with inline approvals, questions, plan review, workflow manual gates, task review, batch safe approval, later deferral, a running-now drawer, and per-session stop; restored the standalone Schedules module with 5-field Cron, permission scopes (read / edit / commands + web toggle), per-run timeout, manual cancel, next-three previews, run history, and 6 starter templates; redesigned the sessions sidebar with project-folder grouping, single-line agent icons and three-state status marks, collapsed status aggregation, and per-project new session.
- **Files Workspace, Content Search & Line-Level Review**: Upgraded the right-side Files module into a multi-tab reader/editor with lazy directory tree and live `fs.watch` refresh, fuzzy file search, `?` / full-text content search (`git grep` first with Node fallback), turn-change scope filter, image/SVG preview with zoom, inline create/rename/delete, optimistic save conflict detection with force overwrite, open-in-IDE, and path copy; added a cross-file line-review note dock plus `Mod+L` / selection quoting into chat.
- **Terminal & Embedded Browser Upgrades**: Added a 512KB UTF-8-safe replay buffer, 5ms output batching, OSC title / Bracketed Paste / alt-screen scanning, one-click open of detected local dev-server URLs, foreground busy state and auto titles, rename, split pane, background unread markers, dependency-free buffer search (case / regex), send selection to agent, close-all, and busy-close confirmation; embedded browser gained find-in-page (CSS Custom Highlight), tablet viewport preset, locked single-element annotation selection with synchronized overlays, automatic selection/annotation cleanup on reload/navigation, blank home URL input, and a unified built-in Elements / Console / Network debug panel.
- **Multi-Session Isolation, Per-Session Pi & Resource Cleanup**: Pi now spawns an independent `pi --mode rpc` process per session for true multi-session / multi-project parallelism; per-launch config files (MCP / Skills / ZCode / dsh patch) are isolated by launch directory and cleaned up on exit / failure / stop; scoped `ProviderProxy` tokens are reused per scope and approval / question / interrupt routing carries `backendId` / `sessionId` to prevent cross-session leakage; incremental messages include `sessionKey` to drop stale updates; hardened file operations against symlink escapes and `.git` renames, and fixed workspace binding for cross-project checkpoints.

## 0.28.0

### 中文

- **内置浏览器页面元素标注与对话引用闭环**：新增页面元素标注拾取模式（`annotateMode`）、浏览器右键「引用此元素到对话」以及已选元素的自动/固定附加机制；输入框上方通过紧凑胶囊芯片（`BrowserAnnotationChips`）展示引用元素详情（定位选择器、CSS 来源、无障碍名称、可见文本与脱敏属性），发送时以防 Prompt 注入的结构化数据块随消息传给代理并在用户气泡与全底层（dsh / Claude / CodeBuddy / Codex / Pi / ZCode / ACP）会话历史中无损还原，`browser_snapshot` MCP 工具同步返回当前选中元素摘要。
- **原生 Chromium DevTools 内嵌、独立弹窗与 Console 报错一键发给 Agent**：内置浏览器调试面板（`BrowserDevTools`）新增本机回环原生 Chromium DevTools `inspector` 嵌入，支持在原生与 Halo 内置 Elements / Console / Network 面板间一键切换、左/下/右三向停靠及桌面端独立 DevTools 窗口弹出；顶栏新增可折叠 Console 报错聚合条（去重计数与源码定位），支持一键「发给 Agent」以安全围栏代码块带入输入框。
- **远程访问作用域简化**：`ScopeGuard` 收敛为仅限制 `read-only` 客户端，`operate` / `owner` 放行全部宿主与配置写操作（仅对 `read-only` 移动端快照剥离配对码）；移动端 `operate` 客户端支持按路径添加项目目录、移除最近项目及管理云端环境与远程存储。

### English

- **Built-in Browser Element Annotation & Chat Reference Flow**: Added page element annotation picking mode (`annotateMode`), context menu "Reference element in chat", and automatic/pinned attachment of selected elements; the composer displays compact reference chips (`BrowserAnnotationChips`) with selector, CSS source, accessible name, visible text, and sanitized attributes, serializes them as prompt-injection-safe structured data blocks on send, and restores them cleanly in user bubbles and across all backend session projections (dsh, Claude, CodeBuddy, Codex, Pi, ZCode, and ACP), while `browser_snapshot` MCP now exposes the currently selected element summary.
- **Native Chromium DevTools Embedding, Detached Window & Console Error Send-to-Agent**: Enhanced `BrowserDevTools` with embedded local loopback native Chromium DevTools (`inspector.html`), one-click switching between native and Halo built-in Elements/Console/Network panels, left/bottom/right docking, and detached DevTools windows on desktop Electron; added a collapsible Console error summary bar with deduplication, source locations, and one-click "Send to Agent" injection into the composer.
- **Simplified Remote Access Scopes**: Streamlined `ScopeGuard` so only `read-only` clients are restricted while `operate` / `owner` allow host and config write actions (stripping pairing codes only for `read-only` mobile snapshots); enabled mobile `operate` clients to add project directories by path, remove recent projects, and manage cloud environments and remote storage.

## 0.27.0

### 中文

- **浏览器元素截图批注与 Markdown / 计划划选批注**：内置浏览器审查模式支持对选中 DOM 元素自动裁剪局部 PNG 截图（结合 `Page.getLayoutMetrics` 精确补偿页面滚动偏移），并附带标签、路径与用户批注直接回传对话输入框；Markdown 预览、计划卡片与对话文本新增划选浮动批注条（`SelectionAnnotationWrapper`），支持一键引用片段批注或直接回填计划修改意见。
- **跨底层上下文交接（Context Handoff）**：回合操作菜单升级为支持跨智能体底层的结构化交接，自动提取目标摘要、已修改文件、工具活动与自定义备注，支持直接发送至目标底层新会话或预填到输入框二次编辑，并在目标底层无效时返回明确报错。
- **5 维 Token 构成剖析与键盘驱动审批流**：上下文环与用量面板拆解展示 `Cache Read` / `Cache Write` / `Input` / `Output` / `Reasoning` 五维分布（无重复计数，并修复 ZCode 重复累计）；审批卡片支持 `Enter`/`Y`（允许）、`A`（始终允许）、`Esc`/`N`（拒绝）、`P`（预览 Diff）快捷键，且在焦点位于按钮/链接/输入框时保护原生交互不被劫持。
- **远程 MCP 一键 OAuth 2.1 授权与自动刷新**：支持 RFC 9728 / RFC 8414 自动发现、RFC 7591 动态客户端注册与本地回环 PKCE（`S256`）授权流程，强制校验 HTTPS/回环端点协议，令牌仅存于宿主 `SecretStore` 并在临近过期时自动刷新，授权/撤销/删除后实时触发底层扩展热重载。
- **看板 YAML 多步工作流与人工审批门禁（Manual Gate）**：看板任务新增零依赖轻量 YAML 多步编排，支持跨步骤变量插值（`{{task.prompt}}`、`{{steps.<id>.output}}`、`{{gate.feedback}}`）、每步独立切换底层/模型/权限与 `useWorktree`，并支持 `gateAfter` / `gate` 人工门禁暂停审批、附带修改意见重试上一步或终止任务。
- **2–4 窗格分屏、并行 Worktree 池、Relay E2EE 与 SSH 远程主机**：宽屏与桌面端新增 2–4 窗格并行视图（支持次级窗格实时流式同步、待审批提示条与就地发送），同底层多 Git Worktree 拥有独立并行控制器实例且事件互不干扰；远程互通升级为配对链接 `#ek=` 片段钉扎宿主 ECDH 公钥 + WebCrypto ECDH P-256 / HKDF-SHA256 / AES-256-GCM WebSocket 端到端加密（密钥仅存 `SecretStore` 且禁止明文降级）；云端环境新增 SSH 远程主机一键建连与自动远端 Sidecar 引导。

### English

- **Browser Element Screenshot & Markdown / Plan Selection Annotations**: Embedded browser inspection now captures scroll-compensated cropped PNG screenshots (via `Page.getLayoutMetrics` + CDP `clip`) alongside element selectors and user comments directly into the composer; added floating selection annotation (`SelectionAnnotationWrapper`) across Markdown previews, plan cards, and chat replies for one-click quoted feedback or plan revisions.
- **Cross-Backend Context Handoff**: Upgraded turn fork actions into structured cross-backend Context Handoff, assembling goals, modified files, tool summaries, and user notes with send-immediately or prefill-composer modes and explicit error reporting for unknown target backends.
- **5-Dimension Token Breakdown & Keyboard Approval Flow**: Expanded `ContextRing` to visualize `Cache Read`, `Cache Write`, `Input`, `Output`, and `Reasoning` cleanly without double-counting (including fixing duplicate turn accumulation in ZCode); added keyboard shortcuts (`Enter`/`Y`, `A`, `Esc`/`N`, `P`) to approval cards while protecting native `Enter` activation on focused buttons, links, and inputs.
- **One-Click Remote MCP OAuth 2.1 & Auto-Refresh**: Added RFC 9728 / RFC 8414 metadata discovery, RFC 7591 Dynamic Client Registration, and loopback PKCE (`S256`) authorization with strict HTTPS/loopback endpoint validation, `SecretStore`-only token persistence, transparent expiry refresh, CSP-safe external auth launch, and automatic backend extension reload on authorize/revoke/delete.
- **Lightweight YAML Multi-Step Workflows & Human-in-the-Loop Manual Gates**: Added zero-dependency YAML multi-step orchestration on Kanban tasks with step variable interpolation (`{{task.prompt}}`, `{{steps.<id>.output}}`, `{{gate.feedback}}`), per-step backend/model/permission overrides, worktree isolation, and `gateAfter` / `gate` manual approval pauses with approve, retry-previous-with-feedback, or cancel actions.
- **2–4 Split Panes, Parallel Worktree Pool, Relay E2EE & SSH Remote Host**: Added 2–4 pane split layouts with live secondary pane sync, pending interaction prompts, and safe inline messaging backed by isolated per-worktree controller instances; hardened Relay remote access with `#ek=` fragment-pinned host ECDH keys and WebCrypto ECDH P-256 + HKDF-SHA256 + AES-256-GCM WebSocket E2EE (keys stored solely in `SecretStore` with no plaintext downgrade); added one-click SSH remote host tunneling with automated remote Sidecar bootstrapping.

## 0.26.0

### 中文

- **全底层内置浏览器与 MCP 挂载打通**：`halo-browser` 内置浏览器 MCP 新增工具调用指引（`instructions`），引导代理在查看、调试、截图本地页面时优先使用内置浏览器；**ZCode** 自动生成隔离运行时配置（`ZCODE_CLI_SETTINGS_FILE`，无损合并用户 `~/.zcode/cli/setting.json`、为内置浏览器开启 `alwaysLoad: true` 并抑制自带 `browser-use` 插件），在新建/恢复会话与后台无人值守任务中结合 `mcp/list` 探测与参数兼容回退安全注入 MCP；**Pi** 通过 `--extension` 注入会话级直连 MCP 扩展脚本（不修改 `~/.pi/agent/mcp.json`）；**Claude Code / CodeBuddy** 每次启动自动刷新最新 Skills/MCP 挂载（CodeBuddy 为内置浏览器关闭延迟加载），**Codex** 显式声明 `mcp_servers.<name>.enabled=true`；切换内置浏览器 AI 开关时自动同步扩展签名并热刷新空闲底层与 ACP 草稿会话。
- **双环星轨品牌视觉与离线插画焕新**：全面统一 VS Code 插件、JetBrains 插件（含 `pluginIcon.svg` 及浅/深色侧边栏图标）、Electron 桌面端、Webview `HarnessDeckLogo` 与移动端 PWA（`icon-192.png` / `icon-512.png`、`manifest.webmanifest`、`sw.js` 缓存升级 `v2`）为新版双环星轨光环图标；为首次运行引导（`RuntimeSetupView`）、手机扫码配对（`MobilePairingGate`）、内置浏览器与终端空状态配备离线内联插画，全面兼容严格 Webview CSP。
- **设置页五大管理模块 Bento 网格与筛选体验重构**：账号、智能体、服务商、技能与 MCP 五大设置页扩展至宽幅布局，统一顶部页头、工具胶囊与主操作按钮，并新增 `bento-card-default` 选中高亮态、账号活跃配额驾驶舱与渠道路由分区、服务商本地协议网关快捷卡片与编码套餐预设、智能体安装状态筛选，以及已安装技能与 MCP 实时搜索过滤。

### English

- **Unified Built-in Browser & MCP Injection Across All Backends**: Added MCP `instructions` to `halo-browser` so agents prefer the embedded sidebar browser when inspecting, testing, or screenshotting local pages; added isolated `ZCODE_CLI_SETTINGS_FILE` runtime config generation for **ZCode** (merging `~/.zcode/cli/setting.json`, setting `alwaysLoad: true` for `halo-browser`, and suppressing ZCode's built-in `browser-use` plugin) with `mcp/list` probing and `-32602` fallback across interactive and unattended runs; added session-scoped `--extension` MCP registration with `exposure: 'direct'` for **Pi** (without touching `~/.pi/agent/mcp.json`); refreshed Skills/MCP staging on every **Claude Code / CodeBuddy** launch (disabling deferred loading for `halo-browser` on CodeBuddy), enabled `mcp_servers.<name>.enabled=true` on **Codex**, and wired browser AI toggle changes to refresh idle backends and ACP draft sessions.
- **Refreshed Halo Brand Identity & Offline Empty-State Illustrations**: Unified the new dual-ring Halo emblem across VS Code, JetBrains (`pluginIcon.svg` plus light/dark tool window icons), Electron desktop, Webview `HarnessDeckLogo`, and mobile PWA assets (`icon-192.png`, `icon-512.png`, `manifest.webmanifest`, and `sw.js` cache `v2`); added CSP-safe offline inline illustrations for runtime setup, mobile pairing, empty browser, and empty terminal views.
- **Settings Management Bento Grid & Filter Redesign**: Expanded Accounts, Agents, Providers, Skills, and MCP settings pages to a wider layout with unified headers, compact tool capsules, `bento-card-default` highlight styling, dedicated active-account quota cockpit and channel routing sections, local protocol gateway & coding-plan quick presets, installed/missing agent filters, and live search for installed skills and MCP servers.

## 0.25.0

### 中文

- **工作台「文件」面板目录懒加载、递归搜索与云盘分页拉取**：新增工作区目录浏览与搜索接口（`listWorkspaceFiles`），支持按目录懒加载真实磁盘子目录（含空目录）与文件（不再受 `@` 补全 50 条截断限制），以及工作区内递归搜索（自动跳过 `.git`、`node_modules` 等缓存目录并校验防止符号链接逃逸）；Google Drive 与 Google Cloud Storage 远端存储适配器同步补齐 `nextPageToken` 分页拉取与去重。
- **会话 Markdown 图片渲染与链接行号跳转**：支持安全加载并渲染 Markdown 中的本地图片（`file://`、`~/`、绝对及相对工作区路径，校验扩展名与文件魔数）及代理感知的外部 `http(s)` 图片，支持点击放大预览与打开原文件；新增 Markdown 链接安全解析与过滤，支持 `http(s)` / `mailto:` 外部打开以及本地文件路径与 `#L10-L20` / `:10` 行号跳转；ACP 与 ZCode 投影同步支持内联图片与图片附件还原。
- **Git 分支与工作区状态实时监听同步**：新增纯 Node.js `GitWorkspaceWatcher`（监听 `.git` 目录与 `refs/heads`，兼容 worktree / submodule 及 WSL2 挂载下的可见窗口轻量 `HEAD` 兜底读取），并联动 VS Code 内置 `vscode.git` HEAD 变化与窗口聚焦事件，外部切分支后毫秒级刷新底栏与工作台；`readGitStatus` 补充 `symbolic-ref` 回退以兼容空仓库初始分支。
- **ZCode / ACP / Codex 会话加载与恢复稳定性增强**：`ZcodeController` 为 `session/resume` 增加瞬态错误重试与 25s 超时保护，补充 `readState` / `messages` 快照回退合并并在非致命加载失败时保留当前标签；`ZcodeSessionProjection` 过滤隐藏与合成消息并提取 `goal`、错误提示及工具 `state`；ACP / Codex / ZCode 异步加载增加连接实例校验，防止重连或切号后旧请求覆盖新状态。

### English

- **Lazy Workspace File Browser, Recursive Search & Paginated Cloud Storage**: Added `listWorkspaceFiles` for on-demand directory browsing (listing all real subdirectories, including empty folders, without the 50-item `@`-completion cap) and recursive workspace search (skipping `.git`, `node_modules`, and build caches while guarding against symlink escapes); added `nextPageToken` pagination and deduplication to Google Drive and Google Cloud Storage adapters.
- **Markdown Image Rendering & Safe Line-Number Link Navigation**: Added validated local (`file://`, `~/`, absolute, and workspace-relative paths with extension and magic-byte checks) and proxy-aware remote `http(s)` image loading in chat Markdown with click-to-zoom preview and open-file actions; added safe Markdown URL transformation and link parsing supporting `http(s)` / `mailto:` external links and local file paths with `#L10-L20` / `:10` line-range navigation; added inline image and attachment extraction for ACP and ZCode projections.
- **Real-Time Git Branch & Status Watcher**: Added pure-Node `GitWorkspaceWatcher` (watching `.git` directories and `refs/heads` across normal repos, worktrees, and submodules, with visibility-gated `HEAD` polling for WSL2 mounts) alongside VS Code `vscode.git` HEAD and window-focus subscriptions for instant branch/status synchronization; added `symbolic-ref` fallback in `readGitStatus` for unborn branches.
- **Hardened ZCode, ACP & Codex Session Loading & Resume**: Added transient-error retries and 25s request timeouts for ZCode `session/resume`, `readState`/`messages` snapshot fallbacks, and non-destructive error handling that keeps the active tab on transient failures; updated `ZcodeSessionProjection` to skip hidden/synthetic messages and extract `goal`, errors, and `state`-object tool statuses; added connection identity guards (`this.link === link`) across ACP, Codex, and ZCode async session loading.

## 0.24.2

### 中文

- **修复 ZCode 计划审批（`ExitPlanMode`）批准不生效及其他交互协议对齐**：ZCode 审批回包按协议要求回传选项值 `"approve"`（不再误将本地化按钮文案当作拒绝反馈回灌模型），同时支持自定义修改反馈（`plan_approval_feedback`）与无反馈拒绝（`decline`）；修复多题 `AskUserQuestion` 答案键映射（同步填充 `answers[questionText]` 与 `answer_${index}`）、从 `interaction/requestPermission` 的 `options` 中提取「始终允许」规则（`permissionUpdates`），并在会话投影与控制器中同步 `planEnabled` 状态。
- **输入框底栏用量展示与浮层升级**：订阅用量底栏标识重设计为「内嵌 `5h` / `7d` 标签的独立迷你圆环 + 剩余百分比 + 极细竖线分隔」横向舒展布局；悬浮用量面板升级为清爽分组单圆环样式，支持「每周限额 / 5 小时限额」「`{n}% 剩余`」以及精确复合重置倒计时（如 `4 天 18 小时后重置`）。
- **底栏项目与分支筛选框自适应宽度**：移除输入框底部项目切换与分支切换按钮及下拉菜单的固定宽度与 `...` 省略截断，改为按内容自适应展宽并在窄面板下自动换行。

### English

- **Fix ZCode Plan Approval (`ExitPlanMode`) & Interaction Protocol Alignment**: Return the protocol-required `"approve"` value (instead of localized button labels that ZCode treated as rejection feedback) when approving a plan, while cleanly handling revision feedback (`plan_approval_feedback`) and empty declines (`decline`); fixed multi-question `AskUserQuestion` answer mapping (`answers[questionText]` and `answer_${index}`), extracted `permissionUpdates` from `interaction/requestPermission` `options` for "Always allow", and synced `planEnabled` across ZCode session projection and controller state.
- **Redesigned Composer Usage Badge & Quota Popover**: Replaced the cramped dual-ring readout with paired labeled circular rings (`5h` / `7d` centered inside each ring) alongside remaining percentages and a subtle vertical hairline divider; redesigned the usage popover into a clean grouped layout with per-window mini rings, `Weekly limit` / `5-hour limit` labels, and compound reset countdowns (e.g., `Resets in 4 days 18 hours`).
- **Adaptive Width for Project & Branch Pickers**: Removed fixed `max-w-*` / `w-*` limits and `...` truncation from the composer footer project/branch triggers and popovers so names, paths, and branches expand cleanly to fit content and wrap gracefully on narrow viewports.

## 0.24.1

### 中文

- **多会话运行态保护与切号竞态修复**：全底层控制器（ACP / Claude / Codex / CodeBuddy / Pi / ZCode / dsh）补齐 `hasRunningSession()` 与 `isSessionRunning()`（含跨项目会话），防止单进程底层（如 Antigravity ACP）在窗口 1 生成回复时因新建空白窗口切换账号、外部配置变更或扩展/配置重载而被误停；排队切换若在落盘期间撞上新回合，自动回滚 `backendChannels`、`sessionChannels`、签名并重新推送界面状态；后台重载队列在执行期重新校验当前活跃底层，避免抢占焦点；修复 `upsertAccount(setActive: true)` 在 Claude 活跃会话运行中覆写其渠道绑定，以及后台会话结束后 `backends[].running` 残留的问题。
- **Webview 设计令牌统一与 WCAG AA 对比度校准**：在 `beautifului-foundation.css` 中校准浅/深色与高对比度模式下的 `--ink-2` / `--ink-3` / `--ink-4` 文字层级对比度；补齐 `--color-ok` / `--color-warn` / `--color-err`（含 `-tint`）语义色别名，以及 CodeMirror `--syntax-*` 与内置终端 `--ansi-*` 主题变量（保留明暗回退色）；统一 9 档字阶（`text-label`～`text-display`）、`rounded-tight` 圆角与 4 档控件高度（`h-ctl-*` / `size-ctl-*` / `h-row`），并在 `cn()` 中通过 `extendTailwindMerge` 注册全部自定义工具类，避免字号与文字颜色互相覆盖；新增 `harness-deck/no-undefined-semantic-color` Oxlint 规则（支持变体前缀、`!` 与任意透明度且不重复报错）。
- **无障碍动效与多端布局打磨**：全部入场动画及额度数字跳动（`UsageBadge`）迁移为稳定 `.animate-*` 类名并纳入 `prefers-reduced-motion: reduce` 关闭范围；保留 `LoaderGrid` 非圆形像素点 `rounded-[1px]` 形态；恢复 `CodeMirrorEditor` 更新监听中的 `update.state` 读取；优化 `ComposerFooter` 细线分层、`AgentsView` 底部按钮对齐、`OverviewView` `@container` 响应式双列与空卡片 `self-start`、`TasksView` 2 列中间档，以及 `WorkbenchSidebar` 搜索/筛选按钮在键盘聚焦、菜单展开与触屏无 hover 环境下的可见性。

### English

- **Multi-Session Running Protection & Account-Switch Race Fixes**: Implemented `hasRunningSession()` and `isSessionRunning()` (including cross-project sessions) across all backend controllers (ACP, Claude, Codex, CodeBuddy, Pi, ZCode, dsh) so single-process backends (e.g., Antigravity ACP) cannot be stopped while a background tab is replying due to new-tab account switches, external config updates, or extension/profile reloads; added full rollback of `backendChannels`, `sessionChannels`, signatures, and pushed UI state if a turn starts before a queued switch executes; re-checked the active backend inside queued reload transitions to prevent focus hijacking; prevented `upsertAccount(setActive: true)` from overwriting a running Claude session's channel binding; fixed stale `backends[].running` indicators when background sessions finish while viewing an idle tab.
- **Unified Webview Design Tokens & WCAG AA Contrast Calibration**: Calibrated `--ink-2`, `--ink-3`, and `--ink-4` contrast across light, dark, and high-contrast themes in `beautifului-foundation.css`; added `--color-ok`, `--color-warn`, and `--color-err` (plus `-tint`) semantic aliases alongside `--syntax-*` (CodeMirror) and `--ansi-*` (terminal, with light/dark fallbacks); consolidated the 9-step typography scale (`text-label`–`text-display`), `rounded-tight`, and 4-tier control heights (`h-ctl-*` / `size-ctl-*` / `h-row`), and registered all custom utilities via `extendTailwindMerge` in `cn()` so font-size and color classes never clobber each other; added the `harness-deck/no-undefined-semantic-color` Oxlint rule supporting variant prefixes, `!`, and arbitrary opacity without duplicate diagnostics.
- **Reduced-Motion & Responsive Layout Polish**: Migrated entrance animations and `UsageBadge` quota tick transitions to stable `.animate-*` classes disabled under `prefers-reduced-motion: reduce`; kept `rounded-[1px]` square pixels in `LoaderGrid`; restored `update.state` in `CodeMirrorEditor`'s change listener; refined `ComposerFooter` divider seam, `AgentsView` bottom-aligned card actions, `OverviewView` `@container` grid with symmetric `self-start` on empty cards, `TasksView` 2-column intermediate breakpoint, and `WorkbenchSidebar` search/filter button visibility for keyboard focus, open menus, and touch devices.

## 0.24.0

### 中文

- **内置浏览器 DevTools Elements 与 Network 全面升级**：新增对标 Chrome DevTools 的 `BrowserElements` 面板，支持可折叠 DOM 树、按需懒加载子节点、DOM 搜索、右键操作与删除元素、悬停联动高亮、CDP 匹配样式与继承级联覆盖展示（`DOM.getDocument` + Shadow DOM 定位 + `!important` 编辑）及 4 层盒模型；Network 面板支持 Chrome 风格左右分栏与可拖动分隔线；初始导航失败（如本地服务未启动）保持浏览器存活、保留原地址并展示顶部重试条；内置浏览器 MCP 服务统一更名为 `halo-browser`（兼容旧环境变量）。
- **MCP 服务器实时连通性探测与工具列表查看**：新增 `mcpProber`（支持 Streamable HTTP、Legacy SSE 同源校验与 Stdio 跨平台进程树探测，含 `tools/list` 分页与代理兼容），设置页 MCP 卡片实时展示连接状态、延迟、报错与可搜索的工具清单，并支持批量/单台探测与导入后自动检测。
- **周期定时看板任务派生独立执行记录**：每日 / 每周 / 间隔周期定时任务触发（到期或点「立即执行」）后，原定时计划卡片始终留在「待执行」并推进下次执行时间，同时派生独立执行记录卡片进入「执行中 → 待验收 → 已完成」；「清空已完成」不会误删周期计划，并自动迁移旧版已落入「已完成」的周期定时任务。
- **输入框 `/skill` 与 `@文件` 内联标识及本地工作区技能发现**：对话输入框（带 IME 组合态安全降级）与用户消息气泡高亮显示已识别的 `/skill` 与 `@文件`；全底层（Claude / Codex / CodeBuddy / ZCode / Pi / dsh / ACP）支持自动扫描工作区本地技能目录并随工作区与扩展变化实时刷新。
- **内置终端、附件选择与多项交互体验打磨**：内置终端 `@xterm/xterm` 支持闪烁竖线光标、严格 Webview CSP `style-src 'nonce-...'` 兼容与 Canvas 颜色安全回退；文件/文件夹附件拆分独立菜单入口（`AttachMenuButton`）避免 Windows/Linux 系统对话框退化；Google OAuth 补齐桌面应用 `Client Secret` 必填校验与并发取消防竞态；ACP 原生 `allow_always` 收窄宿主侧缓存到安全 MCP 工具；思考轨迹卡片仅末尾活跃分组保持展开，Git 目录树新增层级缩进参考线。

### English

- **Chrome-Style Browser Elements & Split-Pane Network DevTools**: Replaced the Elements inspector with a full `BrowserElements` panel featuring a collapsible DOM tree, lazy child loading, DOM search, context actions/deletion, hover sync, CDP matched & inherited CSS cascade rules (with `DOM.getDocument`, Shadow DOM lookup, and `!important` editing), and a 4-layer box model; upgraded Network to a resizable side-by-side layout; kept the embedded browser alive with an inline retry banner when initial navigation fails; renamed the built-in browser MCP to `halo-browser` (with legacy env fallback).
- **Live MCP Server Probing & Tool Discovery**: Added `mcpProber` supporting Streamable HTTP, same-origin Legacy SSE, and cross-platform Stdio probing (with `tools/list` pagination and proxy awareness); MCP settings cards now show live connection status, latency, errors, and a searchable tool list with auto-probing on open, save, toggle, and import.
- **Recurring Scheduled Kanban Tasks Spawn Independent Run Cards**: When recurring (`daily` / `weekly` / `interval`) Kanban tasks trigger on schedule or via "Run now", the template card stays in "To Do" with the next `scheduledAt` while spawning an independent run card through "In Progress → Review → Done"; "Clear Done" preserves recurring plans, and legacy completed recurring tasks are automatically migrated on load.
- **Inline `/skill` & `@file` Highlighting & Workspace Skill Discovery**: Added inline token highlighting for recognized `/skill` and `@file` mentions in both Composer (with safe IME composition fallback) and user bubbles; added workspace-local skill discovery across all backends (Claude, Codex, CodeBuddy, ZCode, Pi, dsh, ACP) with automatic refresh on workspace and extension updates.
- **Terminal CSP Nonce, Split File/Folder Picker & Polish**: Added blinking bar cursor, strict CSP `style-src 'nonce-...'` support, and safe color fallback for `@xterm/xterm`; introduced `AttachMenuButton` with separate file and folder pickers for Windows/Linux dialog compatibility; hardened Google OAuth Desktop `Client Secret` validation and cancellation sequencing; narrowed ACP host `allow_always` caching to safe MCP tools; refined ThinkingTrace auto-collapse and Git tree indent guides.

## 0.23.0

### 中文

- **远程互通新增自部署中转服务（Self-hosted Relay）与 Docker 部署**：新增零数据库轻量反向隧道服务端 `@harness-deck/relay`（`packages/relay/`），提供 `Dockerfile`、`docker-compose.yml`、单文件零依赖构建产物 `halo-relay.cjs` 以及 Caddy / Nginx HTTPS 反代示例；支持 `RELAY_TOKEN` 鉴权、单机根路径直出以及可选 `RELAY_BASE_DOMAIN` 多开发机子域名隔离。
- **插件内嵌出站反向隧道客户端**：开发机宿主通过 `createProxyAwareWebSocket` 主动出站连向自建中转服务器（自动兼容企业 HTTP/SOCKS5 代理与 WSL2 NAT/Mirrored），支持心跳延迟测速、指数退避自动重连及 `SecretStorage` 密钥安全存储；一次性二维码配对、`HttpOnly` 设备 Cookie 与 `ScopeGuard` 权限边界仍全部保留在开发机本地。
- **设置页、顶栏与无头守护全入口打通**：「设置 → 远程互通 → 手机网页」新增「自建中转」入口卡片与一键复制 Docker 部署命令的帮助弹窗，连接就绪后自动同步配对路由、顶栏快捷入口、移动端跨入口漫游与推送深链；独立守护进程 `--headless-server` 同步支持 `--tunnel relay`、`--relay-url`、`--relay-token`、`--relay-tunnel-id`。

### English

- **Self-Hosted Relay Server & Docker Deployment for Mobile Web**: Added the lightweight, database-free reverse-tunnel relay server `@harness-deck/relay` (`packages/relay/`) with `Dockerfile`, `docker-compose.yml`, single-file zero-dependency bundle `halo-relay.cjs`, and Caddy/Nginx HTTPS reverse-proxy templates; supports `RELAY_TOKEN` auth, single-host root-path serving, and optional `RELAY_BASE_DOMAIN` multi-host subdomain routing.
- **Built-in Outbound Tunnel Client**: Halo host connects outbound via `createProxyAwareWebSocket` (compatible with HTTP/SOCKS5 proxies and WSL2 NAT/Mirrored) with heartbeat RTT measurement, exponential-backoff reconnect, and `SecretStorage` token protection, while keeping QR pairing, `HttpOnly` device cookies, and `ScopeGuard` enforcement strictly local on the dev machine.
- **Unified Settings, Header & Headless Integration**: Added the Self-hosted Relay route card and Docker quick-deploy popover in Settings → Remote Interop → Mobile Web, automatic route sync for QR pairing, top-bar quick access, mobile roaming, and push deep links, plus `--tunnel relay` / `--relay-url` / `--relay-token` / `--relay-tunnel-id` flags for `--headless-server`.

## 0.22.0

### 中文

- **在线技能市场直连 `skills.sh` 并支持查看详情**：实时对接 `https://www.skills.sh/` 榜单（总榜 / 24h 趋势 / 热门飙升）、分页加载与模糊检索；点击技能卡片可查看完整 `SKILL.md` 文档（自动兼容自定义目录发现与页面回退）、安装命令、`skills.sh` 与源码链接并一键安装。
- **在线 MCP 市场直连 `mcpmarket.com/zh` 并支持查看详情**：实时拉取 `https://mcpmarket.com/zh` 热门 MCP 列表（含 GitHub Star 与 NPM 包信息）；点击卡片可查看工具能力列表、GitHub `README.md` 文档、自动提取的启动配置与外链，并支持直接安装或预填配置。
- **会话过期策略、定时任务编辑与移动端项目切换**：设置页新增会话过期策略（默认 7 天，自动隐藏超期历史会话）；任务看板已创建的任务与定时计划支持再次编辑；移动端远程网页支持原地切换项目。
- **多会话隔离、权限防回跳与账号记忆**：新建会话切换项目不再停止已有标签页的运行中会话；修复对话过程中权限模式偶发自动回跳回 `default` 的问题（覆盖 Claude Code / CodeBuddy / ACP / Codex）；重启后默认恢复上次选中的账号，同时保持历史会话渠道隔离。
- **运行时排序与服务商视觉升级**：全系统运行时顺序统一将 Claude Code、Codex 置顶排在第一、第二位；服务商预设全面换用各厂商官网离线品牌图标（火山方舟、智谱 GLM、阿里云百炼、Kimi、MiniMax、CLIProxyAPI、豆包），并将「给哪些 Agent 用」改为紧凑图标多选组件（悬停展示不可用原因与绑定信息）。

### English

- **Live `skills.sh` Marketplace & Skill Detail Modal**: Connected directly to `https://www.skills.sh/` leaderboards (All Time / Trending / Hot), pagination, and fuzzy search; clicking any skill card opens a full detail dialog rendering `SKILL.md` (with automatic GitHub tree discovery and `skills.sh` page fallback), CLI install command, external links, and one-click install.
- **Live `mcpmarket.com/zh` Marketplace & Server Detail Modal**: Connected directly to `https://mcpmarket.com/zh` popular MCP listings (with GitHub stars and NPM metadata); clicking any server card opens a detail dialog displaying MCP tool capabilities, GitHub `README.md`, auto-extracted `mcpServers` launch config, external links, and install/configure actions.
- **Session Expiration Policy, Scheduled Task Editing & Mobile Project Switching**: Added configurable session expiration policy (default 7 days) to keep session lists tidy; added editing support for existing Kanban tasks and scheduled plans; enabled in-place project switching on the mobile remote web client.
- **Session Isolation, Permission Mode Stability & Last-Account Persistence**: Switching projects in a new session no longer stops active sessions in other tabs; fixed permission modes unexpectedly reverting to `default` across Claude Code, CodeBuddy, ACP, and Codex; persisted the last-selected account across restarts while keeping historical sessions isolated.
- **Runtime Ordering & Provider Visual Polish**: Placed Claude Code and Codex first and second across all runtime selectors; replaced provider preset icons with authentic official vendor brand assets (Volcengine Ark, Zhipu GLM, Aliyun Bailian, Kimi, MiniMax, CLIProxyAPI, Doubao) and upgraded the provider Agent binding picker to the compact icon multi-select component with hover tooltips.

## 0.21.0

### 中文

- **CodeBuddy 积分余额免 Cookie 直连查询**：直接复用本机 CodeBuddy CLI 的 OAuth 登录态（`CodeBuddyExtension/Data/Public/auth/*.info`）与多账号隔离槽位快照，个人账号直连 `/v2/billing/meter/get-user-resource` 并按资源包名聚合有效月度套餐与签到赠送包（兼容 `*Precise` 高精度字段与 CST 重置时间），企业账号兼容 `/v2/billing/meter/get-enterprise-user-usage`，同时保留控制台 Cookie 作为兜底与覆盖。
- **Markdown Mermaid 图表离线渲染**：对话消息与预览支持离线渲染 `mermaid` 代码块，提供图表/源码切换与缩放查看体验。
- **任务看板图片附件支持**：新建任务支持粘贴或上传图片附件并在任务卡片中预览，执行任务时自动将附件传递给对应智能体。
- **内置浏览器帧流控与交互优化**：引入按需拉帧与帧确认（`browserRequestFrame` / `browserFrameAck`）机制，优化内置浏览器预览流畅度、设备/视口控制与远程只读权限放行。
- **Antigravity 原生安装更新与设置页精简**：内置 Antigravity CLI 支持一键原生安装与版本更新；重构智能体卡片、Skills、MCP、通知与高级设置页，新增多选智能体作用域控件（`AgentMultiSelect`），并支持 ACP 会话级「始终允许」审批记忆、跨端标签栏优化及 WSL2 Windows 辅助工具调用兼容。

### English

- **Cookie-Free CodeBuddy Credits Query**: Reuses local CodeBuddy CLI OAuth sessions (`CodeBuddyExtension/Data/Public/auth/*.info`) and isolated multi-account slot snapshots to query personal credits directly via `/v2/billing/meter/get-user-resource` (aggregating active monthly and bonus packages, parsing `*Precise` string metrics and CST timestamps) and enterprise usage via `/v2/billing/meter/get-enterprise-user-usage`, while keeping console cookies as an optional fallback.
- **Offline Mermaid Diagram Rendering**: Added offline `mermaid` diagram rendering in Markdown messages with source/diagram toggle and zoom controls.
- **Task Board Image Attachments**: Added paste/upload image attachments when creating tasks, inline thumbnails on task cards, and automatic attachment forwarding when running tasks.
- **Built-in Browser Frame Flow Control**: Added demand-driven frame requests and acknowledgments (`browserRequestFrame` / `browserFrameAck`) for smoother embedded browser streaming and remote read-only access.
- **Antigravity Native Installer & Settings Refresh**: Added one-click native install/update support for Antigravity CLI, streamlined Agent/Skills/MCP/Notification/Other settings with a reusable `AgentMultiSelect` control, added session-scoped "Always allow" ACP approval memory, refined unified tabs, and hardened WSL2 Windows helper invocation.

## 0.20.1

### 中文

- **Google OAuth 与 WSL2 网络代理全面增强**：修复 Node 22 下 HTTPS 经 HTTP CONNECT 代理隧道失效（改用单套接字自定义 `Agent` 复用隧道），新增零依赖 SOCKS5（`socks5://` / `socks5h://`）代理隧道与 WSL2 自动只读探测 Windows 宿主机系统代理（支持 NAT / Mirrored、`NO_PROXY` / `ProxyOverride`、回环代理网关回退与 IPv4 回退），修复 `URLSearchParams` 请求体、IPv6 主机方括号与隧道交接异常守卫；Google Drive / GCS OAuth 回调与报错展示底层 `cause` 详情及代理/WSL2 排查提示。
- **输入框大文本粘贴防卡死**：粘贴超过 12,000 字符或 200 行文本自动折叠为轻量附件胶囊（兼容图文混合粘贴、拦截纯空白大粘贴、标签页独立隔离，并在发送失败还原 `restoreDraft` 与编辑重发时保持折叠不灌回输入框）；草稿持久化加入长度上限与防抖落盘（卸载自动冲刷），大文本跳过 `height: auto` 全量重排并关闭拼写检查，有界化 `@` 文件提及扫描，优化消息气泡与弹窗大文本渲染性能。
- **ZCode 桌面端误检隔离与无头登录修复**：移除自动回退 ZCode 桌面端 `resources/glm/zcode.cjs`，自动探测跳过 ZCode Electron 桌面客户端本体（覆盖 macOS / Windows 含 `Program Files (x86)` / Linux 与未打包目录），自动失效旧版桌面端缓存并修复跨平台 PATH 分隔符；兼容 ZCode v2 凭据及无头 Linux `ZCODE_CREDENTIAL_SECRET_FILE` 隔离登录检测。
- **本地文件校验与界面细节修复**：支持工作区根目录含符号链接时的本地文件安全校验，优化远端存储 OAuth JSON 解析防御与工作区标签栏视觉样式。

### English

- **Google OAuth & WSL2 Proxy Reliability**: Fixed Node 22 HTTPS-over-HTTP CONNECT tunneling via single-socket custom `Agent` reuse, added zero-dependency SOCKS5 (`socks5://` / `socks5h://`) tunneling and automatic read-only Windows host proxy detection in WSL2 (supporting NAT/Mirrored modes, `NO_PROXY` / `ProxyOverride`, gateway IP fallback, and IPv4 fallback), and fixed `URLSearchParams` bodies, IPv6 host brackets, and tunnel handoff error guards; expanded Google Drive / GCS OAuth errors with `describeFetchError` details and WSL2/proxy troubleshooting hints.
- **Large-Paste Freeze Prevention**: Automatically fold pastes over 12,000 chars or 200 lines into lightweight attachment chips (handling mixed image+text pastes, blocking giant whitespace pastes, preserving per-tab state, and folding large `restoreDraft` / edit-resend payloads); added capped debounced draft persistence with unmount flush, skipped `height: auto` reflows and spellcheck on large inputs, bounded `@` mention scanning, and hardened large-text rendering in user bubbles and dialogs.
- **ZCode Desktop Exclusion & v2 Headless Auth**: Stopped auto-falling back to ZCode Desktop's bundled `resources/glm/zcode.cjs`, skipped ZCode Electron GUI binaries during PATH discovery across macOS, Windows (including `Program Files (x86)`), Linux, and unpacked layouts, invalidated stale ZCode Desktop environment cache entries, fixed cross-platform PATH splitting, and added ZCode v2 credential / headless Linux `ZCODE_CREDENTIAL_SECRET_FILE` auth isolation support.
- **Workspace Symlink & UI Fixes**: Allowed symlinked workspace roots during local file security checks, hardened Google OAuth JSON parsing, and refined workspace tab styling.

## 0.20.0

### 中文

- **云端开发环境（Google Colab / 远端 Linux）**：左下角「切换项目」弹出层、侧边栏菜单与「设置 → 项目」全面支持本地项目与云端环境原地一键切换；本地宿主内置代理客户端直连远端 `halo-server`（VS Code / JetBrains / Desktop 三端一致生效、零 Webview CSP 限制），支持云端多目录切换、断线自动重连与随时一键切回本地；无头服务新增 `--cloud` 预设（`owner` 权限 + 自动 `cloudflared` 隧道）并附 Google Colab 一键模板 `docs/colab/halo-colab.ipynb`。
- **工作区文件管理升级（本地 + Google Drive / Google Cloud Storage / WebDAV）**：右侧工作区「文件」面板新增本地工作区与远端存储源统一切换，支持面包屑导航、文本高亮预览、上传、下载、新建文件夹与二次确认删除；接入弹窗采用带离线品牌图标的厂商卡片选择与一键跳转浏览器登录授权（支持本地 OAuth 2.0 PKCE 回环回调与本机 `gcloud` ADC 零配置接入，手动 JSON / Token 折叠为高级项），本地文件操作强制 `realpath` 防符号链接逃逸校验。
- **Git 工作台增强（提交历史、贮藏 Stash 与高级操作）**：右侧 Git 面板新增提交日志与单提交文件 Diff 查看、Stash 贮藏列表与保存/应用/弹出/删除、Amend 修订上次提交、分支重命名/合并/变基、Cherry-pick / Revert / Reset 以及冲突态继续/中止闭环。
- **连接与额度稳定性优化**：增强代理感知 WebSocket 建连与 IM 机器人适配稳定性，优化 Antigravity 额度查询路径与标签栏/右键菜单交互。

### English

- **Cloud Development Environments (Google Colab / Remote Linux)**: Unified Local Projects and Cloud Environments inside the bottom-left Project Switcher, sidebar menu, and Settings → Projects; added a host-side WebSocket proxy (`CloudHostClient`) so VS Code, JetBrains, and Halo Desktop connect seamlessly to remote `halo-server` hosts with zero Webview CSP friction, remote subfolder switching, automatic reconnect, and one-click return to local workspaces. Added `--cloud` preset (`owner` scope + auto `cloudflared` quick tunnel) to headless server and a ready-to-use Colab template at `docs/colab/halo-colab.ipynb`.
- **Workspace Files Overhaul (Local + Google Drive / Google Cloud Storage / WebDAV)**: Added unified local and remote storage browsing in the Workspace Files panel with breadcrumbs, inline text preview, upload, download, new folder, and confirmed delete; added provider brand cards with offline logos and one-click browser sign-in (local OAuth 2.0 PKCE loopback + zero-config `gcloud` ADC detection, with manual JSON/Token tucked under Advanced) plus `realpath` symlink-escape protection for local workspace operations.
- **Git Workbench Expansion (Commit Log, Stashes & Advanced Ops)**: Added commit history browsing with per-commit file diffs, Stash management (save/apply/pop/drop), commit amend, branch rename/merge/rebase, cherry-pick/revert/reset, and in-progress conflict continue/abort controls.
- **Connectivity & Quota Refinements**: Hardened proxy-aware WebSocket handling for IM bot adapters, streamlined Antigravity quota probing, and refined tab bar and context-menu guards.

## 0.19.0

### 中文

- **IM 机器人双向聊天（企微 / 飞书 / 钉钉 / Telegram）**：支持零公网 IP 长连接与长轮询接入企业微信智能机器人、飞书 / Lark 自建应用、钉钉 Stream 机器人与 Telegram Bot；内置 6 位一次性 `/pair <码>` 授权配对、免配对白名单、群聊 `@机器人` 防误触发、跨底层流式回复、审批与提问卡片直接回复，以及 `/status`、`/new`、`/stop`、`/sessions`、`/switch` 等远程指令。
- **远程互通模块逻辑与顺序重构**：拆分为「手机网页 / IM 机器人 / 消息推送」三大独立分栏；手机网页按「桥接开关 → 1. 选择入口（4 选 1 卡片）→ 2. 扫码配对（含就近权限选择与外网路由自动同步）→ 3. 已授权设备」线性引导，开启 Tailscale Serve 时自动拉起本地桥接；IM 机器人调整为「先配置通道 → 再授权配对与管理用户」，消息推送按「推送策略 → 推送渠道」分层并支持折叠未启用的 Webhook 表单。
- **多账号管理升级（Account Cockpit）与会话级渠道隔离**：官方账号新增标签、备注、禁用、搜索与按配额/健康度排序、低配额/过期自动切号与定时刷新，以及兼容 cockpit-tools 的导入/导出备份（默认脱敏不含凭据）；新增跨工具与单会话级官方账号/服务商渠道路由及 `ProviderProxy` 模型作用域隔离，多标签并发切换互不串扰。

### English

- **IM Bot Bidirectional Chat (WeCom / Feishu / DingTalk / Telegram)**: Added zero-public-IP long-connection and long-polling adapters for WeCom AI Bot, Feishu / Lark, DingTalk Stream, and Telegram Bot with 6-digit `/pair <code>` authorization, allowlists, group `@mention` guard, cross-backend streaming replies, approval/question responses, and `/status`, `/new`, `/stop`, `/sessions`, `/switch` commands.
- **Remote Access Flow & Architecture Overhaul**: Reorganized Remote Access into three independent tabs (Mobile Web, IM Bots, Push Alerts); streamlined Mobile Web into a linear Bridge → 1. Access Route selector (auto-syncing active tunnels and auto-starting the bridge on Tailscale Serve) → 2. QR Pairing with inline permission scope → 3. Authorized Devices flow, reordered IM Bots to Channels → Pairing & Users, and separated Push Policy from Push Channels.
- **Account Cockpit & Per-Session Channel Isolation**: Added account tags, notes, disable toggles, search/quota sorting, low-quota/expiry auto-switch with scheduled quota refresh, and cockpit-tools-compatible import/export backups; added cross-tool and per-session channel bindings with scoped `ProviderProxy` model mapping so parallel tabs and agents never interfere.

## 0.18.2

### 中文

- **设置页 macOS 风格视觉升级与全局留白对齐**：所有设置分组统一采用无外框柔和浅底圆角卡片 + 卡片内缩极细横线分割与宽松行距；精简服务商页与项目页冗余小字与嵌套胶囊，移除运行时「运行保活中」标签并列齐安装版本号；全局优化对话输入框、模型选择器倍率基线、顶部标签栏、工作台与下拉菜单文字对齐与呼吸感。
- **远程推送 Webhook 渠道深度适配与官方图标**：9 种推送渠道（Bark、ntfy、飞书、企业微信、钉钉、Telegram、Slack、Discord、自定义 JSON）支持官方离线厂商图标、独立配置保存、渠道专属字段表单、实时格式校验与问号 `Popover` 配置说明。
- **首次启动默认智能体与 WSL2 市场连通性修复**：未配置默认运行时时首次启动默认启用 `claude`；修复纯 Node.js（VS Code Remote-WSL）下代理隧道并发连接、自动 `gzip`/`deflate`/`br` 解压、30x 重定向以及 WSL2 NAT 回环代理与 IPv6 黑洞回退，解决 WSL 下技能市场与 MCP 市场连不上的问题。

### English

- **macOS-Style Settings & Global UI Spacing Polish**: Unified all Settings sections with borderless soft-tinted rounded cards, inset hairline dividers, and generous row breathing room; decluttered Providers and Projects views, removed the background keep-alive badge and column-aligned runtime versions, and refined text baseline alignment across the composer, model multipliers, tabs, menus, and workbench.
- **Tailored Remote Push Webhook Channels & Official Logos**: Added official offline brand logos, per-channel persisted configs, tailored input fields, live format validation, and `?` help popovers for all 9 push channels (Bark, ntfy, Feishu, WeCom, DingTalk, Telegram, Slack, Discord, and Custom JSON).
- **Default Startup Backend & WSL2 Marketplace Connectivity**: Set `claude` as the first-launch default backend when unconfigured; hardened pure Node.js (`VS Code Remote-WSL`) proxy tunneling with `agent: false`, automatic `gzip`/`deflate`/`br` decompression, redirect following, and WSL2 NAT loopback-proxy / IPv4 fallbacks so Skill and MCP marketplaces connect reliably in WSL.

## 0.18.1

### 中文

- **Antigravity 订阅额度查询完善**：新增官方 `agy -p /usage --output-format json` 回退查询与 5 分钟并发去重缓存，兼容 OS Keyring 凭据托管、`jetski-standalone-oauth-token`、`access_token` 过期自动续期及 0% 剩余额度省略字段；修复 Keyring 场景下账号巡检误判未登录并冲掉额度的问题。
- **订阅用量开关设置**：设置页（会话 → 会话）新增「获取订阅用量」开关（对应 `harnessDeck.quota.enabled`，默认开启）；关闭后立即隐藏底栏用量标识，彻底跳过用量探测且不调用任何额度接口或 CLI 查询命令。

### English

- **Antigravity Quota Reliability**: Added official `agy -p /usage --output-format json` fallback with 5-minute caching and in-flight deduplication, supporting OS Keyring credentials, `jetski-standalone-oauth-token`, expired access tokens, and omitted `0%` fields; prevented Keyring accounts from being downgraded to unauthenticated.
- **Subscription Usage Toggle**: Added a "Fetch subscription usage" switch in Settings (`harnessDeck.quota.enabled`, enabled by default) that hides the usage badge and skips all quota API and CLI probes when turned off.

## 0.18.0

### 中文

- **内置浏览器 Chrome 风格控制台**：升级对象懒加载展开树、`console.table`、分组与调用栈、正则/负向词/级别筛选、设置与右键菜单，以及支持多行输入、实时补全和 `$0` 联动的 REPL。
- **CodeBuddy 模型倍率与用量校准**：模型选择器新增计费倍率显示（如 `0.29x`），并修复 CodeBuddy 缓存输入重复计入及多阶段 `turnUsage` 上下文占用偏差。
- **Antigravity 订阅额度修复**：修复默认账号未展示额度问题，补齐本地凭据回退、Refresh Token 刷新与备用端点容错，确保状态栏稳定展示额度。

### English

- **Chrome-Style Browser Console**: Added lazy expandable object trees, `console.table`, groups, stack traces, regex/negative/level filters, and a multiline REPL with live completion and `$0`.
- **CodeBuddy Multipliers & Usage**: Displayed model billing multipliers (e.g. `0.29x`) in the model picker, and fixed cached-input double counting and multi-stage context usage.
- **Antigravity Quota Fix**: Fixed missing quota display for default accounts with credential fallback, refresh-token renewal, and fallback endpoint resilience.

## 0.17.0

### 中文

- **内置浏览器高清渲染与 DevTools**：支持最高 2x DPR 高清画面、剪贴板快捷键与右键菜单，新增可停靠 DevTools（Elements、Console、Network）。
- **双模式订阅余量与动画刷新**：新增积分余额模式（如 CodeBuddy 积分胶囊与能量条），每轮对话结束自动刷新并播放数字和进度动画。
- **分支删除与全局 ScrollArea**：底栏与 Git 面板支持删除本地分支（含二次确认与 `-D`），全局滚动区统一升级为 `shadcn-ui` `ScrollArea`。
- **权限与多账号隔离修复**：回复中切换权限改为下一轮生效，修复菜单双高亮背景及多账号切换额度串号问题。

### English

- **Browser HiDPI & DevTools**: Added up to 2x DPR rendering, clipboard shortcuts, context menu, and dockable DevTools (Elements, Console, Network).
- **Dual-Mode Quota & Animations**: Added credits balance mode (e.g. CodeBuddy pill and energy gauge) with per-turn refresh and animated transitions.
- **Branch Deletion & ScrollArea**: Added local branch deletion (with confirmation and `-D`) and rolled out `shadcn-ui` `ScrollArea` across panels.
- **Permissions & Account Isolation**: Deferred mid-turn permission edits to next turn; fixed double menu highlights and multi-account quota leakage.

## 0.16.0

### 中文

- **移动端远程体验强化**：新增断线暂存补发队列、扫码自动配对、通知直达会话、跨入口 `#handoff=` 续签、一键 `cloudflared` 隧道及 9 种 IM Webhook 预设。
- **设置页重构与初始化引导**：设置页采用去线留白层级重构，服务商编辑改为带厂商图标的弹窗；无可用运行时展示独立初始化引导页。
- **在线市场代理与稳定性修复**：技能与 MCP 市场支持代理并接入 `skills.sh` 与 MCP v0.1 注册表；修复 WSL2 浏览器启动崩溃与新建会话 `auto` 权限回退。

### English

- **Mobile Remote Access Overhaul**: Added offline outbox, QR auto-pairing, notification deep-links, `#handoff=` renewal, `cloudflared` tunnel, and 9 IM webhooks.
- **Settings Redesign & Runtime Setup**: Rebuilt Settings with borderless layouts and vendor-logo provider dialogs; added a Runtime Setup onboarding page.
- **Proxy Marketplaces & Fixes**: Routed `skills.sh` and MCP v0.1 marketplaces through host proxy; fixed WSL2 browser crashes and `auto` permission resets.

## 0.15.1

### 中文

- **发版流水线修复**：移除桌面端 `electron` peerDependency 引发的类型冲突，修复干净 CI 环境下 `pnpm typecheck` 失败问题。
- **三平台桌面端安装包上线**：GitHub Release 同步发布 Windows（`.exe`）、macOS（`.dmg`/`.zip`）与 Linux（`.AppImage`）安装包，并包含 0.14.0/0.15.0 全部更新。

### English

- **Release Pipeline Fix**: Removed the desktop `electron` peerDependency type conflict that broke clean-CI `pnpm typecheck` in 0.14.0 and 0.15.0.
- **Desktop Installers**: Added Windows (`.exe`), macOS (`.dmg`/`.zip`), and Linux (`.AppImage`) release builds alongside all 0.14.0 and 0.15.0 features.

## 0.15.0

### 中文

- **品牌升级为 Halo**：全端产品名统一更名为 Halo（保留 JetBrains 旧凭据兼容读取）。
- **右侧栏内置浏览器与 AI MCP 联动**：新增内置浏览器视图，支持 CDP 实时画面交互，并向智能体自动暴露浏览器 MCP 工具。
- **在线 MCP / 技能市场与本地导入**：拆分为「已安装 / 市场」双标签卡片，在线拉取官方注册表并支持离线兜底与本地 `SKILL.md` 一键导入。
- **设置页精简与图标统一**：精简冗余说明、统一行间分割线与运行时图标，修复多处界面对比度与移动端间距细节。

### English

- **Halo Rebrand**: Unified the product name to Halo across VS Code, JetBrains, desktop, Webview, and docs (keeping legacy JetBrains credential fallback).
- **Built-in Browser & MCP**: Added a right-panel CDP browser with live viewport interaction and automatic MCP tools for coding agents.
- **Live MCP / Skills Markets**: Split into Installed/Marketplace views with live registry fetching, offline fallback, and local `SKILL.md` import.
- **Settings Polish & Icons**: Decluttered Settings copy, unified dividers and runtime icons, and fixed contrast and mobile spacing issues.

## 0.14.0

### 中文

- **CodeMirror 6 编辑与增强 Diff**：支持按需分包的代码编辑/搜索/保存；Diff 新增 Split 并排、Shiki 高亮、词级差异、按 Hunk 暂存/撤销与行级批注。
- **Git 细粒度操作与 AI 草稿**：支持单文件暂存/撤销、目录树折叠、分支切换、AI 一键生成 Commit/PR 草稿，以及 PR 状态追踪与一键结单。
- **跨底层检查点与内置终端**：新增基于隐藏 Git ref 的多回合检查点回滚、会话分叉与原地重跑；右侧栏新增跨平台内置终端与全局 `Ctrl/Cmd+K` 命令面板。
- **桌面壳、主题预设与工程升级**：新增 Electron 独立桌面壳、5 套 OKLCH 主题预设与移动端 Bottom Sheet，并从 ESLint 迁移至 `oxlint --type-aware`。

### English

- **CodeMirror 6 & Enhanced Diff**: Added lazy CodeMirror 6 editing/saving plus Split Shiki diffs, word highlights, per-hunk staging, and line comments.
- **Git Actions & AI Drafts**: Added per-file stage/discard, compact trees, branch switching, AI Commit/PR drafts, and PR check tracking with settlement.
- **Checkpoints, Terminal & Palette**: Added hidden-ref Git checkpoints, session fork/edit-resend, right-panel xterm terminal, and `Ctrl/Cmd+K` palette.
- **Desktop Shell, Themes & Oxlint**: Added the Electron desktop shell, 5 OKLCH presets, mobile bottom sheets, and migrated linting to `oxlint --type-aware`.

## 0.13.0

### 中文

- **内置文件 / Diff 查看器与 IDEA 风格 Git**：右侧栏升级为文件/Git 双标签与离线 VS Code 文件图标，内置查看文件与 Diff，重构紧凑 Git 工具栏与提交坞。
- **四列任务看板与 Worktree 隔离**：合并定时任务进四列看板，新建任务支持一键开启 Git Worktree 隔离与定时调度。
- **上下文性能指标**：跨底层采集并展示缓存命中比例、首字耗时（TTFT）与生成速度（`tok/s`）。
- **多账号修复与默认深色主题**：修复 Antigravity/Claude 误报过期与 CodeBuddy 多账号接入，ZCode 支持第三方服务商，默认主题改为深色。

### English

- **Built-in Viewer & IDEA-Style Git**: Added right-panel Files/Git tabs with offline file icons, built-in file/diff viewer, and a compact Git dock.
- **4-Column Kanban & Worktrees**: Merged schedules into a 4-column task board with integrated Git worktree isolation and scheduled runs.
- **Context Performance Metrics**: Surfaced cache hit ratio, TTFT, and output speed (`tok/s`) across backends in the context popover.
- **Account Fixes & Dark Default**: Fixed Antigravity/Claude false-expired status and CodeBuddy multi-account login, added ZCode providers, and defaulted to dark mode.

## 0.12.0

### 中文

- **视觉体系重构**：全新 Quiet Zinc 浅色 / Cool Slate 深色配色、玻璃质感浮层与抽屉滑入动效，统一阴影与排版层级。
- **后端版本管理弹窗**：设置页底层安装与版本切换改为独立弹窗，展示当前版本、可选版本列表及复制安装指引。
- **官方登录授权码回填**：支持在浏览器授权后于登录弹窗直接回填授权码或回调网址（如 Antigravity `agy acp --login`）。

### English

- **Visual System Refresh**: Introduced Quiet Zinc light and Cool Slate dark palettes, glass overlays, drawer motion, and unified typography.
- **Backend Version Dialogs**: Moved backend install and version switching into dedicated dialogs with version pickers and copyable fallback commands.
- **Auth-Code Sign-In Paste**: Added authorization-code/callback-URL input in sign-in dialogs for CLIs requiring paste-back (e.g. `agy acp --login`).

## 0.11.0

### 中文

- **官方多账号管理**：新增「设置 → Agent → 账号」，支持为 Claude、Codex、CodeBuddy、Antigravity、Pi、OpenCode、DeepSeek 等登录和管理多个官方账号。
- **凭据与会话隔离**：按底层能力提供配置目录、凭据槽位或 API Key 隔离，支持独立会话历史与按账号查询订阅额度。
- **渠道一键切换**：支持在设置页、模型选择器顶部或命令面板随时在官方账号与第三方服务商之间切换。

### English

- **Official Multi-Account Management**: Added Settings → Agent → Accounts to sign in and manage multiple official accounts across supported backends.
- **Credential & Session Isolation**: Isolated accounts via config dirs, credential slots, or API keys with optional isolated history and per-account quota.
- **One-Click Channel Switching**: Switch any backend between official accounts and third-party providers from Settings, Model Picker, or Command Palette.

## 0.10.0

### 中文

- **三栏工作台重构**：重构为「左侧项目/会话侧边栏 + 中央对话区 + 右侧文件与 Git 面板」布局，会话模块更名为「项目」并支持状态筛选。
- **ZCode Protocol v1 适配**：全面兼容 ZCode Protocol v1 的会话创建、订阅、流式推理/正文、工具状态、模型推理等级及 V4 审批与提问响应。

### English

- **Three-Pane Workbench Overhaul**: Rebuilt layout into left project/session sidebar, center chat, and right Files & Git panel with status filters.
- **ZCode Protocol v1 Support**: Updated ZCode session creation, streaming deltas, tool statuses, reasoning levels, and V4 approval/question schemas.

## 0.9.2

### 中文

- **WSL 宿主机局域网 IP 识别**：WSL 下自动过滤虚拟网卡并优先使用 Windows 物理局域网 IP 生成配对地址，兼容镜像网络模式。
- **WSL2 NAT 转发检测与引导**：自动检查 Windows `portproxy` 转发状态，并在设置页提供一键复制的 PowerShell 转发与防火墙命令。

### English

- **WSL Host LAN IP Detection**: Automatically detects and prefers the Windows physical LAN IP over unreachable WSL virtual IPs for QR pairing.
- **WSL2 NAT Port-Forwarding Guide**: Checks Windows `netsh portproxy` rules and provides a copyable PowerShell command for forwarding and firewall setup.

## 0.9.1

### 中文

- **修复 VS Code 面板空白回归**：修复 0.9.0 重复调用 `acquireVsCodeApi()` 导致页面抛错空白的问题，确保单页面严格仅获取一次实例。
- **回归测试加固**：在单测与 E2E 的 `acquireVsCodeApi` 模拟中强制校验单次调用约束并补充重挂载回归用例。

### English

- **Fix Blank VS Code Panel**: Fixed a 0.9.0 regression calling `acquireVsCodeApi()` twice and crashing the webview; enforced strict single acquisition.
- **Regression Guards**: Hardened unit and E2E mocks to assert single `acquireVsCodeApi()` invocation with remount regression tests.

## 0.9.0

### 中文

- **局域网远程互通与权限作用域**：新增宿主内嵌 HTTP/WS 远程桥接（默认关闭）、一次性 QR 配对及 `read-only` / `operate` 权限守卫。
- **移动端 PWA 与内嵌 Diff**：移动端适配 Sheet、软键盘安全区、PWA 主屏安装、推送深链直达会话及手机端内嵌 Diff 审阅。
- **跨网隧道、推送通知与无头守护**：支持 `tailscale serve` 与自带 HTTPS 隧道、本地 VAPID Web Push / Webhook 推送及 `--headless-server` 独立常驻模式。

### English

- **LAN Remote Bridge & Scopes**: Added opt-in host HTTP/WS bridge, single-use QR pairing, `ClientHub` multiplexing, and `read-only` / `operate` guards.
- **Mobile PWA & Inline Diff**: Added responsive mobile Sheets, keyboard-safe layout, PWA install, notification deep-links, and inline Diff review.
- **Tunnels, Push & Headless Daemon**: Added `tailscale serve` and BYO HTTPS tunnels, local VAPID Web Push/Webhooks, and `--headless-server` daemon mode.

## 0.8.0

### 中文

- **原生 OpenAI Codex 底层**：基于 `codex app-server` 原生接入，支持模型/推理档位、运行中 `turn/steer` 插队、审批、子代理、第三方服务商与 MCP 注入。
- **原生多会话 CodeBuddy 底层**：从单会话 ACP 升级为原生 `codebuddy -p` 双向流式协议，支持多标签并发、思考档位与本地历史秒开回放。
- **用量与额度标识统一**：重构 `ContextRing` 与 `UsageBadge` 为统一的图标 + 百分比样式，优化首轮明细去重与浮层高度自适应。

### English

- **Native OpenAI Codex Backend**: Integrated `codex app-server` with reasoning levels, live `turn/steer`, approvals, subagents, providers, and MCP.
- **Concurrent CodeBuddy Backend**: Upgraded CodeBuddy to native bidirectional `codebuddy -p` with multi-tab concurrency, effort levels, and history replay.
- **Unified Context & Quota UI**: Unified `ContextRing` and `UsageBadge` visuals with first-turn deduplication and viewport-aware popovers.

## 0.7.0

### 中文

- **统一能力模型与安装归属保护**：新增共享能力描述符驱动界面渲染；npm 安装/升级前校验归属防止覆盖外部安装，支持只读 HTTPS ACP 注册表发现。
- **回合模型、文件回滚与 Worktree**：统一输出回合编号，DeepSeek 支持恢复最后一轮改动文件，新增串行 Worktree 会话与清理入口。
- **工作台「改动」模块**：新增只读 Git 状态与 Diff 预览，受信任工作区支持提交、二次确认推送与基于 `gh` CLI 创建 PR。
- **可靠性与质量门禁**：新增幂等命令回执、JetBrains Sidecar 退避自启、无头后台定时调度，以及 i18n、性能基线与 `evals/` 门禁。

### English

- **Capabilities & Install Guards**: Added shared capability descriptors, npm ownership checks against external installs, and HTTPS ACP registry discovery.
- **Turns, Rollback & Worktrees**: Unified turn numbering, added DeepSeek turn file restore, and introduced serial Worktree sessions with cleanup.
- **Workbench Changes Module**: Added Git status and Diff preview plus trusted-workspace commit, confirmed push, and `gh`-backed PR creation.
- **Reliability & Quality Gates**: Added idempotent command receipts, JetBrains sidecar auto-restart, background scheduling, and i18n/perf/eval CI gates.

## 0.6.1

### 中文

- **重新发布 0.6.0 功能**：代码与 0.6.0 一致，仅提升版本号以重新执行发版流程，包含订阅额度标识、上下文用量明细与会话模型标签。

### English

- **Re-release of 0.6.0**: Identical code to 0.6.0 with a version bump to re-run the release pipeline (subscription quota, context breakdown, model labels).

## 0.6.0

### 中文

- **官方订阅额度标识**：输入框旁新增 `UsageBadge`，支持查看 Claude、Antigravity 与 CodeBuddy 的 5 小时/每周窗口额度与重置时间。
- **上下文用量明细**：悬停或点击上下文圆环可展开查看最近请求与会话累计的输入、缓存读写、输出占比条及费用。
- **会话模型标签**：会话历史列表逐条展示最近使用的模型，并在切换模型后实时同步。

### English

- **Subscription Quota Badge**: Added `UsageBadge` beside the composer showing 5-hour/weekly windows and reset times for Claude, Antigravity, and CodeBuddy.
- **Context Usage Breakdown**: Hovering or clicking `ContextRing` opens a popover with input/cache/output bars, reasoning tokens, totals, and cost.
- **Per-Session Model Labels**: Displayed each session's last-used model in history rows with live updates on model switch.

## 0.5.5

### 中文

- **npm 版本探测与代理修复**：跳过 `socks://` 代理防 npm 挂起，统一在主目录执行并缩短超时，展示详细版本拉取错误，同步 JetBrains 登录 shell 环境。
- **跨平台测试与 CI 修复**：修复 macOS `/var` 软链路径与 Windows 路径分隔符导致的单元测试失败。

### English

- **npm Lookup & Proxy Fixes**: Skipped `socks://` proxies, ran npm in homedir with tighter timeouts, surfaced fetch errors, and synced JetBrains shell env.
- **Cross-Platform CI Fixes**: Fixed unit tests for macOS `/var` symlinked temp dirs, WSL cache overrides, and Windows path delimiters.

## 0.5.4

### 中文

- **跨智能体统一标签栏**：不同底层的会话可并排打开在顶部标签栏并支持持久化恢复，切换底层不再清空已有标签。
- **共享加载动效与图标升级**：抽出 `LoadingState` 网格动效并在运行状态采用 Orbit 动效；底层图标切换为 SVG，设置页直接提供 dsh 网页入口。

### English

- **Unified Cross-Agent Tabs**: Kept sessions from different backends open side by side with persistence and cold-start restore.
- **Shared Loaders & SVG Logos**: Extracted `LoadingState` (using Orbit for run status), migrated backend logos to SVG, and exposed the dsh web link.

## 0.5.3

### 中文

- **Google Antigravity 原生支持**：内置 `antigravity`（`agy acp`）配置、图标与登录引导，适配其工具参数、Diff 格式与模型更新保护。
- **对话流视觉精简**：移除 `ThinkingTrace` 重复加载器，由底部 `RunStatus` 统一呈现运行态与计时。
- **服务商代理与运行时修复**：增强 Claude `--settings` 代理覆盖，修复 `NO_PROXY` 大小写去重、小模型误判及无人值守调度问题。

### English

- **Google Antigravity Support**: Added built-in `antigravity` (`agy acp`) backend, logo, login guide, and ACP tool/diff projection support.
- **Streamlined Thread Status**: Removed duplicate loaders from `ThinkingTrace` and unified running indicators and timers in `RunStatus`.
- **Provider Proxy & Runtime Fixes**: Added Claude `--settings` proxy overrides and fixed `NO_PROXY` deduplication, model routing, and runner stability.

## 0.5.2

### 中文

- **可折叠思考轨迹**：将连续工具操作与推理折叠为 `ThinkingTrace` 行，运行中自动展开计时、完成后自动收起并适配虚拟滚动。
- **首页快捷切换与布局打磨**：首页智能体芯片支持下拉直接切换；优化状态栏窄屏堆叠、侧栏排版与设置页分区样式。

### English

- **Collapsible Thinking Trace**: Grouped consecutive tool calls and reasoning into `ThinkingTrace` rows that auto-expand while running and collapse on finish.
- **Home Switcher & UI Polish**: Added a Home backend dropdown switcher, vertical narrow-width `StatusDock`, and unified Settings section layouts.

## 0.5.1

### 中文

- **对话虚拟滚动与 UI 规范**：长对话引入虚拟滚动提升性能；统一控件 4 档高度体系并全面迁移至离线按需打包 Iconify 图标。
- **WSL 与服务商代理增强**：新增 WSL 运行时发现与浏览器桥接，优化 OpenAI 转 Anthropic 代理稳定性与路径探测。

### English

- **Virtualized Thread & UI Standards**: Added virtualized chat scrolling, unified control height tiers, and migrated to offline bundled Iconify icons.
- **WSL & Provider Proxy**: Added WSL runtime discovery and browser bridging, and improved OpenAI-to-Anthropic converter stability.

## 0.5.0

### 中文

- **JetBrains IDE 插件与独立 Sidecar**：新增 JetBrains 插件（IDEA/WebStorm/PyCharm 等）及共享核心的 Node.js `sidecar.cjs` 进程。
- **原生多底层扩展**：新增 Claude Code、Pi 与 ZCode 原生适配器，支持自动定位可执行文件与默认底层配置。
- **工作台与生态管理**：上线工作台（总览、定时、智能体、看板、会话）、服务商代理与预设、MCP 及 Skill 管理。
- **前端组件体系重构**：全面基于 `shadcn-ui` 与 `beautifului` 重构界面，修复深色对比度与键盘导航并建立前端单测基线。

### English

- **JetBrains Plugin & Sidecar**: Launched the JetBrains IDE plugin (`JBCefBrowser` + `PasswordSafe`) sharing core host logic via `sidecar.cjs`.
- **New Native Backends**: Added native adapters for Claude Code, Pi, and ZCode with executable discovery and default-backend settings.
- **Workbench & Ecosystem**: Introduced the Workbench (Overview, Schedules, Agents, Tasks, Sessions), Provider Proxy, MCP, and Skill management.
- **UI Refactor & Testing**: Rebuilt views on `shadcn-ui` and `beautifului`, improved accessibility/contrast, and added a jsdom + Testing Library suite.

## 0.4.0

### 中文

- **启动与切换稳定性修复**：串行化快速底层切换，面板重新显示时自动启动缺失底层，修复退出残留与 Windows `.cmd` 路径空格问题。
- **ACP 安全对齐与输入防丢**：为 ACP 补齐未保存文件拦截、高权限确认与日志脱敏；发送失败自动保留草稿与队列消息。
- **状态栏整合与无障碍改进**：合并待办/未保存/改动为单行状态栏，新增代码路径点击跳转、回复复制按钮、4.5:1 对比度与读屏优化。

### English

- **Startup & Switching Fixes**: Serialized rapid backend switches, ensured launch on panel reveal, fixed exit leaks, and fixed Windows `.cmd` paths.
- **ACP Safety & Draft Guard**: Added unsaved-file blocking, dangerous-mode confirmation, and log redaction on ACP; preserved input/queues on failed sends.
- **Unified Status Bar & A11y**: Merged status strips into one row, added clickable file paths, reply copy, 4.5:1 contrast, and screen-reader polish.

## 0.3.2

### 中文

- **ACP 多标签与会话改动栏**：Claude、oh-my-pi、CodeBuddy 等 ACP 底层支持多开标签、累计改动 Diff 与沿用上次模型/思考等级。
- **斜杠补全、护眼配色与细节打磨**：修复 dsh `/` 技能补全与模糊匹配，默认启用护眼文字配色，新增回底按钮与 `backendTrace` 排查日志。
- **底层命名与清理**：内置 dsh 界面改称 DeepSeek，并提示一键卸载旧版 DSH Copilot 扩展。

### English

- **ACP Tabs & Changes Bar**: Added multi-tab sessions, cumulative session diffs, and remembered model/thought defaults for ACP backends.
- **Slash Skills, Soft Palette & Polish**: Fixed dsh `/` skill discovery, enabled soft reading colors by default, and added scroll-to-bottom and `backendTrace`.
- **Naming & Cleanup**: Displayed dsh as DeepSeek in the UI and offered one-click uninstall of the legacy DSH Copilot extension.

## 0.3.1

### 中文

- **新增内置 Claude 底层**：通过官方 ACP 适配器接入 Claude Code，共享本地登录与配置并展示官方图标。
- **ACP 登录引导与包名整理**：发消息遇需登录时自动触发登录或给出指引；内部包更名为 `@harness-deck/*` 并重写文档。

### English

- **Built-in Claude Backend**: Added Claude via its official ACP adapter, sharing local sign-in/settings with official branding.
- **ACP Sign-In & Package Rename**: Handled mid-chat auth prompts gracefully, renamed workspace packages to `@harness-deck/*`, and rewrote README.

## 0.3.0

### 中文

- **多底层架构与品牌升级**：更名为 Halo（扩展 ID 与设置迁移为 `harnessDeck.*`），支持切换 dsh、oh-my-pi、CodeBuddy 及任意自定义 ACP 代理。
- **新首页、标志与子代理卡片**：全新品牌标志、首次启动底层选择卡片与首页设计；dsh 子代理支持卡片展示与只读查看对话。
- **ACP 完整协议支持**：覆盖流式推理、工具行、Diff、审批、待办、用量、图片与 CodeBuddy 多种浏览器登录方式。

### English

- **Multi-Backend & Rebrand**: Renamed to Halo (`harnessDeck.*` settings migration) with switchable dsh, oh-my-pi, CodeBuddy, and custom ACP agents.
- **New Home, Logo & Subagents**: Added the new logo, first-run backend chooser, redesigned Home, and expandable read-only subagent cards.
- **Full ACP Support**: Added streaming, tool rows, diffs, approvals, to-dos, usage, images, and CodeBuddy browser/API-key sign-in.

## 0.2.3

### 中文

- **减少动画兼容**：系统开启「减少动画」时仍保留加载转圈与运行脉冲提示，仅停用骨架屏流光与光标闪烁。
- **行内代码配色修复**：行内代码不再沿用主题醒目橙色，改用正文色配柔和中性底色与边框。

### English

- **Reduced-Motion Support**: Kept spinners and running pulses active under OS reduced-motion settings while pausing shimmer and cursor blink.
- **Inline Code Styling**: Replaced harsh orange theme preformat text with neutral-tinted background and body-color inline code chips.

## 0.2.2

### 中文

- **图片粘贴与预览**：支持粘贴或 Shift 拖入图片发送给 dsh，对话中展示已发图片并支持点击放大查看。
- **面板内字体设置与网页登录修复**：支持在面板直接调整字号与字体并即时生效；修复「在浏览器中打开 dsh」因 `?token=` 转义导致的 401 失败。

### English

- **Image Paste & Preview**: Added screenshot/image paste and Shift-drag uploads with removable thumbnails and click-to-zoom preview.
- **In-Panel Fonts & Browser Auth Fix**: Added instant in-panel font/size controls and fixed `?token=` URL encoding causing 401 on Open in Browser.

## 0.2.1

### 中文

- **运行状态计时与工具别名**：对话末尾实时展示当前动作与已用时长；识别 `ops_*` / `mcp__*` 等带前缀工具并归类渲染。
- **交互体验升级**：提问卡片改为逐题向导、模型选择器支持级联思考等级、待办升级为时间线卡片，并动态挑选主题强调色。

### English

- **Run Status Timer & Tool Aliases**: Added live action/elapsed timer at thread bottom and normalized prefixed tools (`ops_*`, `mcp__*`) into standard rows.
- **Interaction Upgrades**: Added step-by-step question cards, cascading model/reasoning picker, timeline to-do cards, and reliable theme accent selection.

## 0.2.0

### 中文

- **多开标签会话与改动栏**：支持多标签并行会话与独立草稿，输入框上方新增会话改动栏展示累计 Diff。
- **更快的 Diff 与字号定制**：优先本地还原 Diff 提速并修复历史轮次对比目标；新增字号/字体设置与输入框高度拖拽调整。

### English

- **Multi-Tab Sessions & Changes Bar**: Added multi-tab chat sessions with per-tab drafts and a collapsible session changes bar for cumulative diffs.
- **Faster Diffs & Font Settings**: Rebuilt turn diffs locally for speed, fixed earlier-turn diff targets, and added font settings and resizable composer.

## 0.1.0

### 中文

- **首个可用版本（dsh 侧边栏对话）**：支持流式回复、代码高亮、推理折叠、会话管理、消息排队/插队、待办与计划模式标记。
- **工具改动与编辑器集成**：支持工具归类、VS Code Diff 审阅、审批与提问卡片、选区附带、`@` 文件引用、`/` 命令及多根工作区。
- **运行时守护与双语界面**：自动发现并守护 dsh 进程、引导配置 API Key、展示上下文环形用量并支持中英文界面。

### English

- **First Usable Release (dsh Chat)**: Added streaming Markdown chat, collapsible reasoning, session management, message queues, to-dos, and plan mode.
- **Tools, Diffs & Editor Integration**: Added grouped tool rows, VS Code diffs, approval/question cards, selection attach, `@` files, `/` commands, and multi-root support.
- **Runtime Supervision & Bilingual UI**: Added automatic dsh supervision, API-key onboarding, context ring usage, and Chinese/English localization.
