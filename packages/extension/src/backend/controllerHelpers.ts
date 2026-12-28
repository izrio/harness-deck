/**
 * 控制器公共辅助函数：
 * 抽取 7 个底层控制器（Acp / Claude / CodeBuddy / Codex / Pi / ZCode / dsh）之间
 * 完全一致的通用消息分发、Diff 打开与改动汇总、编辑器上下文、技能目录注入、会话记录与错误文案。
 */
import { isAbsolute, resolve } from 'node:path';
import type {
  ChangedFileView,
  CommandView,
  DiffRef,
  HostSnapshot,
  HostToWebview,
  InstalledSkillView,
  Item,
  PromptImage,
  SessionChangesView,
  SessionHeader,
  TabsState,
  WebviewToHost,
} from '@harness-deck/shared';
import { discoverWorkspaceSkillsForBackend, formatSkillsPromptCatalog } from '../extensions/skillService.ts';
import { t } from '../i18n.ts';
import { parseSlash, templatePrompt, type ContextAttachment, type TemplateName } from '../vm/context.ts';
import { proposedContent, reverseToolDiffs, type ToolDiff } from '../vm/diffs.ts';
import type { EditorContext } from '../vm/EditorContext.ts';
import { displayPath } from '../vm/paths.ts';
import { attachPickedPathsAsync } from '../vm/pickedFiles.ts';
import type { TabsModel } from '../vm/TabsModel.ts';
import type { Workbench } from '../vm/workbench.ts';
import type { ControllerHostOptions } from './types.ts';

/** 持久化在 workspaceState 里的轻量会话摘要（标题与更新时间）。 */
export interface StoredSessionRecord {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: number;
}

export interface FileDiffRecord extends ToolDiff {
  readonly path: string;
}

export interface SessionFileChangeRecord {
  readonly path: string;
  readonly diffs: readonly FileDiffRecord[];
  readonly calls: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly created?: boolean;
}

export interface DiffableProjection {
  diffsOf(callId: string): readonly FileDiffRecord[];
  fileChanges(): readonly SessionFileChangeRecord[];
}

export function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function resolveWorkspacePath(workspacePath: string, path: string): string {
  return isAbsolute(path) ? path : resolve(workspacePath, path);
}

export function postToast(post: (msg: HostToWebview) => void, level: 'info' | 'error', text: string): void {
  post({ type: 'toast', payload: { level, text } });
}

/**
 * 代理只给了替换的片段（如 Edit：old_string → new_string）时，用磁盘上的文件还原整个文件的修改前内容，
 * 这样 Diff 显示整个文件、右侧是真实文件。片段在文件里不是正好出现一次（之后又改过）时返回 undefined，只显示片段。
 */
export function wholeFileDiff(diff: ToolDiff, current: string | undefined): string | undefined {
  if (current === undefined || diff.oldText === null || current === diff.newText || !diff.newText) return undefined;
  const at = current.indexOf(diff.newText);
  if (at < 0 || current.indexOf(diff.newText, at + 1) >= 0) return undefined;
  return current.slice(0, at) + diff.oldText + current.slice(at + diff.newText.length);
}

/** 预览待审批工具对文件带来的改动。 */
export async function previewApprovalDiff(
  diff: FileDiffRecord,
  workspacePath: string,
  workbench: Workbench,
): Promise<void> {
  const path = resolveWorkspacePath(workspacePath, diff.path);
  const current = await workbench.readFile(path);
  const after =
    diff.oldText === null
      ? diff.newText
      : proposedContent('edit', { old_string: diff.oldText, new_string: diff.newText }, current);
  await workbench.openDiff({
    kind: 'contents',
    path,
    before: after !== undefined && current !== undefined ? current : diff.oldText ?? '',
    after: after ?? diff.newText,
    created: diff.oldText === null,
    scope: 'turn',
  });
}

/** 打开单个工具调用或整场会话累计的文件 Diff。 */
export async function openProjectionDiff(options: {
  readonly ref: DiffRef;
  readonly projection: DiffableProjection | undefined;
  readonly workspacePath: string;
  readonly workbench: Workbench;
  readonly toast: (level: 'info' | 'error', text: string) => void;
  readonly log?: (line: string) => void;
}): Promise<void> {
  const { ref, projection, workspacePath, workbench, toast, log } = options;
  const abs = (p: string) => resolveWorkspacePath(workspacePath, p);

  const openTool = async (callId: string): Promise<void> => {
    const diffs = projection?.diffsOf(callId) ?? [];
    const diff = diffs[0];
    if (!diff) {
      toast('info', t('diff.noRecord'));
      return;
    }
    const path = abs(diff.path);
    const current = await workbench.readFile(path);
    const created = diff.oldText === null;
    if (diffs.length > 1 && current !== undefined) {
      const samePathDiffs = diffs.filter((d) => abs(d.path) === path);
      const reversed = reverseToolDiffs(current, samePathDiffs);
      if (reversed !== undefined) {
        await workbench.openDiff({
          kind: 'contents',
          path,
          before: created ? '' : reversed,
          created,
          scope: 'turn',
        });
        return;
      }
    }
    const whole = wholeFileDiff(diff, current);
    await workbench.openDiff({
      kind: 'contents',
      path,
      before: whole ?? diff.oldText ?? '',
      ...(whole !== undefined || current === diff.newText ? {} : { after: diff.newText }),
      created,
      scope: 'turn',
    });
  };

  if (ref.kind === 'session') {
    const change = projection?.fileChanges().find((f) => abs(f.path) === ref.path);
    if (!change || change.diffs.length === 0) return workbench.openFile(ref.path);
    const current = await workbench.readFile(ref.path);
    const before = current === undefined ? undefined : reverseToolDiffs(current, change.diffs);
    if (before !== undefined) {
      await workbench.openDiff({
        kind: 'contents',
        path: ref.path,
        before: change.created ? '' : before,
        created: change.created ?? false,
        scope: 'session',
      });
      return;
    }
    log?.(`无法还原 ${ref.path} 在本会话修改前的内容，改为显示最后一次修改`);
    const last = change.calls.at(-1);
    if (last) return openTool(last);
    return workbench.openFile(ref.path);
  }

  if (ref.kind === 'tool' && projection) {
    return openTool(ref.callId);
  }
}

/** 汇总当前会话的改动文件与增删行数，供输入框上方改动栏展示。 */
export function buildSessionChanges(
  projection: Pick<DiffableProjection, 'fileChanges'> | undefined,
  workspacePath: string,
): SessionChangesView | undefined {
  const files = projection?.fileChanges() ?? [];
  if (files.length === 0) return undefined;
  const views: ChangedFileView[] = files.map((f) => {
    const path = resolveWorkspacePath(workspacePath, f.path);
    return {
      path: displayPath(path, workspacePath),
      ref: { kind: 'session', path },
      additions: f.additions,
      deletions: f.deletions,
      ...(f.created ? { created: true } : {}),
    };
  });
  return {
    files: views,
    additions: files.reduce((n, f) => n + f.additions, 0),
    deletions: files.reduce((n, f) => n + f.deletions, 0),
  };
}

/** 构建多标签视图状态（运行中与待确认状态标记）。 */
export function buildTabsState(options: {
  readonly tabs: TabsModel;
  readonly current: SessionHeader;
  readonly waitingSessions: ReadonlySet<string>;
  readonly titleOf: (sessionId: string) => string;
  readonly isRunning: (sessionId: string) => boolean;
}): TabsState {
  const { tabs, current, waitingSessions, titleOf, isRunning } = options;
  const flag = (sid: string | undefined) => (sid && waitingSessions.has(sid) ? { needsAttention: true } : {});
  const items = tabs.view(
    { title: current.title, running: current.running, ...flag(tabs.current?.sessionId) },
    (sid) => ({ title: titleOf(sid), running: isRunning(sid), ...flag(sid) }),
    t('session.new'),
  );
  return { items, active: tabs.activeTabKey };
}

/** 右键菜单「添加到对话」：固定当前编辑器/选区并聚焦输入框。 */
export function pinActiveEditorAttachment(
  editorContext: EditorContext,
  post: (msg: HostToWebview) => void,
  scheduleRender: () => void,
): void {
  if (!editorContext.pinActive()) {
    postToast(post, 'info', t('context.none'));
    return;
  }
  scheduleRender();
  post({ type: 'focusComposer', payload: {} });
}

/** 右键菜单「解释 / 修复 / 写测试」：附带当前选区/文件立即发送。 */
export async function askAboutActiveSelection(
  template: TemplateName,
  editorContext: EditorContext,
  post: (msg: HostToWebview) => void,
  send: (
    text: string,
    opts: { readonly includeActive: boolean; readonly extra: readonly ContextAttachment[]; readonly diagnostics: boolean },
  ) => Promise<unknown>,
): Promise<void> {
  const attachment = editorContext.active();
  if (!attachment) {
    postToast(post, 'info', t('context.none'));
    return;
  }
  await send(templatePrompt(template, ''), {
    includeActive: false,
    extra: [attachment],
    diagnostics: template === 'fix',
  });
}

/** 扫描当前工作区（及可选用户目录）为指定底层提供的本地 Agent Skills。 */
export async function discoverWorkspaceSkillCommands(
  cwd: string,
  backendId: string,
  options?: { readonly includeUserHome?: boolean; readonly homeDir?: string; readonly backendName?: string },
): Promise<CommandView[]> {
  const discovered = await discoverWorkspaceSkillsForBackend(cwd, backendId, options).catch(() => []);
  return discovered.map((s) => ({
    name: s.name,
    description: s.description,
    source: 'skill' as const,
  }));
}

/**
 * 按会话首次注入技能目录 XML，并将未与底层内置斜杠命令冲突的 `/skill` 展开为明确的技能读取指令。
 */
export function enrichPromptWithSkillCatalog(options: {
  readonly sessionId: string;
  readonly text: string;
  readonly skills: readonly InstalledSkillView[];
  readonly injectedSessions: Set<string>;
  readonly knownCommandNames?: ReadonlySet<string>;
  readonly expandSlashSkill?: boolean;
}): string {
  const { sessionId, text, skills, injectedSessions, knownCommandNames, expandSlashSkill = true } = options;
  if (skills.length === 0) return text;
  let body = text;
  if (expandSlashSkill) {
    const slash = parseSlash(text);
    if (slash && !knownCommandNames?.has(slash.name)) {
      const matched = skills.find((s) => s.name === slash.name || s.id === slash.name);
      if (matched) {
        const taskPart = slash.args.trim() ? `\n\nTask: ${slash.args.trim()}` : '';
        body = `Use the Agent Skill "${matched.name}" by reading its instructions at "${matched.skillMdPath}".${taskPart}`;
      }
    }
  }
  if (!injectedSessions.has(sessionId)) {
    injectedSessions.add(sessionId);
    const catalog = formatSkillsPromptCatalog(skills);
    if (catalog) return `${catalog}\n\n${body}`;
  }
  return body;
}

/** 记录或更新会话标题与活跃时间（自动裁剪标题长度并保留最近 200 条）。 */
export function rememberStoredSession<T extends StoredSessionRecord>(
  stored: readonly T[],
  sessionId: string,
  title: string,
  maxTitle: number,
  force = false,
): StoredSessionRecord[] {
  const existing = stored.find((s) => s.id === sessionId);
  if (existing && !force && existing.title) {
    return stored.map((s) => (s.id === sessionId ? { ...s, updatedAt: Date.now() } : s));
  }
  const clean = title.replace(/\s+/gu, ' ').trim().slice(0, maxTitle);
  return [{ id: sessionId, title: clean, updatedAt: Date.now() }, ...stored.filter((s) => s.id !== sessionId)];
}

/** 识别鉴权类错误并在存在 `signInHint` 时追加登录指引。 */
export function describeAuthOrError(error: unknown, signInHint: string | undefined, pattern: RegExp): string {
  const msg = formatErrorMessage(error);
  if (pattern.test(msg)) {
    return signInHint ? `${msg}（${signInHint}）` : msg;
  }
  return msg;
}

/** 从时间线项中逆序提取最近一条非空助手正文。 */
export function findLatestAssistantMarkdown(items: readonly Item[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.kind === 'assistant' && item.markdown.trim()) return item.markdown.trim();
  }
  return undefined;
}

/** 轮询等待异步资源就绪（例如连接或 spawner），超时返回当前值。 */
export async function waitUntil<T>(
  getter: () => T | undefined,
  timeoutMs: number,
  intervalMs = 60,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = getter();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return getter();
}

export interface CommonMessageHandlerContext {
  readonly options: ControllerHostOptions;
  readonly workbench: Workbench;
  readonly editorContext: EditorContext;
  readonly tabs: TabsModel;
  readonly workspacePath: () => string;
  readonly snapshot: () => HostSnapshot;
  readonly send: (
    text: string,
    opts: { readonly includeActive: boolean; readonly images?: readonly PromptImage[] },
  ) => Promise<boolean>;
  readonly queueAction: (action: Extract<WebviewToHost, { type: 'queueAction' }>['payload']) => Promise<void> | void;
  readonly renameSession: (title?: string) => Promise<void>;
  /** 原生上下文压缩（可选，未提供时提示当前底层不支持）。 */
  readonly compactSession?: (instructions?: string) => Promise<void>;
  readonly configureApiKey: () => Promise<void>;
  readonly interrupt: (sessionId?: string) => Promise<void> | void;
  readonly restartRuntime: () => void;
  readonly openDiff: (ref: DiffRef) => Promise<void>;
  readonly appearanceChanged: () => void;
  readonly preferencesChanged: () => void;
  readonly scheduleRender: () => void;
  readonly toast: (level: 'info' | 'error', text: string) => void;
  /** 可选覆盖：例如 dsh 的文件搜索走 dsh 远端列表而非仅工作区扫描。 */
  readonly searchFiles?: (requestId: number, query: string) => Promise<void>;
  /** 可选覆盖：例如 dsh 切换会话时需记录子代理父子映射。 */
  readonly switchSession?: (payload: Extract<WebviewToHost, { type: 'switchSession' }>['payload']) => void;
  /** 可选覆盖：例如 dsh 打开 Diff 时需防并发重入。 */
  readonly openDiffRequest?: (payload: Extract<WebviewToHost, { type: 'openDiff' }>['payload']) => Promise<void>;
}

/**
 * 同步分发所有底层控制器共用的 WebviewToHost 消息分支。
 * 命中共用分支时立即同步启动处理并返回 `Promise<void>`；未命中时同步返回 `undefined`，
 * 避免在各控制器 `handle()` 中引入额外微任务延迟导致乐观状态更新延后。
 */
export function tryHandleCommonWebviewMessage(
  message: WebviewToHost,
  ctx: CommonMessageHandlerContext,
): Promise<void> | undefined {
  switch (message.type) {
    case 'ready':
      ctx.options.post({ type: 'snapshot', payload: ctx.snapshot() });
      return Promise.resolve();
    case 'sendMessage':
      return (async () => {
        const accepted = await ctx.send(message.payload.text, {
          includeActive: message.payload.includeActive ?? true,
          images: message.payload.images ?? [],
        });
        if (!accepted) ctx.options.post({ type: 'restoreDraft', payload: { text: message.payload.text } });
      })();
    case 'searchFiles':
      return (async () => {
        if (ctx.searchFiles) {
          await ctx.searchFiles(message.payload.requestId, message.payload.query);
          return;
        }
        let items: { path: string; kind: 'file' | 'directory' }[] = [];
        try {
          items = await ctx.workbench.findFiles(message.payload.query);
        } catch (error) {
          ctx.options.log(`文件搜索失败：${formatErrorMessage(error)}`);
        }
        ctx.options.post({
          type: 'fileCandidates',
          payload: { requestId: message.payload.requestId, items: items.slice(0, 50) },
        });
      })();
    case 'removeAttachment':
      ctx.editorContext.unpin(message.payload.id);
      ctx.scheduleRender();
      return Promise.resolve();
    case 'queueAction':
      return Promise.resolve(ctx.queueAction(message.payload));
    case 'renameSession':
      return ctx.renameSession(message.payload.title);
    case 'compactSession':
      if (!ctx.compactSession) {
        ctx.toast('info', t('compact.unsupported'));
        return Promise.resolve();
      }
      return ctx.compactSession(message.payload.instructions);
    case 'configureApiKey':
      return ctx.configureApiKey();
    case 'selectFolder':
      ctx.options.selectFolder?.();
      return Promise.resolve();
    case 'interrupt':
      return Promise.resolve(ctx.interrupt(message.payload.sessionId));
    case 'newSession':
      ctx.tabs.openNew();
      return Promise.resolve();
    case 'switchSession':
      if (ctx.switchSession) {
        ctx.switchSession(message.payload);
      } else {
        ctx.tabs.open(message.payload.sessionId);
      }
      return Promise.resolve();
    case 'activateTab':
      ctx.tabs.activate(message.payload.key);
      return Promise.resolve();
    case 'closeTab':
      ctx.tabs.close(message.payload.key);
      return Promise.resolve();
    case 'openExternal':
      ctx.options.openExternal(message.payload.url);
      return Promise.resolve();
    case 'restartRuntime':
      ctx.restartRuntime();
      return Promise.resolve();
    case 'showLogs':
      ctx.options.showLogs();
      return Promise.resolve();
    case 'openDiff':
      if (ctx.openDiffRequest) {
        return ctx.openDiffRequest(message.payload);
      }
      return (async () => {
        try {
          await ctx.openDiff(message.payload.ref);
        } finally {
          if (message.payload.token !== undefined) {
            ctx.options.post({ type: 'diffOpened', payload: { token: message.payload.token } });
          }
        }
      })();
    case 'openFile': {
      const { path, startLine, endLine } = message.payload;
      return Promise.resolve(
        ctx.workbench.openFile(
          resolveWorkspacePath(ctx.workspacePath(), path),
          startLine ? { startLine, ...(endLine ? { endLine } : {}) } : undefined,
        ),
      );
    }
    case 'saveAll':
      return Promise.resolve(ctx.workbench.saveAll());
    case 'openSettings':
      ctx.options.openSettings?.();
      return Promise.resolve();
    case 'setAppearance':
      return (async () => {
        try {
          await ctx.options.setAppearance?.(message.payload);
        } catch (error) {
          ctx.toast('error', t('appearance.failed', formatErrorMessage(error)));
          ctx.appearanceChanged();
        }
      })();
    case 'setPreferences':
      return (async () => {
        try {
          await ctx.options.setPreferences?.(message.payload);
        } catch (error) {
          ctx.toast('error', t('preferences.failed', formatErrorMessage(error)));
          ctx.preferencesChanged();
        }
      })();
    case 'pickFiles':
      return (async () => {
        const picked = await ctx.options.pickFiles?.(message.payload.kind);
        await attachPickedPathsAsync(picked, ctx.editorContext, {
          post: (msg) => ctx.options.post(msg),
          toast: (level, text) => ctx.toast(level, text),
          scheduleRender: () => ctx.scheduleRender(),
        });
      })();
    default:
      return undefined;
  }
}

/**
 * 处理所有底层控制器共用的 WebviewToHost 消息分支。
 * 返回 `true` 表示消息已完整处理，返回 `false` 交由各控制器处理自身特有消息。
 */
export async function handleCommonWebviewMessage(
  message: WebviewToHost,
  ctx: CommonMessageHandlerContext,
): Promise<boolean> {
  const handled = tryHandleCommonWebviewMessage(message, ctx);
  if (!handled) return false;
  await handled;
  return true;
}
