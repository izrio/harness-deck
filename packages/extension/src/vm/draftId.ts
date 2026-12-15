/**
 * 进程级单调递增草稿会话 ID 生成器。
 * 避免同一底层下主控制器与多个 worktree / 渠道并行控制器各自从 `pending:1` 开始导致键冲突。
 */
let globalDraftCounter = 0;

export function nextGlobalDraftId(): string {
  globalDraftCounter += 1;
  return `pending:${globalDraftCounter}`;
}
