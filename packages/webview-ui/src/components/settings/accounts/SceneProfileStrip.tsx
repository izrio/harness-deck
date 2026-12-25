import { useMemo, useState } from 'react';
import type {
  AccountView,
  BackendChannelBinding,
  BackendView,
  ProviderView,
  SceneProfile,
  SceneProfileBackendEntry,
  SceneProfilesState,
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ValuePill } from '../../beautifului/ValuePill.tsx';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  MoreIcon,
  PencilIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  SparklesIcon,
  TrashIcon,
  UndoIcon,
} from '../../icons.tsx';
import { renderSceneProfileIcon, SceneProfileDialog } from './SceneProfileDialog.tsx';

export function SceneProfileStrip({
  profiles,
  backends,
  accounts,
  providers,
  channels,
  protocolGatewayEnabled,
}: {
  readonly profiles?: SceneProfilesState;
  readonly backends: readonly BackendView[];
  readonly accounts: readonly AccountView[];
  readonly providers: readonly ProviderView[];
  readonly channels: Readonly<Record<string, BackendChannelBinding>>;
  readonly protocolGatewayEnabled: boolean;
}) {
  const t = useT();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [inspectedProfileId, setInspectedProfileId] = useState<string | undefined>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingProfile, setEditingProfile] = useState<SceneProfile | undefined>();
  const [pendingDeleteProfile, setPendingDeleteProfile] = useState<SceneProfile | undefined>();

  const items = profiles?.items ?? [];
  const activeProfileId = profiles?.activeProfileId;
  const previousProfileId = profiles?.previousProfileId;

  const activeProfile = useMemo(
    () => (activeProfileId ? items.find((item) => item.id === activeProfileId) : undefined),
    [activeProfileId, items],
  );
  const drawerProfile = useMemo(
    () =>
      (inspectedProfileId ? items.find((item) => item.id === inspectedProfileId) : undefined) ??
      activeProfile,
    [inspectedProfileId, activeProfile, items],
  );

  const canUndo = Boolean(
    previousProfileId &&
      previousProfileId !== activeProfileId &&
      items.some((item) => item.id === previousProfileId),
  );

  const backendMap = useMemo(() => {
    const map = new Map<string, BackendView>();
    for (const b of backends) map.set(b.id, b);
    return map;
  }, [backends]);

  const accountMap = useMemo(() => {
    const map = new Map<string, AccountView>();
    for (const acc of accounts) map.set(acc.id, acc);
    return map;
  }, [accounts]);

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const openCaptureDialog = () => {
    setEditingProfile(undefined);
    setDialogOpen(true);
  };

  const openEditDialog = (profile: SceneProfile) => {
    setEditingProfile(profile);
    setDialogOpen(true);
  };

  const handlePillClick = (profile: SceneProfile) => {
    if (profile.id === activeProfileId) {
      setInspectedProfileId(profile.id);
      setDrawerOpen((open) => (inspectedProfileId && inspectedProfileId !== profile.id ? true : !open));
      return;
    }
    setInspectedProfileId(undefined);
    postToHost({ type: 'applySceneProfile', payload: { id: profile.id } });
  };

  const inspectProfile = (profile: SceneProfile) => {
    setInspectedProfileId(profile.id);
    setDrawerOpen(true);
  };

  const handleUndo = () => {
    if (!previousProfileId) return;
    postToHost({ type: 'applySceneProfile', payload: { id: previousProfileId } });
  };

  const confirmDelete = () => {
    if (!pendingDeleteProfile) return;
    postToHost({ type: 'deleteSceneProfile', payload: { id: pendingDeleteProfile.id } });
    if (inspectedProfileId === pendingDeleteProfile.id) setInspectedProfileId(undefined);
    setDrawerOpen(false);
    setPendingDeleteProfile(undefined);
  };

  const formatEntryChannel = (
    entry: SceneProfileBackendEntry,
  ): { readonly label: string; readonly missing: boolean } => {
    if (entry.channel.mode === 'provider') {
      const provider = providerMap.get(entry.channel.providerId);
      if (!provider) {
        return {
          label: t('settings.profiles.missingProvider'),
          missing: true,
        };
      }
      return {
        label: t('settings.profiles.channelProvider', provider.name),
        missing: false,
      };
    }
    const accountLabel =
      (entry.channel.accountId ? accountMap.get(entry.channel.accountId)?.label : undefined) ??
      t('settings.accounts.systemBadge');
    return {
      label: t('settings.profiles.channelOfficial', accountLabel),
      missing: false,
    };
  };

  return (
    <>
      <section
        data-testid="scene-profile-strip"
        className="rounded-2xl bg-field/55 px-4 py-3 dark:bg-surface/65"
      >
        {/* 顶部一行：标签 + 场景胶囊列表 / 空态提示 + 撤回 & 存为方案 */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <span className="inline-flex shrink-0 items-center gap-1.5 text-caption font-semibold text-ink-2">
              <SparklesIcon className="size-3.5 text-ink-3" />
              <span>{t('settings.profiles.label')}</span>
            </span>

            {items.length > 0 ? (
              <div
                className="flex min-w-0 flex-wrap items-center gap-1.5"
                data-testid="scene-profile-pills"
              >
                {items.map((profile) => {
                  const isActive = profile.id === activeProfileId;
                  return (
                    <Button
                      key={profile.id}
                      type="button"
                      variant="outline"
                      size="xs"
                      aria-pressed={isActive}
                      aria-expanded={isActive ? drawerOpen : undefined}
                      data-testid={`scene-profile-pill-${profile.id}`}
                      data-active={isActive ? 'true' : 'false'}
                      className={cn(
                        'max-w-full rounded-full px-2.5',
                        isActive
                          ? 'border-brand/30 bg-accent-tint font-medium text-accent-ink hover:bg-accent-tint hover:text-accent-ink'
                          : 'border-line/70 bg-surface/85 text-ink-2 hover:bg-hover/65 hover:text-ink dark:bg-surface/75',
                      )}
                      onClick={() => handlePillClick(profile)}
                    >
                      {isActive ? (
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full bg-brand"
                        />
                      ) : null}
                      {renderSceneProfileIcon(profile.icon, 'size-3 shrink-0')}
                      <span className="max-w-36 truncate">{profile.name}</span>
                      {isActive ? (
                        drawerOpen ? (
                          <ChevronUpIcon className="size-3 shrink-0 opacity-75" />
                        ) : (
                          <ChevronDownIcon className="size-3 shrink-0 opacity-75" />
                        )
                      ) : null}
                    </Button>
                  );
                })}
              </div>
            ) : (
              <span
                className="min-w-0 flex-1 truncate text-caption text-ink-3"
                data-testid="scene-profile-empty-hint"
                title={t('settings.profiles.emptyHint')}
              >
                {t('settings.profiles.emptyHint')}
              </span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {canUndo ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-ink-2 hover:text-ink"
                data-testid="scene-profile-undo"
                onClick={handleUndo}
              >
                <UndoIcon className="size-3" />
                <span>{t('settings.profiles.undoBtn')}</span>
              </Button>
            ) : null}

            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="scene-profile-capture"
              onClick={openCaptureDialog}
            >
              <PlusIcon className="size-3" />
              <span>{t('settings.profiles.captureBtn')}</span>
            </Button>

            {items.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="text-ink-3 hover:text-ink"
                    data-testid="scene-profile-manage-menu"
                    aria-label={t('settings.profiles.inspectBtn')}
                    title={t('settings.profiles.inspectBtn')}
                  >
                    <MoreIcon className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {items.map((profile) => (
                    <DropdownMenuItem
                      key={profile.id}
                      data-testid={`scene-profile-inspect-${profile.id}`}
                      onSelect={() => inspectProfile(profile)}
                    >
                      {renderSceneProfileIcon(profile.icon, 'size-3.5 shrink-0 text-ink-3')}
                      <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                      {profile.id === activeProfileId ? (
                        <span className="text-micro text-brand">{t('settings.profiles.activeTag')}</span>
                      ) : null}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        </div>

        {/* 方案可展开详情预览抽屉（支持查看/编辑/删除当前激活或任意未激活方案） */}
        {drawerOpen && drawerProfile ? (
          <div
            data-testid="scene-profile-drawer"
            className="mt-2.5 rounded-xl bg-canvas/70 px-3.5 py-2.5 dark:bg-page/50"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/50 pb-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-body-sm font-semibold text-ink">
                  {renderSceneProfileIcon(drawerProfile.icon, 'size-3.5 shrink-0 text-accent-ink')}
                  <span className="truncate">{drawerProfile.name}</span>
                </span>
                {drawerProfile.id === activeProfileId ? (
                  <ValuePill tone="accent">{t('settings.profiles.activeTag')}</ValuePill>
                ) : null}
                <span className="text-micro text-ink-3 tabular-nums">
                  {t('settings.profiles.entriesCount', drawerProfile.entries.length)}
                </span>
                {drawerProfile.privacyMaskingEnabled === true ? (
                  <ValuePill tone="green" data-testid="scene-profile-privacy-badge">
                    <ShieldCheckIcon className="size-3" />
                    <span>{t('settings.profiles.privacyOn')}</span>
                  </ValuePill>
                ) : drawerProfile.privacyMaskingEnabled === false ? (
                  <ValuePill tone="orange" data-testid="scene-profile-privacy-badge">
                    <ShieldOffIcon className="size-3" />
                    <span>{t('settings.profiles.privacyOff')}</span>
                  </ValuePill>
                ) : (
                  <ValuePill tone="neutral" data-testid="scene-profile-privacy-badge">
                    <span>{t('settings.profiles.privacyKeep')}</span>
                  </ValuePill>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {drawerProfile.id !== activeProfileId ? (
                  <Button
                    type="button"
                    variant="default"
                    size="xs"
                    data-testid={`scene-profile-apply-${drawerProfile.id}`}
                    onClick={() =>
                      postToHost({ type: 'applySceneProfile', payload: { id: drawerProfile.id } })
                    }
                  >
                    <span>{t('settings.profiles.applyBtn')}</span>
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid={`scene-profile-edit-${drawerProfile.id}`}
                  onClick={() => openEditDialog(drawerProfile)}
                >
                  <PencilIcon className="size-3" />
                  <span>{t('settings.profiles.editBtn')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-destructive hover:bg-red-tint hover:text-destructive"
                  data-testid={`scene-profile-delete-${drawerProfile.id}`}
                  onClick={() => setPendingDeleteProfile(drawerProfile)}
                >
                  <TrashIcon className="size-3" />
                  <span>{t('settings.profiles.deleteBtn')}</span>
                </Button>
              </div>
            </div>

            {drawerProfile.description ? (
              <p className="mt-2 mb-0 text-caption text-ink-3">{drawerProfile.description}</p>
            ) : null}

            {drawerProfile.entries.length > 0 ? (
              <div
                className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2"
                data-testid="scene-profile-drawer-entries"
              >
                {drawerProfile.entries.map((entry) => {
                  const backend = backendMap.get(entry.backendId);
                  return (
                    <div
                      key={entry.backendId}
                      data-testid={`scene-profile-drawer-entry-${entry.backendId}`}
                      className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-surface/80 px-2.5 py-1.5 dark:bg-surface/60"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <BackendLogo
                          backend={backend ?? { id: entry.backendId, name: entry.backendId }}
                          size="sm"
                        />
                        <span className="truncate text-caption font-medium text-ink">
                          {backend?.name ?? entry.backendId}
                        </span>
                      </div>

                      <div className="flex min-w-0 shrink-0 items-center gap-1.5">
                        {(() => {
                          const channelInfo = formatEntryChannel(entry);
                          return (
                            <ValuePill
                              tone={
                                channelInfo.missing
                                  ? 'red'
                                  : entry.channel.mode === 'provider'
                                    ? 'accent'
                                    : 'green'
                              }
                              data-testid={
                                channelInfo.missing
                                  ? `scene-profile-drawer-missing-provider-${entry.backendId}`
                                  : undefined
                              }
                              className="max-w-36 truncate"
                            >
                              <span className="truncate">{channelInfo.label}</span>
                            </ValuePill>
                          );
                        })()}
                        {entry.model ? (
                          <span
                            className="max-w-28 truncate rounded-md bg-field px-1.5 py-0.5 font-mono text-micro text-ink-2 dark:bg-hover/80"
                            title={entry.model}
                          >
                            {entry.model}
                          </span>
                        ) : null}
                        {entry.reasoningEffort ? (
                          <span className="shrink-0 rounded-md bg-field px-1.5 py-0.5 text-micro text-ink-3 dark:bg-hover/80">
                            {entry.reasoningEffort}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      <SceneProfileDialog
        open={dialogOpen}
        profile={editingProfile}
        backends={backends}
        accounts={accounts}
        providers={providers}
        channels={channels}
        protocolGatewayEnabled={protocolGatewayEnabled}
        onOpenChange={(next) => {
          setDialogOpen(next);
          if (!next) setEditingProfile(undefined);
        }}
      />

      <Dialog
        open={Boolean(pendingDeleteProfile)}
        onOpenChange={(open) => (!open ? setPendingDeleteProfile(undefined) : undefined)}
      >
        <DialogContent className="sm:max-w-sm" data-testid="scene-profile-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.profiles.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('settings.profiles.deleteConfirmDesc', pendingDeleteProfile?.name ?? '')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="scene-profile-delete-cancel"
              onClick={() => setPendingDeleteProfile(undefined)}
            >
              {t('settings.accounts.form.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="scene-profile-delete-confirm"
              onClick={confirmDelete}
            >
              {t('settings.profiles.deleteConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
