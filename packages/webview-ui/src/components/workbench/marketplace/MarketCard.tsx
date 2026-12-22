/**
 * 市场统一卡片（对齐 Kettu `MarketCardFrame` 三列卡片规范）：
 * - 左侧图标块 + 中间名称/认证徽章/发布者与分类元信息 + 右侧单一主动作（安装 / 配置 / 已安装）；
 * - 底部最多两行简介；点击整卡打开详情弹窗，点击右侧动作不冒泡。
 */
import type { KeyboardEvent, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  CheckIcon,
  DownloadIcon,
  ShieldCheckIcon,
  SlidersIcon,
  SpinnerIcon,
} from '../../icons.tsx';
import { MarketItemTile } from './MarketItemTile.tsx';

export function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(count);
}

export interface MarketCardProps {
  readonly kind: 'skill' | 'mcp' | 'plugin';
  readonly itemId?: string;
  readonly name: string;
  readonly brand?: string;
  readonly repo?: string;
  readonly url?: string;
  readonly publisher?: string | null;
  /** 在单一类型视图中省略（对齐 Kettu D2 规则）。 */
  readonly kindLabel?: string | null;
  readonly verified?: boolean;
  /** 未认证社区条目展示安装数/星标数（不与认证徽章并排拥挤）。 */
  readonly statText?: string | null;
  readonly description?: string | null;
  readonly installed: boolean;
  readonly installing?: boolean;
  readonly needsConfig?: boolean;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly actionTestId?: string;
  readonly onOpen: () => void;
  readonly onAction: () => void;
  readonly actionLabel?: string;
  readonly installedLabel?: string;
  readonly extraBadge?: ReactNode;
}

export function MarketCard({
  kind,
  itemId,
  name,
  brand,
  repo,
  url,
  publisher,
  kindLabel,
  verified = false,
  statText,
  description,
  installed,
  installing = false,
  needsConfig = false,
  disabled = false,
  testId,
  actionTestId,
  onOpen,
  onAction,
  actionLabel,
  installedLabel,
}: MarketCardProps) {
  const t = useT();

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpen();
    }
  };

  const metaParts: string[] = [];
  if (publisher) metaParts.push(publisher);
  if (kindLabel) metaParts.push(kindLabel);
  if (!verified && statText) metaParts.push(statText);
  else if (verified && statText && !kindLabel) metaParts.push(statText);

  return (
    <article
      tabIndex={0}
      role="link"
      data-testid={testId}
      onClick={onOpen}
      onKeyDown={onKeyDown}
      className={cn(
        'group/mcard relative flex min-w-0 cursor-pointer flex-col gap-2.5 rounded-2xl bg-field/55 p-3.5 text-left transition-[background-color,box-shadow] duration-150',
        'hover:bg-field/85 hover:shadow-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        'dark:bg-surface/65 dark:hover:bg-surface/90',
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <MarketItemTile
          kind={kind}
          {...(itemId ? { id: itemId } : {})}
          name={name}
          {...(brand ? { brand } : {})}
          {...(repo ? { repo } : {})}
          {...(url ? { url } : {})}
          {...(description ? { description } : {})}
          size="md"
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-1">
            <span className="truncate text-[13.5px] leading-5 font-medium text-ink" title={name}>
              {name}
            </span>
            {verified ? (
              <span
                className="inline-flex shrink-0 items-center text-accent-ink"
                title={t('wb.market.verified')}
                aria-label={t('wb.market.verified')}
              >
                <ShieldCheckIcon className="size-3.5" />
              </span>
            ) : null}
          </div>
          {metaParts.length > 0 ? (
            <div className="flex min-w-0 items-center gap-1 truncate text-caption leading-4.5 text-ink-3">
              {metaParts.map((part, idx) => (
                <span key={`${part}-${idx}`} className={idx === 0 ? 'truncate' : 'shrink-0'}>
                  {idx > 0 ? <span className="mr-1 text-ink-3/60">·</span> : null}
                  {part}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div
          className="shrink-0"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          {installed ? (
            <span
              data-testid={actionTestId}
              className="inline-flex h-6 items-center gap-1 px-1.5 text-caption font-medium text-ink-3"
            >
              <CheckIcon className="size-3.5 text-green" />
              <span>{installedLabel ?? t('wb.market.installed')}</span>
            </span>
          ) : (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={disabled || installing}
              data-testid={actionTestId}
              onClick={onAction}
              className="gap-1 px-2"
            >
              {installing ? (
                <SpinnerIcon className="size-3" />
              ) : needsConfig ? (
                <SlidersIcon className="size-3" />
              ) : (
                <DownloadIcon className="size-3" />
              )}
              <span>{actionLabel ?? (needsConfig ? t('wb.market.configure') : t('wb.market.install'))}</span>
            </Button>
          )}
        </div>
      </div>

      {description ? (
        <p className="m-0 line-clamp-2 text-body-sm leading-5 text-ink-2">{description}</p>
      ) : null}
    </article>
  );
}
