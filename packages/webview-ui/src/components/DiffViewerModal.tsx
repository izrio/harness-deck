/**
 * 插件内置代码编辑与 Diff 审阅查看器（HD-25 / P0-1）：
 * - 文件视图：懒加载 CodeMirror 6 编辑器（支持搜索 Ctrl/Cmd+F、折叠、主题同步与 Ctrl/Cmd+S 保存，降级回退 Shiki `CodeBlock`）；
 * - Diff 视图：支持 Unified / Split 并排对比切换、Shiki 语法高亮、词级差异高亮、按 Hunk 暂存/撤销，
 *   以及点击任意 Diff 行直接写批注并回填到对话输入框让智能体修复。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SplitSlotDescriptor } from '@harness-deck/shared';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../i18n.ts';
import {
  buildSplitDiffRows,
  buildUnifiedDiffLines,
  computeWordDiffSegments,
  extractHunkPatch,
  parseUnifiedPatchLines,
  type DiffDisplayLine,
} from '../lib/lineDiff.ts';
import { computeMarkdownFence } from '../lib/terminalSearch.ts';
import { cn } from '../lib/utils.ts';
import {
  addFileReviewNote,
  clearFileReviewNotes,
  closeDiffContent,
  closeFileTab,
  closeOtherFileTabs,
  pinFileTab,
  removeFileReviewNote,
  requestPrefill,
  selectFileTab,
  setActiveModule,
  updateFileTabDraft,
  useView,
  type FileReviewNote,
} from '../store.ts';
import * as chatActions from '../store/actions/chat.ts';
import { postToHost } from '../vscode.ts';
import { ValuePill } from './beautifului/index.ts';
import { CodeBlock } from './CodeBlock.tsx';
import type { CodeMirrorSelection } from './CodeMirrorEditor.tsx';
import { highlight, type Token } from './highlighter.ts';
import { ImageDiffViewer } from './ImageDiffViewer.tsx';
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  CodeIcon,
  ColumnsIcon,
  CopyIcon,
  DiffIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitCompareIcon,
  InfoIcon,
  MessageSquarePlusIcon,
  PlusIcon,
  QuoteIcon,
  RefreshIcon,
  SaveIcon,
  SearchIcon,
  SendIcon,
  SplitHorizontalIcon,
  TrashIcon,
  UndoIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons.tsx';
import { Markdown } from './Markdown.tsx';
import { isMarkdownPath } from '../lib/markdownLinks.ts';
import { FileTypeIcon } from './materialFileIcons.tsx';

const LazyCodeMirrorEditor = lazy(() => import('./CodeMirrorEditor.tsx'));

/** 异步提取每行代码的 Shiki 词法着色 token（零 innerHTML，100% 适配严格 Webview CSP）。 */
function useShikiLineTokens(
  lines: readonly DiffDisplayLine[],
  lang: string | undefined,
): ReadonlyMap<number, readonly Token[]> {
  const [map, setMap] = useState<ReadonlyMap<number, readonly Token[]>>(() => new Map());

  useEffect(() => {
    if (!lang || lines.length === 0 || lines.length > 1_200) {
      setMap(new Map());
      return;
    }
    let cancelled = false;
    const indices: number[] = [];
    const codeLines: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.kind !== 'hunk') {
        indices.push(i);
        codeLines.push(lines[i]!.text);
      }
    }
    if (codeLines.length === 0) return;
    void highlight(codeLines.join('\n'), lang).then((tokenLines) => {
      if (cancelled || !tokenLines) return;
      const next = new Map<number, readonly Token[]>();
      for (let i = 0; i < Math.min(tokenLines.length, indices.length); i += 1) {
        next.set(indices[i]!, tokenLines[i]!);
      }
      setMap(next);
    });
    return () => {
      cancelled = true;
    };
  }, [lines, lang]);

  return map;
}

function renderWordSegments(segments: readonly { readonly text: string; readonly changed: boolean }[], kind: 'add' | 'del') {
  return segments.map((seg, i) =>
    seg.changed ? (
      <mark
        key={i}
        className={cn(
          'rounded-xs px-0.5 text-inherit',
          kind === 'add' ? 'bg-green/25' : 'bg-red/25',
        )}
      >
        {seg.text}
      </mark>
    ) : (
      <span key={i}>{seg.text}</span>
    ),
  );
}

interface DiffLinesViewProps {
  readonly lines: readonly DiffDisplayLine[];
  readonly filePath: string;
  readonly language?: string;
  readonly mode: 'unified' | 'split';
  readonly canHunkAction: boolean;
  readonly staged?: boolean;
  readonly onCommentSubmit: (lineNumber: number, lineText: string, comment: string) => void;
  readonly onStageHunk?: (patch: string) => void;
  readonly onDiscardHunk?: (patch: string) => void;
}

function DiffLinesView({
  lines,
  filePath,
  language,
  mode,
  canHunkAction,
  staged,
  onCommentSubmit,
  onStageHunk,
  onDiscardHunk,
}: DiffLinesViewProps) {
  const t = useT();
  const shikiLines = useShikiLineTokens(lines, language);
  const [commentTarget, setCommentTarget] = useState<{ readonly key: string; readonly lineNum: number; readonly text: string } | null>(null);
  const [commentText, setCommentText] = useState('');

  const hunkStartByOrdinal = useMemo(() => {
    const out: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.kind === 'hunk') out.push(i);
    }
    return out;
  }, [lines]);

  // 为紧邻的 del/add 对计算词级高亮
  const wordDiffByIndex = useMemo(() => {
    const map = new Map<number, readonly { readonly text: string; readonly changed: boolean }[]>();
    for (let i = 0; i < lines.length - 1; i += 1) {
      const a = lines[i]!;
      const b = lines[i + 1]!;
      if (a.kind === 'del' && b.kind === 'add') {
        const seg = computeWordDiffSegments(a.text, b.text);
        map.set(i, seg.left);
        map.set(i + 1, seg.right);
      }
    }
    return map;
  }, [lines]);

  const splitRows = useMemo(() => (mode === 'split' ? buildSplitDiffRows(lines) : []), [lines, mode]);

  const wordDiffBySplitRowIndex = useMemo(() => {
    if (mode !== 'split') return new Map<number, ReturnType<typeof computeWordDiffSegments>>();
    const map = new Map<number, ReturnType<typeof computeWordDiffSegments>>();
    for (let i = 0; i < splitRows.length; i += 1) {
      const row = splitRows[i]!;
      if (row.left?.kind === 'del' && row.right?.kind === 'add') {
        map.set(i, computeWordDiffSegments(row.left.text, row.right.text));
      }
    }
    return map;
  }, [splitRows, mode]);

  const shikiByLineObj = useMemo(() => {
    const map = new Map<DiffDisplayLine, readonly Token[]>();
    for (const [idx, tokens] of shikiLines) {
      const line = lines[idx];
      if (line) map.set(line, tokens);
    }
    return map;
  }, [lines, shikiLines]);

  const renderTokensOrText = (line: DiffDisplayLine | undefined) => {
    if (!line) return ' ';
    const tokens = shikiByLineObj.get(line);
    if (tokens && tokens.length > 0) {
      return (
        <span className="shiki">
          {tokens.map((tok, ti) => (
            <span key={ti} style={tok.style}>
              {tok.content}
            </span>
          ))}
        </span>
      );
    }
    return line.text || ' ';
  };

  if (lines.length === 0) {
    return <div className="p-4 text-center text-body-sm text-ink-3">{t('diff.modal.empty')}</div>;
  }

  const submitComment = () => {
    if (!commentTarget || !commentText.trim()) return;
    onCommentSubmit(commentTarget.lineNum, commentTarget.text, commentText.trim());
    setCommentTarget(null);
    setCommentText('');
  };

  const renderHunkBar = (text: string, hunkLineIndex: number, key: string | number) => {
    const patch = canHunkAction ? extractHunkPatch(filePath, lines, hunkLineIndex) : undefined;
    return (
      <div
        key={key}
        className="flex items-center justify-between gap-2 bg-field px-3 py-1 text-caption text-accent-ink select-none"
      >
        <span className="truncate">{text}</span>
        {patch && !staged ? (
          <div className="flex shrink-0 items-center gap-1">
            {onStageHunk ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="diff-stage-hunk"
                className="px-1.5 text-caption text-green hover:text-green"
                onClick={() => onStageHunk(patch)}
              >
                <PlusIcon className="size-3" />
                <span>{t('diff.modal.stageHunk')}</span>
              </Button>
            ) : null}
            {onDiscardHunk ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="diff-discard-hunk"
                className="px-1.5 text-caption text-red hover:text-red"
                onClick={() => onDiscardHunk(patch)}
              >
                <UndoIcon className="size-3" />
                <span>{t('diff.modal.discardHunk')}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const renderCommentBox = () =>
    commentTarget ? (
      <div
        className="flex flex-wrap items-center gap-1.5 border-y border-line bg-surface px-3 py-2"
        data-testid="diff-line-comment-box"
      >
        <span className="font-mono text-caption text-accent-ink">
          L{commentTarget.lineNum}
        </span>
        <Input
          size="xs"
          autoFocus
          className="min-w-44 flex-1"
          placeholder={t('diff.modal.commentPlaceholder')}
          value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submitComment();
            } else if (e.key === 'Escape') {
              setCommentTarget(null);
            }
          }}
        />
        <Button type="button" size="xs" disabled={!commentText.trim()} onClick={submitComment}>
          {t('diff.modal.commentSend')}
        </Button>
        <Button type="button" variant="ghost" size="xs" onClick={() => setCommentTarget(null)}>
          {t('common.cancel')}
        </Button>
      </div>
    ) : null;

  if (mode === 'split') {
    return (
      <div className="overflow-x-auto font-mono text-body-sm leading-[1.55]" data-testid="diff-split-view">
        <div className="min-w-[680px]">
          {splitRows.map((row, idx) => {
            if (row.kind === 'hunk') {
              const startIndex = hunkStartByOrdinal[row.hunkIndex ?? 0] ?? 0;
              return renderHunkBar(row.hunkText ?? '', startIndex, `sh-${idx}`);
            }
            const left = row.left;
            const right = row.right;
            const wordPair = wordDiffBySplitRowIndex.get(idx);
            const targetKey = `split-${idx}`;
            const lineNum = right?.newLine ?? left?.oldLine ?? 1;
            const targetText = right?.text ?? left?.text ?? '';
            return (
              <div key={idx}>
                <div className="group/row grid grid-cols-2 border-b border-line-soft/40">
                  <div
                    className={cn(
                      'flex min-w-0 items-stretch border-r border-line px-2 whitespace-pre',
                      left?.kind === 'del' && 'bg-red-tint text-ink',
                      left?.kind === 'context' && 'text-ink-2',
                      !left && 'bg-inset/40',
                    )}
                  >
                    <span className="inline-block w-9 shrink-0 pr-2 text-right text-caption text-ink-4 select-none tabular-nums">
                      {left?.oldLine ?? ''}
                    </span>
                    <span className="min-w-0 flex-1 overflow-x-hidden pr-2">
                      {wordPair
                        ? renderWordSegments(wordPair.left, 'del')
                        : renderTokensOrText(left)}
                    </span>
                  </div>
                  <div
                    className={cn(
                      'relative flex min-w-0 items-stretch px-2 whitespace-pre',
                      right?.kind === 'add' && 'bg-green-tint text-ink',
                      right?.kind === 'context' && 'text-ink-2',
                      !right && 'bg-inset/40',
                    )}
                  >
                    <span className="inline-block w-9 shrink-0 pr-2 text-right text-caption text-ink-4 select-none tabular-nums">
                      {right?.newLine ?? ''}
                    </span>
                    <span className="min-w-0 flex-1 overflow-x-hidden pr-7">
                      {wordPair
                        ? renderWordSegments(wordPair.right, 'add')
                        : renderTokensOrText(right)}
                    </span>
                    <button
                      type="button"
                      title={t('diff.modal.commentLine')}
                      aria-label={t('diff.modal.commentLine')}
                      className="absolute top-0.5 right-1 inline-flex size-5 items-center justify-center rounded bg-surface/90 text-ink-3 opacity-0 shadow-hairline transition-opacity group-hover/row:opacity-100 hover:text-accent-ink"
                      onClick={() => {
                        setCommentTarget({ key: targetKey, lineNum, text: targetText });
                        setCommentText('');
                      }}
                    >
                      <MessageSquarePlusIcon className="size-3" />
                    </button>
                  </div>
                </div>
                {commentTarget?.key === targetKey ? renderCommentBox() : null}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto font-mono text-body-sm leading-[1.55]" data-testid="diff-lines-view">
      <div className="min-w-max">
        {lines.map((line, index) => {
          if (line.kind === 'hunk') {
            return renderHunkBar(line.text, index, index);
          }
          const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
          const wordSegs = wordDiffByIndex.get(index);
          const shikiTokens = shikiLines.get(index);
          const rowKey = `u-${index}`;
          const lineNum = line.newLine ?? line.oldLine ?? 1;
          return (
            <div key={index}>
              <div
                className={cn(
                  'group/row flex items-stretch px-2 whitespace-pre',
                  line.kind === 'add' && 'bg-green-tint text-ink',
                  line.kind === 'del' && 'bg-red-tint text-ink',
                  line.kind === 'context' && 'text-ink-2',
                )}
              >
                <button
                  type="button"
                  title={t('diff.modal.commentLine')}
                  aria-label={t('diff.modal.commentLine')}
                  data-testid="diff-line-comment-btn"
                  className="mr-1 inline-flex size-4 shrink-0 self-center items-center justify-center rounded text-ink-3 opacity-0 transition-opacity group-hover/row:opacity-100 hover:bg-hover-2 hover:text-accent-ink focus-visible:opacity-100"
                  onClick={() => {
                    setCommentTarget({ key: rowKey, lineNum, text: line.text });
                    setCommentText('');
                  }}
                >
                  <MessageSquarePlusIcon className="size-3" />
                </button>
                <span className="inline-block w-9 shrink-0 pr-2 text-right text-caption text-ink-4 select-none tabular-nums">
                  {line.oldLine ?? ''}
                </span>
                <span className="inline-block w-9 shrink-0 pr-2 text-right text-caption text-ink-4 select-none tabular-nums">
                  {line.newLine ?? ''}
                </span>
                <span
                  className={cn(
                    'inline-block w-4 shrink-0 text-center select-none',
                    line.kind === 'add' && 'text-green',
                    line.kind === 'del' && 'text-red',
                  )}
                >
                  {prefix}
                </span>
                {wordSegs && (line.kind === 'add' || line.kind === 'del') ? (
                  <span className="pr-3">{renderWordSegments(wordSegs, line.kind)}</span>
                ) : shikiTokens !== undefined ? (
                  <span className="shiki pr-3">
                    {shikiTokens.length > 0
                      ? shikiTokens.map((tok, ti) => (
                          <span key={ti} style={tok.style}>
                            {tok.content}
                          </span>
                        ))
                      : ' '}
                  </span>
                ) : (
                  <span className="pr-3">{line.text || ' '}</span>
                )}
              </div>
              {commentTarget?.key === rowKey ? renderCommentBox() : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function formatFileReviewBatch(notes: readonly FileReviewNote[]): string {
  const sections: string[] = [];
  for (const note of notes) {
    const loc = note.startLine === note.endLine ? `L${note.startLine}` : `L${note.startLine}-L${note.endLine}`;
    const snippet = note.snippet.trim().slice(0, 600);
    if (snippet) {
      const fence = computeMarkdownFence(snippet);
      sections.push(`[Review ${note.path}:${loc}]\n${fence}\n${snippet}\n${fence}\n${note.comment}`);
    } else {
      sections.push(`[Review ${note.path}:${loc}]\n${note.comment}`);
    }
  }
  return sections.join('\n\n');
}

function isSvgPath(path: string): boolean {
  return /\.svg$/iu.test(path);
}

type DockToSplitPaneFn = (slot: SplitSlotDescriptor) => void;

export interface DiffViewerModalProps {
  readonly embedded?: boolean;
}

export function DiffViewerModal({ embedded = false }: DiffViewerModalProps = {}) {
  const diff = useView((s) => s.diffContent);
  const openFileTabs = useView((s) => s.openFileTabs);
  const activeFileTabKey = useView((s) => s.activeFileTabKey);
  const fileReviews = useView((s) => s.fileReviews);
  const fileSavedResult = useView((s) => s.fileSavedResult);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const t = useT();
  const [markdownMode, setMarkdownMode] = useState<'preview' | 'source'>('preview');
  const [diffMode, setDiffMode] = useState<'unified' | 'split'>('unified');
  const [draftContent, setDraftContent] = useState<string>('');
  const [savedContent, setSavedContent] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [searchSignal, setSearchSignal] = useState(0);
  const [copied, setCopied] = useState(false);
  const [editorSelection, setEditorSelection] = useState<CodeMirrorSelection | null>(null);
  const [addingNote, setAddingNote] = useState<{ readonly startLine: number; readonly endLine: number; readonly snippet: string } | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [reviewDockExpanded, setReviewDockExpanded] = useState(false);
  const [imageZoom, setImageZoom] = useState(100);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSaveContentRef = useRef<string | undefined>(undefined);
  const pendingHunkRefreshRef = useRef(false);
  const sourceControlUpdatedAt = sourceControl?.updatedAt;

  const activeTab = useMemo(
    () => openFileTabs.find((tab) => tab.key === activeFileTabKey),
    [openFileTabs, activeFileTabKey],
  );

  // 同名多标签时附带父目录名以便区分（参考 Kettu FileTabBar）
  const duplicateTitles = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of openFileTabs) {
      counts.set(tab.data.title, (counts.get(tab.data.title) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [title, count] of counts) {
      if (count > 1) dups.add(title);
    }
    return dups;
  }, [openFileTabs]);

  const reviewCountByPath = useMemo(() => {
    const map = new Map<string, number>();
    for (const note of fileReviews) {
      const norm = note.path.replace(/\\/gu, '/');
      map.set(norm, (map.get(norm) ?? 0) + 1);
    }
    return map;
  }, [fileReviews]);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    setMarkdownMode(diff?.startLine ? 'source' : 'preview');
    setCopied(false);
    setSaving(false);
    setSaveConflict(false);
    setEditorSelection(null);
    setAddingNote(null);
    setImageZoom(100);
    pendingSaveContentRef.current = undefined;
    pendingHunkRefreshRef.current = false;
    const saved = activeTab?.saved ?? diff?.after ?? '';
    const draft = activeTab?.draft ?? saved;
    setSavedContent(saved);
    setDraftContent(draft);
  }, [activeFileTabKey, diff?.path, diff?.kind, diff?.after, diff?.startLine]);

  useEffect(() => {
    if (!fileSavedResult || !diff || fileSavedResult.path !== diff.path) return;
    setSaving(false);
    if (fileSavedResult.ok && pendingSaveContentRef.current !== undefined) {
      setSavedContent(pendingSaveContentRef.current);
      setSaveConflict(false);
    } else if (fileSavedResult.conflict) {
      setSaveConflict(true);
    }
    pendingSaveContentRef.current = undefined;
  }, [fileSavedResult, diff]);

  // 按 Hunk 暂存/撤销后，待源码控制状态刷新完毕自动重新拉取当前文件 Diff，避免视图停留在旧内容
  useEffect(() => {
    if (!pendingHunkRefreshRef.current || !diff?.sourceControlPath) return;
    pendingHunkRefreshRef.current = false;
    postToHost({
      type: 'openSourceControlDiff',
      payload: { path: diff.sourceControlPath, ...(diff.staged !== undefined ? { staged: diff.staged } : {}) },
    });
  }, [sourceControlUpdatedAt, diff?.sourceControlPath, diff?.staged]);

  useEffect(() => {
    if (!diff || embedded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        const target = event.target as HTMLElement | null;
        if (target?.closest('.cm-search, [data-testid="diff-line-comment-box"], [data-testid="file-review-note-box"]')) return;
        closeDiffContent();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [diff, embedded]);

  const diffLines = useMemo<readonly DiffDisplayLine[]>(() => {
    if (!diff) return [];
    if (diff.kind === 'pair') {
      return buildUnifiedDiffLines(diff.before ?? '', diff.after ?? '');
    }
    if (diff.kind === 'unified') {
      return parseUnifiedPatchLines(diff.patchText ?? '');
    }
    return [];
  }, [diff]);

  const normalizedDiffPath = diff?.path.replace(/\\/gu, '/') ?? '';
  const hasGitChange = useMemo(() => {
    if (!diff || diff.kind !== 'file') return false;
    return Boolean(sourceControl?.files.some((f) => f.path.replace(/\\/gu, '/') === normalizedDiffPath));
  }, [diff, sourceControl?.files, normalizedDiffPath]);

  const quoteToChat = useCallback(() => {
    if (!diff) return;
    const sel = editorSelection;
    let formatted: string;
    if (sel && sel.text.trim()) {
      const loc = sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}-L${sel.endLine}`;
      const raw = sel.text.trim();
      const clipped = raw.length > 6_000 ? `${raw.slice(0, 6_000)}\n... (truncated ${raw.length - 6_000} chars)` : raw;
      const fence = computeMarkdownFence(clipped);
      formatted = `[${diff.path}:${loc}]\n${fence}${diff.language ?? ''}\n${clipped}\n${fence}\n`;
    } else {
      formatted = `@${diff.path} `;
    }
    closeDiffContent();
    setActiveModule('sessions');
    requestPrefill(formatted, 'append');
  }, [diff, editorSelection]);

  const uniqueReviewFilesCount = useMemo(
    () => new Set(fileReviews.map((n) => n.path)).size,
    [fileReviews],
  );

  if (!diff) return null;

  const isFile = diff.kind === 'file';
  const isMediaPreview = Boolean(diff.mediaDataUrl || diff.beforeMediaDataUrl);
  const isSvgFile = isFile && isSvgPath(diff.path);
  const isDiff = (diff.kind === 'pair' || diff.kind === 'unified') && !isMediaPreview;
  const isMarkdownFile = isFile && !isMediaPreview && isMarkdownPath(diff.path);
  const showMarkdownPreview = isMarkdownFile && markdownMode === 'preview';
  const canEdit = isFile && !isMediaPreview && Boolean(diff.editable) && !remoteReadOnly && !diff.truncated;
  const dirty = canEdit && draftContent !== savedContent;
  const canHunkAction = Boolean(isDiff && diff.sourceControlPath && !remoteReadOnly && diff.diffMode !== 'branch');

  const dockToSplit = () => {
    const dockFn = (chatActions as { readonly dockToSplitPane?: DockToSplitPaneFn }).dockToSplitPane;
    dockFn?.({ kind: 'diff', path: diff.path });
  };

  const handleDraftChange = (next: string) => {
    setDraftContent(next);
    if (activeFileTabKey) {
      updateFileTabDraft(activeFileTabKey, next);
    }
  };

  const saveFile = (contentToSave = draftContent, force = false) => {
    if (!canEdit || saving) return;
    pendingSaveContentRef.current = contentToSave;
    setSaving(true);
    postToHost({
      type: 'saveWorkspaceFile',
      payload: {
        path: diff.path,
        content: contentToSave,
        ...(diff.version && !force ? { expectedVersion: diff.version } : {}),
        ...(force ? { force: true } : {}),
      },
    });
  };

  const reloadCurrentFile = () => {
    setSaveConflict(false);
    if (activeFileTabKey) {
      updateFileTabDraft(activeFileTabKey, savedContent);
    }
    postToHost({ type: 'previewFile', payload: { path: diff.path, ...(isSvgFile && !isMediaPreview ? { asText: true } : {}) } });
  };

  const copyFileContent = () => {
    const text = isFile ? draftContent : diff.after ?? '';
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1_200);
    });
  };

  const sendLineComment = (lineNumber: number, lineText: string, comment: string) => {
    const snippet = lineText.trim().slice(0, 160);
    const formatted = `[Review ${diff.path}:L${lineNumber}]\n\`\`\`\n${snippet}\n\`\`\`\n${comment}`;
    closeDiffContent();
    setActiveModule('sessions');
    requestPrefill(formatted, 'restore');
  };

  const openAddFileNote = () => {
    if (editorSelection) {
      setAddingNote({
        startLine: editorSelection.startLine,
        endLine: editorSelection.endLine,
        snippet: editorSelection.text,
      });
    } else {
      const targetLine = diff.startLine ?? 1;
      const lineText = draftContent.split('\n')[targetLine - 1] ?? '';
      setAddingNote({ startLine: targetLine, endLine: targetLine, snippet: lineText });
    }
    setNoteDraft('');
  };

  const commitFileNote = () => {
    if (!addingNote || !noteDraft.trim()) return;
    addFileReviewNote({
      path: diff.path,
      startLine: addingNote.startLine,
      endLine: addingNote.endLine,
      snippet: addingNote.snippet,
      comment: noteDraft.trim(),
    });
    setAddingNote(null);
    setNoteDraft('');
  };

  const dispatchReviewNotes = (autoSend: boolean) => {
    if (fileReviews.length === 0) return;
    const text = formatFileReviewBatch(fileReviews);
    clearFileReviewNotes();
    closeDiffContent();
    setActiveModule('sessions');
    if (autoSend) {
      postToHost({ type: 'sendMessage', payload: { text } });
    } else {
      requestPrefill(text, 'append');
    }
  };

  return (
    <div
      className={cn('flex min-h-0 flex-1 flex-col bg-canvas', embedded && 'h-full')}
      role={embedded ? 'region' : 'dialog'}
      aria-label={isFile ? t('diff.modal.fileTitle') : t('diff.modal.title')}
      data-testid="diff-viewer-modal"
      data-embedded={embedded ? 'true' : undefined}
    >
      {/* 多文件标签栏（打开多个文件/Diff 时支持快速切换、固定与关闭） */}
      {!embedded && openFileTabs.length > 1 ? (
        <div
          className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line bg-sidebar px-2 py-1"
          data-testid="file-viewer-tabbar"
        >
          {openFileTabs.map((tab) => {
            const isTabActive = tab.key === activeFileTabKey;
            const tabDirty =
              tab.data.kind === 'file' &&
              Boolean(tab.data.editable) &&
              tab.draft !== undefined &&
              tab.draft !== (tab.saved ?? tab.data.after ?? '');
            const tabNormPath = tab.data.path.replace(/\\/gu, '/');
            const tabReviews = reviewCountByPath.get(tabNormPath) ?? 0;
            const parentDir = duplicateTitles.has(tab.data.title)
              ? tabNormPath.slice(0, Math.max(0, tabNormPath.lastIndexOf('/'))).split('/').at(-1)
              : undefined;
            return (
              <ContextMenu key={tab.key}>
                <ContextMenuTrigger asChild>
                  <div
                    data-testid={`file-viewer-tab-${tabNormPath}`}
                    data-preview={tab.pinned ? undefined : 'true'}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        closeFileTab(tab.key);
                      }
                    }}
                    className={cn(
                      'group flex shrink-0 items-center gap-1 rounded-chip px-2 py-0.5 text-caption transition-colors',
                      isTabActive
                        ? 'bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                        : 'cursor-pointer text-ink-3 hover:bg-hover hover:text-ink',
                    )}
                  >
                    <button
                      type="button"
                      title={tab.data.path}
                      onClick={() => selectFileTab(tab.key)}
                      onDoubleClick={() => pinFileTab(tab.key)}
                      className="flex items-center gap-1.5"
                    >
                      {tab.data.kind === 'file' ? (
                        <FileTypeIcon path={tab.data.path} className="size-3.5 shrink-0" />
                      ) : (
                        <DiffIcon className="size-3.5 shrink-0 text-accent-ink" />
                      )}
                      <span className={cn('max-w-36 truncate', !tab.pinned && 'italic')}>
                        {tab.data.title}
                      </span>
                      {parentDir ? (
                        <span className="max-w-20 truncate font-mono text-micro text-ink-3">{parentDir}</span>
                      ) : null}
                      {tabDirty ? (
                        <span aria-label={t('diff.modal.unsaved')} className="size-1.5 shrink-0 rounded-full bg-orange" />
                      ) : null}
                      {tabReviews > 0 ? (
                        <span className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent-tint px-1 text-micro font-medium text-accent-ink tabular-nums">
                          {tabReviews}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      aria-label={t('diff.modal.tabClose')}
                      onClick={(e) => {
                        e.stopPropagation();
                        closeFileTab(tab.key);
                      }}
                      className="inline-flex size-4 items-center justify-center rounded text-ink-3 opacity-60 hover:bg-hover-2 hover:text-ink hover:opacity-100"
                    >
                      <CloseIcon className="size-2.5" />
                    </button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-44">
                  {!tab.pinned ? (
                    <ContextMenuItem onSelect={() => pinFileTab(tab.key)}>
                      <span>{t('diff.modal.tabPin')}</span>
                    </ContextMenuItem>
                  ) : null}
                  <ContextMenuItem onSelect={() => closeFileTab(tab.key)}>
                    <span>{t('diff.modal.tabClose')}</span>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => closeOtherFileTabs(tab.key)}>
                    <span>{t('diff.modal.tabCloseOthers')}</span>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={closeDiffContent}>
                    <span>{t('diff.modal.tabCloseAll')}</span>
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>
      ) : null}

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-surface px-3 py-1.5">
        {!embedded ? (
          <Button type="button" variant="ghost" size="xs" data-testid="diff-viewer-close" onClick={closeDiffContent}>
            <ArrowLeftIcon className="size-3.5" />
            <span>{t('common.close')}</span>
          </Button>
        ) : null}

        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {isFile ? (
            <FileTypeIcon path={diff.path} className="size-3.5 shrink-0" />
          ) : (
            <DiffIcon className="size-3.5 shrink-0 text-accent-ink" />
          )}
          <span className="truncate text-body font-semibold text-ink">{diff.title}</span>
          {diff.diffMode === 'branch' && diff.baseRef ? (
            <ValuePill tone="accent" data-testid="diff-merge-base-badge">
              {t('diff.modal.mergeBaseBadge', diff.baseRef)}
            </ValuePill>
          ) : null}
          {dirty ? <ValuePill tone="orange">{t('diff.modal.unsaved')}</ValuePill> : null}
          <ValuePill className="hidden truncate font-mono text-micro sm:inline-flex">{diff.path}</ValuePill>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!embedded ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="diff-dock-to-split"
              aria-label={t('diff.modal.dockToSplit')}
              title={t('diff.modal.dockToSplit')}
              onClick={dockToSplit}
            >
              <SplitHorizontalIcon className="size-3.5" />
            </Button>
          ) : null}
          {isMarkdownFile ? (
            <Tabs value={markdownMode} onValueChange={(v) => setMarkdownMode(v as 'preview' | 'source')}>
              <TabsList className="h-6 p-0.5">
                <TabsTrigger
                  value="preview"
                  className="px-2 py-0 text-caption"
                  data-testid="diff-markdown-preview-tab"
                  onClick={() => setMarkdownMode('preview')}
                >
                  {t('diff.modal.preview')}
                </TabsTrigger>
                <TabsTrigger
                  value="source"
                  className="px-2 py-0 text-caption"
                  data-testid="diff-markdown-source-tab"
                  onClick={() => setMarkdownMode('source')}
                >
                  {t('diff.modal.source')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}
          {isSvgFile ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="diff-svg-toggle"
              onClick={() =>
                postToHost({
                  type: 'previewFile',
                  payload: { path: diff.path, asText: isMediaPreview },
                })
              }
            >
              {isMediaPreview ? <CodeIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
              <span>{isMediaPreview ? t('diff.modal.svgSource') : t('diff.modal.svgPreview')}</span>
            </Button>
          ) : null}
          {isMediaPreview ? (
            <div className="flex items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('diff.modal.zoomOut')}
                title={t('diff.modal.zoomOut')}
                onClick={() => setImageZoom((z) => Math.max(25, z - 25))}
              >
                <ZoomOutIcon className="size-3.5" />
              </Button>
              <button
                type="button"
                title={t('diff.modal.zoomReset')}
                onClick={() => setImageZoom(100)}
                className="min-w-10 rounded px-1 text-center font-mono text-micro text-ink-3 tabular-nums hover:bg-hover hover:text-ink"
              >
                {imageZoom}%
              </button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('diff.modal.zoomIn')}
                title={t('diff.modal.zoomIn')}
                onClick={() => setImageZoom((z) => Math.min(400, z + 25))}
              >
                <ZoomInIcon className="size-3.5" />
              </Button>
            </div>
          ) : null}
          {hasGitChange ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="diff-file-show-changes"
              onClick={() => postToHost({ type: 'openSourceControlDiff', payload: { path: normalizedDiffPath } })}
            >
              <GitCompareIcon className="size-3.5 text-orange" />
              <span className="hidden sm:inline">{t('diff.modal.showDiff')}</span>
            </Button>
          ) : null}
          {isFile && !isMediaPreview && !showMarkdownPreview ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="diff-file-add-note"
                title={t('diff.modal.addNote')}
                onClick={openAddFileNote}
              >
                <MessageSquarePlusIcon className="size-3.5" />
                {editorSelection ? (
                  <span className="font-mono text-micro tabular-nums">
                    L{editorSelection.startLine}
                    {editorSelection.endLine > editorSelection.startLine ? `-${editorSelection.endLine}` : ''}
                  </span>
                ) : null}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="diff-file-quote"
                aria-label={editorSelection ? t('diff.modal.quoteSelection') : t('diff.modal.quoteFile')}
                title={editorSelection ? t('diff.modal.quoteSelection') : t('diff.modal.quoteFile')}
                onClick={quoteToChat}
              >
                <QuoteIcon className="size-3.5" />
              </Button>
            </>
          ) : null}
          {isDiff ? (
            <Button
              type="button"
              variant={diffMode === 'split' ? 'secondary' : 'ghost'}
              size="xs"
              data-testid="diff-mode-toggle"
              className="hidden sm:inline-flex"
              onClick={() => setDiffMode((m) => (m === 'unified' ? 'split' : 'unified'))}
            >
              <ColumnsIcon className="size-3.5" />
              <span>{diffMode === 'split' ? t('diff.modal.split') : t('diff.modal.unified')}</span>
            </Button>
          ) : null}
          {isFile && !isMediaPreview && !showMarkdownPreview ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('diff.modal.search')}
              title={t('diff.modal.search')}
              onClick={() => setSearchSignal((n) => n + 1)}
            >
              <SearchIcon className="size-3.5" />
            </Button>
          ) : null}
          {canEdit && !showMarkdownPreview ? (
            <Button
              type="button"
              variant={dirty ? 'default' : 'ghost'}
              size="xs"
              disabled={!dirty || saving}
              data-testid="diff-file-save"
              onClick={() => saveFile()}
            >
              <SaveIcon className="size-3.5" />
              <span>{saving ? t('diff.modal.saving') : t('diff.modal.save')}</span>
            </Button>
          ) : null}
          {isFile && !remoteReadOnly ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="diff-file-open-ide"
              aria-label={t('diff.modal.openInEditor')}
              title={t('diff.modal.openInEditor')}
              onClick={() =>
                postToHost({
                  type: 'openLocalFileInEditor',
                  payload: {
                    path: diff.path,
                    ...(editorSelection?.startLine
                      ? { startLine: editorSelection.startLine }
                      : diff.startLine
                        ? { startLine: diff.startLine }
                        : {}),
                  },
                })
              }
            >
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          ) : null}
          {isFile && !isMediaPreview && !showMarkdownPreview && diff.language ? (
            <span className="hidden font-mono text-caption text-ink-3 sm:inline">{diff.language}</span>
          ) : null}
          {isFile && !isMediaPreview && !showMarkdownPreview ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('code.copy')}
              title={copied ? t('code.copied') : t('code.copyShort')}
              onClick={copyFileContent}
              className={cn(copied ? 'text-green' : 'text-ink-3 hover:text-ink')}
            >
              {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          ) : null}
          {!canEdit && diff.readonly && !isMediaPreview ? <ValuePill tone="neutral">{t('diff.modal.readonly')}</ValuePill> : null}
          {diff.additions !== undefined ? <span className="text-caption font-medium text-green tabular-nums">+{diff.additions}</span> : null}
          {diff.deletions !== undefined ? <span className="text-caption font-medium text-red tabular-nums">−{diff.deletions}</span> : null}
        </div>
      </div>

      {/* 乐观并发冲突提示条（磁盘内容已被智能体或外部修改） */}
      {saveConflict ? (
        <div
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line bg-red-tint px-3 py-1.5 text-caption text-err"
          data-testid="diff-conflict-banner"
        >
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span>{t('diff.modal.conflictBanner')}</span>
          </span>
          <div className="flex items-center gap-1.5">
            <Button type="button" variant="outline" size="xs" onClick={reloadCurrentFile}>
              <RefreshIcon className="size-3" />
              <span>{t('diff.modal.conflictReload')}</span>
            </Button>
            <Button type="button" variant="destructive" size="xs" onClick={() => saveFile(draftContent, true)}>
              <span>{t('diff.modal.conflictOverwrite')}</span>
            </Button>
          </div>
        </div>
      ) : null}

      {/* 行级审阅批注输入框 */}
      {addingNote ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line bg-surface px-3 py-2"
          data-testid="file-review-note-box"
        >
          <span className="font-mono text-caption text-accent-ink">
            {t(
              'diff.modal.reviewAddTitle',
              addingNote.startLine === addingNote.endLine
                ? String(addingNote.startLine)
                : `${addingNote.startLine}-${addingNote.endLine}`,
            )}
          </span>
          <Input
            size="xs"
            autoFocus
            className="min-w-44 flex-1"
            data-testid="file-review-note-input"
            placeholder={t('diff.modal.reviewAddPlaceholder')}
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                commitFileNote();
              } else if (e.key === 'Escape') {
                setAddingNote(null);
              }
            }}
          />
          <Button type="button" size="xs" disabled={!noteDraft.trim()} data-testid="file-review-note-confirm" onClick={commitFileNote}>
            {t('diff.modal.reviewAddConfirm')}
          </Button>
          <Button type="button" variant="ghost" size="xs" onClick={() => setAddingNote(null)}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : null}

      {diff.truncated ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-line bg-orange-tint px-3 py-1.5 text-caption text-orange"
          data-testid="diff-truncated-banner"
        >
          <InfoIcon className="size-3.5 shrink-0" />
          <span>{t('diff.modal.truncated')}</span>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto bg-canvas">
        {diff.kind === 'cannotPreview' ? (
          <div className="p-4 text-body text-ink-2" data-testid="diff-cannot-preview">
            {diff.message ?? t('diff.modal.empty')}
          </div>
        ) : isMediaPreview ? (
          <div
            className="flex min-h-full flex-col items-center justify-center p-6"
            data-testid="diff-media-preview"
          >
            <ImageDiffViewer
              title={diff.title}
              {...(diff.beforeMediaDataUrl ? { beforeDataUrl: diff.beforeMediaDataUrl } : {})}
              {...(diff.mediaDataUrl ? { afterDataUrl: diff.mediaDataUrl } : {})}
              {...(diff.baseRef ? { baseLabel: diff.baseRef } : {})}
              afterLabel={diff.diffMode === 'branch' ? t('wb.git.diffModeWorking') : t('diff.image.after')}
              zoom={imageZoom}
              {...(diff.mediaMimeType ?? diff.beforeMediaMimeType
                ? { mimeType: diff.mediaMimeType ?? diff.beforeMediaMimeType }
                : {})}
              {...(diff.fileSize !== undefined ? { fileSize: diff.fileSize } : {})}
            />
          </div>
        ) : showMarkdownPreview ? (
          <div className="mx-auto w-full max-w-[var(--content-width)] px-5 py-4" data-testid="diff-markdown-preview">
            <Markdown text={draftContent} />
          </div>
        ) : diff.kind === 'file' ? (
          <div className="h-full min-h-full w-full" data-testid="diff-file-preview">
            <Suspense
              fallback={
                <CodeBlock
                  variant="plain"
                  code={draftContent}
                  {...(diff.language ? { lang: diff.language } : {})}
                />
              }
            >
              <LazyCodeMirrorEditor
                key={diff.path}
                value={draftContent}
                {...(diff.language ? { language: diff.language } : {})}
                {...(diff.startLine !== undefined ? { startLine: diff.startLine } : {})}
                readOnly={!canEdit}
                onChange={handleDraftChange}
                onSave={(v) => saveFile(v)}
                onSelectionChange={setEditorSelection}
                onQuoteSelection={quoteToChat}
                searchSignal={searchSignal}
              />
            </Suspense>
          </div>
        ) : (
          <DiffLinesView
            lines={diffLines}
            filePath={diff.sourceControlPath ?? diff.path}
            {...(diff.language ? { language: diff.language } : {})}
            mode={diffMode}
            canHunkAction={canHunkAction}
            {...(diff.staged !== undefined ? { staged: diff.staged } : {})}
            onCommentSubmit={sendLineComment}
            onStageHunk={(patch) => {
              pendingHunkRefreshRef.current = true;
              postToHost({ type: 'sourceControlStageHunk', payload: { patch } });
            }}
            onDiscardHunk={(patch) => {
              pendingHunkRefreshRef.current = true;
              postToHost({ type: 'sourceControlDiscardHunk', payload: { patch, confirmed: true } });
            }}
          />
        )}
      </div>

      {/* 底部跨文件代码审阅批注停靠栏（参考 Kettu FileReviewDock） */}
      {fileReviews.length > 0 ? (
        <div
          className="flex shrink-0 flex-col border-t border-line bg-surface"
          data-testid="file-review-dock"
        >
          <div className="flex items-center justify-between gap-2 px-3 py-1.5">
            <button
              type="button"
              onClick={() => setReviewDockExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 text-caption font-medium text-ink hover:text-accent-ink"
            >
              {reviewDockExpanded ? <ChevronDownIcon className="size-3.5" /> : <ChevronUpIcon className="size-3.5" />}
              <span className="tabular-nums">
                {t('diff.modal.reviewDockSummary', fileReviews.length, uniqueReviewFilesCount)}
              </span>
            </button>
            <div className="flex items-center gap-1.5">
              <Button type="button" variant="ghost" size="xs" onClick={clearFileReviewNotes}>
                {t('diff.modal.reviewDockClear')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="file-review-dock-move"
                onClick={() => dispatchReviewNotes(false)}
              >
                {t('diff.modal.reviewDockMove')}
              </Button>
              {!remoteReadOnly ? (
                <Button
                  type="button"
                  size="xs"
                  data-testid="file-review-dock-send"
                  onClick={() => dispatchReviewNotes(true)}
                >
                  <SendIcon className="size-3" />
                  <span>{t('diff.modal.reviewDockSend')}</span>
                </Button>
              ) : null}
            </div>
          </div>
          {reviewDockExpanded ? (
            <div className="flex max-h-44 flex-col divide-y divide-line/60 overflow-y-auto border-t border-line/60 px-3 py-1">
              {fileReviews.map((note) => {
                const loc = note.startLine === note.endLine ? `L${note.startLine}` : `L${note.startLine}-${note.endLine}`;
                return (
                  <div key={note.id} className="flex items-start justify-between gap-2 py-1.5 text-caption">
                    <button
                      type="button"
                      onClick={() => postToHost({ type: 'previewFile', payload: { path: note.path, startLine: note.startLine } })}
                      className="flex min-w-0 flex-1 flex-col gap-0.5 text-left hover:text-accent-ink"
                    >
                      <span className="truncate font-mono text-micro text-ink-3">
                        {note.path}:{loc}
                      </span>
                      <span className="text-ink">{note.comment}</span>
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('common.close')}
                      onClick={() => removeFileReviewNote(note.id)}
                      className="shrink-0 text-ink-3 hover:text-err"
                    >
                      <TrashIcon className="size-3" />
                    </Button>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
