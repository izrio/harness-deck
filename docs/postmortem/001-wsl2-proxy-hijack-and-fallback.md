---
id: "001"
title: "WSL2 下 @vscode/proxy-agent 劫持直连回退与不可达宿主机代理缓存"
severity: "P0"
date: "2026-12-27"
paths:
  - "packages/extension/src/providers/proxyFetch.ts"
  - "packages/extension/src/providers/proxy/**"
antiPatterns:
  - "\\bhttps?\\.request\\s*\\("
  - "\\bglobalThis\\.fetch\\s*\\("
---

# 001 · WSL2 下 @vscode/proxy-agent 劫持直连回退与不可达宿主机代理缓存

## 事故概述

- **影响范围**：VS Code Remote-WSL（WSL2 NAT 与 Mirrored 模式）下所有外网 HTTP/HTTPS 请求（OAuth 换取 Token、额度查询、市场列表、模型代理等）。
- **用户表现**：在 Windows 宿主机配置了系统代理但 WSL2 内无法连通该回环端口时，请求虽设计了回退直连，仍持续超时或报错，且连续请求重复等待探测超时。
- **关联版本**：`0.33.1`（见 `packages/extension/CHANGELOG.md`）。

## 根因分析

1. **全局模块补丁劫持回退连接**：VS Code Remote-WSL 默认启用 `@vscode/proxy-agent`（`http.proxySupport = "override"`），会 monkey-patch Node.js 的 `http.request` / `https.request`。当 `proxyFetch` 在代理失败后调用 `http.request` / `https.request` 尝试直连回退时，仍会被再次劫持回不可达的本地代理端口。
2. **不可达自动代理缺乏负缓存**：WSL2 自动探测到 Windows 宿主机代理但该端口拒绝/超时后，在回退直连已成功的情况下仍未缓存“该自动代理暂不可达”的状态，导致后续每次请求都重复阻塞等待握手超时。
3. **错误原因重复拼接**：底层 `cause` / `AggregateError` 展开时未去重，用户看到的报错信息冗长且重复。

## 正反代码示例

### 反面示例（禁止）

```ts
// 错误：在 proxyFetch 内直接调用 http.request / https.request，会被 @vscode/proxy-agent 劫持
const req = https.request(targetUrl, { agent: directHttpsAgent }, callback);

// 错误：绕过统一代理封装直接使用全局 fetch
const res = await globalThis.fetch(targetUrl);
```

### 正面示例（推荐）

```ts
// 正确：使用 createUnproxiedClientRequest（底层 new http.ClientRequest）配合独立 Agent
const req = createUnproxiedClientRequest(
  {
    ...requestOptions,
    agent: createSingleSocketAgent(tunnelSocket, isHttps),
  },
  callback,
);

// 正确：对回退直连后确认不可达的 WSL2 自动探测代理做 30s 负缓存
const WSL_UNREACHABLE_AUTO_PROXY_TTL_MS = 30_000;
```

## 防再发规则

1. `packages/extension/src/providers/proxyFetch.ts` 及 `proxy/**` 中所有底层直连、HTTP 代理与隧道套接字请求必须走 `new http.ClientRequest(...)` + 独立 Agent，禁止退回 `http.request` / `https.request` 或 `globalThis.fetch`。
2. WSL2 宿主机代理探测（`packages/extension/src/providers/proxy/wslWindowsProxy.ts`）必须保留不可达负缓存（`WSL_UNREACHABLE_AUTO_PROXY_TTL_MS = 30_000`），且所有辅助进程调用必须显式关闭 `stdin` 并设置短超时与 `timer.unref?.()`。
3. 错误文案统一经由 `describeFetchError(err)` 去重展开底层原因。
