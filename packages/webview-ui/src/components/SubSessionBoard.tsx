/**
 * 当前主会话内并行的多智能体子会话协作面板（StatusDock 浮层内容）：
 * 展示每个分派出去的子会话的实时状态、权限预设、上游依赖、输出摘要，
 * 并提供停止（含级联）、重试、手动回传结果到主对话与清理已完成卡片操作。
 */
import { useEffect, useState } from 'react';
import type { SubSessionView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { setFocusedSubSessionId, setRightPanelOpen, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import { BackendLogo } from './BackendLogo.tsx';
import { LoaderGrid, ValuePill } from './beautifului/index.ts';
import {
  BanIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ClockIcon,
  CloseIcon,
  CornerDownLeftIcon,
  ErrorIcon,
  RefreshIcon,
  ShieldIcon,
  StopIcon,
  WorkflowIcon,
} from './icons.tsx';
import { Markdown } from './Markdown.tsx';

export function matchParentSubSessions(
  items: readonly SubSessionView[],
  ctx: {
    readonly backendId?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly tabKey?: string | undefined;
  },
): readonly SubSessionView[] {
  const { backendId, sessionId, tabKey } = ctx;
  return items.filter((item) => {
    if (sessionId && backendId) {
      return item.parentBackendId === backendId && item.parentSessionId === sessionId;
    }
    if (tabKey && !item.parentSessionId) {
      return item.parentTabKey === tabKey || item.parentKey === `tab:${tabKey}`;
    }
    if (backendId && !item.parentSessionId) {
      return item.parentKey === `draft:${backendId}`;
    }
    return false;
  });
}

function isSubSessionActive(status: SubSessionView['status']): boolean {
  return status === 'queued' || status === 'running';
}

function statusPillTone(status: SubSessionView['status']): 'neutral' | 'accent' | 'green' | 'red' {
  if (status === 'running') return 'accent';
  if (status === 'succeeded') return 'green';
  if (status === 'failed') return 'red';
  return 'neutral';
}

function SubSessionStatusGlyph({ status }: { readonly status: SubSessionView['status'] }) {
  if (status === 'running') {
    return <LoaderGrid size="sm" className="shrink-0 text-accent-ink" />;
  }
  if (status === 'queued') {
    return <ClockIcon className="size-3.5 shrink-0 text-ink-3" />;
  }
  if (status === 'succeeded') {
    return <CheckCircleIcon className="size-3.5 shrink-0 text-green" />;
  }
  if (status === 'failed') {
    return <ErrorIcon className="size-3.5 shrink-0 text-red" />;
  }
  return <BanIcon className="size-3.5 shrink-0 text-ink-3" />;
}

export interface SubSessionBoardProps {
  readonly items: readonly SubSessionView[];
  readonly parentKey?: string | undefined;
}

export function SubSessionBoard({ items, parentKey }: SubSessionBoardProps) {
  const t = useT();
  const focusedId = useView((s) => s.focusedSubSessionId);
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({});

  useEffect(() => {
    if (!focusedId) return;
    setExpanded((prev) => (prev[focusedId] ? prev : { ...prev, [focusedId]: true }));
  }, [focusedId]);

  const activeCount = items.filter((i) => isSubSessionActive(i.status)).length;
  const completedCount = items.length - activeCount;

  const toggleExpand = (id: string) => {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
    if (focusedId === id) setFocusedSubSessionId(undefined);
  };

  return (
    <div className="flex flex-col gap-2 p-2" data-testid="subsession-board">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex items-center gap-2">
          <span className="text-body-sm font-semibold text-ink">{t('subsession.boardTitle')}</span>
          <ValuePill tone="neutral" className="text-caption tabular-nums">
            {items.length}
          </ValuePill>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="subsession-open-canvas"
            onClick={() => setRightPanelOpen(true, 'canvas')}
          >
            <WorkflowIcon className="size-3 text-accent-ink" />
            <span>{t('subsession.openCanvas')}</span>
          </Button>
          {activeCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="subsession-stop-all"
              onClick={() =>
                postToHost({
                  type: 'stopAllSubSessions',
                  payload: parentKey ? { parentKey } : {},
                })
              }
            >
              <StopIcon className="size-3 text-red" />
              <span>{t('subsession.stopAll')}</span>
            </Button>
          ) : null}
          {completedCount > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="subsession-clear-completed"
              onClick={() =>
                postToHost({
                  type: 'clearCompletedSubSessions',
                  payload: parentKey ? { parentKey } : {},
                })
              }
            >
              <span>{t('subsession.clearCompleted')}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {items.length === 0 ? (
        <div className="px-2 py-3 text-center text-body-sm text-ink-3">{t('subsession.empty')}</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {items.map((sub) => {
            const active = isSubSessionActive(sub.status);
            const isOpen = Boolean(expanded[sub.id]) || focusedId === sub.id;
            const hasDetails = Boolean(sub.output || sub.error || sub.prompt);
            return (
              <div
                key={sub.id}
                data-testid={`subsession-card-${sub.id}`}
                className={cn(
                  'flex flex-col gap-1.5 rounded-xl bg-field/65 px-2.5 py-2 dark:bg-surface/70',
                  focusedId === sub.id && 'ring-1 ring-brand/45',
                )}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <SubSessionStatusGlyph status={sub.status} />
                  <BackendLogo backend={{ id: sub.backendId, name: sub.backendName }} size="sm" />
                  <span className="min-w-0 flex-1 truncate text-body-sm font-medium text-ink" title={sub.title}>
                    {sub.title}
                  </span>
                  <ValuePill tone={statusPillTone(sub.status)} className="shrink-0 text-caption">
                    {t(`subsession.status.${sub.status}`)}
                  </ValuePill>
                </div>

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-caption text-ink-3">
                  <span>{sub.agentName ? `${sub.agentName} · ${sub.backendName}` : sub.backendName}</span>
                  {sub.model ? (
                    <span className="font-mono" data-testid={`subsession-model-${sub.id}`}>
                      {sub.reasoningEffort ? `${sub.model} · ${sub.reasoningEffort}` : sub.model}
                    </span>
                  ) : null}
                  <span>
                    {sub.origin === 'agent-mcp' ? t('subsession.origin.agent') : t('subsession.origin.user')}
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <ShieldIcon className="size-3" />
                    <span>{sub.permission}</span>
                  </span>
                  {sub.after?.length ? (
                    <span className="font-mono">{t('subsession.afterDep', sub.after.join(', '))}</span>
                  ) : null}
                  {sub.retryOf ? <span className="font-mono">{t('subsession.retryFrom', sub.retryOf)}</span> : null}
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {hasDetails ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`subsession-toggle-output-${sub.id}`}
                      onClick={() => toggleExpand(sub.id)}
                    >
                      <ChevronDownIcon
                        className={cn('size-3 transition-transform duration-150', isOpen && 'rotate-180')}
                      />
                      <span>{isOpen ? t('subsession.collapseOutput') : t('subsession.expandOutput')}</span>
                    </Button>
                  ) : null}

                  {active ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`subsession-stop-${sub.id}`}
                      onClick={() =>
                        postToHost({ type: 'stopSubSession', payload: { id: sub.id, cascade: true } })
                      }
                    >
                      <StopIcon className="size-3 text-red" />
                      <span>{t('subsession.action.stop')}</span>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`subsession-retry-${sub.id}`}
                      onClick={() => postToHost({ type: 'retrySubSession', payload: { id: sub.id } })}
                    >
                      <RefreshIcon className="size-3" />
                      <span>{t('subsession.action.retry')}</span>
                    </Button>
                  )}

                  {sub.status === 'succeeded' || sub.status === 'failed' ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={Boolean(sub.reportedToParent)}
                      data-testid={`subsession-report-${sub.id}`}
                      onClick={() =>
                        postToHost({ type: 'reportSubSessionToParent', payload: { id: sub.id } })
                      }
                    >
                      <CornerDownLeftIcon className="size-3" />
                      <span>
                        {sub.reportedToParent
                          ? t('subsession.action.reported')
                          : t('subsession.action.report')}
                      </span>
                    </Button>
                  ) : null}

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="ml-auto text-ink-3 hover:text-ink"
                    aria-label={t('subsession.action.dismiss')}
                    title={t('subsession.action.dismiss')}
                    data-testid={`subsession-dismiss-${sub.id}`}
                    onClick={() => postToHost({ type: 'dismissSubSession', payload: { id: sub.id } })}
                  >
                    <CloseIcon className="size-3" />
                  </Button>
                </div>

                {isOpen && hasDetails ? (
                  <div className="flex flex-col gap-1.5 pt-0.5">
                    {sub.error ? (
                      <div className="rounded-control bg-red-tint px-2.5 py-1.5 text-caption text-red">
                        {sub.error}
                      </div>
                    ) : null}
                    {sub.output ? (
                      <div className="max-h-48 overflow-auto rounded-control bg-inset/60 p-2 text-body-sm">
                        <Markdown text={sub.output} />
                      </div>
                    ) : sub.prompt ? (
                      <div className="max-h-28 overflow-auto rounded-control bg-inset/60 px-2.5 py-1.5 text-caption whitespace-pre-wrap text-ink-2">
                        {sub.prompt}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
