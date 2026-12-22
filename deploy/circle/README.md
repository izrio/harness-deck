# Halo 团队协作圈（Halo Circle）Docker 服务部署指南

> **不限内外网 · 纯服务部署**：`circle-hub` 同时支持**公网云服务器（HTTPS / WSS）**与**公司内网服务器（HTTP / WS）**，后端只需部署一个纯净服务容器，无需在部署期写死任何圈子名称、邀请码或 GitLab 参数。同一台服务支持动态创建多个独立项目组圈子，所有圈子参数均可在 Halo 插件 UI 中创建与随时热更新（免重启容器）。

## 1. 构建单文件产物

在仓库根目录执行：

```bash
pnpm --filter harness-deck run build
```

构建完成后会在 `packages/extension/dist/` 产出零依赖单文件：
- `halo-circle-hub.cjs`（多圈子 Hub 信令中心 + SQLite WAL 持久化 + 托管快/慢环 Bot + 按圈子隔离的 GitLab Webhook 入口）
- `halo-circle-bot-runner.cjs`（可选：独立 BYO-Docker 云端 Bot 容器入口）

## 2. 启动纯服务（内网与公网二选一）

### 方式 A：内网直连部署（零配置最快启动）

```bash
cd deploy/circle
docker compose up -d --build
```

默认监听 `8788` 端口（可用 `CIRCLE_PORT=9000` 自定义），数据持久化在 Docker Volume `/data/circle-hub.sqlite`。

### 方式 B：公网云服务器部署（推荐开启建圈口令 + HTTPS/WSS 反代）

部署在公网时，建议设置 `CIRCLE_CREATE_SECRET`（防止匿名用户随意新建圈子）与 `CIRCLE_HIDE_DIRECTORY=true`（隐藏公开圈子列表，仅凭邀请码加入）：

```bash
cd deploy/circle
CIRCLE_CREATE_SECRET="your-admin-create-secret" \
CIRCLE_HIDE_DIRECTORY="true" \
docker compose up -d --build
```

在公网域名层配置 HTTPS 与 WebSocket 反向代理（以 Caddy 为例，自动签发 TLS 证书并原生转发 `/ws`）：

```caddyfile
circle.example.com {
    reverse_proxy 127.0.0.1:8788
}
```

> Nginx 反向代理请确保为 `/ws` 路径加上 `proxy_http_version 1.1`、`Upgrade` 与 `Connection "upgrade"` 头。Halo 客户端会自动将 `https://circle.example.com` 映射为 `wss://circle.example.com/ws`，并兼容代理与 WSL2 环境。

验证服务就绪：

```bash
curl https://circle.example.com/api/health
# 或内网：curl http://<服务器IP>:8788/api/health
```

## 3. 在 Halo 插件中新建 / 加入圈子并配置参数

1. 打开 Halo 工作台 → **市场** → 切换到 **插件** 分类 → 启用 **Halo 团队协作圈**；
2. 点击左侧工作台出现的 **协作圈** 图标；
3. **新建圈子**：
   - 切到 **新建圈子** 标签页，填入 Hub 服务地址（公网如 `https://circle.example.com`，内网如 `http://192.168.1.20:8788`）；
   - 填写 **圈子名称**、自定义或留空自动生成 **圈子邀请码**；
   - 按需填写该圈子专属的 **GitLab 地址 / Token / Webhook Secret**（公网服务若设置了 `CIRCLE_CREATE_SECRET`，一并填入服务端建圈口令）；
   - 点击 **新建圈子并进入**，将生成的邀请码分享给成员即可。
4. **加入圈子**：
   - 在 **加入已有圈子** 标签页填入同一服务地址与邀请码，选择本地 AI 接待自动化等级（推荐 **L2 Worktree 预修复**），一键入圈。

## 4. 配置 GitLab Webhook（按圈子隔离，可选）

圈子创建完成后，打开圈子左上角 **圈子设置** 即可一键复制该圈子专属的 Webhook 地址：
- **URL**：`<你的Hub地址>/api/webhooks/gitlab/<circleId>`
- **Secret token**：与该圈子设置中的 Webhook Secret 一致
- **Trigger**：勾选 `Merge request events` 与 `Pipeline events`

## 5. 云端 Bot 运行底层、模型、Rules 与 MCP 配置

在 Halo 协作圈右栏点击任意 Bot 右侧设置按钮（或点 **+ 新建 Bot**），即可为每个 Bot 独立配置：
- **运行底层与模型**：支持全部 Halo 底层（`claude` / `codex` / `pi` / `dsh` / `zcode` / `codebuddy` / 自定义 `acp`）及轻量级 `api-agent`（OpenAI / Anthropic 兼容接口），并指定模型、思考强度与权限（默认 `read-only`）；
- **三层 Rules 自动合成**：目标仓库原生规范（`AGENTS.md` / `CLAUDE.md` / `docs/code-standards.md`）+ 圈子渐进错题本 `LESSONS` + 勾选的「圈子共享 Skills」与专属附加规则；
- **最小权限 MCP 挂载**：默认注入内置 `halo-circle` 与只读 GitLab 能力，并可在「进化资产 → Rules & MCP」中新增或从本机安全导入团队共享 MCP（敏感 Header / Env 仅存 Hub 端，执行时按需生成 `0o600` 临时配置并自动清理）。

Docker 容器可选环境变量（按团队所用底层按需配置）：
- 轻量 `api-agent`：`CIRCLE_API_BASE_URL` / `CIRCLE_API_KEY`（OpenAI 兼容）或 `CIRCLE_ANTHROPIC_BASE_URL` / `CIRCLE_ANTHROPIC_API_KEY`、`CIRCLE_DEFAULT_MODEL`；
- CLI 底层：`CIRCLE_DEFAULT_BACKEND`（如 `claude` / `codex` / `pi` / `dsh` / `zcode` / `codebuddy` / `acp`）、`CIRCLE_CLAUDE_CMD` / `CIRCLE_CODEX_CMD` / `CIRCLE_PI_CMD` / `CIRCLE_ACP_CMD`、`CIRCLE_BOT_WORKDIR`；
- 如需直接在 `circle-hub` 容器内拉起预装 CLI，可设 `CIRCLE_ENABLE_HUB_CLI=true`。
