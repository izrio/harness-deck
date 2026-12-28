/**
 * 设置 -> 会话 -> 长期记忆（P1-5）：
 * 透明可编辑的跨底层本地长期记忆管理界面，遵循 macOS 设置风格。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MemoryConfigView,
  MemoryDurability,
  MemoryEntryView,
  MemoryScope,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../i18n.ts';
import { setMemoryLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { BrainIcon, DownloadIcon, PencilIcon, PlusIcon, SearchIcon, SparklesIcon, TrashIcon } from '../icons.tsx';
import { NumberStepper } from '../NumberStepper.tsx';
import { SettingsSection } from './SettingsSection.tsx';

type ScopeFilter = 'all' | MemoryScope;

interface MemoryFormState {
  readonly editingId?: string;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly durability: MemoryDurability;
  readonly importance: string;
  readonly tagsText: string;
}

const DEFAULT_CONFIG: MemoryConfigView = {
  enabled: true,
  autoRetrieve: true,
  maxRetrieved: 8,
  minScore: 0.25,
};

const EMPTY_MEMORY_ITEMS: readonly MemoryEntryView[] = [];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseTags(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，]/u)) {
    const clean = part.trim().slice(0, 64);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 12) break;
  }
  return out;
}

function emptyMemoryForm(defaultScope: MemoryScope = 'global'): MemoryFormState {
  return {
    content: '',
    scope: defaultScope,
    durability: 'permanent',
    importance: '0.7',
    tagsText: '',
  };
}

function formFromMemory(entry: MemoryEntryView): MemoryFormState {
  return {
    editingId: entry.id,
    content: entry.content,
    scope: entry.scope,
    durability: entry.durability,
    importance: String(Number(entry.importance.toFixed(2))),
    tagsText: entry.tags.join(', '),
  };
}

export function MemorySettings() {
  const t = useT();
  const memory = useView((s) => s.memory);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const readOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';

  const config = memory?.config ?? DEFAULT_CONFIG;
  const items = memory?.items ?? EMPTY_MEMORY_ITEMS;
  const stats = useMemo(() => {
    if (memory?.stats) return memory.stats;
    let globalCount = 0;
    let projectCount = 0;
    let permanentCount = 0;
    let temporaryCount = 0;
    for (const item of items) {
      if (item.scope === 'project') projectCount += 1;
      else globalCount += 1;
      if (item.durability === 'temporary') temporaryCount += 1;
      else permanentCount += 1;
    }
    return {
      total: items.length,
      globalCount,
      projectCount,
      permanentCount,
      temporaryCount,
    };
  }, [memory?.stats, items]);

  const [minScoreDraft, setMinScoreDraft] = useState(String(config.minScore));
  const [searchQuery, setSearchQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [form, setForm] = useState<MemoryFormState | undefined>();
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const refreshedRef = useRef(false);

  useEffect(() => {
    setMinScoreDraft(String(config.minScore));
  }, [config.minScore]);

  useEffect(() => {
    if (!refreshedRef.current) {
      refreshedRef.current = true;
      postToHost({ type: 'memoryRefresh', payload: {} });
    }
  }, []);

  const updateConfig = (patch: Partial<MemoryConfigView>) => {
    const nextConfig: MemoryConfigView = { ...config, ...patch };
    if (memory) {
      setMemoryLocal({
        ...memory,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        config: nextConfig,
      });
    }
    postToHost({ type: 'memoryUpdateConfig', payload: patch });
  };

  const commitMinScore = () => {
    const parsed = Number(minScoreDraft);
    if (!Number.isFinite(parsed)) {
      setMinScoreDraft(String(config.minScore));
      return;
    }
    const next = Number(clamp(parsed, 0, 1).toFixed(2));
    setMinScoreDraft(String(next));
    if (next !== config.minScore) {
      updateConfig({ minScore: next });
    }
  };

  const filteredItems = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (scopeFilter !== 'all' && item.scope !== scopeFilter) return false;
      if (!needle) return true;
      if (item.content.toLowerCase().includes(needle)) return true;
      return item.tags.some((tag) => tag.toLowerCase().includes(needle));
    });
  }, [items, scopeFilter, searchQuery]);

  const openAdd = () => {
    setForm(emptyMemoryForm(scopeFilter === 'project' ? 'project' : 'global'));
  };

  const openEdit = (entry: MemoryEntryView) => {
    setForm(formFromMemory(entry));
  };

  const submitForm = () => {
    if (!form) return;
    const content = form.content.trim();
    if (!content) return;
    const parsedImportance = Number(form.importance);
    const importance = Number.isFinite(parsedImportance) ? Number(clamp(parsedImportance, 0, 1).toFixed(2)) : 0.7;
    const tags = parseTags(form.tagsText);

    if (form.editingId) {
      postToHost({
        type: 'memoryUpdate',
        payload: {
          id: form.editingId,
          content,
          scope: form.scope,
          durability: form.durability,
          importance,
          tags,
        },
      });
    } else {
      postToHost({
        type: 'memoryAdd',
        payload: {
          content,
          scope: form.scope,
          durability: form.durability,
          importance,
          tags,
          source: 'manual',
        },
      });
    }
    setForm(undefined);
  };

  const confirmClear = () => {
    postToHost({
      type: 'memoryClear',
      payload: scopeFilter === 'all' ? {} : { scope: scopeFilter },
    });
    setClearConfirmOpen(false);
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-memory">
      {/* 1. 配置分区 */}
      <SettingsSection
        title={t('settings.memory.title')}
        testId="settings-memory-config"
        actions={
          memory?.incognito ? (
            <Badge variant="outline" data-testid="memory-incognito-badge">
              {t('settings.memory.incognito')}
            </Badge>
          ) : null
        }
      >
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <div className="flex items-center justify-between gap-6 py-3.5">
            <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('settings.memory.enabled')}</span>
            <Switch
              data-testid="memory-enabled-switch"
              aria-label={t('settings.memory.enabled')}
              disabled={readOnly}
              checked={config.enabled}
              onCheckedChange={(checked) => updateConfig({ enabled: checked })}
            />
          </div>

          <div className="flex items-center justify-between gap-6 py-3.5">
            <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('settings.memory.autoRetrieve')}</span>
            <Switch
              data-testid="memory-auto-retrieve-switch"
              aria-label={t('settings.memory.autoRetrieve')}
              disabled={readOnly || !config.enabled}
              checked={config.autoRetrieve}
              onCheckedChange={(checked) => updateConfig({ autoRetrieve: checked })}
            />
          </div>

          <div className="flex items-center justify-between gap-6 py-3.5">
            <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('settings.memory.maxRetrieved')}</span>
            <NumberStepper
              size="sm"
              decLabel={`${t('settings.memory.maxRetrieved')} -`}
              incLabel={`${t('settings.memory.maxRetrieved')} +`}
              decDisabled={readOnly || config.maxRetrieved <= 1}
              incDisabled={readOnly || config.maxRetrieved >= 20}
              onDec={() => updateConfig({ maxRetrieved: Math.max(1, config.maxRetrieved - 1) })}
              onInc={() => updateConfig({ maxRetrieved: Math.min(20, config.maxRetrieved + 1) })}
              valueTestId="memory-max-retrieved-value"
            >
              {config.maxRetrieved}
            </NumberStepper>
          </div>

          <div className="flex items-center justify-between gap-6 py-3.5">
            <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('settings.memory.minScore')}</span>
            <Input
              size="sm"
              type="number"
              min={0}
              max={1}
              step={0.05}
              disabled={readOnly}
              data-testid="memory-min-score-input"
              aria-label={t('settings.memory.minScore')}
              className="w-24 font-mono tabular-nums"
              value={minScoreDraft}
              onChange={(e) => setMinScoreDraft(e.target.value)}
              onBlur={commitMinScore}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitMinScore();
              }}
            />
          </div>
        </div>
      </SettingsSection>

      {/* 2. 记忆列表分区 */}
      <SettingsSection
        title={t('settings.memory.stats', stats.total, stats.globalCount, stats.projectCount)}
        testId="settings-memory-list"
        actions={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={items.length === 0}
              data-testid="memory-export-btn"
              onClick={() => postToHost({ type: 'memoryExport', payload: {} })}
            >
              <DownloadIcon className="size-3.5" />
              <span>{t('settings.memory.export')}</span>
            </Button>
            {!readOnly ? (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="memory-tidy-btn"
                  onClick={() => postToHost({ type: 'memoryTidy', payload: {} })}
                >
                  <SparklesIcon className="size-3.5" />
                  <span>{t('settings.memory.tidy')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={items.length === 0}
                  data-testid="memory-clear-btn"
                  className="text-ink-2 hover:text-err"
                  onClick={() => setClearConfirmOpen(true)}
                >
                  <TrashIcon className="size-3.5" />
                  <span>{t('diff.modal.reviewDockClear')}</span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  data-testid="memory-add-btn"
                  onClick={openAdd}
                >
                  <PlusIcon className="size-3.5" />
                  <span>{t('settings.memory.add')}</span>
                </Button>
              </>
            ) : null}
          </div>
        }
      >
        <div className="flex items-center gap-2 border-b border-line/55 px-4 py-3">
          <div className="relative min-w-0 flex-1">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
            <Input
              size="sm"
              data-testid="memory-search-input"
              className="pl-8"
              value={searchQuery}
              placeholder={t('settings.memory.searchPlaceholder')}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
          <Select
            value={scopeFilter}
            onValueChange={(next) => setScopeFilter(next as ScopeFilter)}
          >
            <SelectTrigger
              size="sm"
              data-testid="memory-scope-filter"
              aria-label={t('settings.memory.scope')}
              className="w-28 shrink-0"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t('settings.memory.scope.all')}</SelectItem>
              <SelectItem value="global">{t('settings.memory.scope.global')}</SelectItem>
              <SelectItem value="project">{t('settings.memory.scope.project')}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {memory?.error ? (
          <div
            role="alert"
            data-testid="memory-error"
            className="border-b border-line/55 bg-err/10 px-4 py-2.5 text-body-sm text-err"
          >
            {memory.error}
          </div>
        ) : null}

        {filteredItems.length === 0 ? (
          <div className="px-4 py-10 text-center text-body-sm text-ink-3" data-testid="memory-empty">
            {t('settings.memory.empty')}
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-line/55 px-4">
            {filteredItems.map((entry) => (
              <div
                key={entry.id}
                className="flex items-start justify-between gap-4 py-3.5"
                data-testid={`memory-item-${entry.id}`}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <p className="m-0 text-[13px] leading-5 whitespace-pre-wrap break-words text-ink">
                    {entry.content}
                  </p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="secondary">
                      {entry.scope === 'project'
                        ? t('settings.memory.scope.project')
                        : t('settings.memory.scope.global')}
                    </Badge>
                    <Badge variant={entry.durability === 'permanent' ? 'outline' : 'secondary'}>
                      {entry.durability === 'temporary'
                        ? t('settings.memory.durability.temporary')
                        : t('settings.memory.durability.permanent')}
                    </Badge>
                    <Badge variant="outline" className="font-mono tabular-nums">
                      {entry.importance.toFixed(2)}
                    </Badge>
                    {entry.tags.map((tag) => (
                      <Badge key={tag} variant="ghost" className="bg-canvas/70 text-ink-2 dark:bg-page/50">
                        {tag}
                      </Badge>
                    ))}
                    {entry.accessCount > 0 ? (
                      <span className="text-micro text-ink-3 tabular-nums">
                        {t('settings.memory.accessCount', entry.accessCount)}
                      </span>
                    ) : null}
                  </div>
                </div>

                {!readOnly ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid={`memory-edit-${entry.id}`}
                      aria-label={t('common.edit')}
                      title={t('common.edit')}
                      className="text-ink-2 hover:text-ink"
                      onClick={() => openEdit(entry)}
                    >
                      <PencilIcon className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid={`memory-delete-${entry.id}`}
                      aria-label={t('settings.memory.delete')}
                      title={t('settings.memory.delete')}
                      className="text-ink-3 hover:text-err"
                      onClick={() => postToHost({ type: 'memoryDelete', payload: { id: entry.id } })}
                    >
                      <TrashIcon className="size-3.5" />
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      {/* 新增 / 编辑记忆弹窗 */}
      <Dialog open={Boolean(form)} onOpenChange={(open) => !open && setForm(undefined)}>
        {form ? (
          <DialogContent data-testid="memory-form-dialog" className="sm:max-w-[520px]">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-heading-sm">
                <BrainIcon className="size-4 text-accent-ink" />
                <span>{form.editingId ? t('common.edit') : t('settings.memory.add')}</span>
              </DialogTitle>
              <DialogDescription className="sr-only">{t('settings.memory.title')}</DialogDescription>
            </DialogHeader>

            <div className="flex flex-col gap-3">
              <Textarea
                rows={4}
                data-testid="memory-form-content"
                className="text-body-sm leading-relaxed"
                value={form.content}
                placeholder={t('settings.memory.contentPlaceholder')}
                onChange={(e) => setForm({ ...form, content: e.target.value })}
              />

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.memory.scope')}</span>
                  <Select
                    value={form.scope}
                    onValueChange={(next) => setForm({ ...form, scope: next as MemoryScope })}
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full"
                      data-testid="memory-form-scope"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="global">{t('settings.memory.scope.global')}</SelectItem>
                      <SelectItem value="project">{t('settings.memory.scope.project')}</SelectItem>
                    </SelectContent>
                  </Select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.memory.durability')}</span>
                  <Select
                    value={form.durability}
                    onValueChange={(next) =>
                      setForm({ ...form, durability: next as MemoryDurability })
                    }
                  >
                    <SelectTrigger
                      size="sm"
                      className="w-full"
                      data-testid="memory-form-durability"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="permanent">
                        {t('settings.memory.durability.permanent')}
                      </SelectItem>
                      <SelectItem value="temporary">
                        {t('settings.memory.durability.temporary')}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.memory.importance')}</span>
                  <Input
                    size="sm"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    data-testid="memory-form-importance"
                    className="font-mono tabular-nums"
                    value={form.importance}
                    onChange={(e) => setForm({ ...form, importance: e.target.value })}
                  />
                </label>
              </div>

              <Input
                size="sm"
                data-testid="memory-form-tags"
                value={form.tagsText}
                placeholder={t('settings.memory.tagsPlaceholder')}
                onChange={(e) => setForm({ ...form, tagsText: e.target.value })}
              />
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setForm(undefined)}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!form.content.trim()}
                data-testid="memory-form-save"
                onClick={submitForm}
              >
                {t('settings.memory.save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>

      {/* 清空二次确认弹窗 */}
      <Dialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <DialogContent data-testid="memory-clear-dialog" className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-heading-sm">
              <span>{t('diff.modal.reviewDockClear')}</span>
              <Badge variant="secondary">
                {scopeFilter === 'global'
                  ? t('settings.memory.scope.global')
                  : scopeFilter === 'project'
                    ? t('settings.memory.scope.project')
                    : t('settings.memory.scope.all')}
              </Badge>
            </DialogTitle>
            <DialogDescription className="sr-only">{t('settings.memory.title')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setClearConfirmOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="memory-clear-confirm-btn"
              onClick={confirmClear}
            >
              {t('diff.modal.reviewDockClear')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
