/**
 * 内置浏览器开发者工具面板（BrowserDevTools）：
 * - 统一承载 Elements（DOM 检查与样式实时编辑）、Console（控制台日志与 JS 交互）与 Network（网络请求与响应体查看）；
 * - 支持底部 / 左侧 / 右侧三种停靠位置，并跟随面板宽度自适应布局。
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import type { BrowserConsoleEntry, BrowserDomElement, BrowserNetworkEntry } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import type { BrowserConsoleObjectEvent, BrowserNetworkBodyEvent } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BrowserConsole } from './BrowserConsole.tsx';
import { BrowserElements } from './BrowserElements.tsx';
import {
  CheckIcon,
  CloseIcon,
  CodeIcon,
  CopyIcon,
  InspectIcon,
  NetworkIcon,
  PanelBottomIcon,
  PanelRightIcon,
  SearchIcon,
  SidebarIcon,
  TerminalIcon,
  TrashIcon,
} from '../icons.tsx';

export type BrowserDevToolsTab = 'elements' | 'console' | 'network';
export type BrowserDevToolsDock = 'bottom' | 'left' | 'right';

type NetworkTypeFilter = 'all' | 'fetch' | 'doc' | 'js' | 'css' | 'img';
type NetworkDetailTab = 'headers' | 'payload' | 'response';

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms < 0) return '—';
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function shortUrlName(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments.at(-1) || parsed.hostname;
    return parsed.search ? `${last}${parsed.search}` : last;
  } catch {
    return rawUrl;
  }
}

function matchNetworkType(entry: BrowserNetworkEntry, filter: NetworkTypeFilter): boolean {
  if (filter === 'all') return true;
  const rt = entry.resourceType.toLowerCase();
  if (filter === 'fetch') return rt === 'fetch' || rt === 'xhr';
  if (filter === 'doc') return rt === 'document';
  if (filter === 'js') return rt === 'script';
  if (filter === 'css') return rt === 'stylesheet';
  if (filter === 'img') return rt === 'image' || rt === 'media' || rt === 'font';
  return true;
}

function buildCurlCommand(entry: BrowserNetworkEntry): string {
  const esc = (s: string) => `'${s.replace(/'/gu, "'\\''")}'`;
  const parts = [`curl -X ${entry.method} ${esc(entry.url)}`];
  if (entry.requestHeaders) {
    for (const [k, v] of Object.entries(entry.requestHeaders)) {
      if (k.startsWith(':')) continue;
      parts.push(`-H ${esc(`${k}: ${v}`)}`);
    }
  }
  if (entry.postData) {
    parts.push(`--data-raw ${esc(entry.postData)}`);
  }
  return parts.join(' \\\n  ');
}

function formatMaybeJson(raw?: string): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export interface BrowserDevToolsProps {
  readonly tab: BrowserDevToolsTab;
  readonly onTabChange: (tab: BrowserDevToolsTab) => void;
  readonly dock: BrowserDevToolsDock;
  readonly onDockChange: (dock: BrowserDevToolsDock) => void;
  readonly onClose: () => void;
  readonly size: number;
  readonly running: boolean;
  readonly readOnly: boolean;
  readonly inspectMode: boolean;
  readonly onToggleInspect: () => void;
  readonly selectedElement?: BrowserDomElement;
  readonly pageUrl?: string;
  readonly pageTitle?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly highlightVisible: boolean;
  readonly onToggleHighlight: () => void;
  readonly consoleLogs: readonly BrowserConsoleEntry[];
  readonly preserveConsoleLog?: boolean;
  readonly consoleObjects?: Readonly<Record<string, BrowserConsoleObjectEvent>>;
  readonly onRequestConsoleObject?: (objectId: string) => void;
  readonly networkRequests: readonly BrowserNetworkEntry[];
  readonly networkBodies: Readonly<Record<string, BrowserNetworkBodyEvent>>;
}

export function BrowserDevTools({
  tab,
  onTabChange,
  dock,
  onDockChange,
  onClose,
  size,
  running,
  readOnly,
  inspectMode,
  onToggleInspect,
  selectedElement,
  pageUrl,
  pageTitle,
  viewport,
  highlightVisible,
  onToggleHighlight,
  consoleLogs,
  preserveConsoleLog = false,
  consoleObjects = EMPTY_CONSOLE_OBJECTS,
  onRequestConsoleObject = NOOP_REQUEST_CONSOLE_OBJECT,
  networkRequests,
  networkBodies,
}: BrowserDevToolsProps) {
  const t = useT();
  const errorCount = consoleLogs.filter((entry) => entry.level === 'error').length;
  const warnCount = consoleLogs.filter((entry) => entry.level === 'warn').length;
  const isSide = dock === 'left' || dock === 'right';

  const borderClass =
    dock === 'left'
      ? 'border-r border-sidebar-border'
      : dock === 'right'
        ? 'border-l border-sidebar-border'
        : 'border-t border-sidebar-border';

  return (
    <div
      data-testid="browser-devtools-panel"
      data-dock={dock}
      style={isSide ? { width: `${size}px` } : { height: `${size}px` }}
      className={cn('flex shrink-0 flex-col overflow-hidden bg-sidebar', borderClass)}
    >
      {/* 顶栏：拾取元素 + Elements/Console/Network 标签 + 停靠位置切换 + 关闭 */}
      <Tabs
        value={tab}
        onValueChange={(v) => onTabChange(v as BrowserDevToolsTab)}
        className="flex min-h-0 flex-1 flex-col gap-0 overflow-hidden"
      >
        <div className="flex shrink-0 items-center justify-between gap-1 border-b border-line/70 px-1.5 py-1">
          <div className="flex min-w-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="devtools-inspect-btn"
              aria-label={t('wb.browser.inspect')}
              title={t('wb.browser.inspect')}
              aria-pressed={inspectMode}
              disabled={!running || readOnly}
              onClick={onToggleInspect}
              className={cn(
                'shrink-0 text-ink-2 hover:bg-hover hover:text-ink',
                inspectMode && 'bg-accent-tint text-accent-ink hover:bg-accent-tint',
              )}
            >
              <InspectIcon className="size-3.5" />
            </Button>

            <TabsList variant="line" className="tabs h-6 min-w-0 justify-start gap-0.5 overflow-x-auto overflow-y-hidden p-0">
              <TabsTrigger
                value="elements"
                data-testid="devtools-tab-elements"
                className="h-6 flex-none gap-1 rounded-none px-1.5 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
              >
                <CodeIcon className="size-3 shrink-0" />
                <span>{t('wb.browser.devtools.elements')}</span>
              </TabsTrigger>
              <TabsTrigger
                value="console"
                data-testid="devtools-tab-console"
                className="h-6 flex-none gap-1 rounded-none px-1.5 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
              >
                <TerminalIcon className="size-3 shrink-0" />
                <span>{t('wb.browser.devtools.console')}</span>
                {errorCount > 0 ? (
                  <span className="rounded-full bg-red-tint px-1 font-mono text-micro font-medium text-red tabular-nums">
                    {errorCount}
                  </span>
                ) : warnCount > 0 ? (
                  <span className="rounded-full bg-orange-tint px-1 font-mono text-micro font-medium text-orange tabular-nums">
                    {warnCount}
                  </span>
                ) : null}
              </TabsTrigger>
              <TabsTrigger
                value="network"
                data-testid="devtools-tab-network"
                className="h-6 flex-none gap-1 rounded-none px-1.5 text-caption after:bg-brand group-data-[orientation=horizontal]/tabs:after:bottom-0"
              >
                <NetworkIcon className="size-3 shrink-0" />
                <span>{t('wb.browser.devtools.network')}</span>
                {networkRequests.length > 0 ? (
                  <span className="rounded-full bg-field px-1 font-mono text-micro text-ink-3 tabular-nums">
                    {networkRequests.length}
                  </span>
                ) : null}
              </TabsTrigger>
            </TabsList>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="devtools-dock-left"
              aria-label={t('wb.browser.devtools.dockLeft')}
              title={t('wb.browser.devtools.dockLeft')}
              aria-pressed={dock === 'left'}
              onClick={() => onDockChange('left')}
              className={cn('text-ink-3 hover:bg-hover hover:text-ink', dock === 'left' && 'bg-hover text-ink')}
            >
              <SidebarIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="devtools-dock-bottom"
              aria-label={t('wb.browser.devtools.dockBottom')}
              title={t('wb.browser.devtools.dockBottom')}
              aria-pressed={dock === 'bottom'}
              onClick={() => onDockChange('bottom')}
              className={cn('text-ink-3 hover:bg-hover hover:text-ink', dock === 'bottom' && 'bg-hover text-ink')}
            >
              <PanelBottomIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="devtools-dock-right"
              aria-label={t('wb.browser.devtools.dockRight')}
              title={t('wb.browser.devtools.dockRight')}
              aria-pressed={dock === 'right'}
              onClick={() => onDockChange('right')}
              className={cn('text-ink-3 hover:bg-hover hover:text-ink', dock === 'right' && 'bg-hover text-ink')}
            >
              <PanelRightIcon className="size-3" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="devtools-close-btn"
              aria-label={t('common.close')}
              title={t('common.close')}
              onClick={onClose}
              className="text-ink-3 hover:bg-hover hover:text-ink"
            >
              <CloseIcon className="size-3" />
            </Button>
          </div>
        </div>

        <TabsContent value="elements" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
          <BrowserElements
            element={selectedElement}
            pageUrl={pageUrl}
            pageTitle={pageTitle}
            viewport={viewport}
            dock={dock}
            running={running}
            readOnly={readOnly}
            inspectMode={inspectMode}
            highlightVisible={highlightVisible}
            onToggleInspect={onToggleInspect}
            onToggleHighlight={onToggleHighlight}
          />
        </TabsContent>

        <TabsContent value="console" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
          <BrowserConsole
            logs={consoleLogs}
            preserveLog={preserveConsoleLog}
            running={running}
            readOnly={readOnly}
            {...(selectedElement ? { selectedElement } : {})}
            {...(pageUrl ? { pageUrl } : {})}
            {...(pageTitle ? { pageTitle } : {})}
            consoleObjects={consoleObjects}
            onRequestConsoleObject={onRequestConsoleObject}
          />
        </TabsContent>

        <TabsContent value="network" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden data-[state=inactive]:hidden">
          <NetworkPane
            requests={networkRequests}
            bodies={networkBodies}
            dock={dock}
            panelWidth={isSide ? size : undefined}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

const EMPTY_CONSOLE_OBJECTS: Readonly<Record<string, BrowserConsoleObjectEvent>> = {};
const NOOP_REQUEST_CONSOLE_OBJECT = (): void => undefined;

function NetworkPane({
  requests,
  bodies,
  dock,
  panelWidth,
}: {
  readonly requests: readonly BrowserNetworkEntry[];
  readonly bodies: Readonly<Record<string, BrowserNetworkBodyEvent>>;
  readonly dock: BrowserDevToolsDock;
  readonly panelWidth?: number;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<NetworkTypeFilter>('all');
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [detailTab, setDetailTab] = useState<NetworkDetailTab>('headers');
  const [copiedKey, setCopiedKey] = useState<'url' | 'curl' | 'body' | null>(null);
  const [listWidthPct, setListWidthPct] = useState(36);
  const bodyRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | undefined>(undefined);

  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const sideBySide = dock === 'bottom' || (panelWidth !== undefined && panelWidth >= 460);

  const startListResize = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const container = bodyRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    if (rect.width <= 0) return;
    resizeCleanupRef.current?.();
    const onMove = (moveEvent: globalThis.MouseEvent) => {
      const pct = ((moveEvent.clientX - rect.left) / rect.width) * 100;
      setListWidthPct(Math.max(22, Math.min(65, Math.round(pct * 10) / 10)));
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = undefined;
      }
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return requests.filter((entry) => {
      if (!matchNetworkType(entry, typeFilter)) return false;
      if (!q) return true;
      return (
        entry.url.toLowerCase().includes(q) ||
        entry.method.toLowerCase().includes(q) ||
        String(entry.status ?? '').includes(q)
      );
    });
  }, [requests, query, typeFilter]);

  const selected = useMemo(
    () => (selectedId ? requests.find((r) => r.requestId === selectedId) : undefined),
    [requests, selectedId],
  );

  const selectedBody = selected ? bodies[selected.requestId] : undefined;

  useEffect(() => {
    if (selected && detailTab === 'response' && !selectedBody) {
      postToHost({ type: 'browserGetNetworkBody', payload: { requestId: selected.requestId } });
    }
  }, [selected, detailTab, selectedBody]);

  const copyText = (key: 'url' | 'curl' | 'body', text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1_500);
    });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="devtools-network-pane">
      {/* 顶部筛选栏 */}
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line/50 px-2 py-1">
        <div className="relative min-w-28 flex-1">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-ink-3" />
          <Input
            size="xs"
            data-testid="devtools-network-filter"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('wb.browser.networkFilterPlaceholder')}
            aria-label={t('wb.browser.networkFilterPlaceholder')}
            className="bg-surface/80 pl-6 font-mono text-caption"
          />
        </div>
        <div className="flex items-center gap-0.5">
          {([
            ['all', t('wb.browser.networkAll')],
            ['fetch', 'Fetch/XHR'],
            ['doc', 'Doc'],
            ['js', 'JS'],
            ['css', 'CSS'],
            ['img', 'Img'],
          ] as const).map(([key, label]) => (
            <Button
              key={key}
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`devtools-network-type-${key}`}
              onClick={() => setTypeFilter(key)}
              className={cn(
                'px-1.5 text-micro',
                typeFilter === key ? 'bg-hover font-medium text-ink' : 'text-ink-3 hover:text-ink',
              )}
            >
              {label}
            </Button>
          ))}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={t('wb.browser.networkClear')}
          title={t('wb.browser.networkClear')}
          onClick={() => {
            setSelectedId(undefined);
            postToHost({ type: 'browserClearNetwork', payload: {} });
          }}
          className="text-ink-3 hover:bg-hover hover:text-ink"
        >
          <TrashIcon className="size-3" />
        </Button>
      </div>

      {/* 主体区：Chrome 风格左右分栏（左侧请求列表 + 可拖动分隔线 + 右侧详情面板；极窄侧栏自动退化为上下分栏） */}
      <div
        ref={bodyRef}
        data-testid="devtools-network-body"
        data-layout={sideBySide ? 'horizontal' : 'vertical'}
        className={cn(
          'flex min-h-0 flex-1 overflow-hidden',
          sideBySide ? 'flex-row' : 'flex-col',
        )}
      >
        {/* 请求列表 */}
        <ScrollArea
          style={selected && sideBySide ? { width: `${listWidthPct}%` } : undefined}
          className={cn(
            'min-h-0 font-mono text-caption',
            selected
              ? sideBySide
                ? 'min-w-[180px] shrink-0'
                : 'max-h-[45%] flex-1 border-b border-line/70'
              : 'flex-1',
          )}
        >
          {filtered.length === 0 ? (
            <div className="py-6 text-center font-sans text-caption text-ink-3">{t('wb.browser.networkEmpty')}</div>
          ) : (
            filtered.map((entry) => {
              const isSelected = entry.requestId === selectedId;
              const statusColor = entry.failed || (entry.status !== undefined && entry.status >= 400)
                ? 'text-red'
                : entry.status !== undefined && entry.status >= 300
                  ? 'text-accent-ink'
                  : entry.status !== undefined
                    ? 'text-green'
                    : 'text-ink-3';
              const compactCols = Boolean(selected && sideBySide);
              return (
                <button
                  key={entry.requestId}
                  type="button"
                  data-testid={`devtools-network-row-${entry.requestId}`}
                  title={entry.url}
                  onClick={() => setSelectedId(entry.requestId)}
                  className={cn(
                    'flex w-full items-center gap-1.5 border-b border-line/40 px-2 py-1 text-left transition-colors hover:bg-hover',
                    isSelected && 'bg-accent-tint/55',
                  )}
                >
                  <span className="w-10 shrink-0 text-micro font-semibold text-ink-2">{entry.method}</span>
                  <span className={cn('w-9 shrink-0 text-micro font-medium tabular-nums', statusColor)}>
                    {entry.failed ? 'ERR' : entry.status ?? '…'}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ink">{shortUrlName(entry.url)}</span>
                  {!compactCols ? (
                    <>
                      <span className="hidden shrink-0 text-micro text-ink-3 sm:inline">{entry.resourceType}</span>
                      <span className="w-14 shrink-0 text-right text-micro text-ink-3 tabular-nums">
                        {entry.fromCache ? 'cache' : formatBytes(entry.encodedDataLength)}
                      </span>
                      <span className="w-12 shrink-0 text-right text-micro text-ink-3 tabular-nums">
                        {formatDuration(entry.durationMs)}
                      </span>
                    </>
                  ) : null}
                </button>
              );
            })
          )}
        </ScrollArea>

        {/* 左右分栏可拖动分隔线 */}
        {selected && sideBySide ? (
          <div
            role="separator"
            aria-orientation="vertical"
            data-testid="devtools-network-splitter"
            onMouseDown={startListResize}
            className="w-1 shrink-0 cursor-col-resize bg-line/60 transition-colors hover:bg-accent/55"
          />
        ) : null}

        {/* 选中请求详情区（右侧面板）：Headers / Payload / Response */}
        {selected ? (
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface/50"
            data-testid="devtools-network-detail"
          >
            <div className="flex shrink-0 items-center justify-between gap-1 border-b border-line/60 px-2 py-1">
              <div className="flex items-center gap-0.5">
                {([
                  ['headers', t('wb.browser.networkHeaders')],
                  ['payload', t('wb.browser.networkPayload')],
                  ['response', t('wb.browser.networkResponse')],
                ] as const).map(([key, label]) => (
                  <Button
                    key={key}
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`devtools-network-detail-${key}`}
                    onClick={() => setDetailTab(key)}
                    className={cn(
                      'px-1.5 text-micro',
                      detailTab === key ? 'bg-hover font-medium text-ink' : 'text-ink-3 hover:text-ink',
                    )}
                  >
                    {label}
                  </Button>
                ))}
              </div>
              <div className="flex items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => copyText('url', selected.url)}
                  className="px-1.5 text-micro text-ink-3 hover:text-ink"
                >
                  {copiedKey === 'url' ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                  <span>{t('wb.browser.networkCopyUrl')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => copyText('curl', buildCurlCommand(selected))}
                  className="px-1.5 text-micro text-ink-3 hover:text-ink"
                >
                  {copiedKey === 'curl' ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                  <span>{t('wb.browser.networkCopyCurl')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('common.close')}
                  onClick={() => setSelectedId(undefined)}
                  className="text-ink-3 hover:text-ink"
                >
                  <CloseIcon className="size-3" />
                </Button>
              </div>
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="p-2 font-mono text-micro">
              {detailTab === 'headers' ? (
                <div className="space-y-2.5">
                  <div>
                    <div className="mb-1 font-sans text-micro font-medium text-ink-3">{t('wb.browser.networkGeneral')}</div>
                    <div className="space-y-0.5 rounded-lg border border-line/60 bg-inset/50 p-2 break-all">
                      <div><span className="text-ink-3">URL: </span><span className="text-ink">{selected.url}</span></div>
                      <div><span className="text-ink-3">Method: </span><span className="text-ink">{selected.method}</span></div>
                      <div>
                        <span className="text-ink-3">Status: </span>
                        <span className={cn(selected.failed || (selected.status && selected.status >= 400) ? 'text-red' : 'text-green')}>
                          {selected.failed ? selected.errorText || 'Failed' : `${selected.status ?? 'Pending'} ${selected.statusText ?? ''}`}
                        </span>
                      </div>
                      {selected.mimeType ? <div><span className="text-ink-3">Type: </span><span className="text-ink">{selected.mimeType}</span></div> : null}
                    </div>
                  </div>
                  {selected.responseHeaders && Object.keys(selected.responseHeaders).length > 0 ? (
                    <div>
                      <div className="mb-1 font-sans text-micro font-medium text-ink-3">{t('wb.browser.networkResHeaders')}</div>
                      <div className="space-y-0.5 rounded-lg border border-line/60 bg-inset/50 p-2 break-all">
                        {Object.entries(selected.responseHeaders).map(([k, v]) => (
                          <div key={k}><span className="text-accent-ink">{k}: </span><span className="text-ink-2">{v}</span></div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                  {selected.requestHeaders && Object.keys(selected.requestHeaders).length > 0 ? (
                    <div>
                      <div className="mb-1 font-sans text-micro font-medium text-ink-3">{t('wb.browser.networkReqHeaders')}</div>
                      <div className="space-y-0.5 rounded-lg border border-line/60 bg-inset/50 p-2 break-all">
                        {Object.entries(selected.requestHeaders).map(([k, v]) => (
                          <div key={k}><span className="text-accent-ink">{k}: </span><span className="text-ink-2">{v}</span></div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : detailTab === 'payload' ? (
                selected.postData ? (
                  <pre className="m-0 overflow-auto rounded-lg border border-line/60 bg-inset/60 p-2 leading-relaxed whitespace-pre-wrap break-all text-ink">
                    {formatMaybeJson(selected.postData)}
                  </pre>
                ) : (
                  <div className="py-4 text-center font-sans text-caption text-ink-3">{t('wb.browser.networkNoPayload')}</div>
                )
              ) : !selectedBody ? (
                <div className="py-4 text-center font-sans text-caption text-ink-3">{t('wb.browser.networkLoadingBody')}</div>
              ) : selectedBody.error ? (
                <div className="rounded-lg border border-red/25 bg-red-tint/60 p-2 text-red">{selectedBody.error}</div>
              ) : selectedBody.base64Encoded ? (
                <div className="py-4 text-center font-sans text-caption text-ink-3">
                  {t('wb.browser.networkBinaryBody', selectedBody.body?.length ?? 0)}
                </div>
              ) : selectedBody.body ? (
                <div className="space-y-1.5">
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => copyText('body', selectedBody.body ?? '')}
                      className="text-ink-3 hover:text-ink"
                    >
                      {copiedKey === 'body' ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                      <span>{t('wb.browser.networkCopyBody')}</span>
                    </Button>
                  </div>
                  <pre
                    data-testid="devtools-network-response-body"
                    className="m-0 overflow-auto rounded-lg border border-line/60 bg-inset/60 p-2 leading-relaxed whitespace-pre-wrap break-all text-ink"
                  >
                    {formatMaybeJson(selectedBody.body)}
                  </pre>
                </div>
              ) : (
                <div className="py-4 text-center font-sans text-caption text-ink-3">{t('wb.browser.networkNoBody')}</div>
              )}
              </div>
            </ScrollArea>
          </div>
        ) : null}
      </div>
    </div>
  );
}
