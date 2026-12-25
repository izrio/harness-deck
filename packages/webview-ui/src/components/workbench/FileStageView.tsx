/**
 * 文件模块内置阅读/编辑舞台（参考 Kettu FilePreview + FileHeader + FileReviewDock）：
 * - 直接渲染在右侧「文件」模块内部，绝不覆盖左侧主会话区；
 * - 顶部精简路径面包屑（点击复制相对路径）+ Git 改动角标 + 上下文动作（Markdown 预览/源码、SVG 图形/源码、
 *   图片缩放、查看 Git Diff、行级审阅批注、Mod+L 引用到对话、文件内搜索、Ctrl/Cmd+S 保存、在 IDE 中打开）；
 * - 乐观并发磁盘冲突提示条（重新加载 / 强制覆盖）；
 * - 底部跨文件代码审阅停靠栏（FileReviewDock），可汇总多文件行级批注一键放入输入框或直接发给智能体。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SourceControlFileView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import { computeMarkdownFence } from '../../lib/terminalSearch.ts';
import { cn } from '../../lib/utils.ts';
import {
  addFileReviewNote,
  clearFileReviewNotes,
  pushLocalToast,
  removeFileReviewNote,
  requestPrefill,
  setActiveModule,
  updateFileTabDraft,
  useView,
  type FileReviewNote,
  type OpenFileTab,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { ValuePill } from '../beautifului/index.ts';
import { CodeBlock } from '../CodeBlock.tsx';
import type { CodeMirrorSelection } from '../CodeMirrorEditor.tsx';
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CodeIcon,
  CopyIcon,
  ExternalLinkIcon,
  EyeIcon,
  GitCompareIcon,
  InfoIcon,
  MessageSquarePlusIcon,
  QuoteIcon,
  RefreshIcon,
  SaveIcon,
  SearchIcon,
  SendIcon,
  TrashIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from '../icons.tsx';
import { Markdown } from '../Markdown.tsx';
import { isMarkdownPath } from '../MarkdownPreviewModal.tsx';

const LazyCodeMirrorEditor = lazy(() => import('../CodeMirrorEditor.tsx'));

const STATUS_BADGE_MAP: Record<SourceControlFileView['status'], { readonly letter: string; readonly cls: string }> = {
  modified: { letter: 'M', cls: 'text-orange' },
  added: { letter: 'A', cls: 'text-green' },
  deleted: { letter: 'D', cls: 'text-red' },
  renamed: { letter: 'R', cls: 'text-accent-ink' },
  untracked: { letter: 'U', cls: 'text-green' },
  conflicted: { letter: '!', cls: 'text-red' },
};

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

function formatByteSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isSvgPath(path: string): boolean {
  return /\.svg$/iu.test(path);
}

export function FileStageView({ tab }: { readonly tab: OpenFileTab }) {
  const t = useT();
  const fileReviews = useView((s) => s.fileReviews);
  const fileSavedResult = useView((s) => s.fileSavedResult);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');

  const file = tab.data;
  const normPath = file.path.replace(/\\/gu, '/');

  const [markdownMode, setMarkdownMode] = useState<'preview' | 'source'>(file.startLine ? 'source' : 'preview');
  const [draftContent, setDraftContent] = useState<string>(tab.draft ?? tab.saved ?? file.after ?? '');
  const [savedContent, setSavedContent] = useState<string>(tab.saved ?? file.after ?? '');
  const [saving, setSaving] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  const [searchSignal, setSearchSignal] = useState(0);
  const [copiedContent, setCopiedContent] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [editorSelection, setEditorSelection] = useState<CodeMirrorSelection | null>(null);
  const [addingNote, setAddingNote] = useState<{
    readonly startLine: number;
    readonly endLine: number;
    readonly snippet: string;
  } | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [reviewDockExpanded, setReviewDockExpanded] = useState(false);
  const [imageZoom, setImageZoom] = useState(100);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyPathTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingSaveContentRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    return () => {
      clearTimeout(copyTimerRef.current);
      clearTimeout(copyPathTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setMarkdownMode(file.startLine ? 'source' : 'preview');
    setCopiedContent(false);
    setSaving(false);
    setSaveConflict(false);
    setEditorSelection(null);
    setAddingNote(null);
    setImageZoom(100);
    pendingSaveContentRef.current = undefined;
    const saved = tab.saved ?? file.after ?? '';
    const draft = tab.draft ?? saved;
    setSavedContent(saved);
    setDraftContent(draft);
  }, [tab.key, file.path, file.after, file.startLine, file.mediaDataUrl]);

  useEffect(() => {
    if (!fileSavedResult || fileSavedResult.path.replace(/\\/gu, '/') !== normPath) return;
    setSaving(false);
    if (fileSavedResult.ok && pendingSaveContentRef.current !== undefined) {
      setSavedContent(pendingSaveContentRef.current);
      setSaveConflict(false);
    } else if (fileSavedResult.conflict) {
      setSaveConflict(true);
    }
    pendingSaveContentRef.current = undefined;
  }, [fileSavedResult, normPath]);

  const gitStatus = useMemo(() => {
    return sourceControl?.files.find((f) => f.path.replace(/\\/gu, '/') === normPath)?.status;
  }, [sourceControl?.files, normPath]);

  const uniqueReviewFilesCount = useMemo(
    () => new Set(fileReviews.map((n) => n.path)).size,
    [fileReviews],
  );

  const quoteToChat = useCallback(() => {
    const sel = editorSelection;
    let formatted: string;
    if (sel && sel.text.trim()) {
      const loc = sel.startLine === sel.endLine ? `L${sel.startLine}` : `L${sel.startLine}-L${sel.endLine}`;
      const raw = sel.text.trim();
      const clipped = raw.length > 6_000 ? `${raw.slice(0, 6_000)}\n... (truncated ${raw.length - 6_000} chars)` : raw;
      const fence = computeMarkdownFence(clipped);
      formatted = `[${normPath}:${loc}]\n${fence}${file.language ?? ''}\n${clipped}\n${fence}\n`;
    } else {
      formatted = `@${normPath} `;
    }
    setActiveModule('sessions');
    requestPrefill(formatted, 'append');
  }, [editorSelection, normPath, file.language]);

  const isMediaPreview = file.kind === 'file' && Boolean(file.mediaDataUrl);
  const isSvgFile = file.kind === 'file' && isSvgPath(file.path);
  const isMarkdownFile = file.kind === 'file' && !isMediaPreview && isMarkdownPath(file.path);
  const showMarkdownPreview = isMarkdownFile && markdownMode === 'preview';
  const canEdit = file.kind === 'file' && !isMediaPreview && Boolean(file.editable) && !remoteReadOnly && !file.truncated;
  const dirty = canEdit && draftContent !== savedContent;
  const gitBadge = gitStatus ? STATUS_BADGE_MAP[gitStatus] : undefined;

  const handleDraftChange = (next: string) => {
    setDraftContent(next);
    updateFileTabDraft(tab.key, next);
  };

  const saveFile = (contentToSave = draftContent, force = false) => {
    if (!canEdit || saving) return;
    pendingSaveContentRef.current = contentToSave;
    setSaving(true);
    postToHost({
      type: 'saveWorkspaceFile',
      payload: {
        path: file.path,
        content: contentToSave,
        ...(file.version && !force ? { expectedVersion: file.version } : {}),
        ...(force ? { force: true } : {}),
      },
    });
  };

  const reloadCurrentFile = () => {
    setSaveConflict(false);
    updateFileTabDraft(tab.key, savedContent);
    postToHost({
      type: 'previewFile',
      payload: { path: file.path, ...(isSvgFile && !isMediaPreview ? { asText: true } : {}) },
    });
  };

  const copyRelativePath = () => {
    void copyTextToClipboard(normPath).then((ok) => {
      if (!ok) return;
      setCopiedPath(true);
      pushLocalToast('info', t('wb.rightPanel.filesPathCopied'));
      clearTimeout(copyPathTimerRef.current);
      copyPathTimerRef.current = setTimeout(() => setCopiedPath(false), 1_200);
    });
  };

  const copyFileContent = () => {
    if (!draftContent) return;
    void copyTextToClipboard(draftContent).then((ok) => {
      if (!ok) return;
      setCopiedContent(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedContent(false), 1_200);
    });
  };

  const openAddFileNote = () => {
    if (editorSelection) {
      setAddingNote({
        startLine: editorSelection.startLine,
        endLine: editorSelection.endLine,
        snippet: editorSelection.text,
      });
    } else {
      const targetLine = file.startLine ?? 1;
      const lineText = draftContent.split('\n')[targetLine - 1] ?? '';
      setAddingNote({ startLine: targetLine, endLine: targetLine, snippet: lineText });
    }
    setNoteDraft('');
  };

  const commitFileNote = () => {
    if (!addingNote || !noteDraft.trim()) return;
    addFileReviewNote({
      path: normPath,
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
    setActiveModule('sessions');
    if (autoSend) {
      postToHost({ type: 'sendMessage', payload: { text } });
    } else {
      requestPrefill(text, 'append');
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="files-workspace-stage">
      {/* Kettu 风格文件上下文头部：可点击复制相对路径 + Git 徽标 + 工具操作 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-line/70 bg-surface/70 px-2.5 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            title={normPath}
            onClick={copyRelativePath}
            data-testid="files-stage-path-copy"
            className="inline-flex min-w-0 items-center gap-1 rounded px-1 py-0.5 font-mono text-caption text-ink-2 transition-colors hover:bg-hover hover:text-ink"
          >
            <span className="truncate" dir="rtl">
              <bdi>{normPath}</bdi>
            </span>
            {copiedPath ? <CheckIcon className="size-3 shrink-0 text-green" /> : null}
          </button>
          {gitBadge ? (
            <span className={cn('shrink-0 font-mono text-caption font-semibold', gitBadge.cls)}>
              {gitBadge.letter}
            </span>
          ) : null}
          {dirty ? <ValuePill tone="orange">{t('diff.modal.unsaved')}</ValuePill> : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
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
                  payload: { path: file.path, asText: isMediaPreview },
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

          {gitStatus ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="diff-file-show-changes"
              aria-label={t('diff.modal.showDiff')}
              title={t('diff.modal.showDiff')}
              onClick={() => postToHost({ type: 'openSourceControlDiff', payload: { path: normPath } })}
              className="text-orange hover:text-orange"
            >
              <GitCompareIcon className="size-3.5" />
            </Button>
          ) : null}

          {file.kind === 'file' && !isMediaPreview && !showMarkdownPreview ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="diff-file-add-note"
                aria-label={t('diff.modal.addNote')}
                title={t('diff.modal.addNote')}
                onClick={openAddFileNote}
                className="px-1.5 text-ink-2 hover:text-ink"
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
                className="text-ink-2 hover:text-ink"
              >
                <QuoteIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('diff.modal.search')}
                title={t('diff.modal.search')}
                onClick={() => setSearchSignal((n) => n + 1)}
                className="text-ink-2 hover:text-ink"
              >
                <SearchIcon className="size-3.5" />
              </Button>
            </>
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

          {file.kind === 'file' && !remoteReadOnly ? (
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
                    path: file.path,
                    ...(editorSelection?.startLine
                      ? { startLine: editorSelection.startLine }
                      : file.startLine
                        ? { startLine: file.startLine }
                        : {}),
                  },
                })
              }
              className="text-ink-2 hover:text-ink"
            >
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          ) : null}

          {file.kind === 'file' && !isMediaPreview && !showMarkdownPreview ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('code.copy')}
              title={copiedContent ? t('code.copied') : t('code.copyShort')}
              onClick={copyFileContent}
              className={cn(copiedContent ? 'text-green' : 'text-ink-3 hover:text-ink')}
            >
              {copiedContent ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
          ) : null}
        </div>
      </div>

      {/* 乐观并发冲突提示条 */}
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

      {file.truncated ? (
        <div
          className="flex shrink-0 items-center gap-2 border-b border-line bg-orange-tint px-3 py-1.5 text-caption text-orange"
          data-testid="diff-truncated-banner"
        >
          <InfoIcon className="size-3.5 shrink-0" />
          <span>{t('diff.modal.truncated')}</span>
        </div>
      ) : null}

      {/* 主内容舞台 */}
      <div
        className={cn(
          'min-h-0 flex-1 bg-canvas',
          file.kind !== 'cannotPreview' && !isMediaPreview && !showMarkdownPreview ? 'overflow-hidden' : 'overflow-y-auto',
        )}
      >
        {file.kind === 'cannotPreview' ? (
          <div className="p-4 text-body-sm text-ink-2" data-testid="diff-cannot-preview">
            {file.message ?? t('diff.modal.empty')}
          </div>
        ) : isMediaPreview ? (
          <div
            className="flex min-h-full flex-col items-center justify-center gap-3 p-6"
            data-testid="diff-media-preview"
          >
            <div className="overflow-auto rounded-xl border border-line/70 bg-field/40 p-4 shadow-hairline">
              <img
                src={file.mediaDataUrl}
                alt={file.title}
                style={{ width: `${imageZoom}%`, maxWidth: 'none' }}
                className="mx-auto block max-h-[60vh] object-contain"
              />
            </div>
            <div className="flex items-center gap-2 font-mono text-caption text-ink-3 tabular-nums">
              <span>{file.mediaMimeType}</span>
              {file.fileSize !== undefined ? <span>· {formatByteSize(file.fileSize)}</span> : null}
            </div>
          </div>
        ) : showMarkdownPreview ? (
          <div className="mx-auto w-full max-w-[var(--content-width)] px-5 py-4" data-testid="diff-markdown-preview">
            <Markdown text={draftContent} />
          </div>
        ) : (
          <div className="h-full min-h-0 w-full overflow-hidden" data-testid="diff-file-preview">
            <Suspense
              fallback={
                <div className="h-full overflow-auto">
                  <CodeBlock
                    variant="plain"
                    code={draftContent}
                    {...(file.language ? { lang: file.language } : {})}
                  />
                </div>
              }
            >
              <LazyCodeMirrorEditor
                key={file.path}
                value={draftContent}
                {...(file.language ? { language: file.language } : {})}
                {...(file.startLine !== undefined ? { startLine: file.startLine } : {})}
                readOnly={!canEdit}
                onChange={handleDraftChange}
                onSave={(v) => saveFile(v)}
                onSelectionChange={setEditorSelection}
                onQuoteSelection={quoteToChat}
                searchSignal={searchSignal}
              />
            </Suspense>
          </div>
        )}
      </div>

      {/* 底部跨文件代码审阅停靠栏 */}
      {fileReviews.length > 0 ? (
        <div className="flex shrink-0 flex-col border-t border-line bg-surface" data-testid="file-review-dock">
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
