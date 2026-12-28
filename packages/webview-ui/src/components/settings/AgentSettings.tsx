/**
 * 设置 -> Agent -> 运行时配置：
 * 去线留白：Node 运行环境退居顶部轻量状态条，智能体列表使用无边框柔和色块。
 */
import { useEffect, useRef, useState } from 'react';
import { backendCapabilities, type BackendView, type OrchestrationPreferences, type SubSessionPermissionPolicy } from '@harness-deck/shared';
import { useT } from '../../i18n.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { AgentIcon, GlobeIcon, PlusIcon } from '../icons.tsx';
import { NumberStepper } from '../NumberStepper.tsx';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { NodeEnvBanner } from './agents/NodeEnvBanner.tsx';
import { BackendCard } from './agents/BackendCard.tsx';
import { SettingsSection } from './SettingsSection.tsx';

interface AgentFormState {
  readonly isNew: boolean;
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly argsText: string;
  readonly envText: string;
  readonly installHint: string;
  readonly singleSession: boolean;
}

function emptyForm(): AgentFormState {
  return {
    isNew: true,
    id: '',
    name: '',
    command: '',
    argsText: '',
    envText: '',
    installHint: '',
    singleSession: false,
  };
}

function formFromBackend(backend: BackendView): AgentFormState {
  const envEntries = Object.entries(backend.env ?? {}).map(([k, v]) => `${k}=${v}`);
  return {
    isNew: false,
    id: backend.id,
    name: backend.name,
    command: backend.executable ?? '',
    argsText: (backend.args ?? []).join(' '),
    envText: envEntries.join('\n'),
    installHint: backend.installHint ?? '',
    singleSession: backend.singleSession === true,
  };
}

function parseEnvText(raw: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1);
    if (key) env[key] = val;
  }
  return env;
}

export function AgentSettings() {
  const t = useT();
  const backends = useView((s) => s.backends);
  const providers = useView((s) => s.providers.items);
  const accounts = useView((s) => s.accounts);
  const nodeEnv = backends.nodeEnv;
  const orchestrationPrefs: OrchestrationPreferences = useView(
    (s) => s.preferences.orchestration,
  ) ?? {
    enabled: true,
    permissionPolicy: 'inherit-capped',
    maxConcurrency: 4,
  };
  const updateOrchestration = (patch: Partial<OrchestrationPreferences>) => {
    postToHost({
      type: 'setPreferences',
      payload: {
        orchestration: {
          ...orchestrationPrefs,
          ...patch,
        },
      },
    });
  };
  const requestedVersionsRef = useRef(new Set<string>());
  const [form, setForm] = useState<AgentFormState | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [registryOpen, setRegistryOpen] = useState(false);
  const [registryUrl, setRegistryUrl] = useState('');
  const [registryLoading, setRegistryLoading] = useState(false);
  const [filter, setFilter] = useState<'all' | 'installed' | 'missing'>('all');

  const registry = backends.registry;
  const installedCount = backends.items.filter((b) => b.available === true).length;
  const missingCount = backends.items.filter((b) => b.available === false).length;
  const filteredBackends = backends.items.filter((b) => {
    if (filter === 'installed') return b.available === true;
    if (filter === 'missing') return b.available === false;
    return true;
  });
  const nodeEnvMissing = Boolean(nodeEnv?.checked && (!nodeEnv.hasNode || !nodeEnv.hasNpm));

  useEffect(() => {
    if (registryLoading && registry?.fetchedAt) setRegistryLoading(false);
  }, [registry?.fetchedAt, registryLoading]);

  useEffect(() => {
    if (!nodeEnv?.checked) {
      postToHost({ type: 'checkBackendEnv', payload: {} });
    }
  }, [nodeEnv?.checked]);

  useEffect(() => {
    for (const item of backends.items) {
      const canFetchNpm = Boolean(item.npmPackage && nodeEnv?.checked && nodeEnv.hasNpm);
      const canFetchNative = Boolean(!item.npmPackage && item.nativeInstaller === 'install-and-update');
      if (!canFetchNpm && !canFetchNative) continue;
      if (item.versions !== undefined || item.versionsLoading || item.versionsError) continue;
      if (requestedVersionsRef.current.has(item.id)) continue;
      requestedVersionsRef.current.add(item.id);
      postToHost({ type: 'fetchBackendVersions', payload: { id: item.id } });
    }
  }, [backends.items, nodeEnv]);

  const refreshAll = () => {
    requestedVersionsRef.current.clear();
    postToHost({ type: 'checkBackendEnv', payload: {} });
    for (const item of backends.items) {
      if ((item.npmPackage && nodeEnv?.hasNpm) || (!item.npmPackage && item.nativeInstaller === 'install-and-update')) {
        requestedVersionsRef.current.add(item.id);
        postToHost({ type: 'fetchBackendVersions', payload: { id: item.id } });
      }
    }
  };

  const openAdd = () => {
    setFormError(undefined);
    setForm(emptyForm());
  };

  const openEdit = (backend: BackendView) => {
    setFormError(undefined);
    setForm(formFromBackend(backend));
  };

  const closeForm = () => {
    setForm(undefined);
    setFormError(undefined);
  };

  const submitForm = () => {
    if (!form) return;
    const name = form.name.trim();
    const command = form.command.trim();
    if (!name || !command) {
      setFormError(t('settings.agents.form.validation'));
      return;
    }
    const rawId = (form.id.trim() || name).toLowerCase().replace(/[^a-z0-9._-]+/gu, '-');
    const id =
      rawId === 'dsh' || rawId === 'zcode' || rawId === 'claude' || rawId === 'pi' || rawId === 'codex' || rawId === 'codebuddy'
        ? `${rawId}-acp`
        : rawId || 'custom-agent';
    const args = form.argsText
      .split(/\s+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const env = parseEnvText(form.envText);
    postToHost({
      type: 'upsertBackendProfile',
      payload: {
        id,
        name,
        command,
        args,
        env,
        ...(form.installHint.trim() ? { installHint: form.installHint.trim() } : {}),
        ...(form.singleSession ? { singleSession: true } : {}),
      },
    });
    setForm(undefined);
    setFormError(undefined);
  };

  return (
    <div className="flex flex-col gap-5" data-testid="settings-backends">
      {/* 统一页头：标题 + 外部操作 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4">
        <h2 className="m-0 text-heading font-semibold tracking-tight text-ink">
          {t('settings.backends')}
        </h2>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-ink-2 hover:text-ink"
            data-testid="agent-registry-btn"
            onClick={() => {
              setRegistryUrl(backends.registryUrl ?? '');
              setRegistryOpen(true);
            }}
          >
            <GlobeIcon className="size-3.5" />
            <span>{t('settings.agents.registry')}</span>
          </Button>
          <Button type="button" variant="secondary" size="sm" data-testid="agent-add-btn" onClick={openAdd}>
            <PlusIcon className="size-3.5" />
            <span>{t('settings.agents.add')}</span>
          </Button>
        </div>
      </div>

      {/* 次级栏：分段筛选 + 右侧轻量 Node/npm 状态 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={filter} onValueChange={(v) => setFilter(v as 'all' | 'installed' | 'missing')}>
          <TabsList className="h-8 rounded-lg bg-field/70 p-0.5 dark:bg-surface/80" data-testid="agent-filter-tabs">
            <TabsTrigger value="all" className="gap-1.5 px-2.5 text-caption" data-testid="agent-filter-all">
              <span>{t('settings.agents.filterAll')}</span>
              <span className="font-mono text-[11px] opacity-70 tabular-nums">{backends.items.length}</span>
            </TabsTrigger>
            <TabsTrigger value="installed" className="gap-1.5 px-2.5 text-caption" data-testid="agent-filter-installed">
              <span>{t('settings.agents.filterInstalled')}</span>
              <span className="font-mono text-[11px] opacity-70 tabular-nums">{installedCount}</span>
            </TabsTrigger>
            <TabsTrigger value="missing" className="gap-1.5 px-2.5 text-caption" data-testid="agent-filter-missing">
              <span>{t('settings.agents.filterMissing')}</span>
              <span className="font-mono text-[11px] opacity-70 tabular-nums">{missingCount}</span>
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {!nodeEnvMissing ? (
          <div data-testid="settings-runtime-env" className="min-w-0">
            <NodeEnvBanner nodeEnv={nodeEnv} onRefresh={refreshAll} variant="inline" />
          </div>
        ) : null}
      </div>

      {nodeEnvMissing ? (
        <div data-testid="settings-runtime-env">
          <NodeEnvBanner nodeEnv={nodeEnv} onRefresh={refreshAll} />
        </div>
      ) : null}

      {/* 双列 Bento 网格（窄侧边栏自动回退单列） */}
      {filteredBackends.length > 0 ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-testid="agent-bento-grid">
          {filteredBackends.map((backend) => {
            const channel = accounts.channels[backend.id] ?? backend.activeChannel;
            const aliases = backend.capabilities?.bindingAliases ?? backendCapabilities(backend).bindingAliases ?? [];
            const boundProvider =
              channel?.mode === 'provider'
                ? providers.find((p) => p.id === channel.providerId)
                : channel?.mode === 'official'
                  ? undefined
                  : providers.find(
                      (p) =>
                        p.boundBackendIds.includes(backend.id) ||
                        aliases.some((alias) => p.boundBackendIds.includes(alias)),
                    );
            const activeAccount =
              !boundProvider
                ? accounts.items.find(
                    (a) =>
                      a.backendId === backend.id &&
                      a.id === (channel?.mode === 'official' && channel.accountId ? channel.accountId : `system:${backend.id}`),
                  )
                : undefined;
            return (
              <BackendCard
                key={backend.id}
                backend={backend}
                active={backend.id === backends.active}
                isDefault={backend.id === (backends.defaultBackend ?? backends.active)}
                nodeEnv={nodeEnv}
                {...(activeAccount ? { activeAccount } : {})}
                onEdit={() => openEdit(backend)}
              />
            );
          })}
        </div>
      ) : (
        <div className="rounded-2xl border border-dashed border-line/80 bg-field/35 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/35">
          {t('settings.agents.filterEmpty')}
        </div>
      )}

      <SettingsSection title={t('settings.orchestration.title')} testId="settings-orchestration">
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <div className="flex items-center justify-between gap-6 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-body leading-5 text-ink">{t('settings.orchestration.enabled')}</div>
              <div className="mt-1 text-body-sm leading-relaxed text-ink-3">
                {t('settings.orchestration.enabledHint')}
              </div>
            </div>
            <Switch
              data-testid="orchestration-enabled"
              aria-label={t('settings.orchestration.enabled')}
              checked={orchestrationPrefs.enabled}
              onCheckedChange={(checked) => updateOrchestration({ enabled: checked })}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-6 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-body leading-5 text-ink">{t('settings.orchestration.permissionPolicy')}</div>
              <div className="mt-1 text-body-sm leading-relaxed text-ink-3">
                {t('settings.orchestration.permissionPolicyHint')}
              </div>
            </div>
            <div className="w-60 shrink-0">
              <Select
                disabled={!orchestrationPrefs.enabled}
                value={orchestrationPrefs.permissionPolicy}
                onValueChange={(value) =>
                  updateOrchestration({ permissionPolicy: value as SubSessionPermissionPolicy })
                }
              >
                <SelectTrigger
                  size="sm"
                  className="w-full"
                  data-testid="orchestration-permission-policy"
                  aria-label={t('settings.orchestration.permissionPolicy')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="inherit-capped" data-testid="orchestration-policy-inherit-capped">
                    {t('settings.orchestration.policy.inheritCapped')}
                  </SelectItem>
                  <SelectItem value="read-only" data-testid="orchestration-policy-read-only">
                    {t('settings.orchestration.policy.readOnly')}
                  </SelectItem>
                  <SelectItem value="workspace-write" data-testid="orchestration-policy-workspace-write">
                    {t('settings.orchestration.policy.workspaceWrite')}
                  </SelectItem>
                  <SelectItem value="inherit-full" data-testid="orchestration-policy-inherit-full">
                    {t('settings.orchestration.policy.inheritFull')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="flex items-center justify-between gap-6 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="text-body leading-5 text-ink">{t('settings.orchestration.maxConcurrency')}</div>
              <div className="mt-1 text-body-sm leading-relaxed text-ink-3">
                {t('settings.orchestration.maxConcurrencyHint')}
              </div>
            </div>
            <NumberStepper
              size="sm"
              decLabel="-"
              incLabel="+"
              decDisabled={!orchestrationPrefs.enabled || orchestrationPrefs.maxConcurrency <= 1}
              incDisabled={!orchestrationPrefs.enabled || orchestrationPrefs.maxConcurrency >= 8}
              onDec={() =>
                updateOrchestration({ maxConcurrency: Math.max(1, orchestrationPrefs.maxConcurrency - 1) })
              }
              onInc={() =>
                updateOrchestration({ maxConcurrency: Math.min(8, orchestrationPrefs.maxConcurrency + 1) })
              }
              valueTestId="orchestration-max-concurrency"
            >
              {orchestrationPrefs.maxConcurrency}
            </NumberStepper>
          </div>
        </div>
      </SettingsSection>

      <Dialog open={Boolean(form)} onOpenChange={(open) => !open && closeForm()}>
        {form ? (
          <DialogContent data-testid="agent-form" aria-modal="true" className="sm:max-w-[520px]">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-heading-sm">
                <AgentIcon className="size-4 text-accent-ink" />
                <span>
                  {form.isNew
                    ? t('settings.agents.form.addTitle')
                    : t('settings.agents.form.editTitle', form.name || form.id)}
                </span>
              </DialogTitle>
              <DialogDescription className="sr-only">{t('settings.backendsHint')}</DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.agents.form.name')}</span>
                  <Input
                    size="sm"
                    data-testid="agent-form-name"
                    value={form.name}
                    placeholder={t('settings.agents.form.namePlaceholder')}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.agents.form.id')}</span>
                  <Input
                    size="sm"
                    data-testid="agent-form-id"
                    disabled={!form.isNew}
                    className="font-mono text-body-sm"
                    value={form.id}
                    placeholder={t('settings.agents.form.idPlaceholder')}
                    onChange={(e) => setForm({ ...form, id: e.target.value })}
                  />
                </label>
              </div>

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.agents.form.command')}</span>
                  <Input
                    size="sm"
                    data-testid="agent-form-command"
                    className="font-mono text-body-sm"
                    value={form.command}
                    placeholder={t('settings.agents.form.commandPlaceholder')}
                    onChange={(e) => setForm({ ...form, command: e.target.value })}
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.agents.form.args')}</span>
                  <Input
                    size="sm"
                    data-testid="agent-form-args"
                    className="font-mono text-body-sm"
                    value={form.argsText}
                    placeholder={t('settings.agents.form.argsPlaceholder')}
                    onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                  />
                </label>
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.agents.form.env')}</span>
                <Textarea
                  data-testid="agent-form-env"
                  rows={2}
                  className="py-1.5 font-mono text-body-sm"
                  value={form.envText}
                  placeholder={t('settings.agents.form.envPlaceholder')}
                  onChange={(e) => setForm({ ...form, envText: e.target.value })}
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.agents.form.installHint')}</span>
                <Input
                  size="sm"
                  data-testid="agent-form-install-hint"
                  className="text-body-sm"
                  value={form.installHint}
                  placeholder={t('settings.agents.form.installHintPlaceholder')}
                  onChange={(e) => setForm({ ...form, installHint: e.target.value })}
                />
              </label>

              <div className="flex items-center justify-between gap-3 rounded-xl bg-field/60 px-3 py-2.5">
                <span className="text-body-sm font-medium text-ink">{t('settings.agents.form.singleSession')}</span>
                <Switch
                  data-testid="agent-form-single-session"
                  aria-label={t('settings.agents.form.singleSession')}
                  checked={form.singleSession}
                  onCheckedChange={(checked) => setForm({ ...form, singleSession: checked })}
                />
              </div>

              {formError ? (
                <div className="text-caption text-red" role="alert">
                  {formError}
                </div>
              ) : null}
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" data-testid="agent-form-cancel" onClick={closeForm}>
                {t('common.cancel')}
              </Button>
              <Button type="button" size="sm" data-testid="agent-form-save" onClick={submitForm}>
                {t('settings.agents.form.save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>

      <Dialog open={registryOpen} onOpenChange={setRegistryOpen}>
        <DialogContent data-testid="agent-registry-dialog" className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-heading-sm">
              <GlobeIcon className="size-4 text-accent-ink" />
              <span>{t('settings.agents.registry')}</span>
            </DialogTitle>
            <DialogDescription className="sr-only">{t('settings.agents.registryHint')}</DialogDescription>
          </DialogHeader>

          <div className="flex min-w-0 items-center gap-1.5">
            <Input
              size="sm"
              value={registryUrl}
              onChange={(event) => setRegistryUrl(event.target.value)}
              placeholder="https://example.com/acp-registry.json"
              aria-label={t('settings.agents.registryUrl')}
              className="min-w-0 flex-1 font-mono text-body-sm"
            />
            <Button
              type="button"
              size="sm"
              disabled={registryLoading || !/^https:\/\//u.test(registryUrl.trim())}
              onClick={() => {
                setRegistryLoading(true);
                postToHost({ type: 'fetchAcpRegistry', payload: { url: registryUrl.trim() } });
              }}
            >
              {t('settings.agents.registryLoad')}
            </Button>
          </div>

          {registry?.error ? <div className="text-caption text-red">{registry.error}</div> : null}

          <div className="flex max-h-72 min-w-0 flex-col gap-1.5 overflow-y-auto">
            {(registry?.entries ?? []).map((entry) => {
              const exists = backends.items.some((backend) => backend.id === entry.id);
              return (
                <div key={entry.id} className="min-w-0 rounded-xl bg-field/60 px-3 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-body-sm font-medium text-ink">{entry.name}</div>
                      <div className="truncate font-mono text-caption text-ink-3">
                        {[entry.command, ...(entry.args ?? [])].join(' ')}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={exists}
                      onClick={() =>
                        postToHost({
                          type: 'upsertBackendProfile',
                          payload: {
                            id: entry.id,
                            name: entry.name,
                            command: entry.command,
                            args: [...(entry.args ?? [])],
                            env: {},
                            ...(entry.install ? { installHint: entry.install } : {}),
                          },
                        })
                      }
                    >
                      {exists ? t('settings.agents.registryAdded') : t('settings.agents.registryAdd')}
                    </Button>
                  </div>
                  {entry.description ? <p className="mt-1 mb-0 text-caption text-ink-3">{entry.description}</p> : null}
                  {entry.install ? (
                    <p className="mt-0.5 mb-0 truncate font-mono text-caption text-ink-3">
                      {t('settings.agents.registryInstall', entry.install)}
                    </p>
                  ) : null}
                </div>
              );
            })}
            {registry && registry.entries.length === 0 && !registry.error ? (
              <div className="text-body-sm text-ink-3">{t('settings.agents.registryEmpty')}</div>
            ) : null}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setRegistryOpen(false)}>
              {t('common.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
