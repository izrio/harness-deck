---
id: "000"
title: "简明扼要的事故标题"
severity: "P1"
date: "YYYY-MM-DD"
paths:
  - "packages/example/src/**"
antiPatterns:
  - "exampleUnsafeCall\\s*\\("
---

# 000 · 简明扼要的事故标题

## 事故概述

- **影响范围**：受影响的客户端、运行环境（VS Code / Remote-WSL / JetBrains / Desktop / Mobile）及底层。
- **用户表现**：用户实际看到的错误现象、复现概率与触发条件。
- **关联版本**：首次修复版本（如 `0.33.2`）。

## 根因分析

清晰拆解导致故障的技术根因，避免停留在表面现象。

1. 直接触发点是什么。
2. 为什么现有保护或抽象没有拦住。
3. 在多进程、并发、跨平台或弱网条件下为何放大。

## 正反代码示例

### 反面示例（禁止）

```ts
// 触发该问题的错误写法
```

### 正面示例（推荐）

```ts
// 修复后的安全写法与关键约束
```

## 防再发规则

1. 代码约束：必须遵守的不变量与统一入口。
2. 测试覆盖：对应的单元测试 / 集成测试要求。
3. 静态门禁：本文件 frontmatter 中的 `paths` 与 `antiPatterns` 会由 `scripts/postmortem-check.mjs` 自动匹配并扫描。
