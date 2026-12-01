/**
 * 通用 Agent 多选组件：
 * - 无「全部 Agent 通用」冗余按钮，支持默认全部选中、逐个勾选/取消；
 * - 统一供技能卡片/弹窗、MCP 卡片/弹窗及其他按 Agent 作用域配置的设置项复用；
 * - `icon` 形态用于卡片行内紧凑图标多选，`pill` 形态用于表单/弹窗带名称胶囊多选。
 */
import { cn } from '../../lib/utils.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import { CheckIcon } from '../icons.tsx';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../ui/tooltip.tsx';

export interface AgentMultiSelectOption {
  readonly id: string;
  readonly name: string;
}

export interface AgentMultiSelectProps {
  readonly agents: readonly AgentMultiSelectOption[];
  readonly value: readonly string[];
  readonly onChange: (nextIds: string[]) => void;
  readonly variant?: 'icon' | 'pill';
  readonly allowEmpty?: boolean;
  readonly ariaLabel?: string;
  readonly testIdPrefix?: string;
  readonly className?: string;
  readonly emptyHint?: string;
}

/** 切换某个 Agent 的勾选态；当 `allowEmpty` 为 false 且仅剩最后一项时保持选中。 */
export function toggleAgentId(
  current: readonly string[],
  agentId: string,
  allowEmpty = true,
): string[] {
  const exists = current.includes(agentId);
  if (exists) {
    if (!allowEmpty && current.length <= 1) return [...current];
    return current.filter((id) => id !== agentId);
  }
  return [...current, agentId];
}

export function AgentMultiSelect({
  agents,
  value,
  onChange,
  variant = 'icon',
  allowEmpty = true,
  ariaLabel,
  testIdPrefix,
  className,
  emptyHint,
}: AgentMultiSelectProps) {
  const selectedSet = new Set(value);

  const handleToggle = (agentId: string) => {
    const next = toggleAgentId(value, agentId, allowEmpty);
    if (next.length === value.length && next.every((id, idx) => id === value[idx])) return;
    onChange(next);
  };

  if (variant === 'pill') {
    return (
      <div
        className={cn('flex flex-wrap items-center gap-1.5', className)}
        role="group"
        aria-label={ariaLabel}
      >
        {agents.map((agent) => {
          const selected = selectedSet.has(agent.id);
          return (
            <button
              key={agent.id}
              type="button"
              data-testid={testIdPrefix ? `${testIdPrefix}-${agent.id}` : undefined}
              aria-pressed={selected}
              onClick={() => handleToggle(agent.id)}
              className={cn(
                'inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11.5px] transition-colors',
                selected
                  ? 'bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/25'
                  : 'bg-field/60 text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              <BackendLogo backend={agent} size="sm" />
              <span>{agent.name}</span>
              {selected ? <CheckIcon className="size-3" /> : null}
            </button>
          );
        })}
        {value.length === 0 && emptyHint ? (
          <span className="ml-1 text-[11px] text-ink-4">{emptyHint}</span>
        ) : null}
      </div>
    );
  }

  return (
    <TooltipProvider delayDuration={150}>
      <div
        className={cn('flex flex-wrap items-center gap-1', className)}
        role="group"
        aria-label={ariaLabel}
      >
        {agents.map((agent) => {
          const selected = selectedSet.has(agent.id);
          return (
            <Tooltip key={agent.id}>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-testid={testIdPrefix ? `${testIdPrefix}-${agent.id}` : undefined}
                  aria-label={agent.name}
                  aria-pressed={selected}
                  title={agent.name}
                  onClick={() => handleToggle(agent.id)}
                  className={cn(
                    'inline-flex size-7 cursor-pointer items-center justify-center rounded-lg transition-all',
                    selected
                      ? 'bg-accent-tint ring-1 ring-inset ring-brand/25'
                      : 'opacity-40 grayscale hover:bg-canvas/75 hover:opacity-90 hover:grayscale-0 dark:hover:bg-page/50',
                  )}
                >
                  <BackendLogo backend={agent} size="sm" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top" className="px-2 py-1 text-[11px]">
                {agent.name}
              </TooltipContent>
            </Tooltip>
          );
        })}
        {value.length === 0 && emptyHint ? (
          <span className="ml-1 text-[11px] text-ink-4">{emptyHint}</span>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
