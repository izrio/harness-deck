---
id: "003"
title: "非回环中继鉴权、E2EE seq 防重放与桌面/JCEF 安全边界"
severity: "P0"
date: "2026-12-27"
paths:
  - "packages/relay/src/**"
  - "packages/shared/src/e2ee.ts"
  - "packages/desktop/src/cdpBridgeServer.ts"
  - "packages/desktop/src/main.ts"
  - "packages/jetbrains/src/main/kotlin/io/harnessdeck/jetbrains/ui/JcefWebviewBridge.kt"
  - "packages/jetbrains/src/main/kotlin/io/harnessdeck/jetbrains/ui/WebviewResourceServer.kt"
antiPatterns:
  - "\\b(?:token|actual)\\s*===\\s*(?:expected|expectedToken)|(?:expected|expectedToken)\\s*===\\s*(?:token|actual)"
  - "action\\s*:\\s*['\"]allow['\"]"
---

# 003 · 非回环中继鉴权、E2EE seq 防重放与桌面/JCEF 安全边界

## 事故概述

- **影响范围**：自部署中继服务（`packages/relay`）、远程移动端/宿主 E2EE 通道（`packages/shared/src/e2ee.ts`）、Electron 桌面端与 JetBrains JCEF 插件。
- **用户表现**：属于纵深安全边界加固——无令牌绑定非回环地址会允许任意节点注册隧道；缺乏连接周期与单调序号校验会导致重放攻击；未受限的外链/导航与非常量时间令牌比对会扩大攻击面。
- **关联版本**：`0.33.2`（见 `packages/extension/CHANGELOG.md`）。

## 根因分析

1. **默认非回环监听无强校验**：中继 CLI 默认监听 `0.0.0.0`，若未强制要求 `RELAY_TOKEN`（或显式 `RELAY_ALLOW_INSECURE_NO_TOKEN=1`），误部署到公网后任意人可注册隧道。
2. **令牌比对与缓冲区缺少边界**：直接使用 `===` 比较密钥令牌存在按字节短路泄露风险；WebSocket/HTTP 并发与缓冲区若无上限可被耗尽内存。
3. **E2EE 缺少序号 AAD 绑定**：密文信封未绑定方向与非负安全整数 `seq` 时，攻击者可能跨方向或重放旧密文。
4. **桌面端/JCEF 导航与外链缺少统一白名单**：未校验主窗口来源、未拦截非预期导航或直接调用 `shell.openExternal(url)` 存在越权跳转与协议注入风险。

## 正反代码示例

### 反面示例（禁止）

```ts
// 错误：直接字符串比较令牌（非常量时间）
if (actual === expected) { /* ... */ }

// 错误：在 setWindowOpenHandler 中直接放行弹窗
win.webContents.setWindowOpenHandler(() => ({ action: 'allow' }));
```

### 正面示例（推荐）

```ts
// 正确：SHA-256 定长摘要 + timingSafeEqual
function safeTokenEqual(expected: string, actual: string | undefined): boolean {
  if (!actual) return false;
  return timingSafeEqual(sha256(expected), sha256(actual));
}

// 正确：E2EE 信封把传输方向与 seq 绑定进 AES-GCM AAD
function buildEnvelopeAad(aad: 'h2w' | 'w2h', kid: string, seq: number | undefined): Uint8Array<ArrayBuffer> {
  return utf8Bytes(seq !== undefined ? `${E2EE_INFO}:${aad}:${kid}:${seq}` : `${E2EE_INFO}:${aad}:${kid}`);
}
```

## 防再发规则

1. `packages/relay/src/cli.ts` 绑定非回环地址时必须强制要求 `RELAY_TOKEN`（除非显式设置 `RELAY_ALLOW_INSECURE_NO_TOKEN=1`），且保持 `MAX_PENDING_HTTP_PER_TUNNEL` / `MAX_WS_STREAMS_PER_TUNNEL` / `MAX_WS_BUFFERED_BYTES` 上限。
2. 所有密钥/路径令牌校验（`relay`、`cdpBridgeServer`）必须使用定长哈希 + `timingSafeEqual`。
3. Electron `main.ts` 必须保留 `will-navigate`、`setWindowOpenHandler` 与外链协议白名单；JetBrains `JcefWebviewBridge.kt` 必须保留 `onBeforeBrowse` / `onBeforePopup` 的 `allowedPrefix` 检查。
