/**
 * 右侧栏「终端」标签页（参考 Kettu features/terminal 升级）：
 * - 懒加载 `@xterm/xterm` + `@xterm/addon-fit`，完全离线打包并随 CSS 语义变量自动适配明暗主题与 OKLCH 预设；
 * - 支持多终端标签、双击/右键内联重命名、后台新输出未读点、前台命令忙态指示、关闭忙终端二次确认；
 * - 支持水平分屏（同时查看/操作两个终端）、目录选择器新建终端、本地 dev-server URL 一键在内置浏览器打开；
 * - 内置零依赖终端查找栏（Cmd+F / Ctrl+Shift+F，区分大小写 + 正则 + 命中计数与上下跳转）；
 * - 支持选区浮动「发给智能体」（Mod+L）与完整右键菜单（复制/粘贴/查找/全选/清屏/发给智能体）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import emptyTerminalIllustration from '../../assets/illustrations/empty-terminal.jpg?inline';
import { useT } from '../../i18n.ts';
import {
  formatTerminalSelectionQuote,
  searchTerminalBuffer,
  type TerminalSearchMatch,
} from '../../lib/terminalSearch.ts';
import { cn } from '../../lib/utils.ts';
import {
  clearTerminalUnread,
  ensureTerminalStartedForTab,
  getTerminalBuffer,
  requestPrefill,
  setActiveModule,
  setRightPanelTab,
  setTerminalFocusedSide,
  setTerminalSplit,
  subscribeTerminalOutput,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  CaseSensitiveIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderIcon,
  GlobeIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  RegexIcon,
  SearchIcon,
  SparklesIcon,
  SpinnerIcon,
  SplitHorizontalIcon,
  TerminalIcon,
  TrashIcon,
} from '../icons.tsx';

export function resolveCssColorForXterm(raw: string, fallback: string): string {
  const value = raw.trim();
  if (!value) return fallback;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(value) || /^rgba?\(/iu.test(value)) {
    return value;
  }
  if (typeof document === 'undefined') return fallback;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return fallback;
    ctx.clearRect(0, 0, 1, 1);
    // 先将 fillStyle 置为透明：Canvas 2D 默认是 #000000，若 value 无效或不被引擎支持，赋值会被静默忽略
    ctx.fillStyle = 'rgba(0, 0, 0, 0)';
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (!a) return fallback;
    if (a === 255) {
      return `#${[r, g, b].map((n) => (n ?? 0).toString(16).padStart(2, '0')).join('')}`;
    }
    return `rgba(${r ?? 0}, ${g ?? 0}, ${b ?? 0}, ${Math.round((a / 255) * 1_000) / 1_000})`;
  } catch {
    return fallback;
  }
}

/**
 * 为 `@xterm/xterm` DOM 渲染器动态创建的 `<style>` 标签自动注入页面 CSP `nonce`，
 * 使其在 VS Code Webview 严格 CSP（无 `'unsafe-inline'`）下正常生效（闪烁竖线光标、256 色 ANSI 与选区高亮）。
 */
export function createNonceDocumentOverride(): Document | undefined {
  if (typeof document === 'undefined') return undefined;
  let nonce = '';
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[nonce]')) {
    const candidate = script.nonce || script.getAttribute('nonce') || '';
    if (candidate) {
      nonce = candidate;
      break;
    }
  }
  if (!nonce) return undefined;
  return new Proxy(document, {
    get(target, prop) {
      if (prop === 'createElement') {
        return (tagName: string, options?: ElementCreationOptions) => {
          const el = target.createElement(tagName, options);
          if (tagName.toLowerCase() === 'style') {
            el.setAttribute('nonce', nonce);
          }
          return el;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

function readXtermTheme(): Record<string, string> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { background: '#1b1d24', foreground: '#eef1f7', cursor: '#346bf1' };
  }
  const dark = document.documentElement.classList.contains('dark');
  const style = getComputedStyle(document.documentElement);
  const get = (name: string, fallback: string) =>
    resolveCssColorForXterm(style.getPropertyValue(name), fallback);
  return {
    background: get('--canvas', dark ? '#1b1d24' : '#fcfcfc'),
    foreground: get('--ink', dark ? '#eef1f7' : '#27272a'),
    cursor: get('--accent', dark ? '#346bf1' : '#1b4ed8'),
    cursorAccent: get('--canvas', dark ? '#1b1d24' : '#fcfcfc'),
    selectionBackground: get('--accent-tint', dark ? 'rgba(52,107,241,0.22)' : 'rgba(27,78,216,0.14)'),
    black: get('--ansi-black', dark ? '#27272a' : '#18181b'),
    red: get('--ansi-red', dark ? '#ef4444' : '#dc2626'),
    green: get('--ansi-green', dark ? '#22c55e' : '#15803d'),
    yellow: get('--ansi-yellow', dark ? '#eab308' : '#a16207'),
    blue: get('--ansi-blue', dark ? '#3b82f6' : '#1d4ed8'),
    magenta: get('--ansi-magenta', dark ? '#a855f7' : '#9333ea'),
    cyan: get('--ansi-cyan', dark ? '#06b6d4' : '#0e7490'),
    white: get('--ansi-white', dark ? '#e4e4e7' : '#52525b'),
  };
}

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent || '');
}

function buildTerminalTooltip(
  session: TerminalSessionView,
  unread: boolean,
  labels: {
    readonly busy: string;
    readonly unread: string;
    readonly idle: string;
    readonly exited: (code: number) => string;
  },
): string {
  const parts: string[] = [session.title];
  if (session.customTitle && session.autoTitle && session.autoTitle !== session.customTitle) {
    parts.push(session.autoTitle);
  }
  const statusText = !session.running
    ? labels.exited(session.exitCode ?? 0)
    : session.busy
      ? labels.busy
      : unread
        ? labels.unread
        : labels.idle;
  parts.push(statusText);
  if (session.cwd) parts.push(session.cwd);
  return parts.join(' · ');
}

interface TerminalPaneProps {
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

function TerminalPane({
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
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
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

  const focusMatch = useCallback((list: readonly TerminalSearchMatch[], index: number) => {
    const xterm = termRef.current;
    if (!xterm || list.length === 0) return;
    const clamped = ((index % list.length) + list.length) % list.length;
    setActiveMatchIdx(clamped);
    const target = list[clamped]!;
    if (typeof xterm.scrollToLine === 'function') {
      xterm.scrollToLine(Math.max(0, target.row - 2));
    }
    if (typeof xterm.select === 'function') {
      xterm.select(target.col, target.row, target.length);
    }
  }, []);

  const runSearch = useCallback(
    (q: string, cs: boolean, rx: boolean, jumpToFirst: boolean) => {
      const xterm = termRef.current as unknown as { buffer?: { active?: Parameters<typeof searchTerminalBuffer>[0] } } | null;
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
    const xterm = termRef.current;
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

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !sessionId) return;

    const docOverride = createNonceDocumentOverride();
    const xterm = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      cursorWidth: 2,
      cursorInactiveStyle: 'bar',
      fontSize,
      lineHeight,
      fontFamily,
      scrollback: 10_000,
      convertEol: true,
      rightClickSelectsWord: false,
      theme: readXtermTheme(),
      disableStdin: remoteReadOnly,
      ...(docOverride ? { documentOverride: docOverride } : {}),
    });
    const fitAddon = new FitAddon();
    xterm.loadAddon(fitAddon);
    xterm.open(el);

    if (typeof xterm.attachCustomKeyEventHandler === 'function') {
      xterm.attachCustomKeyEventHandler((ev: KeyboardEvent) => {
        if (ev.type !== 'keydown') return true;
        const mac = isMacPlatform();
        const key = ev.key.toLowerCase();
        // 查找：macOS Cmd+F，Win/Linux Ctrl+Shift+F（保留 Ctrl+F 给 shell 行编辑）
        if ((mac && ev.metaKey && !ev.ctrlKey && !ev.altKey && key === 'f') || (!mac && ev.ctrlKey && ev.shiftKey && !ev.altKey && key === 'f')) {
          ev.preventDefault();
          onRequestSearchRef.current();
          return false;
        }
        // Mod+L：将选中终端输出发送给智能体
        if ((mac ? ev.metaKey : ev.ctrlKey) && !ev.altKey && key === 'l') {
          const sel = typeof xterm.getSelection === 'function' ? xterm.getSelection().trim() : '';
          if (sel) {
            ev.preventDefault();
            onAskAgentRef.current(sel, sessionRef.current);
            if (typeof xterm.clearSelection === 'function') xterm.clearSelection();
            return false;
          }
        }
        // Ctrl+Shift+C / Ctrl+Shift+V 复制与粘贴
        if (ev.ctrlKey && ev.shiftKey && !ev.altKey && key === 'c') {
          const sel = typeof xterm.getSelection === 'function' ? xterm.getSelection() : '';
          if (sel) {
            void navigator.clipboard?.writeText(sel).catch(() => undefined);
          }
          return false;
        }
        if (ev.ctrlKey && ev.shiftKey && !ev.altKey && key === 'v' && !remoteReadOnly) {
          void navigator.clipboard
            ?.readText()
            .then((text) => {
              if (text) postToHost({ type: 'terminalInput', payload: { id: sessionId, data: text } });
            })
            .catch(() => undefined);
          return false;
        }
        return true;
      });
    }

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const safeFit = () => {
      try {
        fitAddon.fit();
        if (!remoteReadOnly && xterm.cols >= 20 && xterm.rows >= 5) {
          postToHost({
            type: 'terminalResize',
            payload: { id: sessionId, cols: xterm.cols, rows: xterm.rows },
          });
        }
      } catch {
        // 容器隐藏或尺寸为 0 时忽略
      }
    };

    const existing = getTerminalBuffer(sessionId);
    if (existing) {
      xterm.write(existing);
    } else {
      postToHost({ type: 'terminalSelect', payload: { id: sessionId } });
    }

    const inputDisp = xterm.onData((data) => {
      if (remoteReadOnly) return;
      postToHost({ type: 'terminalInput', payload: { id: sessionId, data } });
    });

    const selectionDisp =
      typeof xterm.onSelectionChange === 'function'
        ? xterm.onSelectionChange(() => {
            const nextSel = typeof xterm.getSelection === 'function' ? xterm.getSelection().trim() : '';
            setSelectionText(nextSel);
          })
        : undefined;

    const unsubOutput = subscribeTerminalOutput((event) => {
      if (event.id !== sessionId) return;
      if (event.reset) {
        xterm.reset();
      }
      if (event.data) {
        xterm.write(event.data);
      }
    });

    const ro =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (resizeTimer) clearTimeout(resizeTimer);
            resizeTimer = setTimeout(safeFit, 40);
          })
        : undefined;
    ro?.observe(el);
    requestAnimationFrame(() => {
      safeFit();
      if (!remoteReadOnly && focused) {
        xterm.focus();
      }
    });

    const themeObserver =
      typeof MutationObserver === 'function'
        ? new MutationObserver(() => {
            xterm.options.theme = readXtermTheme();
          })
        : undefined;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme-preset', 'data-high-contrast'],
    });

    termRef.current = xterm;
    fitRef.current = fitAddon;

    return () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      themeObserver?.disconnect();
      ro?.disconnect();
      unsubOutput();
      selectionDisp?.dispose();
      inputDisp.dispose();
      xterm.dispose();
      termRef.current = null;
      fitRef.current = null;
      setSelectionText('');
    };
  }, [sessionId, remoteReadOnly, fontSize, lineHeight, fontFamily]);

  const handleCopySelection = () => {
    const sel = typeof termRef.current?.getSelection === 'function' ? termRef.current.getSelection() : '';
    if (sel) {
      void navigator.clipboard?.writeText(sel).catch(() => undefined);
    }
  };

  const handlePaste = () => {
    if (remoteReadOnly) return;
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (text) postToHost({ type: 'terminalInput', payload: { id: sessionId, data: text } });
      })
      .catch(() => undefined);
  };

  const handleSelectAll = () => {
    if (typeof termRef.current?.selectAll === 'function') {
      termRef.current.selectAll();
    }
  };

  const handleSendSelectionToAgent = () => {
    const sel = selectionText || (typeof termRef.current?.getSelection === 'function' ? termRef.current.getSelection().trim() : '');
    if (!sel) return;
    onAskAgent(sel, session);
    if (typeof termRef.current?.clearSelection === 'function') {
      termRef.current.clearSelection();
    }
    setSelectionText('');
  };

  const closeSearchBar = () => {
    onCloseSearch();
    if (!remoteReadOnly) {
      termRef.current?.focus();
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
              postToHost({ type: 'browserLaunch', payload: { url: session.detectedUrl } });
              setRightPanelTab('browser');
            }}
          >
            <ExternalLinkIcon className="size-3" />
            <span>{t('wb.terminal.openInBrowser', session.detectedUrl)}</span>
          </Button>
        </div>
      ) : null}

      {/* 终端内浮动查找栏（Cmd+F / Ctrl+Shift+F） */}
      {searchOpen ? (
        <div
          className="absolute top-2 right-2 z-20 flex items-center gap-1 rounded-xl border border-line bg-surface/95 px-2 py-1 shadow-raised backdrop-blur-md"
          data-testid="terminal-search-bar"
        >
          <div className="relative flex items-center">
            <Input
              ref={searchInputRef}
              size="xs"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  closeSearchBar();
                } else if (e.key === 'Enter' || e.key === 'F3') {
                  e.preventDefault();
                  if (matches.length > 0) {
                    focusMatch(matches, e.shiftKey ? activeMatchIdx - 1 : activeMatchIdx + 1);
                  }
                }
              }}
              placeholder={t('wb.terminal.searchPlaceholder')}
              aria-label={t('wb.terminal.search')}
              data-testid="terminal-search-input"
              className={cn(
                'w-40 bg-field/80 pr-2 text-caption',
                invalidRegex && 'border-err focus-visible:ring-err/40',
              )}
            />
          </div>

          <Button
            type="button"
            variant={caseSensitive ? 'secondary' : 'ghost'}
            size="icon-xs"
            aria-label={t('wb.terminal.searchCaseSensitive')}
            title={t('wb.terminal.searchCaseSensitive')}
            aria-pressed={caseSensitive}
            data-testid="terminal-search-case"
            onClick={() => setCaseSensitive((v) => !v)}
          >
            <CaseSensitiveIcon className="size-3.5" />
          </Button>

          <Button
            type="button"
            variant={useRegex ? 'secondary' : 'ghost'}
            size="icon-xs"
            aria-label={t('wb.terminal.searchRegex')}
            title={t('wb.terminal.searchRegex')}
            aria-pressed={useRegex}
            data-testid="terminal-search-regex"
            onClick={() => setUseRegex((v) => !v)}
          >
            <RegexIcon className="size-3.5" />
          </Button>

          <span
            className={cn(
              'min-w-12 text-center font-mono text-micro tabular-nums',
              invalidRegex ? 'text-err' : 'text-ink-3',
            )}
            data-testid="terminal-search-count"
          >
            {invalidRegex
              ? t('wb.terminal.searchInvalidRegex')
              : !searchQuery
                ? ''
                : matches.length === 0
                  ? t('wb.terminal.searchNoMatch')
                  : `${activeMatchIdx + 1}/${matches.length}`}
          </span>

          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={matches.length === 0}
            aria-label={t('wb.terminal.searchPrev')}
            title={t('wb.terminal.searchPrev')}
            onClick={() => focusMatch(matches, activeMatchIdx - 1)}
          >
            <ChevronUpIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={matches.length === 0}
            aria-label={t('wb.terminal.searchNext')}
            title={t('wb.terminal.searchNext')}
            onClick={() => focusMatch(matches, activeMatchIdx + 1)}
          >
            <ChevronDownIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('common.close')}
            onClick={closeSearchBar}
          >
            <CloseIcon className="size-3" />
          </Button>
        </div>
      ) : null}

      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={containerRef}
            className="min-h-0 flex-1 overflow-hidden p-1.5"
            data-testid={isPrimary ? 'terminal-canvas' : 'terminal-canvas-secondary'}
            onMouseDown={() => {
              if (!remoteReadOnly) termRef.current?.focus();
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

type PendingCloseConfirm =
  | { readonly kind: 'single'; readonly session: TerminalSessionView }
  | { readonly kind: 'all'; readonly busyCount: number };

export default function TerminalView({ panelTabId }: { readonly panelTabId?: string } = {}) {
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
    terminal.sessions.find((s) => s.id === terminal.activeId) ?? terminal.sessions[0];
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
  const folderOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: { readonly path: string; readonly name: string; readonly current: boolean }[] = [];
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

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="terminal-view">
      {/* 顶部多终端标签与工具栏 */}
      <div className="flex shrink-0 items-center justify-between gap-1 border-b border-sidebar-border bg-sidebar px-2 py-1">
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {terminal.sessions.map((session) => {
            const isActive = session.id === activeId;
            const isSecondary = session.id === splitSession?.id;
            const unread = Boolean(terminalUnreadIds[session.id]);
            const isRenaming = renamingId === session.id;
            const tooltip = buildTerminalTooltip(session, unread, {
              busy: t('wb.terminal.statusBusy'),
              unread: t('wb.terminal.statusUnread'),
              idle: t('wb.terminal.statusIdle'),
              exited: (code) => t('wb.terminal.statusExited', code),
            });

            return (
              <ContextMenu key={session.id}>
                <ContextMenuTrigger asChild>
                  <div
                    title={tooltip}
                    data-testid={`terminal-tab-${session.id}`}
                    onMouseDown={(e) => {
                      if (e.button === 1) {
                        e.preventDefault();
                        requestCloseSession(session);
                      }
                    }}
                    className={cn(
                      'group flex shrink-0 items-center gap-1 rounded-chip px-2 py-0.5 text-caption transition-colors',
                      isActive || isSecondary
                        ? 'bg-surface font-medium text-ink shadow-hairline dark:bg-field'
                        : 'cursor-pointer text-ink-3 hover:bg-hover hover:text-ink',
                      isSecondary && 'ring-1 ring-inset ring-accent/35',
                    )}
                  >
                    {isRenaming ? (
                      <input
                        type="text"
                        autoFocus
                        value={renameDraft}
                        placeholder={t('wb.terminal.renamePlaceholder')}
                        data-testid={`terminal-rename-input-${session.id}`}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onCompositionStart={() => {
                          renameComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          renameComposingRef.current = false;
                        }}
                        onBlur={commitRename}
                        onKeyDown={(e) => {
                          if (renameComposingRef.current || e.nativeEvent.isComposing) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingId(null);
                          }
                        }}
                        className="w-28 rounded bg-field px-1 py-0 text-caption text-ink outline-none ring-1 ring-accent"
                      />
                    ) : (
                      <button
                        type="button"
                        className="flex items-center gap-1.5"
                        onClick={() => selectTerminal(session.id)}
                        onDoubleClick={() => startRename(session)}
                      >
                        <span
                          className={cn(
                            'size-1.5 rounded-full',
                            !session.running
                              ? session.exitCode
                                ? 'bg-err'
                                : 'bg-ink-4'
                              : session.busy
                                ? 'animate-pulse bg-green'
                                : unread
                                  ? 'bg-accent'
                                  : 'bg-green',
                          )}
                        />
                        <span className="max-w-28 truncate">{session.title}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={t('wb.terminal.close')}
                      className="inline-flex size-4 items-center justify-center rounded text-ink-3 opacity-60 hover:bg-hover-2 hover:text-ink hover:opacity-100"
                      onClick={() => requestCloseSession(session)}
                    >
                      <CloseIcon className="size-2.5" />
                    </button>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-48">
                  <ContextMenuItem disabled={remoteReadOnly} onSelect={() => startRename(session)}>
                    <PencilIcon className="size-3.5" />
                    <span>{t('wb.terminal.rename')}</span>
                  </ContextMenuItem>
                  {terminal.sessions.length > 1 && session.id !== activeId ? (
                    <ContextMenuItem onSelect={() => toggleSplit(session.id)}>
                      <SplitHorizontalIcon className="size-3.5" />
                      <span>{isSecondary ? t('wb.terminal.unsplit') : t('wb.terminal.split')}</span>
                    </ContextMenuItem>
                  ) : null}
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    disabled={remoteReadOnly}
                    onSelect={() => postToHost({ type: 'terminalRestart', payload: { id: session.id } })}
                  >
                    <RefreshIcon className="size-3.5" />
                    <span>{t('wb.terminal.restart')}</span>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => postToHost({ type: 'terminalClear', payload: { id: session.id } })}>
                    <TrashIcon className="size-3.5" />
                    <span>{t('wb.terminal.clear')}</span>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => requestCloseSession(session)}>
                    <CloseIcon className="size-3.5" />
                    <span>{t('wb.terminal.close')}</span>
                  </ContextMenuItem>
                  {terminal.sessions.length > 1 ? (
                    <>
                      <ContextMenuItem onSelect={() => requestCloseOthers(session.id)}>
                        <span>{t('wb.terminal.closeOthers')}</span>
                      </ContextMenuItem>
                      <ContextMenuItem variant="destructive" onSelect={requestCloseAll}>
                        <span>{t('wb.terminal.closeAll')}</span>
                      </ContextMenuItem>
                    </>
                  ) : null}
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={remoteReadOnly}
            aria-label={t('wb.terminal.new')}
            title={t('wb.terminal.new')}
            data-testid="terminal-new-btn"
            onClick={() => createNew()}
          >
            <PlusIcon className="size-3.5" />
          </Button>
          {!remoteReadOnly && folderOptions.length > 1 ? (
            <Popover open={folderMenuOpen} onOpenChange={setFolderMenuOpen}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('wb.terminal.chooseFolder')}
                  title={t('wb.terminal.chooseFolder')}
                  data-testid="terminal-folder-picker-btn"
                >
                  <ChevronDownIcon className="size-3" />
                </Button>
              </PopoverTrigger>
              <PopoverContent align="end" className="w-60 p-1.5">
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
          {focusedId ? (
            <>
              <Button
                type="button"
                variant={searchOpen ? 'secondary' : 'ghost'}
                size="icon-xs"
                aria-label={t('wb.terminal.search')}
                title={t('wb.terminal.search')}
                data-testid="terminal-search-toggle"
                onClick={() => setSearchOpen((v) => !v)}
              >
                <SearchIcon className="size-3.5" />
              </Button>
              {terminal.sessions.length > 1 ? (
                <Button
                  type="button"
                  variant={splitSession ? 'secondary' : 'ghost'}
                  size="icon-xs"
                  aria-label={splitSession ? t('wb.terminal.unsplit') : t('wb.terminal.split')}
                  title={splitSession ? t('wb.terminal.unsplit') : t('wb.terminal.split')}
                  data-testid="terminal-split-toggle"
                  onClick={() => toggleSplit()}
                >
                  <SplitHorizontalIcon className="size-3.5" />
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={remoteReadOnly}
                aria-label={t('wb.terminal.restart')}
                title={t('wb.terminal.restart')}
                onClick={() => postToHost({ type: 'terminalRestart', payload: { id: focusedId } })}
              >
                <RefreshIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t('wb.terminal.clear')}
                title={t('wb.terminal.clear')}
                onClick={() => postToHost({ type: 'terminalClear', payload: { id: focusedId } })}
              >
                <TrashIcon className="size-3.5" />
              </Button>
            </>
          ) : null}
        </div>
      </div>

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
