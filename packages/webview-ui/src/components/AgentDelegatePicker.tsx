/**
 * 单会话多智能体委派选择器（shadcn-ui Popover + Input + ScrollArea + Beautiful UI GlideMenu）：
 * 在输入框内直接选择一个已保存智能体或底层运行时作为子会话执行者，不打断当前主对话。
 */
import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { SubSessionPermissionPreset } from '@harness-deck/shared';
import { Input } from '@/components/ui/input';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { useView } from '../store.ts';
import { BackendLogo } from './BackendLogo.tsx';
import { GlideMenu, MenuItem } from './beautifului/index.ts';
import { AgentIcon, CheckIcon, ChevronDownIcon, SearchIcon } from './icons.tsx';

export interface DelegateTarget {
  readonly kind: 'agent' | 'backend';
  readonly backendId: string;
  readonly agentId?: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly defaultPermission?: SubSessionPermissionPreset;
  readonly defaultModel?: string;
  readonly defaultReasoningEffort?: string;
}

export interface AgentDelegatePickerProps {
  readonly selected?: DelegateTarget | undefined;
  readonly onSelect: (target: DelegateTarget | undefined) => void;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly disabled?: boolean;
  /** 仅作为锚定浮层使用（隐藏独立工具栏触发按钮，由 `+` 附件菜单唤起）。 */
  readonly hideTrigger?: boolean;
  readonly children?: ReactNode;
}

export function AgentDelegatePicker({
  selected,
  onSelect,
  open: controlledOpen,
  onOpenChange,
  disabled = false,
  hideTrigger = false,
  children,
}: AgentDelegatePickerProps) {
  const t = useT();
  const agents = useView((s) => s.workbench.agents);
  const backends = useView((s) => s.backends.items);
  const orchestrationEnabled = useView((s) => s.preferences.orchestration?.enabled !== false);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLSpanElement | null>(null);

  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (disabled) return;
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
    if (!next) setQuery('');
  };

  const normalizedQuery = query.trim().toLowerCase();

  const filteredAgents = useMemo(() => {
    if (!normalizedQuery) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(normalizedQuery) ||
        a.specialty.toLowerCase().includes(normalizedQuery) ||
        a.backendId.toLowerCase().includes(normalizedQuery),
    );
  }, [agents, normalizedQuery]);

  const filteredBackends = useMemo(() => {
    if (!normalizedQuery) return backends;
    return backends.filter(
      (b) =>
        b.name.toLowerCase().includes(normalizedQuery) ||
        b.id.toLowerCase().includes(normalizedQuery) ||
        b.kind.toLowerCase().includes(normalizedQuery),
    );
  }, [backends, normalizedQuery]);

  const pickTarget = (target: DelegateTarget) => {
    setOpen(false);
    onSelect(target);
  };

  return (
    <Popover open={!disabled && open} onOpenChange={setOpen}>
      {hideTrigger ? (
        <PopoverAnchor asChild>
          <span ref={anchorRef} className="inline-flex items-center">{children}</span>
        </PopoverAnchor>
      ) : (
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="composer-delegate-btn"
            disabled={disabled}
            aria-label={t('composer.delegateTriggerTitle')}
            title={t('composer.delegateTriggerTitle')}
            className={cn(
              'toolbar-button flex h-ctl-xs max-w-[140px] shrink-0 items-center gap-1 rounded-control px-1.5 text-body-sm leading-4 transition-colors duration-100 disabled:pointer-events-none disabled:opacity-40',
              selected
                ? 'bg-accent-tint font-medium text-accent-ink hover:opacity-85'
                : 'text-ink-2 hover:bg-hover hover:text-ink',
              open && !disabled && !selected && 'bg-field text-ink shadow-hairline',
            )}
          >
            {selected ? (
              <BackendLogo backend={{ id: selected.backendId, name: selected.label }} size="sm" />
            ) : (
              <AgentIcon className="size-3.5 shrink-0" />
            )}
            <span className="max-w-[92px] truncate leading-4 max-sm:hidden">
              {selected ? selected.label : t('composer.delegateAction')}
            </span>
            <ChevronDownIcon className="size-3 shrink-0 opacity-65" />
          </button>
        </PopoverTrigger>
      )}
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        aria-label={t('composer.delegateAction')}
        data-testid="composer-delegate-popover"
        onFocusOutside={(event) => {
          if (hideTrigger && anchorRef.current?.contains(event.target as Node | null)) {
            event.preventDefault();
          }
        }}
        className="w-80 max-w-[calc(100vw-24px)] overflow-hidden rounded-xl p-1.5 shadow-overlay"
      >
        <div className="relative px-1 pt-0.5 pb-1.5">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input
            size="sm"
            value={query}
            data-testid="composer-delegate-search"
            placeholder={t('composer.delegateSearchPlaceholder')}
            className="pl-7 text-body-sm"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {!orchestrationEnabled ? (
          <div className="px-2.5 py-2 text-caption text-ink-3" data-testid="composer-delegate-disabled-hint">
            {t('composer.delegateDisabledHint')}
          </div>
        ) : filteredAgents.length === 0 && filteredBackends.length === 0 ? (
          <div className="px-2.5 py-3 text-center text-caption text-ink-3">{t('composer.delegateEmpty')}</div>
        ) : (
          <ScrollArea className="max-h-[min(42vh,280px)]" viewportClassName="[&>div]:!min-w-0 [&>div]:w-full">
            <div className="flex min-w-0 flex-col gap-1.5 pr-1.5" role="menu">
              {filteredAgents.length > 0 ? (
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="px-2 py-0.5 text-caption font-medium text-ink-3">
                    {t('composer.delegateAgentsGroup')}
                  </div>
                  <GlideMenu className="flex min-w-0 flex-col gap-0.5" highlightClassName="inset-x-0 rounded-control bg-hover">
                    {filteredAgents.map((agent) => {
                      const runtimeAvailable =
                        backends.find((b) => b.id === agent.backendId)?.available !== false;
                      const isCurrent = selected?.kind === 'agent' && selected.agentId === agent.id;
                      const subtitle = agent.specialty || agent.backendId;
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          role="menuitem"
                          data-menu-row
                          data-testid={`delegate-agent-${agent.id}`}
                          aria-current={isCurrent ? 'true' : undefined}
                          disabled={!runtimeAvailable}
                          className={cn(
                            'menu-item relative z-10 flex w-full min-w-0 items-start gap-2 rounded-control px-2 py-1.5 text-left transition-colors duration-100',
                            isCurrent
                              ? 'menu-item--active bg-field text-ink group-data-[gliding=true]/glide-menu:bg-transparent'
                              : 'text-ink',
                            !runtimeAvailable && 'pointer-events-none opacity-45',
                          )}
                          onClick={() => {
                            if (!runtimeAvailable) return;
                            pickTarget({
                              kind: 'agent',
                              agentId: agent.id,
                              backendId: agent.backendId,
                              label: agent.name,
                              ...(agent.specialty ? { subtitle: agent.specialty } : {}),
                              defaultPermission: agent.tools.permissionPreset,
                              ...(agent.model ? { defaultModel: agent.model } : {}),
                              ...(agent.reasoningEffort ? { defaultReasoningEffort: agent.reasoningEffort } : {}),
                            });
                          }}
                        >
                          <span className="mt-0.5 inline-flex shrink-0 text-accent-ink">
                            <AgentIcon className="size-3.5" />
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="menu-item__label min-w-0 flex-1 truncate text-body-sm leading-snug font-medium text-ink">
                                {agent.name}
                              </span>
                              {isCurrent ? (
                                <CheckIcon className="size-3.5 shrink-0 text-accent-ink" strokeWidth={2.2} />
                              ) : null}
                            </span>
                            {subtitle ? (
                              <span className="truncate text-caption leading-4 text-ink-3">{subtitle}</span>
                            ) : null}
                          </span>
                        </button>
                      );
                    })}
                  </GlideMenu>
                </div>
              ) : null}

              {filteredBackends.length > 0 ? (
                <div className="flex min-w-0 flex-col gap-0.5">
                  <div className="px-2 py-0.5 text-caption font-medium text-ink-3">
                    {t('composer.delegateRuntimesGroup')}
                  </div>
                  <GlideMenu className="flex min-w-0 flex-col gap-0.5" highlightClassName="inset-x-0 rounded-control bg-hover">
                    {filteredBackends.map((backend) => {
                      const unavailable = backend.available === false;
                      const isCurrent = selected?.kind === 'backend' && selected.backendId === backend.id;
                      return (
                        <MenuItem
                          key={backend.id}
                          data-testid={`delegate-backend-${backend.id}`}
                          active={isCurrent}
                          className={cn(unavailable && 'pointer-events-none opacity-45')}
                          icon={<BackendLogo backend={backend} size="sm" />}
                          {...(backend.version ? { hint: backend.version } : {})}
                          onSelect={() => {
                            if (unavailable) return;
                            pickTarget({
                              kind: 'backend',
                              backendId: backend.id,
                              label: backend.name,
                            });
                          }}
                        >
                          {backend.name}
                        </MenuItem>
                      );
                    })}
                  </GlideMenu>
                </div>
              ) : null}
            </div>
          </ScrollArea>
        )}
      </PopoverContent>
    </Popover>
  );
}
