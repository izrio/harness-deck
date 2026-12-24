/**
 * 设置 -> Agent -> 服务商：端侧可逆隐私脱敏网关配置面板。
 * - Hero 脱敏计数 + 7 日单色火花图 + 纯 CSS 本地网关流向图
 * - 按敏感类别分级动作策略（脱敏替换 / 仅提醒 / 阻断 503 / 关闭）
 * - 实时脱敏预览沙盒（防抖调用宿主 previewPrivacyMasking，纯内存演算）
 * - 近期脱敏与拦截审计流（纯内存环形缓冲，绝不保存明文密钥）
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  BackendView,
  PrivacyAuditEntry,
  PrivacyCategoryActions,
  PrivacyCategoryKey,
  PrivacyMaskAction,
  PrivacyMaskingConfig,
  ProviderGatewayLogEntry,
  ProviderView,
} from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useT, type MessageKey } from '../../../i18n.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { cn } from '../../../lib/utils.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import {
  ArrowRightIcon,
  BeakerIcon,
  CheckIcon,
  HistoryIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TrashIcon,
} from '../../icons.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';

const EMPTY_GATEWAY_LOGS: readonly ProviderGatewayLogEntry[] = [];
const EMPTY_PROVIDERS: readonly ProviderView[] = [];
const EMPTY_BACKENDS: readonly BackendView[] = [];
const EMPTY_PRIVACY_AUDIT: readonly PrivacyAuditEntry[] = [];

const PLACEHOLDER_SPLIT_RE = /(\{\{(?:SECRET|EMAIL|IP|TERM)_[A-Za-z0-9_-]+\}\})/gu;
const PLACEHOLDER_EXACT_RE = /^\{\{(?:SECRET|EMAIL|IP|TERM)_[A-Za-z0-9_-]+\}\}$/u;
const PREVIEW_DEBOUNCE_MS = 180;

type AuditFilter = 'all' | 'masked' | 'warned' | 'blocked';

let previewSeq = 1;

function parseLines(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function deriveCategoryActions(config?: PrivacyMaskingConfig): PrivacyCategoryActions {
  if (config?.actions) {
    return {
      secrets: config.actions.secrets,
      emails: config.actions.emails,
      ips: config.actions.ips,
      custom: config.actions.custom,
    };
  }
  return {
    secrets: (config?.maskSecrets ?? true) ? 'mask' : 'off',
    emails: (config?.maskEmails ?? false) ? 'mask' : 'off',
    ips: (config?.maskIps ?? false) ? 'mask' : 'off',
    custom: 'mask',
  };
}

function localDayKey(timestamp: number): string {
  const d = new Date(timestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function shortDateLabel(timestamp: number): string {
  const d = new Date(timestamp);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function formatAuditTime(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function actionDotClass(action: PrivacyMaskAction): string {
  switch (action) {
    case 'mask':
      return 'bg-green';
    case 'warn':
      return 'bg-orange';
    case 'block':
      return 'bg-red';
    case 'off':
      return 'bg-ink-3/50';
  }
}

function actionTriggerTone(action: PrivacyMaskAction): string {
  switch (action) {
    case 'mask':
      return 'border-green/30 bg-green-tint/45 text-green dark:bg-green-tint/30';
    case 'warn':
      return 'border-orange/35 bg-orange-tint/55 text-orange dark:bg-orange-tint/30';
    case 'block':
      return 'border-red/35 bg-red-tint/55 text-red dark:bg-red-tint/30';
    case 'off':
      return 'border-line/70 bg-field/60 text-ink-3 dark:bg-page/40';
  }
}

function auditActionTone(action: PrivacyAuditEntry['action']): 'green' | 'orange' | 'red' {
  switch (action) {
    case 'masked':
      return 'green';
    case 'warned':
      return 'orange';
    case 'blocked':
      return 'red';
  }
}

interface ProviderMaskSummary {
  readonly key: string;
  readonly name: string;
  readonly count: number;
  readonly presetId?: string;
  readonly defaultModel?: string;
}

export function PrivacyMaskingSection() {
  const t = useT();
  const config = useView((s) => s.providers.privacyMasking);
  const gatewayLogs = useView((s) => s.providers.gatewayLogs ?? EMPTY_GATEWAY_LOGS);
  const privacyAudit = useView((s) => s.providers.privacyAudit ?? EMPTY_PRIVACY_AUDIT);
  const privacyPreviewResult = useView((s) => s.privacyPreviewResult);
  const providers = useView((s) => s.providers.items ?? EMPTY_PROVIDERS);
  const backends = useView((s) => s.backends.items ?? EMPTY_BACKENDS);

  const [enabled, setEnabled] = useState(config?.enabled ?? false);
  const [actions, setActions] = useState<PrivacyCategoryActions>(() => deriveCategoryActions(config));
  const [customTermsText, setCustomTermsText] = useState((config?.customTerms ?? []).join('\n'));
  const [neverMaskText, setNeverMaskText] = useState((config?.neverMask ?? []).join('\n'));
  const [saved, setSaved] = useState(false);

  const [sandboxText, setSandboxText] = useState('');
  const [activePreviewReqId, setActivePreviewReqId] = useState(0);
  const [auditFilter, setAuditFilter] = useState<AuditFilter>('all');

  const dirtyRef = useRef(false);
  const lastConfigSigRef = useRef<string | undefined>(config ? JSON.stringify(config) : undefined);
  const pendingSaveSigRef = useRef<string | undefined>(undefined);
  const lastActiveActionRef = useRef<Record<PrivacyCategoryKey, Exclude<PrivacyMaskAction, 'off'>>>({
    secrets: actions.secrets === 'off' ? 'mask' : actions.secrets,
    emails: actions.emails === 'off' ? 'mask' : actions.emails,
    ips: actions.ips === 'off' ? 'mask' : actions.ips,
    custom: actions.custom === 'off' ? 'mask' : actions.custom,
  });

  useEffect(() => {
    if (!config) return;
    const normalizedSig = JSON.stringify({
      enabled: config.enabled,
      actions: deriveCategoryActions(config),
      customTerms: config.customTerms,
      neverMask: config.neverMask,
    });
    if (dirtyRef.current) return;
    if (pendingSaveSigRef.current) {
      if (normalizedSig === pendingSaveSigRef.current) {
        pendingSaveSigRef.current = undefined;
        lastConfigSigRef.current = normalizedSig;
      }
      return;
    }
    if (normalizedSig === lastConfigSigRef.current) return;
    lastConfigSigRef.current = normalizedSig;
    const nextActions = deriveCategoryActions(config);
    setEnabled(config.enabled);
    setActions(nextActions);
    setCustomTermsText(config.customTerms.join('\n'));
    setNeverMaskText(config.neverMask.join('\n'));
    for (const key of ['secrets', 'emails', 'ips', 'custom'] as const) {
      if (nextActions[key] !== 'off') {
        lastActiveActionRef.current[key] = nextActions[key];
      }
    }
  }, [config]);

  const customTermsList = useMemo(() => parseLines(customTermsText), [customTermsText]);
  const neverMaskList = useMemo(() => parseLines(neverMaskText), [neverMaskText]);

  const draftConfig = useMemo(
    () => ({
      enabled,
      maskSecrets: actions.secrets !== 'off',
      maskEmails: actions.emails !== 'off',
      maskIps: actions.ips !== 'off',
      actions: { ...actions },
      customTerms: [...customTermsList],
      neverMask: [...neverMaskList],
    }),
    [actions, customTermsList, enabled, neverMaskList],
  );

  // 实时沙盒防抖演算（清空或变更规则立即作废旧 reqId，绝不闪现残留结果）
  useEffect(() => {
    setActivePreviewReqId(0);
    if (!sandboxText.trim()) return;
    const timer = setTimeout(() => {
      const reqId = previewSeq++;
      setActivePreviewReqId(reqId);
      postToHost({
        type: 'previewPrivacyMasking',
        payload: {
          requestId: reqId,
          text: sandboxText,
          config: draftConfig,
        },
      });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draftConfig, sandboxText]);

  const activePreview =
    sandboxText.trim().length > 0 &&
    activePreviewReqId > 0 &&
    privacyPreviewResult &&
    privacyPreviewResult.requestId === activePreviewReqId
      ? privacyPreviewResult.result
      : undefined;

  const providerById = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const backendById = useMemo(() => {
    const map = new Map<string, BackendView>();
    for (const b of backends) map.set(b.id, b);
    return map;
  }, [backends]);

  const overview = useMemo(() => {
    let totalMasked = 0;
    let maskedRequests = 0;
    const providerCounts = new Map<string, ProviderMaskSummary>();
    const dailyTotals = new Map<string, number>();

    for (const log of gatewayLogs) {
      const count = log.maskedCount ?? 0;
      if (count <= 0) continue;
      totalMasked += count;
      maskedRequests += 1;

      const dayKey = localDayKey(log.timestamp);
      dailyTotals.set(dayKey, (dailyTotals.get(dayKey) ?? 0) + count);

      const matchedProvider = providerById.get(log.providerId);
      const key = log.providerId || log.providerName || 'unknown';
      const label =
        log.providerName ??
        matchedProvider?.name ??
        (log.providerId || t('settings.privacy.flowProvidersEmpty'));
      const existing = providerCounts.get(key);
      if (existing) {
        providerCounts.set(key, { ...existing, count: existing.count + count });
      } else {
        providerCounts.set(key, {
          key,
          name: label,
          count,
          presetId: matchedProvider?.presetId,
          defaultModel: matchedProvider?.defaultModel,
        });
      }
    }

    const base = new Date();
    const last7Days: Array<{
      readonly key: string;
      readonly label: string;
      readonly count: number;
      readonly isToday: boolean;
    }> = [];
    let maxDayCount = 0;
    for (let offset = 6; offset >= 0; offset -= 1) {
      const dayDate = new Date(base.getFullYear(), base.getMonth(), base.getDate() - offset);
      const ts = dayDate.getTime();
      const key = localDayKey(ts);
      const count = dailyTotals.get(key) ?? 0;
      if (count > maxDayCount) maxDayCount = count;
      last7Days.push({
        key,
        label: shortDateLabel(ts),
        count,
        isToday: offset === 0,
      });
    }

    const rankedProviders = Array.from(providerCounts.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 3);

    const flowProviders: readonly ProviderMaskSummary[] =
      rankedProviders.length > 0
        ? rankedProviders
        : providers.slice(0, 3).map((p) => ({
            key: p.id,
            name: p.name,
            count: 0,
            presetId: p.presetId,
            defaultModel: p.defaultModel,
          }));

    const boundIds = new Set<string>();
    for (const p of providers) {
      for (const bid of p.boundBackendIds) {
        boundIds.add(bid);
      }
    }
    const flowBackends = backends.filter((b) => boundIds.has(b.id)).slice(0, 3);

    return {
      totalMasked,
      maskedRequests,
      providerCount: providerCounts.size,
      last7Days,
      maxDayCount,
      flowProviders,
      flowBackends,
    };
  }, [backends, gatewayLogs, providerById, providers, t]);

  const setCategoryAction = (category: PrivacyCategoryKey, nextAction: PrivacyMaskAction) => {
    dirtyRef.current = true;
    setSaved(false);
    if (nextAction !== 'off') {
      lastActiveActionRef.current[category] = nextAction;
    }
    setActions((curr) => ({ ...curr, [category]: nextAction }));
  };

  const toggleCategorySwitch = (category: PrivacyCategoryKey, checked: boolean) => {
    const nextAction: PrivacyMaskAction = checked
      ? (lastActiveActionRef.current[category] ?? 'mask')
      : 'off';
    setCategoryAction(category, nextAction);
  };

  const handleSave = () => {
    dirtyRef.current = false;
    pendingSaveSigRef.current = JSON.stringify({
      enabled,
      actions: { ...actions },
      customTerms: customTermsList,
      neverMask: neverMaskList,
    });
    postToHost({
      type: 'setPrivacyMasking',
      payload: {
        enabled,
        maskSecrets: actions.secrets !== 'off',
        maskEmails: actions.emails !== 'off',
        maskIps: actions.ips !== 'off',
        actions: { ...actions },
        customTerms: customTermsList,
        neverMask: neverMaskList,
      },
    });
    setSaved(true);
  };

  const handleFillSample = () => {
    const sampleCustomTerm = customTermsList[0] ?? 'prod-db.corp.local';
    const sampleLines = [
      'OPENAI_API_KEY=sk-proj-9a8f2c7e1d4b6a0f8c3e5d7a9b1c2d3e',
      'OWNER_EMAIL=admin@corp.io',
      'INTERNAL_API=http://10.24.8.15:8080/v1',
      `DB_HOST=${sampleCustomTerm}`,
    ];
    setSandboxText(sampleLines.join('\n'));
  };

  const auditCounts = useMemo(() => {
    let masked = 0;
    let warned = 0;
    let blocked = 0;
    for (const entry of privacyAudit) {
      if (entry.action === 'masked') masked += 1;
      else if (entry.action === 'warned') warned += 1;
      else if (entry.action === 'blocked') blocked += 1;
    }
    return { all: privacyAudit.length, masked, warned, blocked };
  }, [privacyAudit]);

  const effectiveAuditFilter: AuditFilter =
    auditFilter !== 'all' && auditCounts[auditFilter] === 0 ? 'all' : auditFilter;

  const filteredAudit = useMemo(() => {
    if (effectiveAuditFilter === 'all') return privacyAudit;
    return privacyAudit.filter((entry) => entry.action === effectiveAuditFilter);
  }, [effectiveAuditFilter, privacyAudit]);

  const categoryRows: ReadonlyArray<{
    readonly key: PrivacyCategoryKey;
    readonly title: string;
    readonly hint: string;
    readonly switchTestId: string;
  }> = [
    {
      key: 'secrets',
      title: t('settings.privacy.category.secrets'),
      hint: t('settings.privacy.maskSecretsHint'),
      switchTestId: 'privacy-masking-secrets',
    },
    {
      key: 'emails',
      title: t('settings.privacy.category.emails'),
      hint: t('settings.privacy.maskEmailsHint'),
      switchTestId: 'privacy-masking-emails',
    },
    {
      key: 'ips',
      title: t('settings.privacy.category.ips'),
      hint: t('settings.privacy.maskIpsHint'),
      switchTestId: 'privacy-masking-ips',
    },
    {
      key: 'custom',
      title: t('settings.privacy.category.custom'),
      hint:
        customTermsList.length > 0
          ? `${customTermsList.slice(0, 2).join(', ')}${customTermsList.length > 2 ? ` +${customTermsList.length - 2}` : ''}`
          : t('settings.privacy.customTerms'),
      switchTestId: 'privacy-masking-custom-toggle',
    },
  ];

  const actionOptions: ReadonlyArray<{ readonly value: PrivacyMaskAction; readonly label: string }> = [
    { value: 'mask', label: t('settings.privacy.action.mask') },
    { value: 'warn', label: t('settings.privacy.action.warn') },
    { value: 'block', label: t('settings.privacy.action.block') },
    { value: 'off', label: t('settings.privacy.action.off') },
  ];

  const renderHighlightedOutput = (text: string) => {
    const parts = text.split(PLACEHOLDER_SPLIT_RE);
    return parts.map((part, idx) => {
      if (PLACEHOLDER_EXACT_RE.test(part)) {
        return (
          <span
            key={idx}
            data-privacy-placeholder="true"
            className="rounded bg-green-tint px-1 font-medium text-green"
          >
            {part}
          </span>
        );
      }
      return <span key={idx}>{part}</span>;
    });
  };

  return (
    <div className="flex flex-col gap-4" data-testid="settings-privacy-masking">
      {/* Card 1: 端侧本地脱敏概览 Hero 卡片 */}
      <Card className="gap-0 overflow-hidden rounded-2xl border-0 bg-field/55 p-5 shadow-none dark:bg-surface/65">
        <div className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1">
            <h3 className="m-0 text-body font-semibold tracking-tight text-ink">
              {t('settings.privacy.title')}
            </h3>
            <p className="m-0 text-caption leading-5 text-ink-3">{t('settings.privacy.desc')}</p>
          </div>
          <Switch
            data-testid="privacy-masking-enable"
            aria-label={t('settings.privacy.enable')}
            checked={enabled}
            onCheckedChange={(checked) => {
              dirtyRef.current = true;
              setEnabled(checked);
              setSaved(false);
            }}
          />
        </div>

        <div className="mt-5 grid grid-cols-1 items-center gap-6 border-t border-line/55 pt-5 lg:grid-cols-[minmax(0,210px)_1fr]">
          {/* 左列：大号计数 + 7 日单色火花柱状图 */}
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-0.5">
              <span className="text-display leading-none font-light tracking-tight text-ink tabular-nums">
                {overview.totalMasked.toLocaleString()}
              </span>
              <span className="text-caption text-ink-2">
                {t('settings.privacy.heroCountUnit')}
              </span>
            </div>

            <p className="m-0 text-micro leading-4 text-ink-3 tabular-nums">
              {overview.maskedRequests > 0
                ? t('settings.privacy.heroSummary', overview.maskedRequests, overview.providerCount)
                : t('settings.privacy.heroEmptyHint')}
            </p>

            <div className="mt-1 flex flex-col gap-1" data-testid="privacy-masking-sparkline">
              <div className="flex h-8 items-end gap-1">
                {overview.last7Days.map((bucket) => {
                  const pct =
                    overview.maxDayCount > 0 && bucket.count > 0
                      ? Math.max(18, Math.round((bucket.count / overview.maxDayCount) * 100))
                      : 0;
                  return (
                    <div
                      key={bucket.key}
                      title={`${bucket.label}: ${bucket.count}`}
                      className={cn(
                        'min-w-0 flex-1 rounded-t-[2px] rounded-b-[1px] transition-colors',
                        bucket.isToday
                          ? bucket.count > 0
                            ? 'bg-brand'
                            : 'bg-brand/35'
                          : bucket.count > 0
                            ? 'bg-line-strong/75 dark:bg-hover-2'
                            : 'bg-field dark:bg-hover-2/50',
                      )}
                      style={{ height: pct > 0 ? `${pct}%` : '4px' }}
                    />
                  );
                })}
              </div>
              <div className="flex items-center justify-between font-mono text-micro text-ink-3 tabular-nums">
                <span>{overview.last7Days[0]?.label}</span>
                <span className={cn(enabled && 'font-medium text-brand')}>
                  {overview.last7Days[overview.last7Days.length - 1]?.label}
                </span>
              </div>
            </div>
          </div>

          {/* 中右列：极简本地网关流向示意图（纯 CSS 线条 + 离线 Iconify 图标） */}
          <div
            data-testid="privacy-masking-flow"
            className="grid grid-cols-[minmax(0,1fr)_minmax(112px,1.25fr)_minmax(0,1fr)] items-center gap-3"
          >
            {/* 左端：已绑定 Agent */}
            <div className="flex min-w-0 flex-col gap-2">
              {overview.flowBackends.length > 0 ? (
                overview.flowBackends.map((backend) => (
                  <div
                    key={backend.id}
                    className="flex items-center justify-end gap-2 text-right"
                  >
                    <span className="truncate text-caption font-medium text-ink">
                      {backend.name}
                    </span>
                    <BackendLogo backend={backend} size="sm" />
                  </div>
                ))
              ) : (
                <div className="flex items-center justify-end gap-2 text-right">
                  <span className="truncate text-caption text-ink-3">
                    {t('settings.privacy.flowAgentsEmpty')}
                  </span>
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full bg-line-strong/75"
                  />
                </div>
              )}
            </div>

            {/* 中央：纯 CSS 汇聚流线与脱敏盾牌徽标 */}
            <div className="relative flex flex-col items-center justify-center py-2">
              <div className="relative flex h-16 w-full items-center justify-center">
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-gradient-to-b from-transparent via-brand/35 to-transparent"
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-0 flex flex-col gap-2.5"
                >
                  <div className="flex items-center">
                    <span className="h-px flex-1 bg-gradient-to-r from-transparent via-line-strong/70 to-line-strong/40" />
                    <span className="h-px flex-1 bg-gradient-to-r from-brand/25 via-brand/40 to-transparent" />
                  </div>
                  <div className="flex items-center">
                    <span className="h-px flex-1 bg-gradient-to-r from-line/40 via-line-strong/80 to-brand/30" />
                    <span className="h-px flex-1 bg-gradient-to-r from-brand/35 via-brand/55 to-brand/15" />
                  </div>
                  <div className="flex items-center">
                    <span className="h-px flex-1 bg-gradient-to-r from-transparent via-line-strong/65 to-line-strong/40" />
                    <span className="h-px flex-1 bg-gradient-to-r from-brand/20 via-brand/35 to-transparent" />
                  </div>
                </div>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-[24%] left-[22%] size-1 rounded-full bg-ink-3/70"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute bottom-[26%] left-[16%] size-1 rounded-full bg-ink-2/60"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-[24%] right-[20%] size-1 rounded-full bg-brand/75"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-[26%] bottom-[24%] size-1 rounded-full bg-brand/60"
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'relative z-10 flex size-10 items-center justify-center rounded-full shadow-xs ring-4 transition-colors',
                    enabled
                      ? 'bg-brand text-brand-foreground ring-brand/15'
                      : 'bg-field text-ink-3 ring-line/50 dark:bg-hover-2',
                  )}
                >
                  <ShieldCheckIcon className="size-4.5" />
                </span>
              </div>
              <span className="mt-1 truncate text-micro text-ink-3">
                {t('settings.privacy.flowCenterLabel')}
              </span>
            </div>

            {/* 右端：上游服务商 */}
            <div className="flex min-w-0 flex-col gap-2">
              {overview.flowProviders.length > 0 ? (
                overview.flowProviders.map((prov) => (
                  <div key={prov.key} className="flex min-w-0 items-center gap-2">
                    <ProviderVendorIcon
                      presetId={prov.presetId}
                      name={prov.name}
                      defaultModel={prov.defaultModel}
                      size="xs"
                    />
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate text-caption leading-4 font-medium text-ink">
                        {prov.name}
                      </span>
                      {prov.count > 0 ? (
                        <span className="font-mono text-micro leading-3.5 text-brand tabular-nums">
                          {prov.count.toLocaleString()}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ))
              ) : (
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0 rounded-full bg-line-strong/75"
                  />
                  <span className="truncate text-caption text-ink-3">
                    {t('settings.privacy.flowProvidersEmpty')}
                  </span>
                </div>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* Card 2: 按敏感类别分级命中动作（脱敏替换 / 仅提醒 / 阻断 503 / 关闭） */}
      <Card
        data-testid="privacy-masking-categories"
        className="gap-0 overflow-hidden rounded-2xl border-0 bg-field/55 py-0 shadow-none dark:bg-surface/65"
      >
        <div className="flex flex-col divide-y divide-line/55 px-4">
          {categoryRows.map((row) => {
            const currentAction = actions[row.key];
            return (
              <div
                key={row.key}
                data-testid={`privacy-category-row-${row.key}`}
                className="flex flex-wrap items-center justify-between gap-4 py-3.5 sm:flex-nowrap sm:gap-6"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-body leading-5 text-ink">{row.title}</span>
                  <span className="truncate text-caption leading-4 text-ink-3" title={row.hint}>
                    {row.hint}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-2.5">
                  <Select
                    value={currentAction}
                    onValueChange={(value) =>
                      setCategoryAction(row.key, value as PrivacyMaskAction)
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      data-testid={`privacy-masking-action-${row.key}`}
                      aria-label={row.title}
                      className={cn('w-32 font-medium', actionTriggerTone(currentAction))}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent align="end">
                      {actionOptions.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          <span className="inline-flex items-center gap-2">
                            <span
                              aria-hidden="true"
                              className={cn('size-2 shrink-0 rounded-full', actionDotClass(opt.value))}
                            />
                            <span>{opt.label}</span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>

                  <Switch
                    data-testid={row.switchTestId}
                    aria-label={row.title}
                    checked={currentAction !== 'off'}
                    onCheckedChange={(checked) => toggleCategorySwitch(row.key, checked)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      {/* Card 3: 自定义敏感词与永不脱敏白名单 */}
      <Card className="gap-0 overflow-hidden rounded-2xl border-0 bg-field/55 p-4 shadow-none dark:bg-surface/65">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">
              {t('settings.privacy.customTerms')}
            </span>
            <Textarea
              data-testid="privacy-masking-custom"
              rows={4}
              className="min-h-24 bg-canvas/70 font-mono text-body-sm dark:bg-page/50"
              placeholder={t('settings.privacy.customTermsPlaceholder')}
              value={customTermsText}
              onChange={(e) => {
                dirtyRef.current = true;
                setCustomTermsText(e.target.value);
                setSaved(false);
              }}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">
              {t('settings.privacy.neverMask')}
            </span>
            <Textarea
              data-testid="privacy-masking-never"
              rows={4}
              className="min-h-24 bg-canvas/70 font-mono text-body-sm dark:bg-page/50"
              placeholder={t('settings.privacy.neverMaskPlaceholder')}
              value={neverMaskText}
              onChange={(e) => {
                dirtyRef.current = true;
                setNeverMaskText(e.target.value);
                setSaved(false);
              }}
            />
          </label>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-line/55 pt-3.5">
          <span className="text-caption text-ink-3">{t('settings.privacy.localFootnote')}</span>
          <div className="flex items-center gap-3">
            {saved ? (
              <span
                data-testid="privacy-masking-saved"
                className="inline-flex items-center gap-1 text-caption leading-none font-medium text-green"
              >
                <CheckIcon className="size-3.5" />
                <span>{t('settings.privacy.saved')}</span>
              </span>
            ) : null}
            <Button
              type="button"
              size="sm"
              data-testid="privacy-masking-save"
              onClick={handleSave}
            >
              {t('settings.privacy.save')}
            </Button>
          </div>
        </div>
      </Card>

      {/* Card 4: 试一试 · 实时脱敏沙盒 */}
      <section
        data-testid="privacy-masking-sandbox"
        className="flex flex-col gap-3 rounded-2xl bg-field/55 p-4 dark:bg-surface/65"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <BeakerIcon className="size-4 shrink-0 text-ink-2" />
              <h3 className="m-0 text-body-sm font-semibold tracking-tight text-ink">
                {t('settings.privacy.sandboxTitle')}
              </h3>
              {activePreview ? (
                activePreview.blocked ? (
                  <ValuePill tone="red" data-testid="privacy-sandbox-status">
                    {t('settings.privacy.sandboxStatusBlocked')}
                  </ValuePill>
                ) : activePreview.maskedCount > 0 || activePreview.warnedCount > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5" data-testid="privacy-sandbox-status">
                    {activePreview.maskedCount > 0 ? (
                      <ValuePill tone="green">
                        {t('settings.privacy.sandboxStatusMasked', activePreview.maskedCount)}
                      </ValuePill>
                    ) : null}
                    {activePreview.warnedCount > 0 ? (
                      <ValuePill tone="orange">
                        {t('settings.privacy.sandboxStatusWarned', activePreview.warnedCount)}
                      </ValuePill>
                    ) : null}
                  </div>
                ) : (
                  <ValuePill tone="neutral" data-testid="privacy-sandbox-status">
                    {t('settings.privacy.sandboxStatusClean')}
                  </ValuePill>
                )
              ) : null}
            </div>
            <p className="m-0 text-caption leading-4 text-ink-3">
              {t('settings.privacy.sandboxDesc')}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="privacy-sandbox-fill"
              onClick={handleFillSample}
            >
              {t('settings.privacy.sandboxFillSample')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="privacy-sandbox-clear"
              disabled={!sandboxText}
              onClick={() => setSandboxText('')}
            >
              {t('settings.privacy.sandboxClear')}
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {/* 左列：原始输入 */}
          <label className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">
              {t('settings.privacy.sandboxInputLabel')}
            </span>
            <Textarea
              data-testid="privacy-sandbox-input"
              rows={5}
              className="min-h-28 bg-surface font-mono text-caption leading-5 dark:bg-page/55"
              placeholder={t('settings.privacy.sandboxPlaceholder')}
              value={sandboxText}
              onChange={(e) => setSandboxText(e.target.value)}
            />
          </label>

          {/* 右列：上游实收预览 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">
              {t('settings.privacy.sandboxOutputLabel')}
            </span>
            <div
              data-testid="privacy-sandbox-output"
              className="flex min-h-28 flex-1 flex-col gap-2 rounded-xl border border-line/60 bg-canvas/70 p-3 font-mono text-xs leading-5 text-ink dark:bg-page/50"
            >
              {!sandboxText.trim() ? (
                <span className="font-sans text-caption text-ink-3">
                  {t('settings.privacy.sandboxEmptyOutput')}
                </span>
              ) : !activePreview ? (
                <span className="font-sans text-caption text-ink-3">…</span>
              ) : (
                <>
                  {activePreview.blocked ? (
                    <div
                      role="alert"
                      data-testid="privacy-sandbox-blocked-banner"
                      className="flex flex-wrap items-center gap-2 rounded-lg bg-red-tint px-2.5 py-2 font-sans text-caption font-medium text-red"
                    >
                      <ShieldAlertIcon className="size-4 shrink-0" />
                      <span>{t('settings.privacy.sandboxStatusBlocked')}</span>
                      {activePreview.blockedCategories.map((cat) => (
                        <span
                          key={cat}
                          className="rounded-full bg-surface/80 px-2 py-0.5 text-micro font-medium text-red dark:bg-page/60"
                        >
                          {t(`settings.privacy.category.${cat}` as MessageKey)}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  <pre className="m-0 break-words whitespace-pre-wrap font-mono text-xs leading-5 text-ink">
                    {renderHighlightedOutput(activePreview.outputText)}
                  </pre>

                  {activePreview.matches.some((m) => m.action === 'warn') ? (
                    <div className="mt-auto flex flex-wrap items-center gap-1.5 border-t border-line/50 pt-2 font-sans">
                      {activePreview.matches
                        .filter((m) => m.action === 'warn')
                        .slice(0, 6)
                        .map((m, idx) => (
                          <span
                            key={`${m.category}-${idx}`}
                            className="inline-flex items-center gap-1 rounded bg-orange-tint px-1.5 py-0.5 font-mono text-micro text-orange"
                          >
                            <span>{t(`settings.privacy.category.${m.category}` as MessageKey)}</span>
                            <span className="opacity-80">{m.hint}</span>
                          </span>
                        ))}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Card 5: 近期脱敏记录审计流 */}
      <section
        data-testid="privacy-masking-audit"
        className="flex flex-col overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line/55 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <HistoryIcon className="size-3.5 shrink-0 text-ink-2" />
            <h3 className="m-0 text-body-sm font-semibold tracking-tight text-ink">
              {t('settings.privacy.auditTitle')}
            </h3>
            {privacyAudit.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1" data-testid="privacy-audit-filters">
                {(
                  [
                    { key: 'all', label: t('settings.providers.filterAll'), count: auditCounts.all },
                    {
                      key: 'masked',
                      label: t('settings.privacy.auditAction.masked'),
                      count: auditCounts.masked,
                    },
                    {
                      key: 'warned',
                      label: t('settings.privacy.auditAction.warned'),
                      count: auditCounts.warned,
                    },
                    {
                      key: 'blocked',
                      label: t('settings.privacy.auditAction.blocked'),
                      count: auditCounts.blocked,
                    },
                  ] as const
                )
                  .filter((item) => item.key === 'all' || item.count > 0)
                  .map((item) => (
                    <Button
                      key={item.key}
                      type="button"
                      size="xs"
                      variant={effectiveAuditFilter === item.key ? 'secondary' : 'ghost'}
                      aria-pressed={effectiveAuditFilter === item.key}
                      data-testid={`privacy-audit-filter-${item.key}`}
                      className={cn(
                        'gap-1 rounded-full px-2 tabular-nums',
                        effectiveAuditFilter === item.key
                          ? 'bg-surface text-ink shadow-xs dark:bg-hover'
                          : 'text-ink-3 hover:text-ink',
                      )}
                      onClick={() => setAuditFilter(item.key)}
                    >
                      <span>{item.label}</span>
                      <span className="font-mono text-micro opacity-75">{item.count}</span>
                    </Button>
                  ))}
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="text-micro text-ink-3">{t('settings.privacy.auditMemoryOnly')}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="privacy-audit-clear"
              disabled={privacyAudit.length === 0}
              className="text-ink-2 hover:text-ink"
              onClick={() => postToHost({ type: 'clearPrivacyAudit', payload: {} })}
            >
              <TrashIcon className="size-3" />
              <span>{t('settings.privacy.auditClear')}</span>
            </Button>
          </div>
        </div>

        {filteredAudit.length === 0 ? (
          <div
            data-testid="privacy-audit-empty"
            className="px-4 py-8 text-center text-caption text-ink-3"
          >
            {t('settings.privacy.auditEmpty')}
          </div>
        ) : (
          <div
            data-testid="privacy-audit-list"
            className="flex flex-col divide-y divide-line/55 px-4"
          >
            {filteredAudit.map((entry) => {
              const matchedProvider = entry.providerId ? providerById.get(entry.providerId) : undefined;
              const matchedBackend = entry.backendId ? backendById.get(entry.backendId) : undefined;
              const providerLabel =
                entry.providerName ?? matchedProvider?.name ?? entry.providerId ?? '';
              return (
                <div
                  key={entry.id}
                  data-testid={`privacy-audit-row-${entry.id}`}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1.5">
                    <span className="shrink-0 font-mono text-caption text-ink-3 tabular-nums">
                      {formatAuditTime(entry.timestamp)}
                    </span>

                    <div className="flex min-w-0 items-center gap-1.5 text-caption text-ink">
                      {matchedBackend ? (
                        <>
                          <BackendLogo backend={matchedBackend} size="sm" />
                          <span className="truncate font-medium">{matchedBackend.name}</span>
                          {providerLabel ? (
                            <ArrowRightIcon className="size-3 shrink-0 text-ink-3" />
                          ) : null}
                        </>
                      ) : entry.backendId ? (
                        <>
                          <span className="truncate font-medium">{entry.backendId}</span>
                          {providerLabel ? (
                            <ArrowRightIcon className="size-3 shrink-0 text-ink-3" />
                          ) : null}
                        </>
                      ) : null}
                      {providerLabel ? (
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                          <ProviderVendorIcon
                            presetId={matchedProvider?.presetId}
                            name={providerLabel}
                            defaultModel={matchedProvider?.defaultModel}
                            size="xs"
                          />
                          <span className="truncate font-medium">{providerLabel}</span>
                        </span>
                      ) : null}
                      {entry.model ? (
                        <span className="truncate font-mono text-micro text-ink-3">
                          {entry.model}
                        </span>
                      ) : null}
                    </div>

                    {entry.categories.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {entry.categories.map((cat) => (
                          <span
                            key={cat}
                            className="inline-flex items-center rounded-md bg-canvas/80 px-1.5 py-0.5 text-micro leading-4 font-medium text-ink-2 ring-1 ring-inset ring-line/60 dark:bg-page/60"
                          >
                            {t(`settings.privacy.category.${cat}` as MessageKey)}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {entry.previewHints && entry.previewHints.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-1">
                        {entry.previewHints.slice(0, 4).map((hint, idx) => (
                          <span
                            key={`${entry.id}-hint-${idx}`}
                            title={hint}
                            className="max-w-44 truncate rounded bg-canvas/75 px-1.5 py-0.5 font-mono text-micro text-ink-3 dark:bg-page/55"
                          >
                            {hint}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-caption text-ink-2 tabular-nums">
                      {t('settings.privacy.auditHits', entry.matchCount)}
                    </span>
                    <ValuePill
                      tone={auditActionTone(entry.action)}
                      data-testid={`privacy-audit-action-${entry.id}`}
                    >
                      {t(`settings.privacy.auditAction.${entry.action}` as MessageKey)}
                    </ValuePill>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
