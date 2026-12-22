/**
 * 桌面端 / 宽屏多窗格分屏工作区（2–4 窗格并行视图）：
 * - 单窗格（`single`）时透传 children，零额外 DOM 与渲染开销；
 * - 2/3/4 窗格时：槽位 0 为当前焦点主窗格（完整 Thread + Composer），其余槽位展示实时同步的次级会话窗格，
 *   支持切换绑定标签、查看实时流式输出与工作区 worktree 分支、一键聚焦为主窗格，以及就地发送消息。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { PaneSessionSnapshot, SplitLayoutKind } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { closeSplitPane, setSplitSlotTab, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import { BackendLogo } from './BackendLogo.tsx';
import { CloseIcon, ExternalLinkIcon, GitBranchIcon, SendIcon, SpinnerIcon } from './icons.tsx';
import { Markdown } from './Markdown.tsx';
import { SessionLoading } from './SessionLoading.tsx';

function SecondaryPane({
  slotIndex,
  tabKey,
  snapshot,
}: {
  readonly slotIndex: number;
  readonly tabKey: string;
  readonly snapshot?: PaneSessionSnapshot;
}) {
  const t = useT();
  const tabs = useView((s) => s.tabs);
  const backends = useView((s) => s.backends);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const [draftsByTab, setDraftsByTab] = useState<Record<string, string>>({});
  const draft = tabKey ? (draftsByTab[tabKey] ?? '') : '';
  const setDraft = (next: string) => {
    if (!tabKey) return;
    setDraftsByTab((prev) => ({ ...prev, [tabKey]: next }));
  };

  const tab = tabs.items.find((item) => item.key === tabKey);
  const backendInfo = tab ? backends.items.find((b) => b.id === tab.backendId) : undefined;
  const backendName = backendInfo?.name ?? tab?.backendId ?? '';
  const items = snapshot?.items ?? [];
  const running = snapshot?.session.running ?? tab?.running ?? false;
  const pendingInteractionCount = snapshot?.interactions.length ?? (tab?.needsAttention ? 1 : 0);
  const selectableTabs = tabs.items.filter((item) => item.key !== tabs.active || item.key === tabKey);

  const sendInline = () => {
    const text = draft.trim();
    if (!text || !tabKey || remoteReadOnly) return;
    postToHost({ type: 'sendPaneMessage', payload: { tabKey, text } });
    setDraft('');
  };

  return (
    <section
      data-testid={`split-secondary-pane-${slotIndex}`}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-canvas"
    >
      {/* 次级窗格头部：底层标识 + 标签切换 + worktree 徽章 + 设为主窗格 + 关闭 */}
      <header className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line/70 bg-inset/50 px-2">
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
                    <Markdown text={item.markdown} />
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
  const paneSnapshots = useView((s) => s.paneSnapshots);
  const lastSyncedRef = useRef<string>('');

  const secondaryCount =
    splitLayout === 'single' ? 0 : splitLayout === 'cols-2' || splitLayout === 'rows-2' ? 1 : splitLayout === 'grid-3' ? 2 : 3;
  const activeSlotKeys = splitLayout === 'single' ? [] : splitSlotKeys.slice(0, secondaryCount).filter((k) => k.length > 0);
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

  const slots = Array.from({ length: secondaryCount }, (_, i) => splitSlotKeys[i] ?? '');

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

      {slots.map((key, idx) => (
        <SecondaryPane
          key={`slot-${idx}`}
          slotIndex={idx}
          tabKey={key}
          snapshot={key ? paneSnapshots[key] : undefined}
        />
      ))}
    </div>
  );
}
