/**
 * 浏览器顶部导航工具条：
 * 后退/前进/刷新、地址输入框，以及右侧 5 个核心操作（标注元素、视口预设、页内查找、DevTools、外部打开）。
 */
import type { FormEvent, MutableRefObject } from 'react';
import type { BrowserState, BrowserViewportPreset } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import {
  AnnotateElementIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  ExternalLinkIcon,
  MonitorIcon,
  RefreshIcon,
  ScalingIcon,
  SearchIcon,
  SmartphoneIcon,
  SquareCodeIcon,
  TabletIcon,
} from '../../icons.tsx';

export interface BrowserToolbarProps {
  readonly browser: BrowserState;
  readonly isRunning: boolean;
  readonly isStarting: boolean;
  readonly hasRealUrl: boolean;
  readonly remoteReadOnly: boolean;
  readonly urlInput: string;
  readonly urlInputRef: MutableRefObject<HTMLInputElement | null>;
  readonly urlFocusedRef: MutableRefObject<boolean>;
  readonly annotateMode: boolean;
  readonly canAnnotate: boolean;
  readonly hasLockedSelection: boolean;
  readonly viewportPopoverOpen: boolean;
  readonly findOpen: boolean;
  readonly devtoolsOpen: boolean;
  readonly errorCount: number;
  readonly onUrlInputChange: (value: string) => void;
  readonly onSubmitUrl: (event: FormEvent) => void;
  readonly onTriggerSubmitUrl: () => void;
  readonly onToggleAnnotateMode: () => void;
  readonly onViewportPopoverOpenChange: (open: boolean) => void;
  readonly onSelectViewportPreset: (preset: BrowserViewportPreset) => void;
  readonly onToggleFindBar: () => void;
  readonly onToggleDevtools: () => void;
  readonly onCloseFindBar: (notifyHost?: boolean) => void;
  readonly onCancelPageSelections: (options?: {
    readonly clearAnnotations?: boolean;
    readonly notifyHost?: boolean;
  }) => void;
}

export function BrowserToolbar({
  browser,
  isRunning,
  isStarting,
  hasRealUrl,
  remoteReadOnly,
  urlInput,
  urlInputRef,
  urlFocusedRef,
  annotateMode,
  canAnnotate,
  hasLockedSelection,
  viewportPopoverOpen,
  findOpen,
  devtoolsOpen,
  errorCount,
  onUrlInputChange,
  onSubmitUrl,
  onTriggerSubmitUrl,
  onToggleAnnotateMode,
  onViewportPopoverOpenChange,
  onSelectViewportPreset,
  onToggleFindBar,
  onToggleDevtools,
  onCloseFindBar,
  onCancelPageSelections,
}: BrowserToolbarProps) {
  const t = useT();

  return (
    <div
      className="flex h-ctl-lg shrink-0 items-center gap-1 border-b border-sidebar-border bg-sidebar/60 px-2"
      data-testid="browser-toolbar"
    >
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-back-btn"
          aria-label={t('wb.browser.back')}
          title={t('wb.browser.back')}
          disabled={!isRunning || !browser.canGoBack || remoteReadOnly}
          onClick={() => {
            onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
            onCloseFindBar(false);
            postToHost({ type: 'browserBack', payload: {} });
          }}
          className="text-ink-2 hover:bg-hover hover:text-ink"
        >
          <ArrowLeftIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-forward-btn"
          aria-label={t('wb.browser.forward')}
          title={t('wb.browser.forward')}
          disabled={!isRunning || !browser.canGoForward || remoteReadOnly}
          onClick={() => {
            onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
            onCloseFindBar(false);
            postToHost({ type: 'browserForward', payload: {} });
          }}
          className="text-ink-2 hover:bg-hover hover:text-ink"
        >
          <ArrowRightIcon className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-reload-btn"
          aria-label={t('wb.browser.reload')}
          title={t('wb.browser.reload')}
          disabled={!isRunning || remoteReadOnly}
          onClick={() => {
            onCancelPageSelections({ clearAnnotations: true, notifyHost: true });
            onCloseFindBar(false);
            postToHost({ type: 'browserReload', payload: {} });
          }}
          className="text-ink-2 hover:bg-hover hover:text-ink"
        >
          <RefreshIcon className={cn('size-3.5', (browser.loading || isStarting) && 'spin')} />
        </Button>
      </div>

      <form onSubmit={onSubmitUrl} className="min-w-0 flex-1">
        <Input
          ref={urlInputRef}
          size="xs"
          data-testid="browser-url-input"
          value={urlInput}
          onFocus={() => {
            urlFocusedRef.current = true;
          }}
          onBlur={() => {
            urlFocusedRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onTriggerSubmitUrl();
            } else if (e.key === 'Escape') {
              urlFocusedRef.current = false;
              onUrlInputChange(browser.url === 'about:blank' ? '' : browser.url);
              urlInputRef.current?.blur();
            }
          }}
          onChange={(e) => onUrlInputChange(e.target.value)}
          placeholder={t('wb.browser.urlPlaceholder')}
          aria-label={t('wb.browser.urlPlaceholder')}
          disabled={remoteReadOnly}
          className="bg-surface/90 font-mono text-caption"
        />
      </form>

      {/* 右侧 5 个核心操作：1.标注页面元素 2.页面尺寸 3.在页面中查找 4.打开 DevTools 5.在浏览器中打开 */}
      <div className="flex shrink-0 items-center gap-0.5" data-testid="browser-toolbar-actions">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-annotate-btn"
          aria-label={
            hasLockedSelection
              ? t('wb.browser.annotateClearSelection')
              : annotateMode
                ? t('wb.browser.annotateExit')
                : t('wb.browser.annotateMode')
          }
          title={
            hasLockedSelection
              ? t('wb.browser.annotateClearSelection')
              : annotateMode
                ? t('wb.browser.annotateExit')
                : t('wb.browser.annotateMode')
          }
          aria-pressed={annotateMode || hasLockedSelection}
          disabled={!canAnnotate && !annotateMode && !hasLockedSelection}
          onClick={onToggleAnnotateMode}
          className={cn(
            'text-ink-2 hover:bg-hover hover:text-ink',
            (annotateMode || hasLockedSelection) &&
              'bg-accent-tint text-accent-ink ring-1 ring-brand/35 hover:bg-accent-tint',
          )}
        >
          <AnnotateElementIcon className="size-3.5" />
        </Button>

        <Popover open={viewportPopoverOpen} onOpenChange={onViewportPopoverOpenChange}>
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="browser-viewport-btn"
              aria-label={t('wb.browser.pageSize')}
              title={t('wb.browser.pageSize')}
              disabled={!isRunning || remoteReadOnly}
              className={cn(
                'text-ink-2 hover:bg-hover hover:text-ink',
                viewportPopoverOpen && 'bg-hover text-ink',
              )}
            >
              <ScalingIcon className="size-3.5" />
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" sideOffset={6} className="w-56 p-1.5" data-testid="browser-viewport-popover">
            <div className="px-2 py-1 text-caption font-medium text-ink-3">{t('wb.browser.pageSize')}</div>
            <div className="flex flex-col gap-0.5">
              {(
                [
                  {
                    preset: 'responsive' as const,
                    label: t('wb.browser.viewport.fit'),
                    meta: t('wb.browser.viewport.fitMeta'),
                    icon: <ScalingIcon className="size-3.5 shrink-0 text-ink-2" />,
                  },
                  {
                    preset: 'desktop' as const,
                    label: t('wb.browser.viewport.desktopLabel'),
                    meta: t('wb.browser.viewport.desktopMeta'),
                    icon: <MonitorIcon className="size-3.5 shrink-0 text-ink-2" />,
                  },
                  {
                    preset: 'tablet' as const,
                    label: t('wb.browser.viewport.tabletLabel'),
                    meta: t('wb.browser.viewport.tabletMeta'),
                    icon: <TabletIcon className="size-3.5 shrink-0 text-ink-2" />,
                  },
                  {
                    preset: 'mobile' as const,
                    label: t('wb.browser.viewport.mobileLabel'),
                    meta: t('wb.browser.viewport.mobileMeta'),
                    icon: <SmartphoneIcon className="size-3.5 shrink-0 text-ink-2" />,
                  },
                ] as const
              ).map((item) => {
                const active = browser.viewportPreset === item.preset;
                return (
                  <Button
                    key={item.preset}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`browser-viewport-option-${item.preset}`}
                    onClick={() => onSelectViewportPreset(item.preset)}
                    className={cn(
                      'w-full justify-between px-2 font-normal text-ink hover:bg-hover',
                      active && 'bg-hover/70 font-medium',
                    )}
                  >
                    <span className="flex items-center gap-2">
                      {item.icon}
                      <span className="text-body-sm">{item.label}</span>
                    </span>
                    <span className="flex items-center gap-1.5 text-caption text-ink-3 tabular-nums">
                      <span>{item.meta}</span>
                      <CheckIcon className={cn('size-3.5 text-ink', !active && 'opacity-0')} />
                    </span>
                  </Button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-find-btn"
          aria-label={t('wb.browser.find')}
          title={t('wb.browser.find')}
          aria-pressed={findOpen}
          disabled={!isRunning || !hasRealUrl || remoteReadOnly}
          onClick={onToggleFindBar}
          className={cn(
            'text-ink-2 hover:bg-hover hover:text-ink',
            findOpen && 'bg-accent-tint text-accent-ink ring-1 ring-brand/35 hover:bg-accent-tint',
          )}
        >
          <SearchIcon className="size-3.5" />
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-console-toggle"
          aria-label={t('wb.browser.openDevtools')}
          title={`${t('wb.browser.openDevtools')} (Ctrl+Shift+I)`}
          aria-pressed={devtoolsOpen}
          onClick={onToggleDevtools}
          className={cn(
            'relative text-ink-2 hover:bg-hover hover:text-ink',
            devtoolsOpen && 'bg-accent-tint text-accent-ink ring-1 ring-brand/35 hover:bg-accent-tint',
          )}
        >
          <SquareCodeIcon className="size-3.5" />
          {errorCount > 0 ? (
            <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-red" aria-hidden="true" />
          ) : null}
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="browser-open-external-btn"
          aria-label={t('wb.browser.openInBrowser')}
          title={t('wb.browser.openInBrowser')}
          disabled={!hasRealUrl}
          onClick={() => {
            if (hasRealUrl) {
              postToHost({ type: 'openExternal', payload: { url: browser.url } });
            }
          }}
          className="text-ink-2 hover:bg-hover hover:text-ink"
        >
          <ExternalLinkIcon className="size-3.5" />
        </Button>
      </div>
    </div>
  );
}
