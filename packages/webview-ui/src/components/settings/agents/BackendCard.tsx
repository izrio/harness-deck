import { useMemo, useState } from 'react';
import { backendCapabilities, type AccountView, type BackendView, type NodeEnvState } from '@harness-deck/shared';
import type { MessageKey } from '../../../i18n.ts';
import { useT } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { cn } from '../../../lib/utils.ts';
import { setSettingsTab } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { ValuePill } from '../../beautifului/index.ts';
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  GlobeIcon,
  HistoryIcon,
  KeyIcon,
  MoreIcon,
  PencilIcon,
  ReplyIcon,
  SpinnerIcon,
  TrashIcon,
  UsersIcon,
} from '../../icons.tsx';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const LATEST_VERSION_VALUE = '__latest__';

export const DESCRIPTIONS: Readonly<Record<string, MessageKey>> = {
  dsh: 'backend.desc.dsh',
  pi: 'backend.desc.pi',
  'oh-my-pi': 'backend.desc.omp',
  codebuddy: 'backend.desc.codebuddy',
  claude: 'backend.desc.claude',
  codex: 'backend.desc.codex',
  opencode: 'backend.desc.opencode',
  antigravity: 'backend.desc.antigravity',
  zcode: 'backend.desc.zcode',
};

export function BackendCard({
  backend,
  active,
  isDefault,
  nodeEnv,
  activeAccount,
  onEdit,
}: {
  readonly backend: BackendView;
  readonly active: boolean;
  readonly isDefault: boolean;
  readonly nodeEnv?: NodeEnvState;
  readonly activeAccount?: AccountView;
  readonly onEdit: () => void;
}) {
  const t = useT();
  const capabilities = backend.capabilities ?? backendCapabilities(backend);
  const [prevInstalled, setPrevInstalled] = useState(backend.version);
  const [pickedVersion, setPickedVersion] = useState(backend.version ?? '');
  const [versionDialogOpen, setVersionDialogOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  if (backend.version !== prevInstalled) {
    setPrevInstalled(backend.version);
    setPickedVersion(backend.version ?? '');
  }

  const versionOptions = useMemo(() => {
    const list = backend.versions ? [...backend.versions] : [];
    if (backend.version && !list.includes(backend.version)) {
      list.unshift(backend.version);
    }
    return list;
  }, [backend.versions, backend.version]);

  const npmReady = Boolean(nodeEnv?.checked && nodeEnv.hasNode && nodeEnv.hasNpm);
  const isBusy = Boolean(backend.busy);
  const versionsError = backend.versionsError;
  const hasNpmVersionMgmt = Boolean(backend.npmPackage);
  const hasNativeVersionMgmt = Boolean(!backend.npmPackage && backend.nativeInstaller === 'install-and-update');
  const canSwitchVersion = npmReady && !isBusy && pickedVersion.length > 0 && pickedVersion !== backend.version;

  const showSetDefault = !isDefault;
  const showCopyInstall = Boolean(
    backend.installCommand &&
      ((backend.npmPackage && backend.available && backend.npmOwned === false && !backend.managedVersion) ||
        (!backend.npmPackage && backend.nativeInstaller)),
  );
  const showSwitchVersion = Boolean(backend.available && (hasNpmVersionMgmt || hasNativeVersionMgmt));
  const showRestoreSystem = Boolean(backend.managedVersion);
  const showInstall = Boolean(backend.npmPackage && !backend.available);
  const showNativeInstall = Boolean(!backend.npmPackage && backend.nativeInstaller && !backend.available);
  const showApiKey = Boolean(active && capabilities.apiKeySetup);
  const showWebUi = Boolean(active && capabilities.webUi && backend.webUrl);
  const showEdit = backend.kind === 'acp';
  const showReset = !backend.custom && Boolean(backend.overridden);
  const showUninstall = Boolean(backend.npmPackage && backend.available && backend.npmOwned !== false && !backend.managedVersion);
  const showDelete = Boolean(backend.custom);

  const hasPrimaryActions =
    showSetDefault ||
    showCopyInstall ||
    showSwitchVersion ||
    showRestoreSystem ||
    showInstall ||
    showNativeInstall ||
    showApiKey ||
    showWebUi ||
    showEdit ||
    showReset;
  const hasDestructiveActions = showUninstall || showDelete;

  const isMissing = backend.available === false;
  const quickCopyCmd = backend.installCommand ?? backend.installHint ?? (!backend.available ? backend.command : undefined);
  const protocolLabel = backend.kind === 'acp' ? t('settings.agents.protocolAcp') : t('settings.agents.protocolNative');

  const handleCopyCommand = () => {
    if (!quickCopyCmd) return;
    void copyTextToClipboard(quickCopyCmd);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  };

  return (
    <>
      <Card
        className={cn(
          'flex flex-col justify-between gap-0 overflow-hidden rounded-2xl py-0 shadow-none transition-colors duration-150',
          isDefault
            ? 'bento-card-default border'
            : isMissing
              ? 'border border-dashed border-line-strong/80 bg-field/35 hover:border-line-strong dark:bg-surface/35'
              : 'border border-line/75 bg-field/55 hover:border-line-strong hover:bg-field/80 dark:bg-surface/65 dark:hover:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]',
        )}
        data-testid={`settings-backend-${backend.id}`}
      >
        {/* 卡片上半部：品牌图标 + 名称 + 默认标签 + 操作菜单 */}
        <div className="flex items-center justify-between gap-2.5 px-4 pt-3.5 pb-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <BackendLogo backend={backend} />
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className="truncate text-body leading-5 font-semibold text-ink"
                title={backend.name}
              >
                {backend.name}
              </span>
              {isDefault ? (
                <ValuePill
                  tone="accent"
                  className="shrink-0"
                  data-testid={`backend-default-badge-${backend.id}`}
                >
                  {t('settings.backend.default')}
                </ValuePill>
              ) : null}
            </div>
          </div>

          {hasPrimaryActions || hasDestructiveActions ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 text-ink-3 hover:text-ink"
                  data-testid={`backend-actions-${backend.id}`}
                  aria-label={t('common.moreActions')}
                  title={t('common.moreActions')}
                >
                  <MoreIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {showSetDefault ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`default-backend-${backend.id}`}
                    onSelect={() => postToHost({ type: 'selectBackend', payload: { id: backend.id } })}
                  >
                    <CheckIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.backend.setDefault')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showSwitchVersion ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`switch-version-menu-${backend.id}`}
                    disabled={isBusy || (hasNpmVersionMgmt && !npmReady)}
                    onSelect={() => {
                      setPickedVersion(hasNativeVersionMgmt ? (backend.versions?.[0] ?? backend.version ?? '') : (backend.version ?? ''));
                      if (
                        backend.versions === undefined &&
                        !backend.versionsLoading &&
                        (hasNativeVersionMgmt || npmReady)
                      ) {
                        postToHost({ type: 'fetchBackendVersions', payload: { id: backend.id } });
                      }
                      setVersionDialogOpen(true);
                    }}
                  >
                    <HistoryIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.backend.switchVersion')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showRestoreSystem ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`restore-system-menu-${backend.id}`}
                    disabled={isBusy}
                    onSelect={() => postToHost({ type: 'resetBackendManagedVersion', payload: { id: backend.id } })}
                  >
                    <ReplyIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.backend.restoreSystem')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showInstall ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`install-backend-menu-${backend.id}`}
                    disabled={!npmReady || isBusy}
                    onSelect={() => {
                      setPickedVersion('');
                      setVersionDialogOpen(true);
                    }}
                  >
                    <DownloadIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.backend.install')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showNativeInstall ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`install-backend-menu-${backend.id}`}
                    disabled={isBusy}
                    onSelect={() => postToHost({ type: 'installBackend', payload: { id: backend.id } })}
                  >
                    <DownloadIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.backend.install')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showCopyInstall ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`copy-install-${backend.id}`}
                    onSelect={() => {
                      void copyTextToClipboard(backend.installCommand!);
                    }}
                  >
                    <CopyIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.backend.copyCommand')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showApiKey ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    onSelect={() => postToHost({ type: 'configureApiKey', payload: {} })}
                  >
                    <KeyIcon className="size-3.5 text-ink-2" />
                    <span>{t('apiKey.configure')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showWebUi ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`open-webui-${backend.id}`}
                    onSelect={() => postToHost({ type: 'openWebUI', payload: {} })}
                  >
                    <GlobeIcon className="size-3.5 text-ink-2" />
                    <span>{t('header.openWebUI')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showEdit ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`edit-backend-${backend.id}`}
                    onSelect={onEdit}
                  >
                    <PencilIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.agents.edit')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showReset ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`reset-backend-${backend.id}`}
                    onSelect={() => postToHost({ type: 'deleteBackendProfile', payload: { id: backend.id } })}
                  >
                    <ReplyIcon className="size-3.5 text-ink-2" />
                    <span>{t('settings.agents.resetOverride')}</span>
                  </DropdownMenuItem>
                ) : null}
                {hasPrimaryActions && hasDestructiveActions ? <DropdownMenuSeparator /> : null}
                {showUninstall ? (
                  <DropdownMenuItem
                    variant="destructive"
                    className="gap-2 text-body-sm"
                    data-testid={`uninstall-backend-${backend.id}`}
                    disabled={!npmReady || isBusy}
                    onSelect={() => postToHost({ type: 'uninstallBackend', payload: { id: backend.id } })}
                  >
                    <TrashIcon className="size-3.5" />
                    <span>{t('settings.backend.uninstall')}</span>
                  </DropdownMenuItem>
                ) : null}
                {showDelete ? (
                  <DropdownMenuItem
                    variant="destructive"
                    className="gap-2 text-body-sm"
                    data-testid={`delete-backend-${backend.id}`}
                    onSelect={() => postToHost({ type: 'deleteBackendProfile', payload: { id: backend.id } })}
                  >
                    <TrashIcon className="size-3.5" />
                    <span>{t('settings.agents.delete')}</span>
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>

        {/* 内缩极细横线分割 */}
        <div className="mx-4 border-t border-line/50" />

        {/* 卡片底部元信息栏：状态/版本 + 绑定服务商/账号 + 协议标签 或 未安装快捷操作 */}
        <div className="flex min-h-[42px] items-center justify-between gap-2 px-4 py-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
            {backend.busy ? (
              <span className="inline-flex items-center gap-1.5 text-caption leading-none text-accent-ink">
                <SpinnerIcon className="size-3 shrink-0" />
                <span>{t(`settings.backend.busy.${backend.busy}` as MessageKey)}</span>
              </span>
            ) : backend.available === undefined ? (
              <span className="inline-flex items-center gap-1.5 text-caption leading-none text-ink-3">
                <SpinnerIcon className="size-3 shrink-0" />
                <span>{t('backend.checking')}</span>
              </span>
            ) : backend.available ? (
              <span className="inline-flex items-center gap-1.5 text-caption leading-none text-green tabular-nums">
                <span className="size-1.5 shrink-0 rounded-full bg-green" aria-label={t('backend.installed')} />
                {backend.version ? (
                  <span
                    className="font-mono text-caption leading-none text-green"
                    data-testid={`backend-version-${backend.id}`}
                  >
                    {t('settings.backend.version', backend.version)}
                  </span>
                ) : (
                  <span className="text-caption leading-none text-green">{t('backend.installed')}</span>
                )}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-caption leading-none text-orange">
                <span className="size-1.5 shrink-0 rounded-full bg-orange" />
                <span>{t('settings.backend.notInstalledShort')}</span>
              </span>
            )}

            {activeAccount ? (
              <button
                type="button"
                data-testid={`backend-active-account-${backend.id}`}
                title={t('settings.accounts.officialBadge', activeAccount.label)}
                onClick={() => setSettingsTab('accounts')}
                className="inline-flex max-w-44 cursor-pointer items-center gap-1 rounded-md bg-canvas/80 px-2 py-0.5 text-caption leading-tight text-ink-2 transition-colors hover:bg-canvas hover:text-ink dark:bg-page/55 dark:hover:bg-page/80"
              >
                <UsersIcon className="size-2.5 shrink-0" />
                <span className="truncate">{t('settings.accounts.officialBadge', activeAccount.label)}</span>
              </button>
            ) : null}

            {backend.available ? (
              <span
                data-testid={`backend-protocol-${backend.id}`}
                className="inline-flex shrink-0 items-center rounded-md bg-canvas/85 px-1.5 py-0.5 text-caption leading-tight font-medium text-ink-3 dark:bg-page/55"
              >
                {protocolLabel}
              </span>
            ) : null}

            {backend.managedVersion ? (
              <span
                data-testid={`backend-managed-badge-${backend.id}`}
                className="inline-flex shrink-0 items-center rounded-md bg-accent/12 px-1.5 py-0.5 text-caption leading-tight font-medium text-accent-ink"
              >
                {t('settings.backend.managedBadge')}
              </span>
            ) : null}
          </div>

          {isMissing ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {showInstall || showNativeInstall ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  data-testid={`quick-install-${backend.id}`}
                  disabled={isBusy || (showInstall && !npmReady)}
                  onClick={() => {
                    if (showNativeInstall) {
                      postToHost({ type: 'installBackend', payload: { id: backend.id } });
                    } else {
                      setPickedVersion('');
                      setVersionDialogOpen(true);
                    }
                  }}
                >
                  <span>{t('settings.backend.quickInstall')}</span>
                </Button>
              ) : null}
              {quickCopyCmd ? (
                <Button
                  type="button"
                  variant="outline"
                  size="icon-xs"
                  data-testid={`quick-copy-${backend.id}`}
                  title={quickCopyCmd}
                  aria-label={t('settings.backend.copyCommand')}
                  onClick={handleCopyCommand}
                >
                  {copied ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </Card>

      {hasNpmVersionMgmt || hasNativeVersionMgmt ? (
        <Dialog open={versionDialogOpen} onOpenChange={setVersionDialogOpen}>
          <DialogContent className="sm:max-w-[420px]" data-testid={`version-dialog-${backend.id}`}>
            <DialogHeader>
              <DialogTitle>
                {backend.available
                  ? t('settings.backend.versionDialogTitle', backend.name)
                  : t('settings.backend.installDialogTitle', backend.name)}
              </DialogTitle>
              <DialogDescription>
                {backend.available && backend.version
                  ? t('settings.backend.currentVersion', backend.version)
                  : t('settings.backend.versionSelect', backend.name)}
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-2.5">
              {(() => {
                const showLatestOption =
                  !backend.available ||
                  hasNativeVersionMgmt ||
                  (!backend.version && versionOptions.length === 0);
                const selectValue = pickedVersion || (showLatestOption ? LATEST_VERSION_VALUE : undefined);
                return (
                  <Select
                    disabled={(hasNpmVersionMgmt && !npmReady) || isBusy}
                    value={selectValue}
                    onValueChange={(value) => setPickedVersion(value === LATEST_VERSION_VALUE ? '' : value)}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full bg-surface text-body-sm"
                      aria-label={t('settings.backend.versionSelect', backend.name)}
                      data-testid={`version-select-${backend.id}`}
                    >
                      <SelectValue placeholder={t('settings.backend.latest')} />
                    </SelectTrigger>
                    <SelectContent>
                      {showLatestOption ? (
                        <SelectItem value={LATEST_VERSION_VALUE}>{t('settings.backend.latest')}</SelectItem>
                      ) : null}
                      {versionOptions.map((ver) => (
                        <SelectItem key={ver} value={ver}>
                          {ver === backend.version ? `v${ver} (${t('backend.current')})` : `v${ver}`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                );
              })()}

              {backend.versionsLoading ? (
                <div className="flex items-center gap-1.5 text-caption text-ink-3">
                  <SpinnerIcon className="size-3" />
                  <span>{t('settings.backend.loadingVersions')}</span>
                </div>
              ) : versionsError ? (
                <div className="flex flex-col gap-0.5 text-caption text-red">
                  <div className="flex items-center gap-1.5">
                    <span>{t('settings.backend.versionsError')}</span>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="h-auto p-0 text-caption font-medium text-ink"
                      onClick={() => postToHost({ type: 'fetchBackendVersions', payload: { id: backend.id } })}
                    >
                      {t('settings.backend.retryVersions')}
                    </Button>
                  </div>
                  <span className="break-all font-mono text-caption text-ink-3" title={versionsError}>
                    {versionsError}
                  </span>
                </div>
              ) : hasNpmVersionMgmt && !npmReady && nodeEnv?.checked ? (
                <div className="text-caption text-ink-3">{t('settings.backend.needNpm')}</div>
              ) : null}

              {backend.managedVersion ? (
                <div className="rounded-xl bg-canvas/70 px-3 py-2 text-caption leading-relaxed text-ink-2 dark:bg-page/50">
                  {t('settings.backend.managedHint')}
                </div>
              ) : hasNpmVersionMgmt && backend.available && backend.npmOwned === false ? (
                <div className="rounded-xl bg-canvas/70 px-3 py-2 text-caption leading-relaxed text-ink-2 dark:bg-page/50">
                  {t('settings.backend.externalSwitchHint')}
                </div>
              ) : hasNativeVersionMgmt && backend.available ? (
                <div className="rounded-xl bg-canvas/70 px-3 py-2 text-caption leading-relaxed text-ink-2 dark:bg-page/50">
                  {t('settings.backend.nativeVersionHint')}
                </div>
              ) : null}
            </div>

            <DialogFooter>
              {backend.managedVersion ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`restore-system-version-${backend.id}`}
                  disabled={isBusy}
                  onClick={() => {
                    postToHost({ type: 'resetBackendManagedVersion', payload: { id: backend.id } });
                    setVersionDialogOpen(false);
                  }}
                >
                  {t('settings.backend.restoreSystem')}
                </Button>
              ) : null}
              <Button type="button" variant="outline" size="sm" onClick={() => setVersionDialogOpen(false)}>
                {t('common.cancel')}
              </Button>
              {backend.available ? (
                hasNativeVersionMgmt ? (
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`switch-version-${backend.id}`}
                    disabled={isBusy}
                    onClick={() => {
                      postToHost({ type: 'installBackend', payload: { id: backend.id } });
                      setVersionDialogOpen(false);
                    }}
                  >
                    {t('settings.backend.updateLatest')}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`switch-version-${backend.id}`}
                    disabled={!canSwitchVersion}
                    onClick={() => {
                      postToHost({ type: 'installBackend', payload: { id: backend.id, version: pickedVersion } });
                      setVersionDialogOpen(false);
                    }}
                  >
                    {t('settings.backend.switchVersion')}
                  </Button>
                )
              ) : (
                <Button
                  type="button"
                  size="sm"
                  data-testid={`install-backend-${backend.id}`}
                  disabled={!npmReady || isBusy}
                  onClick={() => {
                    postToHost({
                      type: 'installBackend',
                      payload: { id: backend.id, ...(pickedVersion ? { version: pickedVersion } : {}) },
                    });
                    setVersionDialogOpen(false);
                  }}
                >
                  <DownloadIcon className="size-3.5" />
                  <span>{t('settings.backend.install')}</span>
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
