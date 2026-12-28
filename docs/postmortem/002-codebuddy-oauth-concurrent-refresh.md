---
id: "002"
title: "CodeBuddy 并发 OAuth Refresh Token 吊销与技能暂存目录竞态"
severity: "P0"
date: "2026-12-27"
paths:
  - "packages/extension/src/accounts/CodebuddyAuthHandover.ts"
  - "packages/extension/src/accounts/AccountIsolation.ts"
  - "packages/extension/src/extensions/skillService.ts"
antiPatterns:
  - "CODEBUDDY_CREDENTIALS_IN_MEMORY['\"`]?:\\s*['\"`]?0['\"`]?"
  - "rmSync\\([^)]*bundles"
---

# 002 · CodeBuddy 并发 OAuth Refresh Token 吊销与技能暂存目录竞态

## 事故概述

- **影响范围**：CodeBuddy 多会话并发、子智能体并行执行、后台自动化与技能目录暂存（`stageSkillsForBackend`）。
- **用户表现**：同时启动多个 CodeBuddy CLI 进程后，所有并行进程与后续单路会话持续收到 `401` 并被强制登出；并发启动底层时偶发技能目录 `EISDIR` / `ENOENT`。
- **关联版本**：`0.33.2`（见 `packages/extension/CHANGELOG.md`）。

## 根因分析

1. **共享磁盘认证槽位与无锁刷新**：CodeBuddy CLI 默认通过用户级 `CodeBuddyExtension/Data/Public/auth/*.info` 共享认证状态（不受 `CODEBUDDY_CONFIG_DIR` 隔离），并在每次进程启动时无跨进程锁地触发 `POST /v2/.../auth/token/refresh`。
2. **Refresh Token 重用检测触发整链吊销**：多个并发 CLI 进程携带同一 `refreshToken` 同时请求轮换，触发服务端重用检测并吊销整条登录会话；随后任意 401 响应还会触发 `logout()` 写入 `.logged-out` 并重命名 `.info`。
3. **共享技能目录并发覆盖**：多个会话同时调用 `stageSkillsForBackend` 写入同一个 `runtime/bundles/<backendId>` 目录时，互相删除或半写入会导致子进程读到缺失或损坏的目录。

## 正反代码示例

### 反面示例（禁止）

```ts
// 错误：关闭内存凭据交接，直接让多个 CLI 进程共享磁盘 .info 并各自 refresh
const env = { ...baseEnv, CODEBUDDY_CREDENTIALS_IN_MEMORY: '0' };

// 错误：无锁直接删除并重建共享 bundles 目录
rmSync(join(storageRoot, 'runtime', 'bundles', backendId), { recursive: true, force: true });
```

### 正面示例（推荐）

```ts
// 正确：CodebuddyAuthHandover 三层纵深防护
// 1) 优先剥离 refreshToken，写 0600 临时内存快照 + CODEBUDDY_CREDENTIALS_IN_MEMORY=1
// 2) 仅在 accessToken 临期/401 时走进程内单飞 Promise + 跨进程 wx 互斥锁文件刷新
// 3) 旧版 CLI / 钥匙串加密凭据场景降级为按 authDir 的 FIFO 串行租约

// 正确：stageSkillsForBackend 传入 launchDir 写入独立目录，或通过 withBundleLock + tmp rename 原子替换
export async function stageSkillsForBackend(
  storageRoot: string,
  backendId: string,
  allSkills: readonly InstalledSkillView[],
  options?: { readonly launchDir?: string },
): Promise<StagedBackendSkills>
```

## 防再发规则

1. 并发启动 CodeBuddy CLI 时禁止绕过 `CodebuddyAuthHandover` 或显式禁用 `CODEBUDDY_CREDENTIALS_IN_MEMORY`。
2. `AccountIsolation` 写入/切换共享凭据槽位前必须校验磁盘认证锁、同账号匹配（`codebuddySnapshotsSameAccount`）与快照新旧（`isNotOlderCodebuddySnapshot`）。
3. `stageSkillsForBackend` 必须保持 per-launch 独立目录或 `withBundleLock` + 临时目录原子 `rename` 切换，禁止直接删除共享 `bundles` 目录。
