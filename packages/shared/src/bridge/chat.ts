/** 对话、会话、标签、分屏、审批提问交互、检查点回滚、图片与文件消息。 */

import { z } from 'zod';
import { MAX_IMAGES } from '../limits.ts';
import { commandMeta, diffRefSchema, empty, filePickKindSchema, imageSchema } from './primitives.ts';

export const chatMessages = [
  z.object({ type: z.literal('ready'), payload: empty }),
  /** 跨底层多回合 Git 检查点回滚 / 会话分叉 / 编辑历史消息重发（P0-3）。 */
  z.object({
    type: z.literal('rollbackToTurn'),
    payload: z.object({ turnSeq: z.number().int().positive(), confirmed: z.boolean().optional() }),
  }),
  z.object({
    type: z.literal('forkSessionAtTurn'),
    payload: z.object({
      turnSeq: z.number().int().positive(),
      targetBackendId: z.string().min(1).max(120).optional(),
      mode: z.enum(['send', 'prefill']).optional(),
      note: z.string().max(4_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('editAndResendTurn'),
    payload: z.object({
      turnSeq: z.number().int().positive(),
      text: z.string().min(1).max(200_000),
      rollbackFiles: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('sendMessage'),
    ...commandMeta,
    payload: z
      .object({
        text: z.string().max(200_000),
        /** 是否附带当前编辑器（输入框上方的标签被关掉时为 false）。 */
        includeActive: z.boolean().optional(),
        /** 粘贴或拖进来的图片（base64，不带 data: 前缀）。 */
        images: z.array(imageSchema).max(MAX_IMAGES).optional(),
      })
      .refine((payload) => payload.text.trim().length > 0 || (payload.images?.length ?? 0) > 0, { message: 'empty message' }),
  }),
  /** 读取历史消息里的图片（dsh 的 session/attachment），结果用 imageData 回传。 */
  z.object({ type: z.literal('loadImage'), payload: z.object({ attachmentId: z.string().min(1).max(512) }) }),
  /** 读取会话 Markdown 中引用的本地或外部图片，Host 校验后用 markdownImageData 回传 data URL。 */
  z.object({
    type: z.literal('loadMarkdownImage'),
    payload: z.object({
      src: z.string().min(1).max(4_096),
      /** 可选：Webview 已缓存的本地文件版本指纹（mtimeMs:ctimeMs:size），未变更时 Host 可免传 dataUrl。 */
      ifVersion: z.string().min(1).max(128).optional(),
    }),
  }),
  z.object({ type: z.literal('searchFiles'), payload: z.object({ requestId: z.number().int(), query: z.string().max(1_000) }) }),
  z.object({ type: z.literal('removeAttachment'), payload: z.object({ id: z.string().min(1) }) }),
  z.object({
    type: z.literal('queueAction'),
    payload: z.discriminatedUnion('action', [
      z.object({ action: z.literal('edit'), itemId: z.string().min(1), text: z.string().min(1).max(200_000) }),
      z.object({ action: z.literal('remove'), itemId: z.string().min(1) }),
      z.object({ action: z.literal('steer'), itemId: z.string().min(1) }),
      /** 停止生成后留在队列里的消息：从队列取出，作为新消息立即发送。 */
      z.object({ action: z.literal('send'), itemId: z.string().min(1) }),
    ]),
  }),
  z.object({ type: z.literal('renameSession'), payload: z.object({ title: z.string().max(200).optional() }) }),
  /** 使用当前底层的原生协议压缩当前会话上下文，可选附带压缩保留重点说明。 */
  z.object({
    type: z.literal('compactSession'),
    payload: z.object({ instructions: z.string().max(4_000).optional() }),
  }),
  z.object({ type: z.literal('configureApiKey'), payload: empty }),
  z.object({ type: z.literal('selectFolder'), payload: empty }),
  z.object({
    type: z.literal('interrupt'),
    payload: z.object({
      backendId: z.string().min(1).max(100).optional(),
      sessionId: z.string().min(1).max(100).optional(),
    }),
  }),
  /** 新建对话：始终在最右侧新开一个空白会话标签，不覆盖当前会话。 */
  z.object({ type: z.literal('newSession'), payload: empty }),
  /** 打开会话：已经在某个标签里时切换过去，否则在新标签里打开。 */
  z.object({
    type: z.literal('switchSession'),
    /** parentId / label：打开的是子代理的会话时，它的父会话（读取子代理的会话要用父会话地址）和任务描述（做标题）。 */
    payload: z.object({ sessionId: z.string().min(1), parentId: z.string().min(1).optional(), label: z.string().max(200).optional() }),
  }),
  z.object({ type: z.literal('activateTab'), payload: z.object({ key: z.string().min(1) }) }),
  /** 关闭标签只是不再显示，会话仍在 dsh 里，可以从会话列表重新打开。 */
  z.object({ type: z.literal('closeTab'), payload: z.object({ key: z.string().min(1) }) }),
  /** 拖动标签调整顺序：把 `key` 移到标签列表的 `toIndex` 位置（越界时夹到首尾）。 */
  z.object({ type: z.literal('moveTab'), payload: z.object({ key: z.string().min(1), toIndex: z.number().int().nonnegative() }) }),
  /** 右键批量关闭：`scope` 相对 `key`，others 为除它以外的标签，left/right 为左侧/右侧，all 为全部。 */
  z.object({
    type: z.literal('closeTabs'),
    payload: z.object({ key: z.string().min(1), scope: z.enum(['others', 'left', 'right', 'all']) }),
  }),
  /** 桌面端 2–4 分屏：声明当前可见的次级标签页集合，宿主据此同步推送 paneUpdate。 */
  z.object({
    type: z.literal('setSplitTabs'),
    payload: z.object({
      tabKeys: z.array(z.string().min(1).max(200)).max(4),
    }),
  }),
  /** 在分屏次级窗格内直接向目标标签对应的底层会话发消息（不打断主窗格）。 */
  z.object({
    type: z.literal('sendPaneMessage'),
    payload: z.object({
      tabKey: z.string().min(1).max(200),
      text: z.string().min(1).max(200_000),
    }),
  }),
  z.object({ type: z.literal('loadOlder'), payload: empty }),
  z.object({
    type: z.literal('selectModel'),
    payload: z.object({ provider: z.string().min(1), model: z.string().min(1), reasoningEffort: z.string().optional() }),
  }),
  z.object({ type: z.literal('retryPending'), payload: z.object({ requestId: z.string().min(1) }) }),
  z.object({ type: z.literal('discardPending'), payload: z.object({ requestId: z.string().min(1) }) }),
  z.object({
    type: z.literal('openExternal'),
    payload: z.object({
      url: z
        .string()
        .url()
        .max(4_096)
        .refine((u) => /^(?:https?:\/\/|mailto:)/iu.test(u)),
    }),
  }),
  /** 将文本写入 IDE 宿主系统剪贴板（VS Code `vscode.env.clipboard` / JetBrains `CopyPasteManager`）。 */
  z.object({ type: z.literal('copyToClipboard'), payload: z.object({ text: z.string().min(1).max(2_000_000) }) }),
  z.object({ type: z.literal('restartRuntime'), payload: empty }),
  z.object({ type: z.literal('showLogs'), payload: empty }),
  z.object({ type: z.literal('openWebUI'), payload: empty }),
  /** allowAlways：底层提供「始终允许」时才有（ACP 代理的 allow_always 选项）；backendId 可用于从总览跨底层回复。 */
  z.object({
    type: z.literal('respondApproval'),
    ...commandMeta,
    payload: z.object({
      id: z.string().min(1),
      decision: z.enum(['allow', 'allowAlways', 'reject']),
      backendId: z.string().min(1).max(100).optional(),
    }),
  }),
  z.object({
    type: z.literal('previewApproval'),
    payload: z.object({ id: z.string().min(1), backendId: z.string().min(1).max(100).optional() }),
  }),
  z.object({
    type: z.literal('answerQuestion'),
    ...commandMeta,
    payload: z.union([
      z.object({
        id: z.string().min(1),
        answers: z.array(z.object({ id: z.string(), selected: z.array(z.string()), custom: z.string().max(20_000).optional() })),
        backendId: z.string().min(1).max(100).optional(),
      }),
      z.object({ id: z.string().min(1), cancelled: z.literal(true), backendId: z.string().min(1).max(100).optional() }),
    ]),
  }),
  /** `token` 由 Webview 生成，Host 打开（或放弃）后用 `diffOpened` 回传，Webview 据此结束加载状态。 */
  z.object({ type: z.literal('openDiff'), payload: z.object({ ref: diffRefSchema, token: z.number().int().optional() }) }),
  z.object({ type: z.literal('openSettings'), payload: empty }),
  /** 在面板内读取并预览 Markdown 文件。 */
  z.object({ type: z.literal('previewMarkdown'), payload: z.object({ path: z.string().min(1).max(4_096) }) }),
  /** 在插件内置查看器中查看或轻编辑工作区文件（支持定位行号与 SVG 源码切换）。 */
  z.object({
    type: z.literal('previewFile'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      startLine: z.number().int().positive().max(1_000_000).optional(),
      asText: z.boolean().optional(),
    }),
  }),
  /** 输入框附件菜单：选择文件或文件夹加入上下文（`kind` 缺省按 `files` 处理）。 */
  z.object({ type: z.literal('pickFiles'), payload: z.object({ kind: filePickKindSchema.optional() }) }),
  z.object({
    type: z.literal('openFile'),
    payload: z.object({ path: z.string().min(1), startLine: z.number().int().positive().optional(), endLine: z.number().int().positive().optional() }),
  }),
  z.object({ type: z.literal('selectPermission'), payload: z.object({ preset: z.string().min(1), confirmed: z.boolean().optional() }) }),
  z.object({ type: z.literal('saveAll'), payload: empty }),
  /** 把最后一轮改过的文件恢复到本轮开始前（仅 dsh；对话不回退）。 */
  z.object({ type: z.literal('rollbackLastTurn'), payload: z.object({ confirmed: z.boolean().optional() }) }),
] as const;
