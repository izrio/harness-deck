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
  readonly disabled?: boolean;
  readonly hint?: string;
}

export interface AgentMultiSelectProps {
  readonly agents: readonly AgentMultiSelectOption[];
  readonly value: readonly string[];
  readonly onChange: (nextIds: string[]) => void;
  readonly variant?: 'icon' | 'minimal' | 'pill';
  readonly allowEmpty?: boolean;
  readonly ariaLabel?: string;
  readonly testId?: string;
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
  testId,
  testIdPrefix,
  className,
  emptyHint,
}: AgentMultiSelectProps) {
  const selectedSet = new Set(value);

  const handleToggle = (agent: AgentMultiSelectOption) => {
    if (agent.disabled) return;
    const next = toggleAgentId(value, agent.id, allowEmpty);
    if (next.length === value.length && next.every((id, idx) => id === value[idx])) return;
    onChange(next);
  };

  if (variant === 'pill') {
    return (
      <div
        className={cn('flex flex-wrap items-center gap-1.5', className)}
        role="group"
        aria-label={ariaLabel}
        data-testid={testId}
      >
        {agents.map((agent) => {
          const disabled = agent.disabled === true;
          const selected = !disabled && selectedSet.has(agent.id);
          const label = agent.hint ? `${agent.name} · ${agent.hint}` : agent.name;
          return (
            <button
              key={agent.id}
              type="button"
              data-testid={testIdPrefix ? `${testIdPrefix}-${agent.id}` : undefined}
              aria-label={label}
              aria-pressed={selected}
              disabled={disabled}
              title={label}
              onClick={() => handleToggle(agent)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-caption transition-colors',
                disabled
                  ? 'cursor-not-allowed bg-field/40 text-ink-3 opacity-45 grayscale'
                  : selected
                    ? 'cursor-pointer bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/25'
                    : 'cursor-pointer bg-field/60 text-ink-2 hover:bg-hover hover:text-ink',
              )}
            >
              <BackendLogo backend={agent} size="sm" />
              <span>{agent.name}</span>
              {selected ? <CheckIcon className="size-3" /> : null}
            </button>
          );
        })}
        {value.length === 0 && emptyHint ? (
          <span className="ml-1 text-caption text-ink-4">{emptyHint}</span>
        ) : null}
      </div>
    );
  }

  const isMinimal = variant === 'minimal';

  return (
    <TooltipProvider delayDuration={150}>
      <div
        className={cn('flex flex-wrap items-center', isMinimal ? 'gap-1.5' : 'gap-1', className)}
        role="group"
        aria-label={ariaLabel}
        data-testid={testId}
      >
        {agents.map((agent) => {
          const disabled = agent.disabled === true;
          const selected = !disabled && selectedSet.has(agent.id);
          const label = agent.hint ? `${agent.name} · ${agent.hint}` : agent.name;
          const button = (
            <button
              type="button"
              data-testid={testIdPrefix ? `${testIdPrefix}-${agent.id}` : undefined}
              aria-label={label}
              aria-pressed={selected}
              disabled={disabled}
              title={label}
              onClick={() => handleToggle(agent)}
              className={cn(
                'inline-flex size-ctl-xs items-center justify-center rounded-lg transition-all',
                disabled
                  ? 'cursor-not-allowed opacity-25 grayscale'
                  : selected
                    ? isMinimal
                      ? 'cursor-pointer hover:bg-hover/70'
                      : 'cursor-pointer bg-accent-tint ring-1 ring-inset ring-brand/25'
                    : isMinimal
                      ? 'cursor-pointer opacity-30 grayscale hover:bg-hover/55 hover:opacity-85 hover:grayscale-0'
                      : 'cursor-pointer opacity-40 grayscale hover:bg-canvas/75 hover:opacity-90 hover:grayscale-0 dark:hover:bg-page/50',
              )}
            >
              <BackendLogo backend={agent} size="sm" />
            </button>
          );
          return (
            <Tooltip key={agent.id}>
              <TooltipTrigger asChild>
                {disabled ? <span className="inline-flex cursor-not-allowed">{button}</span> : button}
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-64 px-2.5 py-1.5 text-caption">
                <div className="flex flex-col gap-0.5">
                  <span className="font-medium">{agent.name}</span>
                  {agent.hint ? <span className="opacity-80">{agent.hint}</span> : null}
                </div>
              </TooltipContent>
            </Tooltip>
          );
        })}
        {value.length === 0 && emptyHint ? (
          <span className="ml-1 text-caption text-ink-4">{emptyHint}</span>
        ) : null}
      </div>
    </TooltipProvider>
  );
}
