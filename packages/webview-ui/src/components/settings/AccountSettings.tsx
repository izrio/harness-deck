/**
 * 设置 -> Agent -> 账号（参考 cockpit-tools 升级版）：
 * - 保留 Halo 去线留白视觉与各智能体官方/服务商渠道路由
 * - 增强可视化配额进度条、重置倒计时、单账号一键切号与单号刷新
 * - 新增标签/备注/启用禁用管理、搜索与按配额排序、低配额自动切号、以及兼容 cockpit-tools 的导入/导出备份
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { backendCapabilities, type AccountView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '../../lib/utils.ts';
import { useT } from '../../i18n.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { CodeIcon, PlusIcon, RefreshIcon, SearchIcon, SpinnerIcon, ZapIcon } from '../icons.tsx';
import { AccountAutomationDialog, AccountPortabilityDialog } from './AccountDialogs.tsx';
import { AccountEditorDialog } from './accounts/AccountEditorDialog.tsx';
import { AccountLoginDialog } from './accounts/AccountLoginDialog.tsx';
import { AccountQuotaCard } from './accounts/AccountQuotaCard.tsx';
import { BackendRoutingCell } from './accounts/BackendRoutingCell.tsx';
import {
  editorFromAccount,
  emptyEditor,
  minVisibleQuotaPercent,
  parseTagsInput,
  statusSortRank,
  type AccountEditorState,
  type AccountSortMode,
} from './accounts/accountUtils.ts';

export function AccountSettings() {
  const t = useT();
  const backends = useView((s) => s.backends.items);
  const providers = useView((s) => s.providers.items);
  const protocolGatewayEnabled = useView((s) => s.providers.protocolGatewayEnabled === true);
  const fetchQuotaEnabled = useView((s) => s.preferences.fetchQuota !== false);
  const accountsState = useView((s) => s.accounts);

  const [editor, setEditor] = useState<AccountEditorState | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [pendingDelete, setPendingDelete] = useState<AccountView | undefined>();
  const [pendingLoginAfterCreate, setPendingLoginAfterCreate] = useState<
    { readonly backendId: string; readonly existingIds: ReadonlySet<string> } | undefined
  >();
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<AccountSortMode>('default');
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [selectedBackendFilter, setSelectedBackendFilter] = useState<string>('all');
  const [automationOpen, setAutomationOpen] = useState(false);
  const [portabilityOpen, setPortabilityOpen] = useState(false);
  const initialRefreshedRef = useRef(false);

  useEffect(() => {
    if (initialRefreshedRef.current) return;
    initialRefreshedRef.current = true;
    postToHost({ type: 'refreshAccounts', payload: { includeQuota: fetchQuotaEnabled } });
  }, [fetchQuotaEnabled]);

  useEffect(() => {
    if (!pendingLoginAfterCreate) return;
    const match = [...accountsState.items]
      .reverse()
      .find(
        (item) =>
          !item.isSystemDefault &&
          item.backendId === pendingLoginAfterCreate.backendId &&
          !pendingLoginAfterCreate.existingIds.has(item.id),
      );
    if (!match) return;
    setPendingLoginAfterCreate(undefined);
    postToHost({ type: 'loginAccount', payload: { id: match.id, backendId: match.backendId } });
  }, [accountsState.items, pendingLoginAfterCreate]);

  const multiAccountBackends = useMemo(
    () =>
      backends.filter((b) => {
        const cap = (b.capabilities ?? backendCapabilities(b)).account;
        return cap?.supported !== false && cap?.multiAccount === true;
      }),
    [backends],
  );

  const allTags = useMemo(() => {
    const set = new Set<string>();
    for (const acc of accountsState.items) {
      for (const tag of acc.tags ?? []) set.add(tag);
    }
    return [...set];
  }, [accountsState.items]);

  useEffect(() => {
    if (selectedTag && !allTags.includes(selectedTag)) {
      setSelectedTag('');
    }
  }, [allTags, selectedTag]);

  const accountsByBackend = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const map = new Map<string, AccountView[]>();
    for (const acc of accountsState.items) {
      if (selectedTag && !(acc.tags ?? []).includes(selectedTag)) continue;
      if (q) {
        const hay = [acc.label, acc.identity, acc.notes, acc.plan, ...(acc.tags ?? [])]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const list = map.get(acc.backendId);
      if (list) list.push(acc);
      else map.set(acc.backendId, [acc]);
    }
    if (sortMode !== 'default') {
      for (const list of map.values()) {
        list.sort((a, b) => {
          if (sortMode === 'quota') {
            return minVisibleQuotaPercent(b) - minVisibleQuotaPercent(a);
          }
          return statusSortRank(a) - statusSortRank(b);
        });
      }
    }
    return map;
  }, [accountsState.items, searchQuery, selectedTag, sortMode]);

  const refreshingSet = useMemo(() => new Set(accountsState.refreshingIds ?? []), [accountsState.refreshingIds]);

  const openAdd = (backendId?: string) => {
    const fallback = backendId ?? multiAccountBackends[0]?.id ?? backends[0]?.id ?? 'claude';
    setFormError(undefined);
    setEditor(emptyEditor(fallback));
  };

  const openEdit = (account: AccountView) => {
    setFormError(undefined);
    setEditor(editorFromAccount(account));
  };

  const closeEditor = () => {
    setEditor(undefined);
    setFormError(undefined);
  };

  const editorBackend = editor ? backends.find((b) => b.id === editor.backendId) : undefined;
  const editorAccountCap = editorBackend
    ? (editorBackend.capabilities ?? backendCapabilities(editorBackend)).account
    : undefined;

  const submitEditor = (andLogin: boolean) => {
    if (!editor) return;
    const label = editor.label.trim();
    const existingIds = new Set(
      accountsState.items
        .filter((item) => !item.isSystemDefault && item.backendId === editor.backendId)
        .map((item) => item.id),
    );
    const parsedTags = parseTagsInput(editor.tagsText);
    const trimmedNotes = editor.notes.trim();
    const editingExisting = !editor.isNew && !editor.isSystemDefault;

    postToHost({
      type: 'upsertAccount',
      payload: {
        ...(editor.id ? { id: editor.id } : {}),
        backendId: editor.backendId,
        label,
        ...(editorAccountCap?.supportsSessionIsolation ? { isolateSessions: editor.isolateSessions } : {}),
        ...(editorAccountCap?.supportsRegion && editor.region ? { region: editor.region } : {}),
        ...(parsedTags.length > 0 || editingExisting ? { tags: parsedTags } : {}),
        ...(trimmedNotes || editingExisting ? { notes: trimmedNotes } : {}),
        ...((editorAccountCap?.loginKind === 'api-key' || editorAccountCap?.supportsRegion) && editor.apiKey.trim()
          ? { apiKey: editor.apiKey.trim() }
          : {}),
        ...(editorAccountCap?.supportsRegion && editor.usageCookie.trim()
          ? { usageCookie: editor.usageCookie.trim() }
          : {}),
        ...(editor.setActive ? { setActive: true } : {}),
      },
    });
    const hasInlineApiKey = Boolean(editor.apiKey.trim());
    if (andLogin && editorAccountCap?.loginKind !== 'api-key' && !hasInlineApiKey) {
      if (editor.id) {
        postToHost({ type: 'loginAccount', payload: { id: editor.id, backendId: editor.backendId } });
      } else {
        setPendingLoginAfterCreate({ backendId: editor.backendId, existingIds });
      }
    }
    closeEditor();
  };

  const autoSwitchOn = accountsState.automation?.autoSwitchEnabled === true;

  const backendById = useMemo(() => new Map(backends.map((b) => [b.id, b])), [backends]);

  const backendsWithAccounts = useMemo(() => {
    const ids = new Set(accountsState.items.map((a) => a.backendId));
    return backends.filter((b) => ids.has(b.id));
  }, [accountsState.items, backends]);

  useEffect(() => {
    if (selectedBackendFilter !== 'all' && !backendsWithAccounts.some((b) => b.id === selectedBackendFilter)) {
      setSelectedBackendFilter('all');
    }
  }, [backendsWithAccounts, selectedBackendFilter]);

  const totalAccountsByBackend = useMemo(() => {
    const map = new Map<string, number>();
    for (const acc of accountsState.items) {
      map.set(acc.backendId, (map.get(acc.backendId) ?? 0) + 1);
    }
    return map;
  }, [accountsState.items]);

  const visibleAccounts = useMemo(() => {
    const list: AccountView[] = [];
    for (const backend of backends) {
      if (selectedBackendFilter !== 'all' && backend.id !== selectedBackendFilter) continue;
      const group = accountsByBackend.get(backend.id);
      if (group) list.push(...group);
    }
    if (sortMode !== 'default') {
      list.sort((a, b) => {
        if (sortMode === 'quota') return minVisibleQuotaPercent(b) - minVisibleQuotaPercent(a);
        return statusSortRank(a) - statusSortRank(b);
      });
    }
    return list;
  }, [backends, accountsByBackend, selectedBackendFilter, sortMode]);

  return (
    <>
      <div className="flex flex-col gap-6" data-testid="settings-accounts">
        {/* 顶部统一页头：标题 + 工具胶囊 + 唯一主操作按钮 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4">
          <h2 className="m-0 text-heading font-semibold tracking-tight text-ink">
            {t('settings.accounts.title')}
          </h2>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="inline-flex h-8 items-center gap-0.5 rounded-lg border border-line/65 bg-field/55 px-1 dark:bg-surface/65 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-ink-2 hover:text-ink"
                data-testid="accounts-automation-btn"
                onClick={() => setAutomationOpen(true)}
              >
                <ZapIcon className={cn('size-3.5', autoSwitchOn && 'text-green')} />
                <span>{t('settings.accounts.automation.btn')}</span>
                {autoSwitchOn ? <span aria-hidden="true" className="size-1.5 rounded-full bg-green" /> : null}
              </Button>
              <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-ink-2 hover:text-ink"
                data-testid="accounts-portability-btn"
                onClick={() => setPortabilityOpen(true)}
              >
                <CodeIcon className="size-3.5" />
                <span>{t('settings.accounts.portability.btn')}</span>
              </Button>
              <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-ink-2 hover:text-ink"
                disabled={accountsState.checking === true}
                data-testid="accounts-refresh"
                title={t('settings.accounts.refresh')}
                onClick={() => postToHost({ type: 'refreshAccounts', payload: { includeQuota: fetchQuotaEnabled } })}
              >
                {accountsState.checking ? <SpinnerIcon className="size-3.5" /> : <RefreshIcon className="size-3.5" />}
                <span>
                  {accountsState.checking ? t('settings.accounts.refreshing') : t('settings.accounts.refreshShort')}
                </span>
              </Button>
            </div>
            {multiAccountBackends.length > 0 ? (
              <Button
                type="button"
                variant="default"
                size="sm"
                data-testid="accounts-add"
                onClick={() => openAdd()}
              >
                <PlusIcon className="size-3.5" />
                <span>{t('settings.accounts.add')}</span>
              </Button>
            ) : null}
          </div>
        </div>

        {/* 上半区：活跃账号与环形配额驾驶舱 */}
        {accountsState.items.length > 0 ? (
          <section className="flex flex-col gap-3" data-testid="accounts-quota-cockpit">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="inline-flex items-center gap-2">
                <h3 className="m-0 text-body font-semibold tracking-tight text-ink">
                  {t('settings.accounts.activeSection')}
                </h3>
                <span className="font-mono text-caption text-ink-3 tabular-nums">{visibleAccounts.length}</span>
              </div>

              {backendsWithAccounts.length > 1 ? (
                <Tabs value={selectedBackendFilter} onValueChange={setSelectedBackendFilter}>
                  <TabsList
                    className="h-8 rounded-lg bg-field/70 p-0.5 dark:bg-surface/80"
                    data-testid="accounts-backend-tabs"
                  >
                    <TabsTrigger value="all" className="px-2.5 text-caption" data-testid="accounts-backend-tab-all">
                      {t('settings.accounts.filterAllShort')}
                    </TabsTrigger>
                    {backendsWithAccounts.map((b) => (
                      <TabsTrigger
                        key={b.id}
                        value={b.id}
                        className="px-2.5 text-caption"
                        data-testid={`accounts-backend-tab-${b.id}`}
                      >
                        {b.name}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </Tabs>
              ) : null}
            </div>

            {/* 轻量搜索、配额排序与标签过滤条 */}
            {accountsState.items.length > 1 ? (
              <div className="flex flex-col gap-2" data-testid="accounts-toolbar">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-44 flex-1">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                    <Input
                      size="sm"
                      data-testid="accounts-search-input"
                      className="pl-8"
                      value={searchQuery}
                      placeholder={t('settings.accounts.searchPlaceholder')}
                      onChange={(e) => setSearchQuery(e.target.value)}
                    />
                  </div>
                  <Select value={sortMode} onValueChange={(v) => setSortMode(v as AccountSortMode)}>
                    <SelectTrigger size="sm" className="w-44" data-testid="accounts-sort-select">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">{t('settings.accounts.sortDefault')}</SelectItem>
                      <SelectItem value="quota">{t('settings.accounts.sortQuota')}</SelectItem>
                      <SelectItem value="status">{t('settings.accounts.sortStatus')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {allTags.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5" data-testid="accounts-tag-filters">
                    <Button
                      type="button"
                      size="xs"
                      variant={selectedTag === '' ? 'secondary' : 'ghost'}
                      onClick={() => setSelectedTag('')}
                    >
                      {t('settings.accounts.tagAll')}
                    </Button>
                    {allTags.map((tag) => (
                      <Button
                        key={tag}
                        type="button"
                        size="xs"
                        variant={selectedTag === tag ? 'default' : 'secondary'}
                        data-testid={`accounts-tag-filter-${tag}`}
                        onClick={() => setSelectedTag((cur) => (cur === tag ? '' : tag))}
                      >
                        #{tag}
                      </Button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div
              className={cn(
                'grid grid-cols-1 gap-3 sm:grid-cols-2',
                visibleAccounts.length >= 3 && 'lg:grid-cols-3',
              )}
            >
              {visibleAccounts.map((acc) => {
                const backend = backendById.get(acc.backendId);
                if (!backend) return null;
                const channel = accountsState.channels[backend.id] ?? backend.activeChannel;
                return (
                  <AccountQuotaCard
                    key={acc.id}
                    backend={backend}
                    account={acc}
                    channel={channel}
                    isRefreshing={refreshingSet.has(acc.id)}
                    fetchQuotaEnabled={fetchQuotaEnabled}
                    onEdit={() => openEdit(acc)}
                    onDelete={() => setPendingDelete(acc)}
                  />
                );
              })}
            </div>
          </section>
        ) : null}

        {/* 下半区：全部智能体极简双列渠道路由矩阵 */}
        <section className="flex flex-col gap-3" data-testid="accounts-routing-matrix">
          <div className="inline-flex items-center gap-2">
            <h3 className="m-0 text-body font-semibold tracking-tight text-ink">
              {t('settings.accounts.routingSection')}
            </h3>
            <span className="font-mono text-caption text-ink-3 tabular-nums">{backends.length}</span>
          </div>

          <div className="overflow-hidden rounded-2xl border border-line/70 bg-field/55 dark:bg-surface/65 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]">
            <div className="grid grid-cols-1 md:grid-cols-2">
              {backends.map((backend, index) => (
                <BackendRoutingCell
                  key={backend.id}
                  backend={backend}
                  index={index}
                  total={backends.length}
                  accountCount={totalAccountsByBackend.get(backend.id) ?? 0}
                  providers={providers}
                  protocolGatewayEnabled={protocolGatewayEnabled}
                  channel={accountsState.channels[backend.id] ?? backend.activeChannel}
                  onAdd={() => openAdd(backend.id)}
                />
              ))}
            </div>
          </div>
        </section>
      </div>

      {/* 自动切号与定时刷新弹窗 */}
      <AccountAutomationDialog
        open={automationOpen}
        onOpenChange={setAutomationOpen}
        automation={accountsState.automation}
      />

      {/* 导入 / 导出备份弹窗 */}
      <AccountPortabilityDialog
        open={portabilityOpen}
        onOpenChange={setPortabilityOpen}
        backends={backends}
      />

      {/* 添加 / 编辑官方账号弹窗 */}
      <AccountEditorDialog
        editor={editor}
        backends={backends}
        multiAccountBackends={multiAccountBackends}
        formError={formError}
        onChange={setEditor}
        onClearError={() => setFormError(undefined)}
        onClose={closeEditor}
        onSubmit={submitEditor}
      />

      {/* 删除二次确认弹窗 */}
      <Dialog open={Boolean(pendingDelete)} onOpenChange={(open) => (!open ? setPendingDelete(undefined) : undefined)}>
        <DialogContent className="sm:max-w-sm" data-testid="account-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.accounts.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('settings.accounts.deleteConfirmDesc', pendingDelete?.label ?? '')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-1.5">
            <Button type="button" variant="outline" size="sm" onClick={() => setPendingDelete(undefined)}>
              {t('settings.accounts.form.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="account-delete-confirm"
              onClick={() => {
                if (pendingDelete) {
                  postToHost({ type: 'deleteAccount', payload: { id: pendingDelete.id } });
                }
                setPendingDelete(undefined);
              }}
            >
              {t('settings.accounts.deleteConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 官方登录进度弹窗 */}
      <AccountLoginDialog loginProgress={accountsState.loginProgress} fetchQuotaEnabled={fetchQuotaEnabled} />
    </>
  );
}
