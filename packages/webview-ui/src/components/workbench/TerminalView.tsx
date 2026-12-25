/**
 * 右侧栏「终端」标签页（参考 Kettu features/terminal 升级）：
 * - 懒加载 `@xterm/xterm` + `@xterm/addon-fit`，完全离线打包并随 CSS 语义变量自动适配明暗主题与 OKLCH 预设；
 * - 支持多终端标签、双击/右键内联重命名、后台新输出未读点、前台命令忙态指示、关闭忙终端二次确认；
 * - 支持水平分屏（同时查看/操作两个终端）、目录选择器新建终端、本地 dev-server URL 一键在内置浏览器打开；
 * - 内置零依赖终端查找栏（Cmd+F / Ctrl+Shift+F，区分大小写 + 正则 + 命中计数与上下跳转）；
 * - 支持选区浮动「发给智能体」（Mod+L）与完整右键菜单（复制/粘贴/查找/全选/清屏/发给智能体）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TerminalSessionView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import emptyTerminalIllustration from '../../assets/illustrations/empty-terminal.jpg?inline';
import { useT } from '../../i18n.ts';
import { formatTerminalSelectionQuote } from '../../lib/terminalSearch.ts';
import { cn } from '../../lib/utils.ts';
import { dockToSplitPane } from '../../store/actions/chat.ts';
import {
  clearTerminalUnread,
  ensureTerminalStartedForTab,
  requestPrefill,
  setActiveModule,
  setTerminalFocusedSide,
  setTerminalSplit,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  ChevronDownIcon,
  ColumnsIcon,
  FolderIcon,
  SpinnerIcon,
  TerminalIcon,
} from '../icons.tsx';
import { TerminalPane } from './terminal/TerminalPane.tsx';
import { TerminalTabBar, type TerminalFolderOption } from './terminal/TerminalTabBar.tsx';
import { syncActiveTerminalSessions } from './terminal/xtermRegistry.ts';

export { createNonceDocumentOverride, resolveCssColorForXterm } from './terminal/xtermTheme.ts';
export { resetXtermRegistryForTests } from './terminal/xtermRegistry.ts';

type PendingCloseConfirm =
  | { readonly kind: 'single'; readonly session: TerminalSessionView }
  | { readonly kind: 'all'; readonly busyCount: number };

export interface TerminalViewProps {
  readonly panelTabId?: string;
  readonly embedded?: boolean;
  readonly embeddedTerminalId?: string;
}

export default function TerminalView({
  panelTabId,
  embedded = false,
  embeddedTerminalId,
}: TerminalViewProps = {}) {
  const t = useT();
  const terminal = useView((s) => s.terminal);
  const terminalUnreadIds = useView((s) => s.terminalUnreadIds);
  const terminalSplitId = useView((s) => s.terminalSplitId);
  const terminalFocusedSide = useView((s) => s.terminalFocusedSide);
  const appearance = useView((s) => s.appearance);
  const projects = useView((s) => s.projects);
  const sessionFolder = useView((s) => s.session.folder);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');

  const [searchOpen, setSearchOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [pendingClose, setPendingClose] = useState<PendingCloseConfirm | null>(null);
  const [userClosedAll, setUserClosedAll] = useState(false);
  const renameComposingRef = useRef(false);

  // 同步清理已关闭会话对应的活体 xterm 实例
  useEffect(() => {
    syncActiveTerminalSessions(new Set(terminal.sessions.map((s) => s.id)));
  }, [terminal.sessions]);

  // 新开或切入终端标签时若尚无会话，立即自动启动，无需再手动点「启动终端」
  useEffect(() => {
    if (terminal.sessions.length > 0) {
      setUserClosedAll(false);
      return;
    }
    if (remoteReadOnly || userClosedAll) return;
    ensureTerminalStartedForTab(panelTabId);
  }, [terminal.sessions.length, remoteReadOnly, userClosedAll, panelTabId]);

  const activeSession =
    (embeddedTerminalId
      ? terminal.sessions.find((s) => s.id === embeddedTerminalId)
      : undefined) ??
    terminal.sessions.find((s) => s.id === terminal.activeId) ??
    terminal.sessions[0];
  const activeId = activeSession?.id;
  const splitSession =
    terminalSplitId && terminalSplitId !== activeId
      ? terminal.sessions.find((s) => s.id === terminalSplitId)
      : undefined;

  const focusedSession = terminalFocusedSide === 'secondary' && splitSession ? splitSession : activeSession;
  const focusedId = focusedSession?.id;

  const fontSize = appearance.terminalFontSize ?? 12;
  const lineHeight = appearance.terminalLineHeight ?? 1.45;
  const fontFamily =
    appearance.codeFontFamily ||
    'ui-monospace, "SF Mono", Menlo, Consolas, monospace';

  // 收集可用于新建终端的工作区/近期项目目录候选（单目录项目不展示多余下拉）
  const folderOptions = useMemo<readonly TerminalFolderOption[]>(() => {
    const seen = new Set<string>();
    const out: TerminalFolderOption[] = [];
    const currentCwd = sessionFolder || projects.currentPath;
    if (currentCwd) {
      seen.add(currentCwd);
      const slash = Math.max(currentCwd.lastIndexOf('/'), currentCwd.lastIndexOf('\\'));
      out.push({ path: currentCwd, name: slash >= 0 ? currentCwd.slice(slash + 1) : currentCwd, current: true });
    }
    for (const recent of projects.recent) {
      if (!recent.path || seen.has(recent.path)) continue;
      seen.add(recent.path);
      out.push({ path: recent.path, name: recent.name || recent.path, current: false });
    }
    return out;
  }, [sessionFolder, projects.currentPath, projects.recent]);

  const createNew = (cwd?: string) => {
    if (remoteReadOnly) return;
    setUserClosedAll(false);
    setFolderMenuOpen(false);
    postToHost({ type: 'terminalCreate', payload: cwd ? { cwd } : {} });
  };

  const selectTerminal = (id: string) => {
    clearTerminalUnread(id);
    if (splitSession && terminalFocusedSide === 'secondary' && id !== activeId) {
      setTerminalSplit(id);
      return;
    }
    if (splitSession && id === splitSession.id) {
      setTerminalFocusedSide('secondary');
      return;
    }
    setTerminalFocusedSide('primary');
    postToHost({ type: 'terminalSelect', payload: { id } });
  };

  const requestCloseSession = (session: TerminalSessionView) => {
    if (session.running && session.busy) {
      setPendingClose({ kind: 'single', session });
      return;
    }
    if (terminal.sessions.length <= 1) {
      setUserClosedAll(true);
    }
    postToHost({ type: 'terminalClose', payload: { id: session.id } });
  };

  const requestCloseAll = () => {
    const busyCount = terminal.sessions.filter((s) => s.running && s.busy).length;
    if (busyCount > 0) {
      setPendingClose({ kind: 'all', busyCount });
      return;
    }
    setUserClosedAll(true);
    postToHost({ type: 'terminalCloseAll', payload: {} });
  };

  const requestCloseOthers = (keepId: string) => {
    for (const s of terminal.sessions) {
      if (s.id !== keepId) {
        postToHost({ type: 'terminalClose', payload: { id: s.id } });
      }
    }
  };

  const startRename = (session: TerminalSessionView) => {
    if (remoteReadOnly) return;
    setRenamingId(session.id);
    setRenameDraft(session.customTitle ?? session.title);
  };

  const commitRename = () => {
    if (!renamingId) return;
    const id = renamingId;
    const title = renameDraft.trim();
    setRenamingId(null);
    postToHost({ type: 'terminalRename', payload: { id, title } });
  };

  const toggleSplit = (targetId?: string) => {
    if (splitSession && !targetId) {
      setTerminalSplit(undefined);
      return;
    }
    if (targetId && targetId !== activeId) {
      setTerminalSplit(targetId);
      setTerminalFocusedSide('secondary');
      return;
    }
    const candidate = terminal.sessions.find((s) => s.id !== activeId);
    if (candidate) {
      setTerminalSplit(candidate.id);
      setTerminalFocusedSide('secondary');
    } else if (!remoteReadOnly) {
      // 只有一个终端时，先新建一个并自动切过去
      createNew();
    }
  };

  const handleAskAgent = useCallback((selection: string, session: TerminalSessionView) => {
    const quoted = formatTerminalSelectionQuote(selection, { title: session.title, cwd: session.cwd });
    if (!quoted) return;
    setActiveModule('sessions');
    requestPrefill(quoted, 'append');
  }, []);

  if (terminal.sessions.length === 0) {
    if (!remoteReadOnly && !userClosedAll) {
      return (
        <div
          className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 bg-canvas px-5 py-8 text-center text-body-sm text-ink-3"
          data-testid="terminal-starting"
        >
          <SpinnerIcon className="size-4 text-accent-ink" />
          <span>{t('wb.terminal.starting')}</span>
        </div>
      );
    }
    return (
      <div
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3.5 px-5 py-8 text-center"
        data-testid="terminal-empty"
      >
        <div
          className="relative w-44 max-w-full overflow-hidden rounded-2xl border border-line/70 shadow-raised"
          aria-hidden="true"
        >
          <img
            src={emptyTerminalIllustration}
            alt=""
            draggable={false}
            className="block aspect-video w-full select-none object-cover"
          />
          <div className="pointer-events-none absolute inset-0 rounded-2xl ring-1 ring-inset ring-white/12" />
        </div>
        <div className="space-y-1">
          <p className="text-body font-medium text-ink">{t('wb.terminal.emptyTitle')}</p>
          <p className="max-w-64 text-body-sm leading-relaxed text-ink-3">{t('wb.terminal.emptyDesc')}</p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            disabled={remoteReadOnly}
            data-testid="terminal-start-btn"
            onClick={() => createNew()}
          >
            <TerminalIcon className="size-3.5" />
            <span>{t('wb.terminal.start')}</span>
          </Button>
          {!remoteReadOnly && folderOptions.length > 1 ? (
            <Popover open={folderMenuOpen} onOpenChange={setFolderMenuOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-sm"
                  aria-label={t('wb.terminal.chooseFolder')}
                  title={t('wb.terminal.chooseFolder')}
                >
                  <ChevronDownIcon className="size-3.5" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="center" className="w-64 p-1.5">
                <div className="flex flex-col gap-0.5">
                  {folderOptions.map((item) => (
                    <Button
                      key={item.path}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="w-full justify-between gap-2 font-normal"
                      onClick={() => createNew(item.path)}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <FolderIcon className="size-3.5 shrink-0 text-ink-3" />
                        <span className="truncate">{item.name}</span>
                      </span>
                      {item.current ? (
                        <span className="shrink-0 text-micro text-ink-3">{t('wb.terminal.currentFolder')}</span>
                      ) : null}
                    </Button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
      </div>
    );
  }

  const tabBar = (
    <TerminalTabBar
      sessions={terminal.sessions}
      activeId={activeId}
      splitSessionId={splitSession?.id}
      focusedId={focusedId}
      unreadIds={terminalUnreadIds}
      remoteReadOnly={remoteReadOnly}
      searchOpen={searchOpen}
      renamingId={renamingId}
      renameDraft={renameDraft}
      renameComposingRef={renameComposingRef}
      folderOptions={folderOptions}
      folderMenuOpen={folderMenuOpen}
      onFolderMenuOpenChange={setFolderMenuOpen}
      onRenameDraftChange={setRenameDraft}
      onCommitRename={commitRename}
      onCancelRename={() => setRenamingId(null)}
      onStartRename={startRename}
      onSelectTerminal={selectTerminal}
      onCreateNew={createNew}
      onToggleSearch={() => setSearchOpen((v) => !v)}
      onToggleSplit={toggleSplit}
      onRequestCloseSession={requestCloseSession}
      onRequestCloseOthers={requestCloseOthers}
      onRequestCloseAll={requestCloseAll}
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="terminal-view">
      {!embedded ? (
        <div className="flex shrink-0 items-center border-b border-sidebar-border bg-sidebar pr-1.5 [&>*:first-child]:min-w-0 [&>*:first-child]:flex-1 [&>*:first-child]:border-b-0">
          {tabBar}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="terminal-dock-split-btn"
            aria-label={t('split.dockToSplit')}
            title={t('split.dockToSplit')}
            className="shrink-0 text-ink-3 hover:text-ink"
            onClick={() =>
              dockToSplitPane({
                kind: 'terminal',
                ...(activeId ? { terminalId: activeId } : {}),
              })
            }
          >
            <ColumnsIcon className="size-3.5" />
          </Button>
        </div>
      ) : (
        tabBar
      )}

      {remoteReadOnly ? (
        <div className="shrink-0 border-b border-line bg-field px-2.5 py-1 text-caption text-ink-3">
          {t('wb.terminal.readOnly')}
        </div>
      ) : null}

      {/* 主终端画布区（支持单窗格或左右水平分屏） */}
      <div className={cn('flex min-h-0 flex-1 overflow-hidden', splitSession && 'divide-x divide-line')}>
        {activeSession ? (
          <TerminalPane
            session={activeSession}
            remoteReadOnly={remoteReadOnly}
            fontSize={fontSize}
            lineHeight={lineHeight}
            fontFamily={fontFamily}
            focused={!splitSession || terminalFocusedSide === 'primary'}
            isPrimary
            isSplit={Boolean(splitSession)}
            searchOpen={searchOpen && (!splitSession || terminalFocusedSide === 'primary')}
            onRequestSearch={() => {
              setTerminalFocusedSide('primary');
              setSearchOpen(true);
            }}
            onCloseSearch={() => setSearchOpen(false)}
            onFocusPane={() => setTerminalFocusedSide('primary')}
            onAskAgent={handleAskAgent}
          />
        ) : null}

        {splitSession ? (
          <TerminalPane
            session={splitSession}
            remoteReadOnly={remoteReadOnly}
            fontSize={fontSize}
            lineHeight={lineHeight}
            fontFamily={fontFamily}
            focused={terminalFocusedSide === 'secondary'}
            isPrimary={false}
            isSplit
            searchOpen={searchOpen && terminalFocusedSide === 'secondary'}
            onRequestSearch={() => {
              setTerminalFocusedSide('secondary');
              setSearchOpen(true);
            }}
            onCloseSearch={() => setSearchOpen(false)}
            onFocusPane={() => setTerminalFocusedSide('secondary')}
            onAskAgent={handleAskAgent}
          />
        ) : null}
      </div>

      {/* 关闭正在运行前台命令的终端二次确认弹窗 */}
      <Dialog open={pendingClose !== null} onOpenChange={(open) => !open && setPendingClose(null)}>
        <DialogContent className="sm:max-w-[380px]" data-testid="terminal-close-busy-dialog">
          <DialogHeader>
            <DialogTitle className="text-heading-sm">{t('wb.terminal.closeBusyTitle')}</DialogTitle>
            <DialogDescription className="text-body-sm leading-relaxed">
              {pendingClose?.kind === 'single'
                ? t('wb.terminal.closeBusyDesc', pendingClose.session.title)
                : pendingClose?.kind === 'all'
                  ? t('wb.terminal.closeAllBusyDesc', pendingClose.busyCount)
                  : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setPendingClose(null)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="terminal-close-busy-confirm"
              onClick={() => {
                const target = pendingClose;
                setPendingClose(null);
                if (!target) return;
                if (target.kind === 'single') {
                  if (terminal.sessions.length <= 1) setUserClosedAll(true);
                  postToHost({ type: 'terminalClose', payload: { id: target.session.id } });
                } else {
                  setUserClosedAll(true);
                  postToHost({ type: 'terminalCloseAll', payload: {} });
                }
              }}
            >
              {t('wb.terminal.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
