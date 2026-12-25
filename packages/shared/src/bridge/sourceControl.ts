/** 源码控制（Git 状态、提交、分支、日志、贮藏、PR）、Worktree 与工作区文件保存消息。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

export const sourceControlMessages = [
  /** 重新读取工作区的 Git 状态（工作台「改动」模块打开时调用）。 */
  z.object({ type: z.literal('refreshSourceControl'), payload: empty }),
  /** 打开工作台「改动」里指定文件的 Diff（支持工作区改动或分支 merge-base 汇总改动）。 */
  z.object({
    type: z.literal('openSourceControlDiff'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      staged: z.boolean().optional(),
      mode: z.enum(['working', 'branch']).optional(),
      baseRef: z.string().max(200).optional(),
    }),
  }),
  /** 切换 Git Diff 视图模式（working / branch）或变更分支合并对比基线（F5）。 */
  z.object({
    type: z.literal('sourceControlSetDiffMode'),
    payload: z.object({
      mode: z.enum(['working', 'branch']),
      baseRef: z.string().max(200).optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlSetDiffBaseRef'),
    payload: z.object({
      baseRef: z.string().min(1).max(200),
    }),
  }),
  /** 拉取当前分支失败 CI 日志与 PR/MR 评审评论（F3）。 */
  z.object({
    type: z.literal('sourceControlFetchCiLogs'),
    payload: z.object({
      requestId: z.number().int(),
      branch: z.string().max(200).optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlFetchPrReviews'),
    payload: z.object({
      requestId: z.number().int(),
      prNumber: z.number().int().positive().optional(),
    }),
  }),
  /** 从 Issue 或 PR/MR 引用（#123 或 URL）创建独立 worktree 并可选自动启动代理（F3）。 */
  z.object({
    type: z.literal('createWorktreeFromIssueOrPr'),
    payload: z.object({
      reference: z.string().min(1).max(2_000),
      path: z.string().max(4_096).optional(),
      branch: z.string().max(200).optional(),
      autoStartAgent: z.boolean().optional(),
    }),
  }),
  /** 新建一个在独立 worktree 中运行的会话；会串行切换到该 worktree（同一时间只有一个工作区活动）。 */
  z.object({
    type: z.literal('newWorktreeSession'),
    payload: z.object({
      path: z.string().max(4_096).optional(),
      branch: z.string().max(200).optional(),
    }),
  }),
  /** 清理一个已创建的 git worktree（默认非 force，有未提交改动或未合并提交时返回阻止原因，确认后可 force）。 */
  z.object({
    type: z.literal('removeWorktree'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      confirmed: z.boolean().optional(),
      force: z.boolean().optional(),
    }),
  }),
  /** 提交改动（支持 IDEA 风格按勾选文件提交、Amend 修改上次提交与提交并推送）。 */
  z.object({
    type: z.literal('sourceControlCommit'),
    payload: z.object({
      message: z.string().min(1).max(5_000),
      stageAll: z.boolean().optional(),
      files: z.array(z.string().min(1).max(4_096)).max(500).optional(),
      amend: z.boolean().optional(),
      push: z.boolean().optional(),
    }),
  }),
  /** 推送当前分支（显式动作，不 force）。 */
  z.object({ type: z.literal('sourceControlPush'), payload: empty }),
  /** 用 GitHub CLI 创建 PR（显式动作）。 */
  z.object({
    type: z.literal('sourceControlCreatePr'),
    payload: z.object({ title: z.string().min(1).max(500), body: z.string().max(20_000) }),
  }),
  /** 单文件与批量暂存 / 取消暂存 / 撤销改动（P0-2）。 */
  z.object({
    type: z.literal('sourceControlStageFile'),
    payload: z.object({ path: z.string().min(1).max(4_096) }),
  }),
  z.object({
    type: z.literal('sourceControlUnstageFile'),
    payload: z.object({ path: z.string().min(1).max(4_096) }),
  }),
  z.object({ type: z.literal('sourceControlStageAll'), payload: empty }),
  z.object({ type: z.literal('sourceControlUnstageAll'), payload: empty }),
  z.object({
    type: z.literal('sourceControlDiscardFile'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      untracked: z.boolean().optional(),
      confirmed: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlDiscardAll'),
    payload: z.object({ confirmed: z.boolean().optional() }),
  }),
  /** 按 Hunk 暂存或撤销改动（P0-1 / P0-2）。 */
  z.object({
    type: z.literal('sourceControlStageHunk'),
    payload: z.object({ patch: z.string().min(1).max(500_000) }),
  }),
  z.object({
    type: z.literal('sourceControlDiscardHunk'),
    payload: z.object({ patch: z.string().min(1).max(500_000), confirmed: z.boolean().optional() }),
  }),
  /** 分支切换 / 新建（可选起点）/ 重命名 / 删除 / 合并 / 变基 / 拉取 / 抓取。 */
  z.object({
    type: z.literal('sourceControlCheckoutBranch'),
    payload: z.object({ branch: z.string().min(1).max(200) }),
  }),
  z.object({
    type: z.literal('sourceControlCreateBranch'),
    payload: z.object({
      branch: z.string().min(1).max(200),
      startPoint: z.string().min(1).max(200).optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlRenameBranch'),
    payload: z.object({
      oldName: z.string().trim().min(1).max(200),
      newName: z.string().trim().min(1).max(200),
    }),
  }),
  z.object({
    type: z.literal('sourceControlDeleteBranch'),
    payload: z.object({
      branch: z.string().trim().min(1).max(200),
      force: z.boolean().optional(),
      confirmed: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlMergeBranch'),
    payload: z.object({ branch: z.string().trim().min(1).max(200) }),
  }),
  z.object({
    type: z.literal('sourceControlRebaseBranch'),
    payload: z.object({ branch: z.string().trim().min(1).max(200) }),
  }),
  z.object({ type: z.literal('sourceControlPull'), payload: empty }),
  z.object({ type: z.literal('sourceControlFetch'), payload: empty }),
  /** 进行中合并/变基/拣选/回滚操作控制与单文件冲突解决。 */
  z.object({ type: z.literal('sourceControlContinueOp'), payload: empty }),
  z.object({ type: z.literal('sourceControlAbortOp'), payload: empty }),
  z.object({
    type: z.literal('sourceControlResolveConflict'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      strategy: z.enum(['ours', 'theirs', 'mark']),
    }),
  }),
  /** Git 提交日志（DAG 图谱）、提交详情、历史文件 Diff 与提交操作（Cherry-pick / Revert / Reset）。 */
  z.object({
    type: z.literal('sourceControlFetchLog'),
    payload: z.object({
      requestId: z.number().int(),
      query: z.string().max(200).optional(),
      branch: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      skip: z.number().int().min(0).max(10_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlFetchCommitDetail'),
    payload: z.object({
      requestId: z.number().int(),
      hash: z.string().regex(/^[0-9a-fA-F]{4,64}$/u),
    }),
  }),
  z.object({
    type: z.literal('sourceControlOpenCommitFileDiff'),
    payload: z.object({
      hash: z.string().regex(/^[0-9a-fA-F]{4,64}$/u),
      path: z.string().min(1).max(4_096),
      oldPath: z.string().min(1).max(4_096).optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlCherryPick'),
    payload: z.object({ hash: z.string().regex(/^[0-9a-fA-F]{4,64}$/u) }),
  }),
  z.object({
    type: z.literal('sourceControlRevertCommit'),
    payload: z.object({ hash: z.string().regex(/^[0-9a-fA-F]{4,64}$/u) }),
  }),
  z.object({
    type: z.literal('sourceControlResetToCommit'),
    payload: z.object({
      hash: z.string().regex(/^[0-9a-fA-F]{4,64}$/u),
      mode: z.enum(['soft', 'mixed', 'hard']),
      confirmed: z.boolean().optional(),
    }),
  }),
  /** Git 贮藏（Stash）：新建、查看文件与 Diff、Apply / Pop / Drop。 */
  z.object({
    type: z.literal('sourceControlStashSave'),
    payload: z.object({
      message: z.string().max(500).optional(),
      includeUntracked: z.boolean().optional(),
      paths: z.array(z.string().min(1).max(4_096)).max(500).optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlStashApply'),
    payload: z.object({ index: z.number().int().min(0).max(500) }),
  }),
  z.object({
    type: z.literal('sourceControlStashPop'),
    payload: z.object({ index: z.number().int().min(0).max(500) }),
  }),
  z.object({
    type: z.literal('sourceControlStashDrop'),
    payload: z.object({
      index: z.number().int().min(0).max(500),
      confirmed: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('sourceControlFetchStashDetail'),
    payload: z.object({
      requestId: z.number().int(),
      index: z.number().int().min(0).max(500),
    }),
  }),
  z.object({
    type: z.literal('sourceControlOpenStashFileDiff'),
    payload: z.object({
      index: z.number().int().min(0).max(500),
      path: z.string().min(1).max(4_096),
    }),
  }),
  /** AI / 规则生成提交信息与 PR 描述草稿（P0-2）。 */
  z.object({
    type: z.literal('sourceControlGenerateCommitMessage'),
    payload: z.object({ requestId: z.number().int() }),
  }),
  z.object({
    type: z.literal('sourceControlGeneratePrDraft'),
    payload: z.object({ requestId: z.number().int() }),
  }),
  /** PR 合并后一键结单（可选清理 worktree，P1-7）。 */
  z.object({
    type: z.literal('sourceControlSettlePr'),
    payload: z.object({
      removeWorktree: z.boolean().optional(),
    }),
  }),
  /** 保存内置 CodeMirror 6 编辑器修改的工作区文件（P0-1）。 */
  z.object({
    type: z.literal('saveWorkspaceFile'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      content: z.string().max(2_000_000),
      expectedVersion: z.string().max(128).optional(),
      force: z.boolean().optional(),
    }),
  }),
] as const;
