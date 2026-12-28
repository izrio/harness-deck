/**
 * Chrome 扩展接管状态与 3 步引导卡片（P1-4）：
 * 在浏览器顶栏提供紧凑状态按钮（带连接状态圆点），点击弹出 Popover 查看连接状态、
 * 启用开关、端口、配对令牌、安装引导与活跃 Halo 标签组。
 */
import { useEffect, useRef, useState } from 'react';
import type { ChromeRelayState } from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../i18n.ts';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import { cn } from '../../lib/utils.ts';
import { setChromeRelayLocal } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  CheckIcon,
  CopyIcon,
  FolderOpenIcon,
  PlugIcon,
  RefreshIcon,
} from '../icons.tsx';

type RelayStatusKind = 'connected' | 'waiting' | 'stopped' | 'error';

function resolveRelayStatus(relay: ChromeRelayState | undefined): RelayStatusKind {
  if (!relay) return 'stopped';
  if (relay.error) return 'error';
  if (relay.connected) return 'connected';
  if (relay.enabled || relay.running) return 'waiting';
  return 'stopped';
}

function statusDotClass(status: RelayStatusKind): string {
  switch (status) {
    case 'connected':
      return 'bg-ok';
    case 'waiting':
      return 'bg-warn motion-safe:animate-[pulse_1.8s_steps(4,end)_infinite]';
    case 'error':
      return 'bg-err';
    default:
      return 'bg-ink-3/45';
  }
}

function statusBadgeVariant(status: RelayStatusKind): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'connected':
      return 'default';
    case 'error':
      return 'destructive';
    case 'waiting':
      return 'secondary';
    default:
      return 'outline';
  }
}

export interface ChromeRelayGuideCardProps {
  readonly relay: ChromeRelayState | undefined;
  readonly disabled?: boolean;
}

export function ChromeRelayGuideCard({ relay, disabled = false }: ChromeRelayGuideCardProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const status = resolveRelayStatus(relay);
  const enabled = Boolean(relay?.enabled);
  const tabGroups = relay?.tabGroups ?? [];

  const statusLabel = (() => {
    switch (status) {
      case 'connected':
        return t('browser.chromeRelay.status.connected');
      case 'waiting':
        return t('browser.chromeRelay.status.waiting');
      case 'error':
        return t('browser.chromeRelay.status.error');
      default:
        return t('browser.chromeRelay.status.stopped');
    }
  })();

  const handleToggleEnabled = (nextEnabled: boolean) => {
    const optimistic: ChromeRelayState = relay
      ? { ...relay, enabled: nextEnabled }
      : { enabled: nextEnabled, running: nextEnabled, connected: false, tabGroups: [] };
    setChromeRelayLocal(optimistic);
    postToHost({ type: 'setChromeRelayEnabled', payload: { enabled: nextEnabled } });
  };

  const handleCopyToken = () => {
    if (!relay?.token) return;
    void copyTextToClipboard(relay.token).then((ok) => {
      if (!ok) return;
      setCopied(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1_500);
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="chrome-relay-trigger"
          aria-label={t('browser.chromeRelay.title')}
          title={`${t('browser.chromeRelay.title')} · ${statusLabel}`}
          className={cn(
            'shrink-0 gap-1.5 px-2 text-ink-2 hover:bg-hover hover:text-ink',
            status === 'connected' && 'text-ink',
          )}
        >
          <span className="relative inline-flex shrink-0 items-center">
            <PlugIcon className="size-3.5" />
            <span
              aria-hidden="true"
              className={cn(
                'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-surface',
                statusDotClass(status),
              )}
            />
          </span>
          {tabGroups.length > 0 ? (
            <span className="font-mono text-micro tabular-nums text-ink-2">{tabGroups.length}</span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-80 max-w-[calc(100vw-24px)] p-0"
        data-testid="chrome-relay-popover"
      >
        <div className="flex flex-col divide-y divide-line/55">
          {/* 标题与状态 */}
          <div className="flex items-center justify-between gap-2 px-3.5 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-body-sm font-semibold text-ink">
                {t('browser.chromeRelay.title')}
              </span>
              <Badge variant={statusBadgeVariant(status)} className="shrink-0">
                <span aria-hidden="true" className={cn('size-1.5 rounded-full', statusDotClass(status))} />
                <span>{statusLabel}</span>
              </Badge>
            </div>
            <Switch
              size="sm"
              checked={enabled}
              disabled={disabled}
              aria-label={t('browser.chromeRelay.enabled')}
              data-testid="chrome-relay-switch"
              onCheckedChange={handleToggleEnabled}
            />
          </div>

          {/* 端口与活跃标签组数 */}
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-caption text-ink-2">
            <span className="font-mono tabular-nums">
              {relay?.port ? t('browser.chromeRelay.port', relay.port) : '—'}
            </span>
            <span className="tabular-nums text-ink-3">
              {t('browser.chromeRelay.tabGroupCount', tabGroups.length)}
            </span>
          </div>

          {relay?.error ? (
            <div className="bg-red-tint/65 px-3.5 py-2 text-caption break-words text-red" role="alert">
              {relay.error}
            </div>
          ) : null}

          {/* 已连接：活跃标签组；未连接：3 步安装引导 */}
          {status === 'connected' ? (
            <div className="flex flex-col gap-2 px-3.5 py-3">
              <span className="text-caption font-medium text-ink-2">
                {t('browser.chromeRelay.tabGroups')}
              </span>
              {tabGroups.length === 0 ? (
                <span className="text-caption text-ink-3">{t('browser.chromeRelay.noTabGroups')}</span>
              ) : (
                <div className="flex flex-col gap-1">
                  {tabGroups.map((group) => (
                    <div
                      key={`${group.scopeId}:${group.groupId ?? ''}`}
                      className="flex items-center justify-between gap-2 rounded-lg bg-canvas/70 px-2.5 py-1.5 text-caption dark:bg-page/50"
                    >
                      <span className="min-w-0 flex-1 truncate font-medium text-ink">
                        {group.title || group.scopeId}
                      </span>
                      {group.tabCount !== undefined ? (
                        <Badge variant="secondary" className="font-mono text-micro tabular-nums">
                          {group.tabCount}
                        </Badge>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2 px-3.5 py-3">
              <span className="text-caption font-medium text-ink-2">
                {t('browser.chromeRelay.guideTitle')}
              </span>
              <ol className="m-0 flex flex-col gap-1.5 pl-4 text-caption leading-relaxed text-ink-2">
                <li>{t('browser.chromeRelay.guideStep1')}</li>
                <li>{t('browser.chromeRelay.guideStep2')}</li>
                <li>{t('browser.chromeRelay.guideStep3')}</li>
              </ol>
            </div>
          )}

          {/* 操作按钮（同行严格等高 size="xs"） */}
          <div className="flex flex-wrap items-center gap-1.5 px-3.5 py-2.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabled}
              data-testid="chrome-relay-open-dir"
              onClick={() => postToHost({ type: 'openChromeExtensionFolder', payload: {} })}
            >
              <FolderOpenIcon className="size-3" />
              <span>{t('browser.chromeRelay.openDir')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={!relay?.token}
              data-testid="chrome-relay-copy-token"
              onClick={handleCopyToken}
            >
              {copied ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
              <span>{copied ? t('browser.chromeRelay.copiedToken') : t('browser.chromeRelay.copyToken')}</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled}
              title={t('browser.chromeRelay.resetTokenConfirm')}
              data-testid="chrome-relay-reset-token"
              onClick={() => postToHost({ type: 'regenerateChromeRelayToken', payload: {} })}
              className="ml-auto text-ink-2 hover:text-ink"
            >
              <RefreshIcon className="size-3" />
              <span>{t('browser.chromeRelay.resetToken')}</span>
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
