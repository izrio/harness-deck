/**
 * 账号管理增强弹窗（参考 cockpit-tools）：
 * 1. AccountAutomationDialog：低配额 / 过期自动切号策略 + 后台定时刷新配额
 * 2. AccountPortabilityDialog：兼容 Halo JSON 与 cockpit-tools 格式的导入 / 导出备份
 */
import { useEffect, useRef, useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import type {
  AccountAutomationConfig,
  AccountAutoSwitchStrategy,
  BackendView,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../i18n.ts';
import {
  beginAccountsExportRequest,
  clearAccountsExportResult,
  showToast,
  useView,
} from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BackendLogo } from '../BackendLogo.tsx';
import {
  CalendarCheckIcon,
  CheckIcon,
  CopyIcon,
  ErrorIcon,
  FileIcon,
  RefreshIcon,
  SpinnerIcon,
  ZapIcon,
} from '../icons.tsx';

const DEFAULT_AUTOMATION: AccountAutomationConfig = {
  autoSwitchEnabled: false,
  autoSwitchThresholdPercent: 5,
  autoSwitchStrategy: 'highest-quota',
  cacheStickySession: false,
  autoRefreshIntervalMin: 0,
  codebuddyAutoCheckin: false,
};

const THRESHOLD_OPTIONS = [5, 10, 15, 20, 30] as const;
const REFRESH_INTERVAL_OPTIONS = [0, 5, 15, 30, 60] as const;
const EXPORT_ALL_VALUE = '__all__';

export function AccountAutomationDialog({
  open,
  onOpenChange,
  automation,
  checkingIn = false,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly automation?: AccountAutomationConfig;
  readonly checkingIn?: boolean;
}) {
  const t = useT();
  const cfg = automation ?? DEFAULT_AUTOMATION;
  const thresholdOptions = THRESHOLD_OPTIONS.includes(
    cfg.autoSwitchThresholdPercent as (typeof THRESHOLD_OPTIONS)[number],
  )
    ? THRESHOLD_OPTIONS
    : [...THRESHOLD_OPTIONS, cfg.autoSwitchThresholdPercent].sort((a, b) => a - b);
  const refreshOptions = REFRESH_INTERVAL_OPTIONS.includes(
    cfg.autoRefreshIntervalMin as (typeof REFRESH_INTERVAL_OPTIONS)[number],
  )
    ? REFRESH_INTERVAL_OPTIONS
    : [...REFRESH_INTERVAL_OPTIONS, cfg.autoRefreshIntervalMin].sort((a, b) => a - b);

  const update = (patch: Partial<AccountAutomationConfig>) => {
    postToHost({
      type: 'setAccountAutomation',
      payload: {
        ...(patch.autoSwitchEnabled !== undefined ? { autoSwitchEnabled: patch.autoSwitchEnabled } : {}),
        ...(patch.autoSwitchThresholdPercent !== undefined
          ? { autoSwitchThresholdPercent: patch.autoSwitchThresholdPercent }
          : {}),
        ...(patch.autoSwitchStrategy !== undefined ? { autoSwitchStrategy: patch.autoSwitchStrategy } : {}),
        ...(patch.cacheStickySession !== undefined ? { cacheStickySession: patch.cacheStickySession } : {}),
        ...(patch.autoRefreshIntervalMin !== undefined
          ? { autoRefreshIntervalMin: patch.autoRefreshIntervalMin }
          : {}),
        ...(patch.codebuddyAutoCheckin !== undefined
          ? { codebuddyAutoCheckin: patch.codebuddyAutoCheckin }
          : {}),
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="account-automation-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ZapIcon className="size-4 text-accent-ink" />
            <span>{t('settings.accounts.automation.title')}</span>
          </DialogTitle>
          <DialogDescription>{t('settings.accounts.automation.desc')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3.5">
          <div className="flex items-center justify-between gap-4 rounded-xl bg-field/60 px-3.5 py-3">
            <span className="text-body font-medium text-ink">
              {t('settings.accounts.automation.enable')}
            </span>
            <Switch
              data-testid="account-auto-switch-toggle"
              aria-label={t('settings.accounts.automation.enable')}
              checked={cfg.autoSwitchEnabled}
              onCheckedChange={(checked) => update({ autoSwitchEnabled: checked })}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="account-auto-threshold-select" className="text-body-sm font-medium text-ink-2">
                {t('settings.accounts.automation.threshold')}
              </Label>
              <Select
                value={String(cfg.autoSwitchThresholdPercent)}
                onValueChange={(val) => update({ autoSwitchThresholdPercent: Number(val) })}
              >
                <SelectTrigger
                  id="account-auto-threshold-select"
                  size="sm"
                  className="w-full"
                  data-testid="account-auto-threshold"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {thresholdOptions.map((pct) => (
                    <SelectItem key={pct} value={String(pct)}>
                      ≤ {pct}%
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="account-auto-strategy-select" className="text-body-sm font-medium text-ink-2">
                {t('settings.accounts.automation.strategy')}
              </Label>
              <Select
                value={cfg.autoSwitchStrategy}
                onValueChange={(val) => update({ autoSwitchStrategy: val as AccountAutoSwitchStrategy })}
              >
                <SelectTrigger
                  id="account-auto-strategy-select"
                  size="sm"
                  className="w-full"
                  data-testid="account-auto-strategy"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="highest-quota">
                    {t('settings.accounts.automation.strategyHighest')}
                  </SelectItem>
                  <SelectItem value="round-robin">
                    {t('settings.accounts.automation.strategyRoundRobin')}
                  </SelectItem>
                  <SelectItem value="expiring-soon">
                    {t('settings.accounts.automation.expiringSoon')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex items-center justify-between gap-4 rounded-xl bg-field/60 px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-body font-medium text-ink">
                {t('settings.accounts.automation.cacheSticky')}
              </div>
              <div className="mt-0.5 text-caption leading-relaxed text-ink-3">
                {t('settings.accounts.automation.cacheStickyHint')}
              </div>
            </div>
            <Switch
              data-testid="account-auto-cache-sticky"
              aria-label={t('settings.accounts.automation.cacheSticky')}
              checked={cfg.cacheStickySession === true}
              onCheckedChange={(checked) => update({ cacheStickySession: checked })}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="account-auto-refresh-select" className="text-body-sm font-medium text-ink-2">
              {t('settings.accounts.automation.refreshInterval')}
            </Label>
            <Select
              value={String(cfg.autoRefreshIntervalMin)}
              onValueChange={(val) => update({ autoRefreshIntervalMin: Number(val) })}
            >
              <SelectTrigger
                id="account-auto-refresh-select"
                size="sm"
                className="w-full"
                data-testid="account-auto-refresh-interval"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {refreshOptions.map((mins) => (
                  <SelectItem key={mins} value={String(mins)}>
                    {mins === 0
                      ? t('settings.accounts.automation.refreshOff')
                      : t('settings.accounts.automation.refreshMin', mins)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-start justify-between gap-4 rounded-xl bg-field/60 px-3.5 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-body font-medium text-ink">
                {t('settings.accounts.automation.codebuddyCheckin')}
              </div>
              <div className="mt-0.5 text-caption leading-relaxed text-ink-3">
                {t('settings.accounts.automation.codebuddyCheckinHint')}
              </div>
              <div className="mt-2">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={checkingIn}
                  data-testid="account-codebuddy-checkin-now"
                  onClick={() => postToHost({ type: 'checkinAccount', payload: {} })}
                >
                  {checkingIn ? (
                    <SpinnerIcon className="size-3" />
                  ) : (
                    <CalendarCheckIcon className="size-3" />
                  )}
                  <span>
                    {checkingIn
                      ? t('settings.accounts.checkin.checking')
                      : t('settings.accounts.automation.checkinNow')}
                  </span>
                </Button>
              </div>
            </div>
            <Switch
              data-testid="account-codebuddy-auto-checkin-toggle"
              aria-label={t('settings.accounts.automation.codebuddyCheckin')}
              checked={cfg.codebuddyAutoCheckin === true}
              onCheckedChange={(checked) => update({ codebuddyAutoCheckin: checked })}
            />
          </div>

          {cfg.lastAutoSwitch ? (
            <div
              data-testid="account-auto-last-switch"
              className="rounded-xl bg-field/55 px-3 py-2 text-caption leading-relaxed text-ink-2"
            >
              {t(
                'settings.accounts.automation.lastSwitch',
                cfg.lastAutoSwitch.toLabel,
                cfg.lastAutoSwitch.reason === 'expired'
                  ? t('settings.accounts.automation.reasonExpired')
                  : t('settings.accounts.automation.reasonQuota'),
              )}
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="default" size="sm" onClick={() => onOpenChange(false)}>
            {t('settings.accounts.loginModal.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

let exportReqSeq = 1;

const MAX_IMPORT_JSON_LENGTH = 500_000;

export function AccountPortabilityDialog({
  open,
  onOpenChange,
  backends,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly backends: readonly BackendView[];
}) {
  const t = useT();
  const exportResult = useView((s) => s.accountsExportResult);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingReqRef = useRef<number | undefined>(undefined);

  const [tab, setTab] = useState<'import' | 'export'>('import');
  const [rawJson, setRawJson] = useState('');
  const [importError, setImportError] = useState<string | undefined>();
  const [defaultBackendId, setDefaultBackendId] = useState<string>(backends[0]?.id ?? 'antigravity');
  const [exportBackendId, setExportBackendId] = useState<string>(EXPORT_ALL_VALUE);
  const [includeSecrets, setIncludeSecrets] = useState(false);
  const [pendingRequestId, setPendingRequestId] = useState<number | undefined>();
  const [copied, setCopied] = useState(false);

  const activeExport =
    pendingRequestId !== undefined && exportResult?.requestId === pendingRequestId ? exportResult : undefined;
  const exporting = open && pendingRequestId !== undefined && !activeExport;

  useEffect(() => {
    pendingReqRef.current = pendingRequestId;
  }, [pendingRequestId]);

  useEffect(() => {
    if (!open) {
      setCopied(false);
      setImportError(undefined);
      clearAccountsExportResult(pendingReqRef.current);
      pendingReqRef.current = undefined;
      setPendingRequestId(undefined);
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (pendingReqRef.current !== undefined) {
        clearAccountsExportResult(pendingReqRef.current);
      } else {
        clearAccountsExportResult();
      }
    };
  }, []);

  useEffect(() => {
    if (!exporting) return;
    const timer = setTimeout(() => setPendingRequestId(undefined), 15_000);
    return () => clearTimeout(timer);
  }, [exporting]);

  useEffect(() => {
    if (backends.length > 0 && !backends.some((b) => b.id === defaultBackendId)) {
      setDefaultBackendId(backends[0]!.id);
    }
  }, [backends, defaultBackendId]);

  const resetExportResult = () => {
    clearAccountsExportResult(pendingReqRef.current);
    pendingReqRef.current = undefined;
    setPendingRequestId(undefined);
    setCopied(false);
  };

  const triggerExport = () => {
    const reqId = ++exportReqSeq;
    pendingReqRef.current = reqId;
    setPendingRequestId(reqId);
    beginAccountsExportRequest(reqId);
    postToHost({
      type: 'exportAccounts',
      payload: {
        requestId: reqId,
        includeSecrets,
        ...(exportBackendId !== EXPORT_ALL_VALUE ? { backendId: exportBackendId } : {}),
      },
    });
  };

  const handleFileChange = async (file: File | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      setRawJson(text);
      setImportError(undefined);
    } catch {
      setImportError(t('settings.accounts.portability.fileReadError'));
    }
  };

  const submitImport = () => {
    const trimmed = rawJson.trim();
    if (!trimmed) return;
    if (trimmed.length > MAX_IMPORT_JSON_LENGTH) {
      setImportError(t('settings.accounts.portability.importTooLarge'));
      return;
    }
    try {
      JSON.parse(trimmed);
    } catch {
      setImportError(t('settings.accounts.portability.invalidJson'));
      return;
    }
    setImportError(undefined);
    postToHost({
      type: 'importAccounts',
      payload: {
        rawJson: trimmed,
        ...(defaultBackendId ? { defaultBackendId } : {}),
      },
    });
    setRawJson('');
    onOpenChange(false);
  };

  const copyExportJson = async () => {
    if (!activeExport) return;
    const ok = await copyTextToClipboard(activeExport.json);
    if (!ok) return;
    setCopied(true);
    showToast('info', t('settings.accounts.portability.copied'));
    setTimeout(() => setCopied(false), 1800);
  };

  const downloadExportJson = () => {
    if (!activeExport) return;
    const blob = new Blob([activeExport.json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `halo-accounts-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-testid="account-portability-dialog">
        <DialogHeader>
          <DialogTitle>{t('settings.accounts.portability.title')}</DialogTitle>
          <DialogDescription>{t('settings.accounts.portability.desc')}</DialogDescription>
        </DialogHeader>

        <Tabs
          value={tab}
          onValueChange={(v) => {
            setImportError(undefined);
            setTab(v as 'import' | 'export');
          }}
        >
          <TabsList className="w-full">
            <TabsTrigger value="import" className="flex-1" data-testid="account-portability-tab-import">
              {t('settings.accounts.portability.tabImport')}
            </TabsTrigger>
            <TabsTrigger value="export" className="flex-1" data-testid="account-portability-tab-export">
              {t('settings.accounts.portability.tabExport')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="import" className="mt-3 flex flex-col gap-3">
            <div className="flex items-end justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Label htmlFor="account-import-backend-select" className="text-body-sm font-medium text-ink-2">
                  {t('settings.accounts.portability.defaultBackend')}
                </Label>
                <Select value={defaultBackendId} onValueChange={setDefaultBackendId}>
                  <SelectTrigger
                    id="account-import-backend-select"
                    size="sm"
                    className="w-full"
                    data-testid="account-import-backend"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {backends.map((b) => (
                      <SelectItem key={b.id} value={b.id} textValue={b.name}>
                        <span className="inline-flex items-center gap-2">
                          <BackendLogo backend={b} size="sm" />
                          <span>{b.name}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  void handleFileChange(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="account-import-load-file"
                onClick={() => fileInputRef.current?.click()}
              >
                <FileIcon className="size-3.5" />
                <span>{t('settings.accounts.portability.loadFile')}</span>
              </Button>
            </div>

            <Textarea
              rows={7}
              data-testid="account-import-textarea"
              className="font-mono text-body-sm"
              aria-invalid={Boolean(importError)}
              placeholder={t('settings.accounts.portability.importPlaceholder')}
              value={rawJson}
              onChange={(e) => {
                setRawJson(e.target.value);
                if (importError) setImportError(undefined);
              }}
            />

            {importError ? (
              <div
                role="alert"
                data-testid="account-import-error"
                className="flex items-center gap-1.5 rounded-lg bg-red-tint px-3 py-2 text-caption text-red"
              >
                <ErrorIcon className="size-3.5 shrink-0" />
                <span>{importError}</span>
              </div>
            ) : null}

            <DialogFooter className="gap-1.5">
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                {t('settings.accounts.form.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="account-import-submit"
                disabled={!rawJson.trim()}
                onClick={submitImport}
              >
                {t('settings.accounts.portability.importSubmit')}
              </Button>
            </DialogFooter>
          </TabsContent>

          <TabsContent value="export" className="mt-3 flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <Label htmlFor="account-export-scope-select" className="text-body-sm font-medium text-ink-2">
                {t('settings.accounts.portability.exportScope')}
              </Label>
              <Select
                value={exportBackendId}
                onValueChange={(next) => {
                  if (next === exportBackendId) return;
                  resetExportResult();
                  setExportBackendId(next);
                }}
              >
                <SelectTrigger
                  id="account-export-scope-select"
                  size="sm"
                  className="w-full"
                  data-testid="account-export-scope"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={EXPORT_ALL_VALUE}>
                    {t('settings.accounts.portability.exportAll')}
                  </SelectItem>
                  {backends.map((b) => (
                    <SelectItem key={b.id} value={b.id}>
                      {b.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center justify-between gap-4 rounded-xl bg-field/60 px-3.5 py-2.5">
              <Label
                htmlFor="account-export-secrets-switch"
                className="cursor-pointer text-body-sm leading-5 font-normal text-ink"
              >
                {t('settings.accounts.portability.includeSecrets')}
              </Label>
              <Switch
                id="account-export-secrets-switch"
                aria-label={t('settings.accounts.portability.includeSecrets')}
                data-testid="account-export-secrets"
                checked={includeSecrets}
                onCheckedChange={(checked) => {
                  if (checked === includeSecrets) return;
                  resetExportResult();
                  setIncludeSecrets(checked);
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={exporting}
                data-testid="account-export-generate"
                onClick={triggerExport}
              >
                {exporting ? <SpinnerIcon className="size-3.5" /> : <RefreshIcon className="size-3.5" />}
                <span>{t('settings.accounts.portability.exportGenerate')}</span>
              </Button>
              {activeExport ? (
                <span className="text-body-sm text-ink-2">
                  {t('settings.accounts.portability.exportSummary', activeExport.count)}
                </span>
              ) : null}
            </div>

            {activeExport ? (
              <>
                <Textarea
                  rows={6}
                  readOnly
                  data-testid="account-export-output"
                  className="font-mono text-caption"
                  value={activeExport.json}
                />
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="account-export-copy"
                    onClick={() => void copyExportJson()}
                  >
                    {copied ? <CheckIcon className="size-3.5 text-green" /> : <CopyIcon className="size-3.5" />}
                    <span>{t('settings.accounts.portability.copyJson')}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    data-testid="account-export-download"
                    onClick={downloadExportJson}
                  >
                    <span>{t('settings.accounts.portability.downloadJson')}</span>
                  </Button>
                </div>
              </>
            ) : null}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
