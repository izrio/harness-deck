# 事故复盘库（Postmortem）

本目录记录 Halo 项目中已修复的高优先级事故与回归问题（P0 / P1），以及可直接执行的自动化防再发规则。

## 索引

| ID | 标题 | 级别 | 关联路径 | 复盘文档 |
| --- | --- | --- | --- | --- |
| `001` | WSL2 下 `@vscode/proxy-agent` 劫持直连回退与不可达宿主机代理缓存 | P0 | `packages/extension/src/providers/proxyFetch.ts`, `packages/extension/src/providers/proxy/**` | [001-wsl2-proxy-hijack-and-fallback.md](./001-wsl2-proxy-hijack-and-fallback.md) |
| `002` | CodeBuddy 并发 OAuth Refresh Token 吊销与技能暂存目录竞态 | P0 | `packages/extension/src/accounts/CodebuddyAuthHandover.ts`, `packages/extension/src/accounts/AccountIsolation.ts`, `packages/extension/src/extensions/skillService.ts` | [002-codebuddy-oauth-concurrent-refresh.md](./002-codebuddy-oauth-concurrent-refresh.md) |
| `003` | 非回环中继鉴权、E2EE `seq` 防重放与桌面/JCEF 安全边界 | P0 | `packages/relay/src/**`, `packages/shared/src/e2ee.ts`, `packages/desktop/src/**`, `packages/jetbrains/.../JcefWebviewBridge.kt` | [003-relay-e2ee-replay-and-auth-boundary.md](./003-relay-e2ee-replay-and-auth-boundary.md) |
| `004` | 内置浏览器地址栏挂载同步覆盖用户输入与标签事件隔离竞态 | P1 | `packages/webview-ui/src/components/workbench/BrowserView.tsx`, `packages/webview-ui/src/components/workbench/browser/**` | [004-browser-url-sync-and-stream-state-race.md](./004-browser-url-sync-and-stream-state-race.md) |

## 使用方式

1. **修改高风险模块前**：先查阅上表与相关复盘文档，了解既有约束与正反示例。
2. **提交前自动化检查**：
   ```bash
   # 检查暂存区变更（默认输出报告，exit 0）
   node scripts/postmortem-check.mjs --staged

   # 严格模式（命中 antiPatterns 时 exit 1）
   node scripts/postmortem-check.mjs --staged --strict

   # 按分支/提交对比或指定文件列表
   node scripts/postmortem-check.mjs --diff HEAD~1
   node scripts/postmortem-check.mjs --files packages/extension/src/providers/proxyFetch.ts --json
   ```
3. **新增复盘**：修复 P0 / P1 级别回归后，复制 [TEMPLATE.md](./TEMPLATE.md) 新建 `<三位序号>-<slug>.md`，填写完整 YAML frontmatter（`id`、`title`、`severity`、`paths`、`antiPatterns`），并同步更新本索引表。
4. **免检标记**：若某行代码确实为经过审查的合法例外，可在该行添加 `postmortem-ignore` 注释标记说明原因，检查脚本将跳过该行。
