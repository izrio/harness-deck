# Halo Self-Hosted Relay (`@harness-deck/relay`)

轻量、零数据库的自部署反向隧道中转服务，让手机浏览器 / PWA 通过你自己的服务器访问开发机上的 Halo 手机网页，无需依赖第三方公网隧道或在本机额外安装 `frp` / `cloudflared` / Tailscale。

## 工作原理与安全边界

- **出站反向隧道**：开发机上的 Halo 插件主动出站建立 WSS 连接到中转服务 `/_halo/relay/connect`（携带 `Authorization: Bearer <RELAY_TOKEN>`），支持企业代理与 WSL2 NAT/Mirrored 环境。
- **方案 A 路由**：
  - **默认单机根路径直出**：手机直接访问 `https://halo.example.com/`，完整兼容 PWA 安装、Service Worker 与 Web Push。
  - **可选多开发机子域名路由**：设置 `RELAY_BASE_DOMAIN=halo.example.com` 并配置 `*.halo.example.com` 泛解析后，每台开发机在 Halo 设置中填写不同「隧道 ID」（如 `macbook`、`linux-dev`），即可分别通过 `https://macbook.halo.example.com/` 访问。
- **安全边界留在开发机**：一次性二维码配对、设备 `HttpOnly; SameSite=Strict` Cookie、`ScopeGuard` 权限守卫与设备吊销全部仍在开发机本地 `RemoteBridgeServer` 校验；中转服务仅校验 `RELAY_TOKEN` 并做 L7 流量转发。

## Docker 快速部署（推荐）

在仓库根目录执行：

```bash
export RELAY_TOKEN="$(openssl rand -hex 24)"
export RELAY_PUBLIC_URL="https://halo.example.com"

docker compose -f packages/relay/docker-compose.yml up -d --build
```

验证健康状态：

```bash
curl http://127.0.0.1:8787/_halo/relay/health
# {"ok":true,"protocolVersion":1,"mode":"single","connectedTunnels":0}
```

> 强烈建议在公网前置 **Caddy**（见 `Caddyfile.example`）或 **Nginx**（见 `nginx.conf.example`）提供 HTTPS/WSS 证书；HTTPS 是浏览器 `Secure` Cookie、PWA 安装与手机 Web Push 的前提。

## 独立单文件 Node 部署（可选）

在本地构建零依赖单文件产物：

```bash
pnpm --filter @harness-deck/relay run build
# 生成 packages/relay/dist/halo-relay.cjs
```

将 `halo-relay.cjs` 上传到安装了 Node.js >= 20 的服务器直接运行：

```bash
PORT=8787 \
RELAY_TOKEN="your-secret-token" \
RELAY_PUBLIC_URL="https://halo.example.com" \
node halo-relay.cjs
```

## 环境变量说明

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 监听地址 |
| `PORT` | `8787` | 监听端口 |
| `RELAY_TOKEN` | 无（不推荐留空） | 开发机接入密钥，强随机字符串，防止未授权开发机接入 |
| `RELAY_PUBLIC_URL` | 自动推导 | 对外公开的手机访问根地址，如 `https://halo.example.com` |
| `RELAY_BASE_DOMAIN` | 空（单机模式） | 可选多机子域名根域名，如 `halo.example.com` |
| `RELAY_REQUEST_TIMEOUT_MS` | `30000` | 单次 HTTP 请求经隧道转发的超时时间（毫秒） |

## 在 Halo 插件中连接

1. 打开 Halo「设置 → 远程互通 → 手机网页」。
2. 在「1. 选择访问入口」选择 **自建中转**。
3. 填入中转服务地址（如 `https://halo.example.com`）与 `RELAY_TOKEN`（多机子域名模式可选填隧道 ID），点击保存并打开「启用自建中转」开关。
4. 状态变为「已连接」后，在「2. 扫码配对」生成二维码，手机扫码即可使用。
