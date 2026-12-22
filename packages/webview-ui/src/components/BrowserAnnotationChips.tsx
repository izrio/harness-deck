/**
 * 浏览器页面元素引用芯片（BrowserAnnotationChips / SentBrowserAnnotationChips，参考 Kettu）：
 * - 输入框上方：展示已固定的元素引用胶囊与当前浏览器高亮选中区块胶囊，支持点击预览详情、复制选择器、切换包含/排除与一键移除；
 * - 用户消息气泡内：将发送时附带的结构化元素数据渲染为紧凑只读芯片，支持点击查看定位选择器、可见内容、CSS 来源与属性。
 */
import { useState } from 'react';
import type { BrowserElementAnnotation } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../i18n.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import {
  browserAnnotationHost,
  browserAnnotationKey,
  browserAnnotationLabel,
} from '../lib/browserAnnotations.ts';
import { cn } from '../lib/utils.ts';
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  GlobeIcon,
  InspectIcon,
  PlusIcon,
} from './icons.tsx';

function BrowserAnnotationPreview({
  annotation,
  actions,
}: {
  readonly annotation: BrowserElementAnnotation;
  readonly actions?: React.ReactNode;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const attrEntries = Object.entries(annotation.attributes ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0,
  );
  const metaParts = [
    `<${annotation.tag}>`,
    annotation.role && annotation.role !== annotation.tag ? annotation.role : undefined,
    annotation.rect.width > 0 || annotation.rect.height > 0
      ? `${annotation.rect.width} × ${annotation.rect.height}`
      : undefined,
  ].filter(Boolean);

  const copySelector = () => {
    void copyTextToClipboard(annotation.selector).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1_200);
    });
  };

  return (
    <div className="flex flex-col gap-2 text-body-sm">
      <div className="flex min-w-0 items-start gap-1.5">
        <GlobeIcon className="mt-0.5 size-3.5 shrink-0 text-ink-3" />
        <div className="min-w-0 flex-1">
          {annotation.pageTitle ? (
            <div className="truncate font-medium text-ink">{annotation.pageTitle}</div>
          ) : null}
          <div className="break-all text-caption text-ink-3">{annotation.url}</div>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2 text-caption text-ink-3">
          <span>{t('browserAnnotations.locator')}</span>
          <span className="font-mono text-micro tabular-nums">{metaParts.join(' · ')}</span>
        </div>
        <div className="flex items-start gap-1 rounded-md bg-inset px-2 py-1.5">
          <code className="min-w-0 flex-1 break-all font-mono text-caption text-ink">
            {annotation.selector}
          </code>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('wb.browser.inspectCopySelector')}
            title={t('wb.browser.inspectCopySelector')}
            onClick={copySelector}
            className="shrink-0 text-ink-3 hover:text-ink"
          >
            {copied ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
          </Button>
        </div>
      </div>

      {annotation.sourceCss ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-caption text-ink-3">{t('browserAnnotations.sourceCss')}</span>
          <code className="truncate font-mono text-caption text-ink-2" title={annotation.sourceCss}>
            {annotation.sourceCss}
          </code>
        </div>
      ) : null}

      {annotation.accessibleName && annotation.accessibleName !== annotation.text ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-caption text-ink-3">{t('browserAnnotations.accessibleName')}</span>
          <div className="line-clamp-2 text-caption text-ink-2">{annotation.accessibleName}</div>
        </div>
      ) : null}

      {annotation.text ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-caption text-ink-3">{t('browserAnnotations.visibleText')}</span>
          <div className="line-clamp-4 rounded-md bg-field/80 px-2 py-1.5 text-caption text-ink">
            {annotation.text}
          </div>
        </div>
      ) : null}

      {attrEntries.length > 0 ? (
        <div className="flex flex-col gap-0.5">
          <span className="text-caption text-ink-3">{t('browserAnnotations.attributes')}</span>
          <div className="flex flex-col gap-0.5 font-mono text-caption text-ink-2">
            {attrEntries.map(([key, value]) => (
              <div key={key} className="truncate">
                <span className="text-ink-3">{key}=</span>
                <span className="text-ink">{JSON.stringify(value)}</span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {actions ? (
        <div className="flex items-center justify-end gap-1.5 border-t border-line/60 pt-2">{actions}</div>
      ) : null}
    </div>
  );
}

/** 输入框上方：已固定的页面元素引用芯片 + 当前浏览器高亮选中的区块芯片。 */
export function BrowserAnnotationChips({
  pinned,
  active,
  activeIncluded,
  onRemovePinned,
  onToggleActive,
  onPinActive,
  onClearActive,
  className,
}: {
  readonly pinned: readonly BrowserElementAnnotation[];
  readonly active?: BrowserElementAnnotation;
  readonly activeIncluded: boolean;
  readonly onRemovePinned: (id: string) => void;
  readonly onToggleActive: () => void;
  readonly onPinActive: (annotation: BrowserElementAnnotation) => void;
  readonly onClearActive: () => void;
  readonly className?: string;
}) {
  const t = useT();
  const pinnedKeys = new Set(pinned.map(browserAnnotationKey));
  const showActive = active !== undefined && !pinnedKeys.has(browserAnnotationKey(active));

  if (pinned.length === 0 && !showActive) return null;

  return (
    <div
      role="list"
      aria-label={t('browserAnnotations.label')}
      data-testid="browser-annotation-chips"
      className={cn('flex flex-wrap items-center gap-1.5 px-2 pt-1.5', className)}
    >
      {pinned.map((item) => {
        const label = browserAnnotationLabel(item);
        const host = browserAnnotationHost(item.url);
        return (
          <div
            key={item.id}
            role="listitem"
            data-testid="browser-annotation-chip"
            className="chip inline-flex h-6.5 max-w-72 min-w-0 items-center gap-1 rounded-chip bg-field py-0.5 pr-1 pl-2 text-caption leading-4 text-ink-2 shadow-hairline transition-colors duration-100 hover:bg-hover hover:text-ink"
          >
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={t('browserAnnotations.inspect', label)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
                >
                  <InspectIcon className="size-3 shrink-0 text-accent-ink" />
                  <span className="min-w-0 truncate font-mono leading-4">{label}</span>
                  <span className="shrink-0 text-micro leading-4 text-ink-3">{host}</span>
                </button>
              </PopoverTrigger>
              <PopoverContent side="top" align="start" sideOffset={6} className="w-80 p-3">
                <BrowserAnnotationPreview annotation={item} />
              </PopoverContent>
            </Popover>
            <button
              type="button"
              className="chip__remove inline-flex size-5 shrink-0 items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-line/70 hover:text-ink"
              aria-label={t('browserAnnotations.remove', label)}
              onClick={() => onRemovePinned(item.id)}
            >
              <CloseIcon className="size-3" />
            </button>
          </div>
        );
      })}

      {showActive && active ? (
        <div
          role="listitem"
          data-testid="active-browser-selection-chip"
          data-included={activeIncluded ? 'true' : 'false'}
          className={cn(
            'chip inline-flex h-6.5 max-w-72 min-w-0 items-center gap-1 rounded-chip py-0.5 pr-1 pl-2 text-caption leading-4 transition-colors duration-100',
            activeIncluded
              ? 'bg-accent-tint/70 text-accent-ink shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--accent)_28%,transparent)] hover:bg-accent-tint'
              : 'border border-dashed border-line-strong bg-transparent text-ink-3 hover:bg-hover',
          )}
        >
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={t('browserAnnotations.inspect', browserAnnotationLabel(active))}
                title={t(activeIncluded ? 'browserAnnotations.activeIncludedHint' : 'browserAnnotations.activeExcludedHint')}
                className="flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none"
              >
                <InspectIcon className={cn('size-3 shrink-0', activeIncluded ? 'text-accent-ink' : 'text-ink-3')} />
                <span className={cn('min-w-0 truncate font-mono leading-4', !activeIncluded && 'line-through')}>
                  {browserAnnotationLabel(active)}
                </span>
                <span className="shrink-0 text-micro leading-4 opacity-75">
                  {t('browserAnnotations.activeBadge')}
                </span>
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" sideOffset={6} className="w-80 p-3">
              <BrowserAnnotationPreview
                annotation={active}
                actions={
                  <>
                    <Button type="button" variant="ghost" size="xs" onClick={onToggleActive}>
                      {activeIncluded ? t('browserAnnotations.excludeThis') : t('browserAnnotations.includeThis')}
                    </Button>
                    <Button type="button" variant="secondary" size="xs" onClick={() => onPinActive(active)}>
                      <PlusIcon className="size-3" />
                      <span>{t('browserAnnotations.pinToDraft')}</span>
                    </Button>
                  </>
                }
              />
            </PopoverContent>
          </Popover>
          <button
            type="button"
            className="chip__remove inline-flex size-5 shrink-0 items-center justify-center rounded-tight text-current/70 transition-colors duration-100 hover:bg-line/60 hover:text-ink"
            aria-label={t('browserAnnotations.clearActive')}
            title={t('browserAnnotations.clearActive')}
            onClick={onClearActive}
          >
            <CloseIcon className="size-3" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** 已发送用户消息气泡内的紧凑只读页面元素引用芯片。 */
export function SentBrowserAnnotationChips({
  annotations,
}: {
  readonly annotations: readonly BrowserElementAnnotation[];
}) {
  const t = useT();
  if (annotations.length === 0) return null;

  return (
    <div
      role="list"
      aria-label={t('browserAnnotations.sentLabel')}
      data-testid="sent-browser-annotation-chips"
      className="mt-1.5 flex max-w-full flex-wrap justify-end gap-1"
    >
      {annotations.map((item) => {
        const label = browserAnnotationLabel(item);
        const host = browserAnnotationHost(item.url);
        return (
          <Popover key={item.id}>
            <PopoverTrigger asChild>
              <button
                type="button"
                role="listitem"
                data-testid="sent-browser-annotation-chip"
                aria-label={t('browserAnnotations.inspect', label)}
                className="chip chip--small inline-flex h-6 max-w-72 items-center gap-1.5 overflow-hidden rounded-chip bg-surface px-2 text-caption text-ink-2 shadow-hairline transition-colors duration-100 hover:bg-hover hover:text-ink"
              >
                <InspectIcon className="size-3 shrink-0 text-accent-ink" />
                <span className="min-w-0 truncate font-mono">{label}</span>
                <span className="shrink-0 text-micro text-ink-3">{host}</span>
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="end" sideOffset={6} className="w-80 p-3">
              <BrowserAnnotationPreview annotation={item} />
            </PopoverContent>
          </Popover>
        );
      })}
    </div>
  );
}
