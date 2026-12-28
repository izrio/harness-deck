# Halo Serverless Relay（Cloudflare Workers + Durable Objects）

将 Halo 的 L7 / E2EE 反向隧道中继部署到 Cloudflare 边缘网络，无需自备 VPS，单机与多开发机按 `tunnelId` 隔离路由。

## 一键部署

```bash
cd packages/relay/cloudflare
npx wrangler login
npx wrangler secret put HALO_RELAY_AUTH_TOKEN
npx wrangler deploy
```

> 部署完成后，会输出类似 `https://halo-relay.<your-subdomain>.workers.dev` 的地址。

## 环境变量说明

| 变量名 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `HALO_RELAY_AUTH_TOKEN` | Secret | 必填 | 开发机连接 `/_halo/relay/connect` 时校验的 Bearer 令牌（恒定时间 SHA-256 比较） |
| `RELAY_ALLOW_INSECURE_NO_TOKEN` | Var | 未设置 | 仅本地调试可设为 `"1"` 以允许无令牌连接（生产环境严禁开启） |
| `RELAY_BASE_DOMAIN` | Var | 未设置 | 可选多机子域名根域名（如 `relay.example.com`），启用后按 `<tunnelId>.<baseDomain>` 路由 |
| `RELAY_MAX_FRAME_BYTES` | Var | `8388608` (8 MiB) | 客户端单帧体积上限（超过返回关闭码 `1009`） |
| `RELAY_MAX_CLIENTS_PER_ROOM` | Var | `64` | 单个 `tunnelId` 房间同时允许的最大客户端 WebSocket 连接数 |

## 端点

- `GET /health` 与 `GET /_halo/relay/health`：健康检查，返回 JSON `{ ok, protocolVersion, runtime, mode }`
- `WS /_halo/relay/connect?tunnelId=<id>`：开发机 Host 主动建立隧道连接（需 `Authorization: Bearer <HALO_RELAY_AUTH_TOKEN>` 或 `X-Halo-Relay-Token`）
- `HTTP /*` 与 `WS /ws`：客户端请求经对应 Durable Object `RelayRoom` 透传到已在线开发机（仅转发密文帧，不落盘、不记录明文）

## 验证

```bash
curl -sS https://halo-relay.<your-subdomain>.workers.dev/health
```
