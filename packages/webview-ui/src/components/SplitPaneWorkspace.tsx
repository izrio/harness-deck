/**
 * 桌面端 / 宽屏多窗格异构分屏工作区（2–4 窗格并行视图，"Split Anything"）：
 * - 单窗格（`single`）时透传 children，零额外 DOM 与渲染开销；
 * - 2/3/4 窗格时：主窗格保持完整 Thread + Composer，次级槽位支持在 Chat / Diff / Terminal / Browser 间自由切换；
 * - 仅 `'chat'` 槽位同步至宿主 `setSplitTabs`，非聊天槽位在 `splitSlotKeys` 中占位为空字符串。
 */
import { lazy, Suspense, useDeferredValue, useEffect, useRef, useState, type ReactNode } from 'react';
import type {
  PaneSessionSnapshot,
  SplitLayoutKind,
  SplitPaneKind,
  SplitSlotDescriptor,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { setSplitSlotKind } from '../store/actions/chat.ts';
import { closeSplitPane, setRightPanelOpen, setSplitSlotTab, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import { BackendLogo } from './BackendLogo.tsx';
import {
  ChatIcon,
  CloseIcon,
  DiffIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GlobeIcon,
  SendIcon,
  SpinnerIcon,
  TerminalIcon,
} from './icons.tsx';
import { Markdown } from './Markdown.tsx';
import { SessionLoading } from './SessionLoading.tsx';

const LazyDiffViewerModal = lazy(() => import('./DiffViewerModal.tsx').then((m) => ({ default: m.DiffViewerModal })));
const LazyTerminalView = lazy(() => import('./workbench/TerminalView.tsx'));
const LazyBrowserView = lazy(() => import('./workbench/BrowserView.tsx'));

function DeferredMarkdown({ text, streaming }: { readonly text: string; readonly streaming: boolean }) {
  const deferredText = useDeferredValue(text);
  return <Markdown text={deferredText} streaming={streaming} />;
}

function resolveSlotDescriptor(
  idx: number,
  splitSlots: readonly SplitSlotDescriptor[],
  splitSlotKeys: readonly string[],
): SplitSlotDescriptor {
  const raw = splitSlots[idx];
  if (raw && raw.kind !== 'chat') {
    return raw;
  }
  const reconciledKey = splitSlotKeys[idx];
  if (reconciledKey !== undefined) {
    return { kind: 'chat', tabKey: reconciledKey };
  }
  return raw ?? { kind: 'chat', tabKey: '' };
}

function PaneKindIcon({ kind, className }: { readonly kind: SplitPaneKind; readonly className?: string }) {
  switch (kind) {
    case 'diff':
      return <DiffIcon className={className} />;
    case 'terminal':
      return <TerminalIcon className={className} />;
    case 'browser':
      return <GlobeIcon className={className} />;
    case 'chat':
    default:
      return <ChatIcon className={className} />;
  }
}

function SecondaryPane({
  slotIndex,
  slot,
  snapshot,
}: {
  readonly slotIndex: number;
  readonly slot: SplitSlotDescriptor;
  readonly snapshot?: PaneSessionSnapshot;
}) {
  const t = useT();
  const tabs = useView((s) => s.tabs);
  const backends = useView((s) => s.backends);
  const diffContent = useView((s) => s.diffContent);
  const terminal = useView((s) => s.terminal);
  const browserTabId = slot.kind === 'browser' ? (slot.tabId ?? 'browser') : 'browser';
  const browser = useView((s) => s.browsersByTab[browserTabId] ?? s.browser);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const [draftsByTab, setDraftsByTab] = useState<Record<string, string>>({});

  const tabKey = slot.kind === 'chat' ? slot.tabKey : '';
  const draft = tabKey ? (draftsByTab[tabKey] ?? '') : '';
  const setDraft = (next: string) => {
    if (!tabKey) return;
    setDraftsByTab((prev) => ({ ...prev, [tabKey]: next }));
  };

  const tab = slot.kind === 'chat' ? tabs.items.find((item) => item.key === tabKey) : undefined;
  const backendInfo = tab ? backends.items.find((b) => b.id === tab.backendId) : undefined;
  const backendName = backendInfo?.name ?? tab?.backendId ?? '';
  const items = snapshot?.items ?? [];
  const running = snapshot?.session.running ?? tab?.running ?? false;
  const pendingInteractionCount = snapshot?.interactions.length ?? (tab?.needsAttention ? 1 : 0);
  const selectableTabs = tabs.items.filter((item) => item.key !== tabs.active || item.key === tabKey);

  const activeTerminalId =
    slot.kind === 'terminal'
      ? (slot.terminalId ?? terminal.activeId ?? terminal.sessions[0]?.id)
      : undefined;

  const browserLabel =
    browser.url && browser.url !== 'about:blank'
      ? browser.title || browser.url
      : t('split.browser.title');

  const sendInline = () => {
    const text = draft.trim();
    if (!text || !tabKey || remoteReadOnly) return;
    postToHost({ type: 'sendPaneMessage', payload: { tabKey, text } });
    setDraft('');
  };

  return (
    <section
      data-testid={`split-secondary-pane-${slotIndex}`}
      data-kind={slot.kind}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas"
    >
      {/* 次级窗格头部：类型切换 + 对应上下文选择/标题 + 操作 + 关闭 */}
      <header className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line/70 bg-inset/50 px-2">
        <Select
          value={slot.kind}
          onValueChange={(nextKind) => setSplitSlotKind(slotIndex, nextKind as SplitPaneKind)}
        >
          <SelectTrigger
            size="xs"
            data-testid={`split-pane-kind-${slotIndex}`}
            aria-label={t('split.kind.label')}
            className="w-auto shrink-0 gap-1 border-transparent bg-transparent px-1.5 text-ink-2 hover:bg-hover hover:text-ink"
          >
            <PaneKindIcon kind={slot.kind} className="size-3 shrink-0" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="chat">
              <span className="inline-flex items-center gap-1.5">
                <ChatIcon className="size-3" />
                <span>{t('split.kind.chat')}</span>
              </span>
            </SelectItem>
            <SelectItem value="diff">
              <span className="inline-flex items-center gap-1.5">
                <DiffIcon className="size-3" />
                <span>{t('split.kind.diff')}</span>
              </span>
            </SelectItem>
            <SelectItem value="terminal">
              <span className="inline-flex items-center gap-1.5">
                <TerminalIcon className="size-3" />
                <span>{t('split.kind.terminal')}</span>
              </span>
            </SelectItem>
            <SelectItem value="browser">
              <span className="inline-flex items-center gap-1.5">
                <GlobeIcon className="size-3" />
                <span>{t('split.kind.browser')}</span>
              </span>
            </SelectItem>
          </SelectContent>
        </Select>

        {slot.kind === 'chat' ? (
          <>
            {tab ? (
              <BackendLogo backend={{ id: tab.backendId ?? backends.active, name: backendName }} size="sm" />
            ) : null}
            <div className="min-w-0 flex-1">
              <Select
                value={tabKey || undefined}
                onValueChange={(nextKey) => setSplitSlotTab(slotIndex, nextKey)}
              >
                <SelectTrigger
                  size="xs"
                  data-testid={`split-pane-select-${slotIndex}`}
                  className="w-full max-w-52 border-transparent bg-transparent hover:bg-hover"
                >
                  <SelectValue placeholder={t('split.pickTab')} />
                </SelectTrigger>
                <SelectContent>
                  {selectableTabs.map((item) => (
                    <SelectItem key={item.key} value={item.key}>
                      {item.title || t('header.new')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {tab?.worktreeBranch ? (
              <span className="hidden items-center gap-1 rounded-md bg-accent-tint/60 px-1.5 py-0.5 font-mono text-micro text-accent-ink sm:inline-flex">
                <GitBranchIcon className="size-3" />
                <span className="max-w-24 truncate">{tab.worktreeBranch}</span>
              </span>
            ) : null}

            {running ? <SpinnerIcon className="size-3.5 shrink-0 text-accent-ink" /> : null}

            {tab ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid={`split-pane-focus-${slotIndex}`}
                title={t('split.focusPane')}
                aria-label={t('split.focusPane')}
                className="text-ink-3 hover:text-ink"
                onClick={() => postToHost({ type: 'activateTab', payload: { key: tab.key } })}
              >
                <ExternalLinkIcon className="size-3" />
              </Button>
            ) : null}
          </>
        ) : slot.kind === 'diff' ? (
          <div className="min-w-0 flex-1 truncate font-mono text-caption text-ink-2">
            {diffContent?.path ?? slot.path ?? t('split.kind.diff')}
          </div>
        ) : slot.kind === 'terminal' ? (
          <div className="min-w-0 flex-1">
            {terminal.sessions.length > 0 ? (
              <Select
                value={activeTerminalId}
                onValueChange={(nextId) => setSplitSlotKind(slotIndex, 'terminal', nextId)}
              >
                <SelectTrigger
                  size="xs"
                  data-testid={`split-pane-terminal-select-${slotIndex}`}
                  className="w-full max-w-52 border-transparent bg-transparent hover:bg-hover"
                >
                  <SelectValue placeholder={t('split.terminal.pick')} />
                </SelectTrigger>
                <SelectContent>
                  {terminal.sessions.map((session) => (
                    <SelectItem key={session.id} value={session.id}>
                      {session.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span className="truncate text-caption text-ink-2">{t('split.kind.terminal')}</span>
            )}
          </div>
        ) : (
          <div className="min-w-0 flex-1 truncate text-caption text-ink-2" title={browserLabel}>
            {browserLabel}
          </div>
        )}

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={`split-pane-close-${slotIndex}`}
          title={t('split.closePane')}
          aria-label={t('split.closePane')}
          className="text-ink-3 hover:text-ink"
          onClick={() => closeSplitPane(slotIndex)}
        >
          <CloseIcon className="size-3" />
        </Button>
      </header>

      {slot.kind === 'diff' ? (
        diffContent ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid={`split-pane-diff-${slotIndex}`}>
            <Suspense fallback={null}>
              <LazyDiffViewerModal embedded />
            </Suspense>
          </div>
        ) : (
          <div
            data-testid={`split-pane-diff-empty-${slotIndex}`}
            className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 py-8 text-center"
          >
            <DiffIcon className="size-6 text-ink-3" />
            <p className="m-0 text-body-sm font-medium text-ink">{t('split.diff.emptyTitle')}</p>
            <p className="m-0 max-w-64 text-caption leading-relaxed text-ink-3">{t('split.diff.emptyDesc')}</p>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid={`split-pane-open-changes-${slotIndex}`}
              onClick={() => setRightPanelOpen(true, 'git')}
            >
              {t('split.diff.openChanges')}
            </Button>
          </div>
        )
      ) : slot.kind === 'terminal' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid={`split-pane-terminal-${slotIndex}`}>
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center gap-2 text-body-sm text-ink-3">
                <SpinnerIcon className="size-4 text-accent-ink" />
                <span>{t('split.terminal.loading')}</span>
              </div>
            }
          >
            <LazyTerminalView embedded embeddedTerminalId={slot.terminalId} />
          </Suspense>
        </div>
      ) : slot.kind === 'browser' ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid={`split-pane-browser-${slotIndex}`}>
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center gap-2 text-body-sm text-ink-3">
                <SpinnerIcon className="size-4 text-accent-ink" />
                <span>{t('split.browser.loading')}</span>
              </div>
            }
          >
            <LazyBrowserView embedded panelTabId={slot.tabId ?? 'browser'} />
          </Suspense>
        </div>
      ) : (
        <>
          {/* 待审批/提问提示条：引导一键聚焦为主窗格操作 */}
          {tab && pendingInteractionCount > 0 ? (
            <div
              data-testid={`split-pane-attention-${slotIndex}`}
              className="flex shrink-0 items-center justify-between gap-2 border-b border-line/70 bg-warn-tint/50 px-2.5 py-1.5 text-caption text-warn"
            >
              <span className="truncate">{t('split.pendingInteraction', pendingInteractionCount)}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => postToHost({ type: 'activateTab', payload: { key: tab.key } })}
              >
                {t('split.focusPane')}
              </Button>
            </div>
          ) : null}

          {/* 次级窗格内容区 */}
          <ScrollArea className="min-h-0 flex-1 px-3 py-2.5">
            {!tab ? (
              <div className="flex h-full min-h-24 items-center justify-center text-body-sm text-ink-3">
                {t('split.emptySlot')}
              </div>
            ) : items.length === 0 && snapshot?.session.sync === 'opening' ? (
              <SessionLoading compact title={tab.title} />
            ) : items.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-8 text-center text-body-sm text-ink-3">
                <span>{t('split.noMessagesYet')}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => postToHost({ type: 'activateTab', payload: { key: tab.key } })}
                >
                  {t('split.focusPane')}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {items.slice(-24).map((item) => {
                  if (item.kind === 'user') {
                    return (
                      <div
                        key={item.id}
                        className="self-end max-w-[88%] rounded-xl bg-field px-3 py-2 text-body-sm text-ink shadow-hairline"
                      >
                        <p className="m-0 whitespace-pre-wrap break-words">{item.text}</p>
                      </div>
                    );
                  }
                  if (item.kind === 'assistant' && item.markdown) {
                    return (
                      <div key={item.id} className="min-w-0 text-body-sm text-ink">
                        <DeferredMarkdown text={item.markdown} streaming={Boolean(item.streaming)} />
                      </div>
                    );
                  }
                  if (item.kind === 'activity') {
                    return (
                      <div
                        key={item.id}
                        className="flex items-center gap-1.5 rounded-md bg-inset/60 px-2 py-1 font-mono text-micro text-ink-3"
                      >
                        <span className="truncate">{item.label || item.tool}</span>
                      </div>
                    );
                  }
                  return null;
                })}
              </div>
            )}
          </ScrollArea>

          {/* 次级窗格快捷输入框 */}
          {tab && !remoteReadOnly ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                sendInline();
              }}
              className="flex shrink-0 items-center gap-1.5 border-t border-line/70 bg-surface/85 px-2.5 py-2"
            >
              <Input
                size="sm"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={t('split.quickSendPlaceholder', tab.title || t('header.new'))}
                aria-label={t('split.quickSendPlaceholder', tab.title || t('header.new'))}
                data-testid={`split-pane-input-${slotIndex}`}
                className="min-w-0 flex-1"
              />
              <Button
                type="submit"
                size="icon-sm"
                disabled={!draft.trim()}
                data-testid={`split-pane-send-${slotIndex}`}
                aria-label={t('composer.send')}
              >
                <SendIcon className="size-3.5" />
              </Button>
            </form>
          ) : null}
        </>
      )}
    </section>
  );
}

const GRID_CLASS: Readonly<Record<Exclude<SplitLayoutKind, 'single'>, string>> = {
  'cols-2': 'grid-cols-2 grid-rows-1',
  'rows-2': 'grid-cols-1 grid-rows-2',
  'grid-3': 'grid-cols-2 grid-rows-2',
  'grid-4': 'grid-cols-2 grid-rows-2',
};

export function SplitPaneWorkspace({ children }: { readonly children: ReactNode }) {
  const splitLayout = useView((s) => s.splitLayout);
  const splitSlotKeys = useView((s) => s.splitSlotKeys);
  const splitSlots = useView((s) => s.splitSlots);
  const paneSnapshots = useView((s) => s.paneSnapshots);
  const lastSyncedRef = useRef<string>('');

  const secondaryCount =
    splitLayout === 'single' ? 0 : splitLayout === 'cols-2' || splitLayout === 'rows-2' ? 1 : splitLayout === 'grid-3' ? 2 : 3;
  const resolvedSlots =
    splitLayout === 'single'
      ? []
      : Array.from({ length: secondaryCount }, (_, i) => resolveSlotDescriptor(i, splitSlots, splitSlotKeys));
  const activeSlotKeys = resolvedSlots
    .filter((s): s is Extract<SplitSlotDescriptor, { kind: 'chat' }> => s.kind === 'chat' && s.tabKey.length > 0)
    .map((s) => s.tabKey);
  const syncSig = `${splitLayout}:${activeSlotKeys.join(',')}`;

  useEffect(() => {
    if (syncSig === lastSyncedRef.current) return;
    lastSyncedRef.current = syncSig;
    if (splitLayout !== 'single') {
      postToHost({ type: 'setSplitTabs', payload: { tabKeys: activeSlotKeys } });
    }
  }, [syncSig, splitLayout, activeSlotKeys]);

  if (splitLayout === 'single') {
    return <>{children}</>;
  }

  return (
    <div
      data-testid="split-pane-workspace"
      data-layout={splitLayout}
      className={cn(
        'grid min-h-0 flex-1 gap-px overflow-hidden bg-line/75',
        GRID_CLASS[splitLayout],
      )}
    >
      <div
        data-testid="split-primary-pane"
        className={cn(
          'flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas ring-1 ring-inset ring-brand/25',
          splitLayout === 'grid-3' && 'row-span-2',
        )}
      >
        {children}
      </div>

      {resolvedSlots.map((slot, idx) => (
        <SecondaryPane
          key={`slot-${idx}`}
          slotIndex={idx}
          slot={slot}
          snapshot={slot.kind === 'chat' && slot.tabKey ? paneSnapshots[slot.tabKey] : undefined}
        />
      ))}
    </div>
  );
}
