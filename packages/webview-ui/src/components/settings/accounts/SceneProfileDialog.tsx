import { useEffect, useMemo, useRef, useState } from 'react';
import {
  backendCapabilities,
  isProviderReadyForBackend,
  type AccountView,
  type BackendChannelBinding,
  type BackendView,
  type ProviderView,
  type SceneProfile,
  type SceneProfileBackendEntry,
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  CoinsIcon,
  ErrorIcon,
  LayersIcon,
  ShieldCheckIcon,
  SparklesIcon,
  ZapIcon,
} from '../../icons.tsx';

export type SceneProfileIconKey = NonNullable<SceneProfile['icon']>;
type PrivacyOverrideMode = 'keep' | 'on' | 'off';

interface EntryDraft {
  readonly backendId: string;
  readonly channelValue: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

export const SCENE_PROFILE_ICONS: readonly {
  readonly key: SceneProfileIconKey;
  readonly Icon: typeof SparklesIcon;
}[] = [
  { key: 'bolt', Icon: ZapIcon },
  { key: 'wallet', Icon: CoinsIcon },
  { key: 'layers', Icon: LayersIcon },
  { key: 'shield', Icon: ShieldCheckIcon },
  { key: 'sparkles', Icon: SparklesIcon },
];

export function renderSceneProfileIcon(
  icon: SceneProfile['icon'] | undefined,
  className = 'size-3.5',
) {
  switch (icon) {
    case 'bolt':
      return <ZapIcon className={className} />;
    case 'wallet':
      return <CoinsIcon className={className} />;
    case 'layers':
      return <LayersIcon className={className} />;
    case 'shield':
      return <ShieldCheckIcon className={className} />;
    case 'sparkles':
    default:
      return <SparklesIcon className={className} />;
  }
}

function encodeChannel(backendId: string, channel?: BackendChannelBinding): string {
  if (channel?.mode === 'provider' && channel.providerId) {
    return `provider:${channel.providerId}`;
  }
  const accountId =
    channel?.mode === 'official' && channel.accountId
      ? channel.accountId
      : `system:${backendId}`;
  return `official:${accountId}`;
}

function decodeChannel(backendId: string, encoded: string): BackendChannelBinding {
  if (encoded.startsWith('provider:')) {
    const providerId = encoded.slice('provider:'.length).trim();
    if (providerId) return { mode: 'provider', providerId };
  }
  const accountId = encoded.startsWith('official:')
    ? encoded.slice('official:'.length).trim()
    : `system:${backendId}`;
  return {
    mode: 'official',
    accountId: accountId || `system:${backendId}`,
  };
}

function buildInitialDrafts(
  backends: readonly BackendView[],
  channels: Readonly<Record<string, BackendChannelBinding>>,
  profile?: SceneProfile,
  liveActive?: {
    readonly backendId?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  },
): EntryDraft[] {
  const existingByBackend = new Map<string, SceneProfileBackendEntry>();
  if (profile) {
    for (const entry of profile.entries) {
      existingByBackend.set(entry.backendId, entry);
    }
  }

  const drafts: EntryDraft[] = [];
  const seen = new Set<string>();

  for (const backend of backends) {
    seen.add(backend.id);
    const saved = existingByBackend.get(backend.id);
    const liveChannel = channels[backend.id] ?? backend.activeChannel;
    const channel = saved?.channel ?? liveChannel;
    const isLiveActive = !profile && liveActive?.backendId === backend.id;
    const initialModel = saved?.model ?? (isLiveActive ? (liveActive?.model ?? '') : '');
    const initialEffort =
      saved?.reasoningEffort ?? (isLiveActive ? liveActive?.reasoningEffort : undefined);
    drafts.push({
      backendId: backend.id,
      channelValue: encodeChannel(backend.id, channel),
      model: initialModel,
      ...(initialEffort ? { reasoningEffort: initialEffort } : {}),
    });
  }

  if (profile) {
    for (const entry of profile.entries) {
      if (seen.has(entry.backendId)) continue;
      seen.add(entry.backendId);
      drafts.push({
        backendId: entry.backendId,
        channelValue: encodeChannel(entry.backendId, entry.channel),
        model: entry.model ?? '',
        ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
      });
    }
  }

  return drafts;
}

export function SceneProfileDialog({
  open,
  profile,
  backends,
  accounts,
  providers,
  channels,
  protocolGatewayEnabled,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly profile?: SceneProfile;
  readonly backends: readonly BackendView[];
  readonly accounts: readonly AccountView[];
  readonly providers: readonly ProviderView[];
  readonly channels: Readonly<Record<string, BackendChannelBinding>>;
  readonly protocolGatewayEnabled: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const activeBackendId = useView((s) => s.backends.active);
  const currentModel = useView((s) => s.models.current);
  const livePrivacyEnabled = useView((s) => s.providers.privacyMasking?.enabled);
  const isEdit = Boolean(profile);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState<SceneProfileIconKey>('sparkles');
  const [privacyMode, setPrivacyMode] = useState<PrivacyOverrideMode>('keep');
  const [entries, setEntries] = useState<readonly EntryDraft[]>([]);
  const [validationError, setValidationError] = useState<string | undefined>();
  const initializedForOpenRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open) {
      initializedForOpenRef.current = undefined;
      return;
    }
    const initKey = profile ? `edit:${profile.id}` : 'create';
    if (initializedForOpenRef.current === initKey) return;
    initializedForOpenRef.current = initKey;
    setName(profile?.name ?? '');
    setDescription(profile?.description ?? '');
    setIcon(profile?.icon ?? 'sparkles');
    setPrivacyMode(
      profile
        ? profile.privacyMaskingEnabled === true
          ? 'on'
          : profile.privacyMaskingEnabled === false
            ? 'off'
            : 'keep'
        : livePrivacyEnabled === true
          ? 'on'
          : livePrivacyEnabled === false
            ? 'off'
            : 'keep',
    );
    setEntries(
      buildInitialDrafts(
        backends,
        channels,
        profile,
        activeBackendId
          ? {
              backendId: activeBackendId,
              ...(currentModel?.model ? { model: currentModel.model } : {}),
              ...(currentModel?.reasoningEffort
                ? { reasoningEffort: currentModel.reasoningEffort }
                : {}),
            }
          : undefined,
      ),
    );
    setValidationError(undefined);
  }, [open, profile, backends, channels, activeBackendId, currentModel, livePrivacyEnabled]);

  const backendMap = useMemo(() => {
    const map = new Map<string, BackendView>();
    for (const b of backends) map.set(b.id, b);
    return map;
  }, [backends]);

  const accountsByBackend = useMemo(() => {
    const map = new Map<string, AccountView[]>();
    for (const acc of accounts) {
      const list = map.get(acc.backendId);
      if (list) list.push(acc);
      else map.set(acc.backendId, [acc]);
    }
    return map;
  }, [accounts]);

  const providerMap = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const updateEntry = (
    backendId: string,
    patch: Partial<Pick<EntryDraft, 'channelValue' | 'model' | 'reasoningEffort'>>,
  ) => {
    setEntries((prev) =>
      prev.map((item) => (item.backendId === backendId ? { ...item, ...patch } : item)),
    );
  };

  const handleSubmit = () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setValidationError(t('settings.profiles.validationName'));
      return;
    }

    const trimmedDesc = description.trim();
    const nextEntries: SceneProfileBackendEntry[] = entries.map((entry) => {
      const trimmedModel = entry.model.trim();
      const trimmedEffort = entry.reasoningEffort?.trim() ?? '';
      return {
        backendId: entry.backendId,
        channel: decodeChannel(entry.backendId, entry.channelValue),
        ...(trimmedModel ? { model: trimmedModel } : {}),
        ...(trimmedEffort ? { reasoningEffort: trimmedEffort } : {}),
      };
    });

    postToHost({
      type: 'upsertSceneProfile',
      payload: {
        ...(profile?.id ? { id: profile.id } : {}),
        name: trimmedName,
        description: trimmedDesc,
        icon,
        privacyMaskingEnabled:
          privacyMode === 'on' ? true : privacyMode === 'off' ? false : null,
        entries: nextEntries,
      },
    });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="scene-profile-dialog">
        <DialogHeader>
          <DialogTitle>
            {isEdit && profile
              ? t('settings.profiles.dialogEditTitle', profile.name)
              : t('settings.profiles.dialogCreateTitle')}
          </DialogTitle>
          <DialogDescription>{t('settings.profiles.dialogDesc')}</DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-4 py-1">
          {/* 名称 + 图标选择器 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto]">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="scene-profile-name" className="text-caption text-ink-2">
                {t('settings.profiles.nameLabel')}
              </Label>
              <Input
                id="scene-profile-name"
                size="sm"
                data-testid="scene-profile-name-input"
                value={name}
                maxLength={80}
                placeholder={t('settings.profiles.namePlaceholder')}
                aria-invalid={Boolean(validationError)}
                onChange={(e) => {
                  setName(e.target.value);
                  if (validationError) setValidationError(undefined);
                }}
              />
            </div>

            <div className="flex shrink-0 flex-col gap-1.5">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.profiles.iconLabel')}
              </span>
              <div
                role="radiogroup"
                aria-label={t('settings.profiles.iconLabel')}
                className="inline-flex h-ctl-sm items-center gap-0.5 rounded-lg border border-line/70 bg-field/60 p-0.5 dark:bg-surface/70"
              >
                {SCENE_PROFILE_ICONS.map(({ key, Icon }) => {
                  const selected = icon === key;
                  return (
                    <Button
                      key={key}
                      type="button"
                      size="icon-xs"
                      variant={selected ? 'secondary' : 'ghost'}
                      role="radio"
                      aria-checked={selected}
                      aria-label={t(`settings.profiles.iconName.${key}` as MessageKey)}
                      data-testid={`scene-profile-icon-${key}`}
                      className={cn(
                        selected
                          ? 'bg-accent-tint text-accent-ink ring-1 ring-inset ring-brand/35 hover:bg-accent-tint hover:text-accent-ink'
                          : 'text-ink-3 hover:text-ink',
                      )}
                      onClick={() => setIcon(key)}
                    >
                      <Icon className="size-3.5" />
                    </Button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* 备注 + 隐私脱敏联动 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="scene-profile-desc" className="text-caption text-ink-2">
                {t('settings.profiles.descLabel')}
              </Label>
              <Input
                id="scene-profile-desc"
                size="sm"
                data-testid="scene-profile-desc-input"
                value={description}
                maxLength={240}
                placeholder={t('settings.profiles.descPlaceholder')}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="flex min-w-0 flex-col gap-1.5">
              <Label htmlFor="scene-profile-privacy" className="text-caption text-ink-2">
                {t('settings.profiles.privacyModeLabel')}
              </Label>
              <Select
                value={privacyMode}
                onValueChange={(v) => setPrivacyMode(v as PrivacyOverrideMode)}
              >
                <SelectTrigger
                  id="scene-profile-privacy"
                  size="sm"
                  className="w-full"
                  data-testid="scene-profile-privacy-select"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="keep">{t('settings.profiles.privacyKeep')}</SelectItem>
                  <SelectItem value="on">{t('settings.profiles.privacyOn')}</SelectItem>
                  <SelectItem value="off">{t('settings.profiles.privacyOff')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* 智能体路由快照列表 */}
          {entries.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.profiles.entriesTitle')}
              </span>
              <div
                className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-xl border border-line/65 bg-field/45 dark:bg-page/40"
                data-testid="scene-profile-entries-list"
              >
                {entries.map((entry) => {
                  const backend = backendMap.get(entry.backendId);
                  const caps = backend
                    ? (backend.capabilities ?? backendCapabilities(backend))
                    : undefined;
                  const supportsProvider = caps?.protocols.kind === 'supported';
                  const backendAccounts = accountsByBackend.get(entry.backendId) ?? [];
                  const compatibleProviders =
                    backend && supportsProvider
                      ? providers.filter((p) =>
                          isProviderReadyForBackend(p, backend, { protocolGatewayEnabled }),
                        )
                      : [];

                  const options: Array<{ readonly value: string; readonly label: string }> = [];
                  const seenValues = new Set<string>();

                  for (const acc of backendAccounts) {
                    const val = `official:${acc.id}`;
                    if (seenValues.has(val)) continue;
                    seenValues.add(val);
                    options.push({
                      value: val,
                      label: t('settings.profiles.channelOfficial', acc.label),
                    });
                  }

                  const defaultOfficialVal = `official:system:${entry.backendId}`;
                  if (options.length === 0 && !seenValues.has(defaultOfficialVal)) {
                    seenValues.add(defaultOfficialVal);
                    options.push({
                      value: defaultOfficialVal,
                      label: t(
                        'settings.profiles.channelOfficial',
                        t('settings.accounts.systemBadge'),
                      ),
                    });
                  }

                  for (const prov of compatibleProviders) {
                    const val = `provider:${prov.id}`;
                    if (seenValues.has(val)) continue;
                    seenValues.add(val);
                    options.push({
                      value: val,
                      label: t('settings.profiles.channelProvider', prov.name),
                    });
                  }

                  // 保底：若当前值指向已移除的账号或服务商，仍保留可读选项避免 Select 失配
                  if (!seenValues.has(entry.channelValue)) {
                    const decoded = decodeChannel(entry.backendId, entry.channelValue);
                    const matchedProvider =
                      decoded.mode === 'provider' ? providerMap.get(decoded.providerId) : undefined;
                    const fallbackLabel =
                      decoded.mode === 'provider'
                        ? matchedProvider
                          ? t('settings.profiles.channelProvider', matchedProvider.name)
                          : t('settings.profiles.missingProvider')
                        : t(
                            'settings.profiles.channelOfficial',
                            t('settings.accounts.systemBadge'),
                          );
                    options.unshift({ value: entry.channelValue, label: fallbackLabel });
                  }

                  return (
                    <div
                      key={entry.backendId}
                      data-testid={`scene-profile-entry-${entry.backendId}`}
                      className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2 sm:w-32 sm:shrink-0">
                        <BackendLogo
                          backend={backend ?? { id: entry.backendId, name: entry.backendId }}
                          size="sm"
                        />
                        <span className="truncate text-caption font-medium text-ink">
                          {backend?.name ?? entry.backendId}
                        </span>
                      </div>

                      <div className="grid min-w-0 flex-1 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,0.8fr)]">
                        <Select
                          value={entry.channelValue}
                          onValueChange={(v) => updateEntry(entry.backendId, { channelValue: v })}
                        >
                          <SelectTrigger
                            size="sm"
                            className="w-full min-w-0"
                            data-testid={`scene-profile-entry-channel-${entry.backendId}`}
                            aria-label={t(
                              'settings.profiles.channelSelectAria',
                              backend?.name ?? entry.backendId,
                            )}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {options.map((opt) => (
                              <SelectItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>

                        <Input
                          size="sm"
                          className="min-w-0 font-mono text-caption"
                          data-testid={`scene-profile-entry-model-${entry.backendId}`}
                          value={entry.model}
                          maxLength={200}
                          placeholder={t('settings.profiles.modelOptional')}
                          onChange={(e) => updateEntry(entry.backendId, { model: e.target.value })}
                        />

                        <Input
                          size="sm"
                          className="min-w-0 font-mono text-caption"
                          data-testid={`scene-profile-entry-effort-${entry.backendId}`}
                          value={entry.reasoningEffort ?? ''}
                          maxLength={60}
                          placeholder={t('settings.profiles.effortOptional')}
                          onChange={(e) =>
                            updateEntry(entry.backendId, { reasoningEffort: e.target.value })
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {validationError ? (
            <div
              role="alert"
              data-testid="scene-profile-validation-error"
              className="flex items-center gap-1.5 rounded-lg bg-red-tint px-3 py-2 text-caption text-red"
            >
              <ErrorIcon className="size-3.5 shrink-0" />
              <span>{validationError}</span>
            </div>
          ) : null}
        </div>

        <DialogFooter className="gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="scene-profile-dialog-cancel"
            onClick={() => onOpenChange(false)}
          >
            {t('settings.accounts.form.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="scene-profile-dialog-save"
            onClick={handleSubmit}
          >
            {t('settings.accounts.form.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
