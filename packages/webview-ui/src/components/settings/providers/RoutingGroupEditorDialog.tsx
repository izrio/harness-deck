/**
 * 设置 -> Agent -> 服务商 -> 路由组：新建 / 编辑命名路由组弹窗（虚拟模型 group/<id>）。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ProviderView, RoutingGroupView, RoutingStrategy } from '@harness-deck/shared';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { ArrowDownIcon, ArrowUpIcon, ErrorIcon, PlusIcon, TrashIcon } from '../../icons.tsx';
import { ProviderVendorIcon } from './ProviderVendorIcon.tsx';

interface EditableRoutingMemberRow {
  readonly rowKey: number;
  readonly id?: string;
  readonly providerId: string;
  readonly model: string;
  readonly weight: string;
  readonly disabled: boolean;
}

const STRATEGIES: readonly RoutingStrategy[] = ['smart', 'order', 'rotate', 'usage', 'pace'];

let memberRowSeq = 1;

function nextMemberRowKey(): number {
  return memberRowSeq++;
}

function slugifyGroupName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
}

function normalizeSlugInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^group\//u, '')
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 64);
}

function parseWeight(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 1;
  const n = Math.round(Number(trimmed));
  if (!Number.isFinite(n)) return 1;
  return Math.min(100, Math.max(1, n));
}

function makeDefaultMemberRow(providers: readonly ProviderView[]): EditableRoutingMemberRow {
  const first = providers[0];
  return {
    rowKey: nextMemberRowKey(),
    providerId: first?.id ?? '',
    model: first?.defaultModel ?? first?.models[0]?.id ?? '',
    weight: '1',
    disabled: false,
  };
}

export interface RoutingGroupEditorDialogProps {
  readonly open: boolean;
  readonly group?: RoutingGroupView;
  readonly providers: readonly ProviderView[];
  readonly existingIds?: readonly string[];
  readonly onOpenChange: (open: boolean) => void;
}

export function RoutingGroupEditorDialog({
  open,
  group,
  providers,
  existingIds = [],
  onOpenChange,
}: RoutingGroupEditorDialogProps) {
  const t = useT();
  const baseId = useId();
  const isEditing = Boolean(group);

  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [strategy, setStrategy] = useState<RoutingStrategy>('smart');
  const [cacheSticky, setCacheSticky] = useState(true);
  const [description, setDescription] = useState('');
  const [members, setMembers] = useState<readonly EditableRoutingMemberRow[]>([]);
  const [formError, setFormError] = useState<string | undefined>();
  const initializedForOpenRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open) {
      initializedForOpenRef.current = undefined;
      return;
    }
    const initKey = group ? `edit:${group.id}` : 'create';
    if (initializedForOpenRef.current === initKey) return;
    initializedForOpenRef.current = initKey;
    setFormError(undefined);
    if (group) {
      setName(group.name);
      setSlug(group.id);
      setSlugTouched(true);
      setStrategy(group.strategy);
      setCacheSticky(group.cacheSticky !== false);
      setDescription(group.description ?? '');
      setMembers(
        group.members.length > 0
          ? group.members.map((m) => ({
              rowKey: nextMemberRowKey(),
              id: m.id,
              providerId: m.providerId,
              model: m.model,
              weight: String(m.weight ?? 1),
              disabled: m.disabled === true,
            }))
          : [makeDefaultMemberRow(providers)],
      );
    } else {
      setName('');
      setSlug('');
      setSlugTouched(false);
      setStrategy('smart');
      setCacheSticky(true);
      setDescription('');
      setMembers([makeDefaultMemberRow(providers)]);
    }
  }, [open, group, providers]);

  const providersById = useMemo(() => {
    const map = new Map<string, ProviderView>();
    for (const p of providers) map.set(p.id, p);
    return map;
  }, [providers]);

  const handleNameChange = (value: string) => {
    setName(value);
    setFormError(undefined);
    if (!isEditing && !slugTouched) {
      setSlug(slugifyGroupName(value));
    }
  };

  const handleSlugChange = (value: string) => {
    setSlug(value);
    setSlugTouched(true);
    setFormError(undefined);
  };

  const updateMember = (rowKey: number, patch: Partial<EditableRoutingMemberRow>) => {
    setFormError(undefined);
    setMembers((curr) =>
      curr.map((row) => {
        if (row.rowKey !== rowKey) return row;
        return { ...row, ...patch };
      }),
    );
  };

  const handleMemberProviderChange = (rowKey: number, nextProviderId: string) => {
    const nextProvider = providersById.get(nextProviderId);
    setFormError(undefined);
    setMembers((curr) =>
      curr.map((row) => {
        if (row.rowKey !== rowKey) return row;
        const prevProvider = providersById.get(row.providerId);
        const shouldAutoFillModel =
          !row.model.trim() ||
          (prevProvider &&
            (row.model === prevProvider.defaultModel ||
              prevProvider.models.some((m) => m.id === row.model)));
        const suggestedModel = nextProvider?.defaultModel ?? nextProvider?.models[0]?.id ?? '';
        return {
          ...row,
          providerId: nextProviderId,
          ...(shouldAutoFillModel && suggestedModel ? { model: suggestedModel } : {}),
        };
      }),
    );
  };

  const addMember = () => {
    setMembers((curr) => {
      const usedProviders = new Set(curr.map((m) => m.providerId));
      const unusedProvider = providers.find((p) => !usedProviders.has(p.id)) ?? providers[0];
      return [
        ...curr,
        {
          rowKey: nextMemberRowKey(),
          providerId: unusedProvider?.id ?? '',
          model: unusedProvider?.defaultModel ?? unusedProvider?.models[0]?.id ?? '',
          weight: '1',
          disabled: false,
        },
      ];
    });
  };

  const moveMember = (index: number, delta: -1 | 1) => {
    setMembers((curr) => {
      const target = index + delta;
      if (target < 0 || target >= curr.length) return curr;
      const next = [...curr];
      const [item] = next.splice(index, 1);
      if (!item) return curr;
      next.splice(target, 0, item);
      return next;
    });
  };

  const removeMember = (rowKey: number) => {
    setMembers((curr) => {
      const filtered = curr.filter((row) => row.rowKey !== rowKey);
      return filtered.length > 0 ? filtered : [makeDefaultMemberRow(providers)];
    });
  };

  const handleSubmit = () => {
    const cleanName = name.trim();
    if (!cleanName) {
      setFormError(t('settings.routing.validationName'));
      return;
    }

    const rawSlugTrimmed = slug.trim();
    const normalizedSlug = normalizeSlugInput(rawSlugTrimmed);
    if (!isEditing) {
      if (slugTouched && rawSlugTrimmed.length > 0 && !normalizedSlug) {
        setFormError(t('settings.routing.validationSlug'));
        return;
      }
      if (normalizedSlug && existingIds.includes(normalizedSlug)) {
        setFormError(t('settings.routing.validationSlugDuplicate', normalizedSlug));
        return;
      }
    }

    const validMembers = members
      .map((row) => ({
        ...(row.id ? { id: row.id } : {}),
        providerId: row.providerId.trim(),
        model: row.model.trim(),
        weight: parseWeight(row.weight),
        ...(row.disabled ? { disabled: true } : {}),
      }))
      .filter((row) => row.providerId.length > 0 && row.model.length > 0);

    const hasIncompleteRow = members.some((row) => {
      const hasP = row.providerId.trim().length > 0;
      const hasM = row.model.trim().length > 0;
      return (hasP && !hasM) || (!hasP && hasM);
    });
    const hasEnabledMember = validMembers.some((row) => !row.disabled);

    if (validMembers.length === 0 || hasIncompleteRow || !hasEnabledMember) {
      setFormError(t('settings.routing.validationMembers'));
      return;
    }

    const cleanId = isEditing ? group?.id : normalizedSlug;
    const cleanDesc = description.trim();

    postToHost({
      type: 'upsertRoutingGroup',
      payload: {
        ...(cleanId ? { id: cleanId } : {}),
        name: cleanName,
        strategy,
        cacheSticky,
        ...(cleanDesc ? { description: cleanDesc } : {}),
        members: validMembers,
      },
    });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="routing-group-editor-dialog">
        <DialogHeader>
          <DialogTitle>
            {group ? t('settings.routing.editTitle', group.name) : t('settings.routing.createTitle')}
          </DialogTitle>
          <DialogDescription>{t('settings.routing.dialogDesc')}</DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-4">
          {formError ? (
            <div
              role="alert"
              data-testid="routing-group-form-error"
              className="flex items-center gap-2 rounded-xl border border-red/30 bg-red-tint/70 px-3 py-2 text-caption text-red"
            >
              <ErrorIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{formError}</span>
            </div>
          ) : null}

          {/* 名称 + 虚拟模型 ID */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="flex min-w-0 flex-col gap-1.5">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.routing.nameLabel')}
              </span>
              <Input
                size="sm"
                data-testid="routing-group-name-input"
                value={name}
                placeholder={t('settings.routing.namePlaceholder')}
                onChange={(e) => handleNameChange(e.target.value)}
              />
            </label>

            <label className="flex min-w-0 flex-col gap-1.5">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.routing.slugLabel')}
              </span>
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="shrink-0 rounded-md bg-field px-2 py-1 font-mono text-caption text-ink-3 dark:bg-page/60">
                  group/
                </span>
                <Input
                  size="sm"
                  data-testid="routing-group-slug-input"
                  className="min-w-0 flex-1 font-mono"
                  value={slug}
                  disabled={isEditing}
                  placeholder="daily-coding"
                  onChange={(e) => handleSlugChange(e.target.value)}
                />
              </div>
              <span className="text-micro text-ink-3">{t('settings.routing.slugHint')}</span>
            </label>
          </div>

          {/* 路由策略 + 说明 */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.routing.strategyLabel')}
              </span>
              <Select value={strategy} onValueChange={(v) => setStrategy(v as RoutingStrategy)}>
                <SelectTrigger
                  size="sm"
                  className="w-full"
                  data-testid="routing-group-strategy-select"
                  aria-label={t('settings.routing.strategyLabel')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {STRATEGIES.map((s) => (
                    <SelectItem key={s} value={s} data-testid={`routing-strategy-option-${s}`}>
                      {t(`settings.routing.strategy.${s}` as MessageKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-micro leading-4 text-ink-3">
                {t(`settings.routing.strategyDesc.${strategy}` as MessageKey)}
              </span>
            </div>

            <label className="flex min-w-0 flex-col gap-1.5">
              <span className="text-caption font-medium text-ink-2">
                {t('settings.routing.descLabel')}
              </span>
              <Input
                size="sm"
                data-testid="routing-group-desc-input"
                value={description}
                placeholder={t('settings.routing.descPlaceholder')}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>
          </div>

          {/* Prompt Cache 粘性保护（macOS 极细横线开关行） */}
          <div className="overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            <div className="flex items-center justify-between gap-6 py-3.5">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-body-sm leading-5 font-medium text-ink">
                  {t('settings.routing.cacheSticky')}
                </span>
                <span className="text-caption leading-4 text-ink-3">
                  {t('settings.routing.cacheStickyHint')}
                </span>
              </div>
              <Switch
                data-testid="routing-group-cache-sticky-switch"
                aria-label={t('settings.routing.cacheSticky')}
                checked={cacheSticky}
                onCheckedChange={setCacheSticky}
              />
            </div>
          </div>

          {/* 成员池编辑器 */}
          <div className="flex min-w-0 flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-caption font-semibold text-ink">
                {t('settings.routing.membersTitle')}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="routing-group-add-member-btn"
                onClick={addMember}
              >
                <PlusIcon className="size-3" />
                <span>{t('settings.routing.addMember')}</span>
              </Button>
            </div>

            <div
              className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65"
              data-testid="routing-group-members-editor"
            >
              {members.map((row, idx) => {
                const chosenProvider = providersById.get(row.providerId);
                const modelListId = `${baseId}-models-${row.rowKey}`;
                return (
                  <div
                    key={row.rowKey}
                    data-testid={`routing-member-row-${idx}`}
                    className={cn(
                      'flex flex-col gap-2 px-3 py-2.5 transition-opacity',
                      row.disabled && 'opacity-60',
                    )}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="w-5 shrink-0 text-center font-mono text-micro text-ink-3 tabular-nums">
                        #{idx + 1}
                      </span>

                      <div className="min-w-36 flex-1">
                        <Select
                          value={row.providerId || undefined}
                          onValueChange={(val) => handleMemberProviderChange(row.rowKey, val)}
                        >
                          <SelectTrigger
                            size="sm"
                            className="w-full"
                            data-testid={`routing-member-provider-${idx}`}
                            aria-label={t('settings.routing.providerPlaceholder')}
                          >
                            <SelectValue placeholder={t('settings.routing.providerPlaceholder')} />
                          </SelectTrigger>
                          <SelectContent>
                            {row.providerId && !providersById.has(row.providerId) ? (
                              <SelectItem value={row.providerId}>{row.providerId}</SelectItem>
                            ) : null}
                            {providers.map((p) => (
                              <SelectItem key={p.id} value={p.id}>
                                <span className="inline-flex min-w-0 items-center gap-1.5">
                                  <ProviderVendorIcon
                                    presetId={p.presetId}
                                    name={p.name}
                                    defaultModel={p.defaultModel}
                                    size="xs"
                                  />
                                  <span className="truncate">{p.name}</span>
                                </span>
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="min-w-36 flex-[1.2]">
                        <Input
                          size="sm"
                          list={modelListId}
                          data-testid={`routing-member-model-${idx}`}
                          className="font-mono"
                          value={row.model}
                          placeholder={t('settings.routing.modelPlaceholder')}
                          onChange={(e) => updateMember(row.rowKey, { model: e.target.value })}
                        />
                        {chosenProvider && chosenProvider.models.length > 0 ? (
                          <datalist id={modelListId}>
                            {chosenProvider.models.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id}
                              </option>
                            ))}
                          </datalist>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <Input
                          size="sm"
                          type="number"
                          min={1}
                          max={100}
                          aria-label={t('settings.routing.weightLabel')}
                          title={t('settings.routing.weightLabel')}
                          data-testid={`routing-member-weight-${idx}`}
                          className="w-16 text-center font-mono tabular-nums"
                          value={row.weight}
                          onChange={(e) => updateMember(row.rowKey, { weight: e.target.value })}
                        />

                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === 0}
                          aria-label={t('settings.routing.moveUp')}
                          data-testid={`routing-member-up-${idx}`}
                          onClick={() => moveMember(idx, -1)}
                        >
                          <ArrowUpIcon className="size-3.5" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === members.length - 1}
                          aria-label={t('settings.routing.moveDown')}
                          data-testid={`routing-member-down-${idx}`}
                          onClick={() => moveMember(idx, 1)}
                        >
                          <ArrowDownIcon className="size-3.5" />
                        </Button>

                        <Switch
                          data-testid={`routing-member-enabled-${idx}`}
                          aria-label={t('settings.routing.toggleMember')}
                          checked={!row.disabled}
                          onCheckedChange={(checked) => updateMember(row.rowKey, { disabled: !checked })}
                        />

                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="text-ink-3 hover:text-destructive"
                          aria-label={t('common.delete')}
                          data-testid={`routing-member-remove-${idx}`}
                          onClick={() => removeMember(row.rowKey)}
                        >
                          <TrashIcon className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="routing-group-cancel-btn"
            onClick={() => onOpenChange(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="routing-group-save-btn"
            onClick={handleSubmit}
          >
            {t('common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
