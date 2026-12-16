import { useCallback, useEffect, useRef, useState } from 'react';
import '@xterm/xterm/css/xterm.css';
import type { TerminalSessionView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { useT } from '../../../i18n.ts';
import { searchTerminalBuffer, type TerminalSearchMatch } from '../../../lib/terminalSearch.ts';
import { cn } from '../../../lib/utils.ts';
import {
  clearTerminalUnread,
  setRightPanelTab,
  setTerminalSplit,
} from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { getDesktopNativeBrowser, launchBrowserPreferNative } from '../browser/useDesktopNativeBrowser.ts';
import {
  CloseIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  RefreshIcon,
  SearchIcon,
  SparklesIcon,
  TrashIcon,
} from '../../icons.tsx';
import { TerminalSearchBar } from './TerminalSearchBar.tsx';
import {
  copyXtermSelection,
  fitXtermInstance,
  mountXtermInstance,
  pasteClipboardToXterm,
  unmountXtermInstance,
  updateXtermInstanceHooks,
  type ManagedXtermInstance,
  type XtermMountHooks,
} from './xtermRegistry.ts';

export interface TerminalPaneProps {
  readonly session: TerminalSessionView;
  readonly remoteReadOnly: boolean;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly fontFamily: string;
  readonly focused: boolean;
  readonly isPrimary: boolean;
  readonly isSplit: boolean;
  readonly searchOpen: boolean;
  readonly onRequestSearch: (initialQuery?: string) => void;
  readonly onCloseSearch: () => void;
  readonly onFocusPane: () => void;
  readonly onAskAgent: (selection: string, session: TerminalSessionView) => void;
}

export function TerminalPane({
  session,
  remoteReadOnly,
  fontSize,
  lineHeight,
  fontFamily,
  focused,
  isPrimary,
  isSplit,
  searchOpen,
  onRequestSearch,
  onCloseSearch,
  onFocusPane,
  onAskAgent,
}: TerminalPaneProps) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const instRef = useRef<ManagedXtermInstance | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [selectionText, setSelectionText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [matches, setMatches] = useState<readonly TerminalSearchMatch[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [invalidRegex, setInvalidRegex] = useState(false);

  const sessionRef = useRef(session);
  sessionRef.current = session;
  const onRequestSearchRef = useRef(onRequestSearch);
  onRequestSearchRef.current = onRequestSearch;
  const onAskAgentRef = useRef(onAskAgent);
  onAskAgentRef.current = onAskAgent;

  const sessionId = session.id;

  const buildHooks = useCallback(
    (): XtermMountHooks => ({
      remoteReadOnly,
      fontSize,
      lineHeight,
      fontFamily,
      focused,
      onRequestSearch: () => onRequestSearchRef.current(),
      onAskSelection: (sel) => onAskAgentRef.current(sel, sessionRef.current),
      onSelectionChange: (sel) => setSelectionText(sel),
    }),
    [remoteReadOnly, fontSize, lineHeight, fontFamily, focused],
  );

  const focusMatch = useCallback((list: readonly TerminalSearchMatch[], index: number) => {
    const xterm = instRef.current?.term;
    if (!xterm || list.length === 0) return;
    const clamped = ((index % list.length) + list.length) % list.length;
    setActiveMatchIdx(clamped);
    const target = list[clamped];
    if (!target) return;
    if (typeof xterm.scrollToLine === 'function') {
      xterm.scrollToLine(Math.max(0, target.row - 2));
    }
    if (typeof xterm.select === 'function') {
      xterm.select(target.col, target.row, target.length);
    }
  }, []);

  const runSearch = useCallback(
    (q: string, cs: boolean, rx: boolean, jumpToFirst: boolean) => {
      const xterm = instRef.current?.term as unknown as {
        buffer?: { active?: Parameters<typeof searchTerminalBuffer>[0] };
      } | null;
      if (!xterm || !q) {
        setMatches([]);
        setActiveMatchIdx(0);
        setInvalidRegex(false);
        return;
      }
      const res = searchTerminalBuffer(xterm.buffer?.active, q, { caseSensitive: cs, regex: rx });
      setInvalidRegex(Boolean(res.invalidRegex));
      setMatches(res.matches);
      if (res.matches.length > 0 && jumpToFirst) {
        // 默认优先跳到最靠近底部的最新命中，符合终端查日志习惯
        focusMatch(res.matches, res.matches.length - 1);
      } else if (res.matches.length === 0) {
        setActiveMatchIdx(0);
      }
    },
    [focusMatch],
  );

  // 打开搜索栏时自动聚焦，并用当前短选区预填关键词
  useEffect(() => {
    if (!searchOpen) return;
    const xterm = instRef.current?.term;
    const sel = typeof xterm?.getSelection === 'function' ? xterm.getSelection().trim() : '';
    if (sel && !sel.includes('\n') && sel.length <= 120) {
      setSearchQuery(sel);
      runSearch(sel, caseSensitive, useRegex, true);
    } else if (searchQuery) {
      runSearch(searchQuery, caseSensitive, useRegex, false);
    }
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen) return;
    runSearch(searchQuery, caseSensitive, useRegex, true);
  }, [searchQuery, caseSensitive, useRegex, searchOpen, runSearch]);

  // 挂载/切换会话：从 xtermRegistry 复用活体实例，不销毁重放
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !sessionId) return;

    const inst = mountXtermInstance(sessionId, el, buildHooks());
    instRef.current = inst;

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (resizeTimer) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => fitXtermInstance(inst), 40);
          })
        : undefined;
    ro?.observe(el);

    return () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      ro?.disconnect();
      unmountXtermInstance(sessionId, el);
      instRef.current = null;
      setSelectionText('');
    };
  }, [sessionId]);

  // 外观、字号、只读与聚焦钩子变更时就地热更新，不重建终端实例
  useEffect(() => {
    if (!sessionId) return;
    updateXtermInstanceHooks(sessionId, buildHooks());
  }, [sessionId, buildHooks]);

  const handleCopySelection = () => {
    if (instRef.current) copyXtermSelection(instRef.current);
  };

  const handlePaste = () => {
    if (instRef.current) pasteClipboardToXterm(instRef.current);
  };

  const handleSelectAll = () => {
    const xterm = instRef.current?.term;
    if (typeof xterm?.selectAll === 'function') {
      xterm.selectAll();
    }
  };

  const handleSendSelectionToAgent = () => {
    const xterm = instRef.current?.term;
    const sel =
      selectionText ||
      (typeof xterm?.getSelection === 'function' ? xterm.getSelection().trim() : '');
    if (!sel) return;
    onAskAgent(sel, session);
    if (typeof xterm?.clearSelection === 'function') {
      xterm.clearSelection();
    }
    setSelectionText('');
  };

  const closeSearchBar = () => {
    onCloseSearch();
    if (!remoteReadOnly) {
      instRef.current?.term.focus();
    }
  };

  return (
    <div
      className={cn(
        'relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas',
        isSplit && focused && 'ring-1 ring-inset ring-accent/40',
      )}
      onMouseDown={() => {
        onFocusPane();
        clearTerminalUnread(sessionId);
      }}
    >
      {/* 分屏时展示窗格精简标题条，明确当前聚焦的终端 */}
      {isSplit ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-inset/60 px-2.5 py-1 text-caption">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                !session.running
                  ? session.exitCode
                    ? 'bg-err'
                    : 'bg-ink-4'
                  : session.busy
                    ? 'animate-pulse bg-green'
                    : 'bg-green/70',
              )}
            />
            <span className={cn('truncate', focused ? 'font-medium text-ink' : 'text-ink-3')}>
              {session.title}
            </span>
          </div>
          {!isPrimary ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('wb.terminal.unsplit')}
              title={t('wb.terminal.unsplit')}
              onClick={() => setTerminalSplit(undefined)}
              className="text-ink-3 hover:text-ink"
            >
              <CloseIcon className="size-3" />
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* 探测到本地开发服务器 URL 时提供一键在内置浏览器打开 */}
      {session.detectedUrl ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b border-line/60 bg-field/60 px-2.5 py-1 text-caption"
          data-testid="terminal-detected-url-bar"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-2">
            <GlobeIcon className="size-3 shrink-0 text-accent-ink" />
            <span className="truncate font-mono">{session.detectedUrl}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="terminal-open-detected-url"
            className="shrink-0 gap-1 px-2 text-caption text-accent-ink hover:bg-hover"
            onClick={() => {
              if (!session.detectedUrl) return;
              setRightPanelTab('browser');
              if (getDesktopNativeBrowser()) {
                void launchBrowserPreferNative({ url: session.detectedUrl });
              } else {
                postToHost({ type: 'browserLaunch', payload: { url: session.detectedUrl } });
              }
            }}
          >
            <ExternalLinkIcon className="size-3" />
            <span>{t('wb.terminal.openInBrowser', session.detectedUrl)}</span>
          </Button>
        </div>
      ) : null}

      {/* 终端内浮动查找栏（Cmd+F / Ctrl+Shift+F） */}
      {searchOpen ? (
        <TerminalSearchBar
          inputRef={searchInputRef}
          query={searchQuery}
          caseSensitive={caseSensitive}
          useRegex={useRegex}
          invalidRegex={invalidRegex}
          matchCount={matches.length}
          activeMatchIdx={activeMatchIdx}
          onQueryChange={setSearchQuery}
          onToggleCaseSensitive={() => setCaseSensitive((v) => !v)}
          onToggleRegex={() => setUseRegex((v) => !v)}
          onPrev={() => focusMatch(matches, activeMatchIdx - 1)}
          onNext={() => focusMatch(matches, activeMatchIdx + 1)}
          onClose={closeSearchBar}
        />
      ) : null}

      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={containerRef}
            className="min-h-0 flex-1 overflow-hidden p-1.5"
            data-testid={isPrimary ? 'terminal-canvas' : 'terminal-canvas-secondary'}
            onMouseDown={() => {
              if (!remoteReadOnly) instRef.current?.term.focus();
            }}
          />
        </ContextMenuTrigger>
        <ContextMenuContent className="w-48">
          <ContextMenuItem disabled={!selectionText} onSelect={handleCopySelection}>
            <CopyIcon className="size-3.5" />
            <span>{t('wb.terminal.copy')}</span>
          </ContextMenuItem>
          <ContextMenuItem disabled={remoteReadOnly} onSelect={handlePaste}>
            <span>{t('wb.terminal.paste')}</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onRequestSearch()}>
            <SearchIcon className="size-3.5" />
            <span>{t('wb.terminal.search')}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={handleSelectAll}>
            <span>{t('wb.terminal.selectAll')}</span>
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => postToHost({ type: 'terminalClear', payload: { id: sessionId } })}>
            <TrashIcon className="size-3.5" />
            <span>{t('wb.terminal.clear')}</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem disabled={!selectionText} onSelect={handleSendSelectionToAgent}>
            <SparklesIcon className="size-3.5 text-accent-ink" />
            <span>{t('wb.terminal.askAgent')}</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {/* 选中文本时展示浮动「发给智能体」胶囊按钮 */}
      {selectionText ? (
        <div className="pointer-events-auto absolute right-3 bottom-3 z-20">
          <Button
            type="button"
            size="xs"
            data-testid="terminal-ask-agent-btn"
            className="gap-1.5 rounded-full shadow-raised"
            onClick={handleSendSelectionToAgent}
          >
            <SparklesIcon className="size-3" />
            <span>{t('wb.terminal.askAgent')}</span>
          </Button>
        </div>
      ) : null}

      {/* 进程已退出底部提示条，支持一键重启 */}
      {!session.running ? (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-t border-line bg-field/80 px-3 py-1.5 text-caption text-ink-2"
          data-testid="terminal-exited-banner"
        >
          <span>{t('wb.terminal.exitedBanner', session.exitCode ?? 0)}</span>
          {!remoteReadOnly ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="terminal-exited-restart-btn"
              onClick={() => postToHost({ type: 'terminalRestart', payload: { id: sessionId } })}
            >
              <RefreshIcon className="size-3" />
              <span>{t('wb.terminal.restart')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
