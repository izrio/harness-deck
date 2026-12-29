/**
 * 设置 -> 其他 -> 跨设备零知识加密配置同步：
 * 使用本机口令（scrypt + AES-256-GCM）加密服务商、账号、MCP 与脱敏规则，
 * 依托已配置的 WebDAV / GCS / Google Drive 远端存储执行推送与拉取恢复。
 */
import { useEffect, useMemo, useState } from 'react';
import type { Locale, RemoteStorageKind } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { ValuePill } from '../beautifului/ValuePill.tsx';
import {
  AlertTriangleIcon,
  CheckIcon,
  DownloadIcon,
  LockIcon,
  SaveIcon,
  UploadIcon,
} from '../icons.tsx';
import { useT } from '../../i18n.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { SettingsSection } from './SettingsSection.tsx';

const DEFAULT_REMOTE_FILENAME = 'halo-sync-bundle.enc.json';
const LOCAL_SHARED_SYNC_STORAGE_ID = '__local_shared__';
const AUTO_SYNC_INTERVAL_OPTIONS = [0, 15, 30, 60, 240] as const;

let configSyncReqSeq = 1;

function formatStorageKind(kind: RemoteStorageKind): string {
  switch (kind) {
    case 'webdav':
      return 'WebDAV';
    case 'google-cloud-storage':
      return 'GCS';
    case 'google-drive':
      return 'Google Drive';
  }
}

function formatSyncTimestamp(timestamp: number | undefined, locale: Locale): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return '—';
  try {
    return new Date(timestamp).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      hour12: false,
    });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function ConfigSyncSection() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';

  const configSync = useView((s) => s.providers.configSync);
  const storages = useView((s) => s.remoteStorages.items);
  const configSyncResult = useView((s) => s.configSyncResult);

  const [storageId, setStorageId] = useState<string>(configSync?.storageId ?? '');
  const [remoteFileName, setRemoteFileName] = useState<string>(
    configSync?.remoteFileName || DEFAULT_REMOTE_FILENAME,
  );
  const [passphrase, setPassphrase] = useState('');
  const [includeSecrets, setIncludeSecrets] = useState<boolean>(configSync?.includeSecrets ?? true);
  const [autoSyncIntervalMin, setAutoSyncIntervalMin] = useState<number>(
    configSync?.autoSyncIntervalMin ?? 0,
  );
  const [strategy, setStrategy] = useState<'merge' | 'overwrite'>('merge');

  useEffect(() => {
    setStorageId(configSync?.storageId ?? '');
    setRemoteFileName(configSync?.remoteFileName || DEFAULT_REMOTE_FILENAME);
    setIncludeSecrets(configSync?.includeSecrets ?? true);
    setAutoSyncIntervalMin(configSync?.autoSyncIntervalMin ?? 0);
  }, [
    configSync?.storageId,
    configSync?.remoteFileName,
    configSync?.includeSecrets,
    configSync?.autoSyncIntervalMin,
  ]);

  const effectiveStorageId = storageId || configSync?.storageId || '';
  const isLocalSharedTarget = effectiveStorageId === LOCAL_SHARED_SYNC_STORAGE_ID;

  const lastSync = useMemo(() => {
    if (configSyncResult) {
      return {
        direction: configSyncResult.direction,
        ok: configSyncResult.ok,
        message: configSyncResult.message,
        at: configSyncResult.syncedAt ?? configSync?.lastSyncAt,
      };
    }
    if (
      configSync?.lastSyncAction &&
      (configSync.lastSyncAt !== undefined || configSync.lastSyncMessage)
    ) {
      return {
        direction: configSync.lastSyncAction,
        ok: configSync.lastSyncOk !== false,
        message: configSync.lastSyncMessage ?? '',
        at: configSync.lastSyncAt,
      };
    }
    return undefined;
  }, [configSync, configSyncResult]);

  const handleSave = () => {
    const trimmedFile = remoteFileName.trim() || DEFAULT_REMOTE_FILENAME;
    const trimmedPassphrase = passphrase.trim();
    postToHost({
      type: 'setConfigSync',
      payload: {
        enabled: Boolean(storageId),
        ...(storageId ? { storageId } : {}),
        remoteFileName: trimmedFile,
        includeSecrets,
        autoSyncIntervalMin,
        ...(trimmedPassphrase ? { passphrase: trimmedPassphrase } : {}),
      },
    });
  };

  const handleRunSync = (direction: 'push' | 'pull') => {
    const trimmedPassphrase = passphrase.trim();
    postToHost({
      type: 'runConfigSync',
      payload: {
        requestId: ++configSyncReqSeq,
        direction,
        ...(direction === 'pull' ? { strategy } : {}),
        ...(trimmedPassphrase ? { passphrase: trimmedPassphrase } : {}),
      },
    });
  };

  return (
    <SettingsSection title={t('settings.sync.title')} testId="settings-config-sync">
      <div className="flex flex-col divide-y divide-line/55 px-4">
        <div className="py-3.5">
          <p className="m-0 text-body-sm leading-relaxed text-ink-3">{t('settings.sync.desc')}</p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-body leading-5 text-ink">{t('settings.sync.storage')}</div>
            {storages.length === 0 && !isLocalSharedTarget ? (
              <div
                className="mt-1 text-caption leading-relaxed text-ink-3"
                data-testid="config-sync-no-storage"
              >
                {t('settings.sync.noStorage')}
              </div>
            ) : isLocalSharedTarget ? (
              <div
                className="mt-1 text-caption leading-relaxed text-ink-3"
                data-testid="config-sync-local-hint"
              >
                {t('settings.sync.localSharedHint')}
              </div>
            ) : null}
          </div>
          <div className="w-60 max-w-full shrink-0">
            <Select
              value={storageId}
              disabled={remoteReadOnly}
              onValueChange={setStorageId}
            >
              <SelectTrigger
                size="sm"
                className="w-full"
                data-testid="config-sync-storage"
                aria-label={t('settings.sync.storage')}
              >
                <SelectValue placeholder={t('settings.sync.storagePlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={LOCAL_SHARED_SYNC_STORAGE_ID}>
                  {t('settings.sync.localSharedOption')}
                </SelectItem>
                {storages.map((item) => (
                  <SelectItem key={item.id} value={item.id}>
                    {`${item.name} (${formatStorageKind(item.kind)})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <label
            htmlFor="config-sync-filename-input"
            className="min-w-0 flex-1 text-body leading-5 text-ink"
          >
            {t('settings.sync.remoteFile')}
          </label>
          <div className="w-60 max-w-full shrink-0">
            <Input
              id="config-sync-filename-input"
              size="sm"
              data-testid="config-sync-filename"
              className="font-mono text-body-sm"
              disabled={remoteReadOnly}
              value={remoteFileName}
              placeholder={DEFAULT_REMOTE_FILENAME}
              onChange={(e) => setRemoteFileName(e.target.value)}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <label
              htmlFor="config-sync-passphrase-input"
              className="text-body leading-5 text-ink"
            >
              {t('settings.sync.passphrase')}
            </label>
            {configSync?.hasPassphrase ? (
              <ValuePill tone="green" data-testid="config-sync-passphrase-saved">
                <LockIcon className="size-3" />
                <span>{t('settings.sync.passphraseSaved')}</span>
              </ValuePill>
            ) : null}
          </div>
          <div className="w-60 max-w-full shrink-0">
            <Input
              id="config-sync-passphrase-input"
              size="sm"
              type="password"
              autoComplete="new-password"
              data-testid="config-sync-passphrase"
              disabled={remoteReadOnly}
              value={passphrase}
              placeholder={t('settings.sync.passphrasePlaceholder')}
              onChange={(e) => setPassphrase(e.target.value)}
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-6 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="text-body leading-5 text-ink">{t('settings.sync.includeSecrets')}</div>
            <div className="mt-1 text-body-sm leading-relaxed text-ink-3">
              {t('settings.sync.includeSecretsHint')}
            </div>
          </div>
          <Switch
            data-testid="config-sync-include-secrets"
            aria-label={t('settings.sync.includeSecrets')}
            disabled={remoteReadOnly}
            checked={includeSecrets}
            onCheckedChange={setIncludeSecrets}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <span className="min-w-0 flex-1 text-body leading-5 text-ink">
            {t('settings.sync.autoInterval')}
          </span>
          <div className="w-60 max-w-full shrink-0">
            <Select
              value={String(autoSyncIntervalMin)}
              disabled={remoteReadOnly}
              onValueChange={(val) => setAutoSyncIntervalMin(Number(val))}
            >
              <SelectTrigger
                size="sm"
                className="w-full"
                data-testid="config-sync-interval"
                aria-label={t('settings.sync.autoInterval')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {AUTO_SYNC_INTERVAL_OPTIONS.map((mins) => (
                  <SelectItem key={mins} value={String(mins)}>
                    {mins === 0 ? t('settings.sync.autoOff') : t('settings.sync.autoMinutes', mins)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
          <span className="min-w-0 flex-1 text-body leading-5 text-ink">
            {t('settings.sync.strategy')}
          </span>
          <div className="w-60 max-w-full shrink-0">
            <Select
              value={strategy}
              disabled={remoteReadOnly}
              onValueChange={(val) => setStrategy(val as 'merge' | 'overwrite')}
            >
              <SelectTrigger
                size="sm"
                className="w-full"
                data-testid="config-sync-strategy"
                aria-label={t('settings.sync.strategy')}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="merge">{t('settings.sync.strategyMerge')}</SelectItem>
                <SelectItem value="overwrite">{t('settings.sync.strategyOverwrite')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {lastSync ? (
          <div className="py-3.5" data-testid="config-sync-status">
            <div className="flex flex-wrap items-center gap-2 rounded-xl bg-canvas/70 px-3 py-2 text-caption text-ink-2 dark:bg-page/50">
              <ValuePill tone={lastSync.ok ? 'green' : 'red'} data-testid="config-sync-status-pill">
                {lastSync.ok ? (
                  <CheckIcon className="size-3" />
                ) : (
                  <AlertTriangleIcon className="size-3" />
                )}
                <span>
                  {lastSync.direction === 'push'
                    ? t('settings.sync.dirPush')
                    : t('settings.sync.dirPull')}
                </span>
              </ValuePill>
              <span className="min-w-0 flex-1 tabular-nums">
                {t(
                  'settings.sync.lastStatus',
                  lastSync.direction === 'push'
                    ? t('settings.sync.dirPush')
                    : t('settings.sync.dirPull'),
                  formatSyncTimestamp(lastSync.at, locale),
                  lastSync.message,
                )}
              </span>
            </div>
          </div>
        ) : null}

        {!remoteReadOnly ? (
          <div className="flex flex-wrap items-center gap-2 py-3.5">
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="config-sync-save"
              onClick={handleSave}
            >
              <SaveIcon className="size-3.5" />
              <span>{t('settings.sync.save')}</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={!effectiveStorageId}
              data-testid="config-sync-push"
              onClick={() => handleRunSync('push')}
            >
              <UploadIcon className="size-3.5" />
              <span>{t('settings.sync.pushNow')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!effectiveStorageId}
              data-testid="config-sync-pull"
              onClick={() => handleRunSync('pull')}
            >
              <DownloadIcon className="size-3.5" />
              <span>{t('settings.sync.pullNow')}</span>
            </Button>
          </div>
        ) : null}
      </div>
    </SettingsSection>
  );
}
