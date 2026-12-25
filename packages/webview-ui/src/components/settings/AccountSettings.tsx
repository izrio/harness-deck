/**
 * 设置 -> Agent -> 账号（参考 Magpie 重设计版）：
 * - 按智能体分组的统一账号池：卡片头部直接集成官方 / 服务商渠道路由与添加入口
 * - Magpie 式 4px 精细水平配额条 + 周期时间消耗刻度线 + 多号池合并余量条
 * - 支持分组池 / 紧凑配额表格双视图切换、一键邮箱打码与状态摘要条
 * - 保留低配额自动切号、后台定时刷新、导入导出备份与订阅网格添加弹层
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { backendCapabilities, type AccountView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { TooltipProvider } from '@/components/ui/tooltip';
import { cn } from '../../lib/utils.ts';
import { useT } from '../../i18n.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  AlertTriangleIcon,
  CodeIcon,
  EyeIcon,
  EyeOffIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SpinnerIcon,
  ZapIcon,
} from '../icons.tsx';
import { AccountAutomationDialog, AccountPortabilityDialog } from './AccountDialogs.tsx';
import { AccountEditorDialog } from './accounts/AccountEditorDialog.tsx';
import { AccountLoginDialog } from './accounts/AccountLoginDialog.tsx';
import { AccountPoolGroup } from './accounts/AccountPoolGroup.tsx';
import { AccountQuotaTable, type TableBackendGroup } from './accounts/AccountQuotaTable.tsx';
import { AccountSummaryStrip } from './accounts/AccountSummaryStrip.tsx';
import { SceneProfileStrip } from './accounts/SceneProfileStrip.tsx';
import {
  earliestResetAt,
  editorFromAccount,
  emptyEditor,
  isAvailableAccount,
  isIssueAccount,
  isLowQuotaAccount,
  minVisibleQuotaPercent,
  parseTagsInput,
  sessionQuotaPercent,
  statusSortRank,
  type AccountEditorState,
  type AccountHealthFilter,
  type AccountSortMode,
  type AccountViewMode,
} from './accounts/accountUtils.ts';

const PENDING_LOGIN_TIMEOUT_MS = 10_000;

const VIEW_MODE_STORAGE_KEY = 'halo.accounts.viewMode';
const MASK_IDENTITY_STORAGE_KEY = 'halo.accounts.maskIdentity';

function readStoredViewMode(): AccountViewMode {
  try {
    return globalThis.localStorage?.getItem(VIEW_MODE_STORAGE_KEY) === 'table' ? 'table' : 'grouped';
  } catch {
    return 'grouped';
  }
}

function readStoredMaskIdentity(): boolean {
  try {
    return globalThis.localStorage?.getItem(MASK_IDENTITY_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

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
  const [pendingLogout, setPendingLogout] = useState<AccountView | undefined>();
  const logoutSubmittingRef = useRef(false);
  const deleteSubmittingRef = useRef(false);
  const [pendingLoginAfterCreate, setPendingLoginAfterCreate] = useState<
    | {
        readonly backendId: string;
        readonly expectedLabel: string;
        readonly existingIds: ReadonlySet<string>;
        readonly createdAt: number;
      }
    | undefined
  >();
  const [viewMode, setViewMode] = useState<AccountViewMode>(readStoredViewMode);
  const [maskIdentity, setMaskIdentity] = useState<boolean>(readStoredMaskIdentity);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<AccountSortMode>('default');
  const [selectedTag, setSelectedTag] = useState<string>('');
  const [selectedBackendFilter, setSelectedBackendFilter] = useState<string>('all');
  const [healthFilter, setHealthFilter] = useState<AccountHealthFilter>('all');
  const [automationOpen, setAutomationOpen] = useState(false);
  const [portabilityOpen, setPortabilityOpen] = useState(false);
  const initialRefreshedRef = useRef(false);

  const changeViewMode = (next: AccountViewMode) => {
    setViewMode(next);
    try {
      globalThis.localStorage?.setItem(VIEW_MODE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors in restricted webview contexts
    }
  };

  const toggleMaskIdentity = () => {
    setMaskIdentity((prev) => {
      const next = !prev;
      try {
        globalThis.localStorage?.setItem(MASK_IDENTITY_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  useEffect(() => {
    if (initialRefreshedRef.current) return;
    initialRefreshedRef.current = true;
    postToHost({ type: 'refreshAccounts', payload: { includeQuota: fetchQuotaEnabled } });
  }, [fetchQuotaEnabled]);

  useEffect(() => {
    logoutSubmittingRef.current = false;
  }, [pendingLogout?.id]);

  useEffect(() => {
    deleteSubmittingRef.current = false;
  }, [pendingDelete?.id]);

  useEffect(() => {
    if (!pendingLoginAfterCreate) return;
    const elapsed = Date.now() - pendingLoginAfterCreate.createdAt;
    if (elapsed >= PENDING_LOGIN_TIMEOUT_MS) {
      setPendingLoginAfterCreate(undefined);
      return;
    }
    const timer = setTimeout(() => setPendingLoginAfterCreate(undefined), PENDING_LOGIN_TIMEOUT_MS - elapsed);
    return () => clearTimeout(timer);
  }, [pendingLoginAfterCreate]);

  useEffect(() => {
    if (!pendingLoginAfterCreate) return;
    if (Date.now() - pendingLoginAfterCreate.createdAt >= PENDING_LOGIN_TIMEOUT_MS) {
      setPendingLoginAfterCreate(undefined);
      return;
    }
    const match = [...accountsState.items]
      .reverse()
      .find((item) => {
        if (item.isSystemDefault) return false;
        if (item.backendId !== pendingLoginAfterCreate.backendId) return false;
        if (pendingLoginAfterCreate.existingIds.has(item.id)) return false;
        if (pendingLoginAfterCreate.expectedLabel) {
          return item.label.trim() === pendingLoginAfterCreate.expectedLabel;
        }
        return item.createdAt === undefined || item.createdAt >= pendingLoginAfterCreate.createdAt - 2_000;
      });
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

  const totalAccountsByBackend = useMemo(() => {
    const map = new Map<string, number>();
    for (const acc of accountsState.items) {
      map.set(acc.backendId, (map.get(acc.backendId) ?? 0) + 1);
    }
    return map;
  }, [accountsState.items]);

  const systemDefaultBackendIds = useMemo(() => {
    const set = new Set<string>();
    for (const acc of accountsState.items) {
      if (acc.isSystemDefault || acc.id === `system:${acc.backendId}`) {
        set.add(acc.backendId);
      }
    }
    return set;
  }, [accountsState.items]);

  const filterableBackends = useMemo(() => {
    return backends.filter((b) => {
      const ch = accountsState.channels[b.id] ?? b.activeChannel;
      return (totalAccountsByBackend.get(b.id) ?? 0) > 0 || ch?.mode === 'provider';
    });
  }, [accountsState.channels, backends, totalAccountsByBackend]);

  useEffect(() => {
    if (selectedBackendFilter !== 'all' && !filterableBackends.some((b) => b.id === selectedBackendFilter)) {
      setSelectedBackendFilter('all');
    }
  }, [filterableBackends, selectedBackendFilter]);

  const healthCounts = useMemo(() => {
    let available = 0;
    let low = 0;
    let issue = 0;
    for (const acc of accountsState.items) {
      if (isAvailableAccount(acc)) available += 1;
      if (isLowQuotaAccount(acc)) low += 1;
      if (isIssueAccount(acc)) issue += 1;
    }
    return { total: accountsState.items.length, available, low, issue };
  }, [accountsState.items]);

  const hasActiveAccountFilter = Boolean(
    searchQuery.trim() || selectedTag || (viewMode === 'table' && healthFilter !== 'all'),
  );

  const accountsByBackend = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const map = new Map<string, AccountView[]>();
    for (const acc of accountsState.items) {
      if (selectedTag && !(acc.tags ?? []).includes(selectedTag)) continue;
      if (viewMode === 'table') {
        if (healthFilter === 'available' && !isAvailableAccount(acc)) continue;
        if (healthFilter === 'low' && !isLowQuotaAccount(acc)) continue;
        if (healthFilter === 'issue' && !isIssueAccount(acc)) continue;
      }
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
          if (sortMode === 'quota') return minVisibleQuotaPercent(b) - minVisibleQuotaPercent(a);
          if (sortMode === 'sessionQuota') return sessionQuotaPercent(b) - sessionQuotaPercent(a);
          if (sortMode === 'expiring') return earliestResetAt(a) - earliestResetAt(b);
          return statusSortRank(a) - statusSortRank(b);
        });
      }
    }
    return map;
  }, [accountsState.items, healthFilter, searchQuery, selectedTag, sortMode, viewMode]);

  const orderedGroups = useMemo<readonly TableBackendGroup[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    const rows: TableBackendGroup[] = [];
    for (const backend of backends) {
      if (viewMode === 'grouped' && selectedBackendFilter !== 'all' && backend.id !== selectedBackendFilter) {
        continue;
      }
      const channel = accountsState.channels[backend.id] ?? backend.activeChannel;
      const list = accountsByBackend.get(backend.id) ?? [];
      const totalAccountCount = totalAccountsByBackend.get(backend.id) ?? 0;

      if (hasActiveAccountFilter) {
        const backendMatchesQuery = Boolean(q && backend.name.toLowerCase().includes(q));
        if (list.length === 0 && !backendMatchesQuery) continue;
      }

      rows.push({
        backend,
        accounts: list,
        totalAccountCount,
        hasSystemDefault: systemDefaultBackendIds.has(backend.id),
        channel,
      });
    }

    const tierOf = (group: TableBackendGroup): number => {
      const mode = group.channel?.mode ?? 'official';
      if (mode === 'official' && group.accounts.length > 0) return 0;
      if (mode === 'provider') return 1;
      if (group.totalAccountCount > 0) return 2;
      return 3;
    };

    return rows.sort((a, b) => tierOf(a) - tierOf(b));
  }, [
    accountsByBackend,
    accountsState.channels,
    backends,
    hasActiveAccountFilter,
    searchQuery,
    selectedBackendFilter,
    systemDefaultBackendIds,
    totalAccountsByBackend,
    viewMode,
  ]);

  const isAccountActive = (account: AccountView): boolean => {
    const ch =
      accountsState.channels[account.backendId] ??
      backends.find((b) => b.id === account.backendId)?.activeChannel;
    if (ch?.mode === 'provider') return false;
    const activeId = ch?.accountId ?? `system:${account.backendId}`;
    return activeId === account.id;
  };

  const refreshingSet = useMemo(() => new Set(accountsState.refreshingIds ?? []), [accountsState.refreshingIds]);
  const checkinInFlightSet = useMemo(
    () => new Set(accountsState.checkinInFlightIds ?? []),
    [accountsState.checkinInFlightIds],
  );

  const openAdd = (backendId?: string) => {
    const fallback = backendId ?? multiAccountBackends[0]?.id ?? backends[0]?.id ?? 'claude';
    setPendingLoginAfterCreate(undefined);
    setFormError(undefined);
    setEditor(emptyEditor(fallback));
  };

  const openEdit = (account: AccountView) => {
    setPendingLoginAfterCreate(undefined);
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
    const parsedTags = parseTagsInput(editor.tagsText);
    const trimmedNotes = editor.notes.trim();
    const trimmedApiKey = editor.apiKey.trim();
    const trimmedUsageCookie = editor.usageCookie.trim();
    const editingExisting = !editor.isNew && !editor.isSystemDefault;
    const showsInlineApiKey =
      !editor.isSystemDefault &&
      (editorAccountCap?.loginKind === 'api-key' || editorAccountCap?.supportsRegion);
    const showsUsageCookie = Boolean(editorAccountCap?.supportsRegion);

    if (label.length > 120) {
      setFormError(t('settings.accounts.validation.labelTooLong'));
      return;
    }
    if (!editor.isSystemDefault && trimmedNotes.length > 300) {
      setFormError(t('settings.accounts.validation.notesTooLong'));
      return;
    }
    if (showsInlineApiKey && !editor.clearApiKey && trimmedApiKey.length > 4000) {
      setFormError(t('settings.accounts.validation.apiKeyTooLong'));
      return;
    }
    if (showsUsageCookie && !editor.clearUsageCookie && trimmedUsageCookie.length > 8000) {
      setFormError(t('settings.accounts.validation.usageCookieTooLong'));
      return;
    }
    if (!editor.isSystemDefault && parsedTags.length > 12) {
      setFormError(t('settings.accounts.validation.tooManyTags'));
      return;
    }
    if (!editor.isSystemDefault && parsedTags.some((tag) => tag.length > 40)) {
      setFormError(t('settings.accounts.validation.tagTooLong'));
      return;
    }

    const existingIds = new Set(
      accountsState.items
        .filter((item) => !item.isSystemDefault && item.backendId === editor.backendId)
        .map((item) => item.id),
    );

    postToHost({
      type: 'upsertAccount',
      payload: {
        ...(editor.id ? { id: editor.id } : {}),
        backendId: editor.backendId,
        label,
        ...(editorAccountCap?.supportsSessionIsolation ? { isolateSessions: editor.isolateSessions } : {}),
        ...(editorAccountCap?.supportsRegion && (editor.region || editingExisting) ? { region: editor.region } : {}),
        ...(parsedTags.length > 0 || editingExisting ? { tags: parsedTags } : {}),
        ...(trimmedNotes || editingExisting ? { notes: trimmedNotes } : {}),
        ...(showsInlineApiKey
          ? editor.clearApiKey
            ? { apiKey: '' }
            : trimmedApiKey
              ? { apiKey: trimmedApiKey }
              : {}
          : {}),
        ...(showsUsageCookie
          ? editor.clearUsageCookie
            ? { usageCookie: '' }
            : trimmedUsageCookie
              ? { usageCookie: trimmedUsageCookie }
              : {}
          : {}),
        ...(editor.setActive ? { setActive: true } : {}),
      },
    });
    const hasInlineApiKey = Boolean(showsInlineApiKey && !editor.clearApiKey && trimmedApiKey);
    if (andLogin && editorAccountCap?.loginKind !== 'api-key' && !hasInlineApiKey) {
      if (editor.id) {
        postToHost({ type: 'loginAccount', payload: { id: editor.id, backendId: editor.backendId } });
      } else {
        setPendingLoginAfterCreate({
          backendId: editor.backendId,
          expectedLabel: label,
          existingIds,
          createdAt: Date.now(),
        });
      }
    }
    closeEditor();
  };

  const confirmLogout = () => {
    if (!pendingLogout || logoutSubmittingRef.current) return;
    logoutSubmittingRef.current = true;
    postToHost({ type: 'logoutAccount', payload: { id: pendingLogout.id } });
    setPendingLogout(undefined);
  };

  const confirmDelete = () => {
    if (!pendingDelete || deleteSubmittingRef.current) return;
    deleteSubmittingRef.current = true;
    postToHost({ type: 'deleteAccount', payload: { id: pendingDelete.id } });
    setPendingDelete(undefined);
  };

  const autoSwitchOn = accountsState.automation?.autoSwitchEnabled === true;

  return (
    <TooltipProvider delayDuration={150}>
      <div className="flex flex-col gap-5" data-testid="settings-accounts">
        {/* 顶部统一页头：标题 + 视图切换 + Magpie 风格工具胶囊 + 主操作按钮 */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4">
          <div className="flex items-center gap-2">
            <h2 className="m-0 text-heading font-semibold tracking-tight text-ink">
              {t('settings.accounts.heading')}
            </h2>
            {accountsState.items.length > 0 ? (
              <span className="rounded-full bg-field px-2 py-0.5 font-mono text-caption text-ink-3 tabular-nums dark:bg-surface">
                {accountsState.items.length}
              </span>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {/* 分组 / 表格双视图切换 */}
            <div
              role="group"
              aria-label={t('settings.accounts.heading')}
              className="inline-flex h-ctl-sm items-center gap-0.5 rounded-lg border border-line/65 bg-field/65 p-0.5 dark:bg-surface/75"
            >
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-pressed={viewMode === 'grouped'}
                data-testid="accounts-view-grouped"
                className={cn(
                  'px-2.5',
                  viewMode === 'grouped'
                    ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                    : 'text-ink-3 hover:text-ink',
                )}
                onClick={() => changeViewMode('grouped')}
              >
                <span>{t('settings.accounts.view.grouped')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-pressed={viewMode === 'table'}
                data-testid="accounts-view-table"
                className={cn(
                  'px-2.5',
                  viewMode === 'table'
                    ? 'bg-surface font-medium text-ink shadow-xs hover:bg-surface hover:text-ink dark:bg-hover'
                    : 'text-ink-3 hover:text-ink',
                )}
                onClick={() => changeViewMode('table')}
              >
                <span>{t('settings.accounts.view.table')}</span>
              </Button>
            </div>

            {/* 工具胶囊：邮箱打码 / 自动切号 / 导入导出 / 刷新 */}
            <div className="inline-flex h-ctl-sm items-center gap-0.5 rounded-lg border border-line/65 bg-field/55 px-1 dark:bg-surface/65 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-pressed={maskIdentity}
                className={cn(
                  maskIdentity
                    ? 'bg-accent-tint/80 text-accent-ink hover:bg-accent-tint hover:text-accent-ink'
                    : 'text-ink-2 hover:text-ink',
                )}
                data-testid="accounts-mask-btn"
                title={
                  maskIdentity
                    ? t('settings.accounts.maskDisableTitle')
                    : t('settings.accounts.maskEnableTitle')
                }
                onClick={toggleMaskIdentity}
              >
                {maskIdentity ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
                <span>{t('settings.accounts.maskToggle')}</span>
              </Button>
              <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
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

        {/* Magpie 风格 3 列调度与池内状态摘要条 */}
        <AccountSummaryStrip
          accounts={accountsState.items}
          automation={accountsState.automation}
          onOpenPolicy={() => setAutomationOpen(true)}
        />

        {/* P0-2 一键场景方案切换条 */}
        <SceneProfileStrip
          profiles={accountsState.profiles}
          backends={backends}
          accounts={accountsState.items}
          providers={providers}
          channels={accountsState.channels}
          protocolGatewayEnabled={protocolGatewayEnabled}
        />

        {/* 紧凑单行搜索、快捷筛选与排序条 */}
        {accountsState.items.length > 1 || filterableBackends.length > 1 || hasActiveAccountFilter ? (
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

              {viewMode === 'grouped' && filterableBackends.length > 1 ? (
                <div
                  className="inline-flex min-h-8 flex-wrap items-center gap-0.5 rounded-lg border border-line/65 bg-field/55 p-0.5 dark:bg-surface/65"
                  data-testid="accounts-backend-tabs"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant={selectedBackendFilter === 'all' ? 'secondary' : 'ghost'}
                    className={cn(
                      'rounded-md px-2.5',
                      selectedBackendFilter === 'all'
                        ? 'bg-ink text-canvas hover:bg-ink/90 hover:text-canvas'
                        : 'text-ink-2 hover:text-ink',
                    )}
                    data-testid="accounts-backend-tab-all"
                    onClick={() => setSelectedBackendFilter('all')}
                  >
                    {t('settings.accounts.filterAllShort')}
                  </Button>
                  {filterableBackends.map((b) => (
                    <Button
                      key={b.id}
                      type="button"
                      size="xs"
                      variant={selectedBackendFilter === b.id ? 'secondary' : 'ghost'}
                      className={cn(
                        'rounded-md px-2.5',
                        selectedBackendFilter === b.id
                          ? 'bg-ink text-canvas hover:bg-ink/90 hover:text-canvas'
                          : 'text-ink-2 hover:text-ink',
                      )}
                      data-testid={`accounts-backend-tab-${b.id}`}
                      onClick={() => setSelectedBackendFilter(b.id)}
                    >
                      {b.name}
                    </Button>
                  ))}
                </div>
              ) : null}

              {viewMode === 'table' ? (
                <div
                  className="inline-flex min-h-8 flex-wrap items-center gap-0.5 rounded-lg border border-line/65 bg-field/55 p-0.5 dark:bg-surface/65"
                  data-testid="accounts-health-filters"
                >
                  {(
                    [
                      ['all', t('settings.accounts.healthFilter.all'), healthCounts.total],
                      ['available', t('settings.accounts.healthFilter.available'), healthCounts.available],
                      ['low', t('settings.accounts.healthFilter.low'), healthCounts.low],
                      ['issue', t('settings.accounts.healthFilter.issue'), healthCounts.issue],
                    ] as const
                  ).map(([key, label, count]) => (
                    <Button
                      key={key}
                      type="button"
                      size="xs"
                      variant={healthFilter === key ? 'secondary' : 'ghost'}
                      className={cn(
                        'rounded-md px-2.5 tabular-nums',
                        healthFilter === key
                          ? 'bg-ink text-canvas hover:bg-ink/90 hover:text-canvas'
                          : 'text-ink-2 hover:text-ink',
                      )}
                      data-testid={`accounts-health-filter-${key}`}
                      onClick={() => setHealthFilter(key)}
                    >
                      <span>{label}</span>
                      <span className="font-mono text-micro opacity-75">{count}</span>
                    </Button>
                  ))}
                </div>
              ) : null}

              <Select
                value={sortMode}
                onValueChange={(v) => setSortMode(v as AccountSortMode)}
              >
                <SelectTrigger size="sm" className="w-40" data-testid="accounts-sort-select">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">{t('settings.accounts.sortDefault')}</SelectItem>
                  <SelectItem value="quota">{t('settings.accounts.sortQuota')}</SelectItem>
                  <SelectItem value="sessionQuota">{t('settings.accounts.sortSessionQuota')}</SelectItem>
                  <SelectItem value="expiring">{t('settings.accounts.sortExpiring')}</SelectItem>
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

        {/* 主内容区：分组池视图 / 紧凑配额表格视图 */}
        {viewMode === 'table' ? (
          <AccountQuotaTable
            groups={orderedGroups}
            providers={providers}
            refreshingSet={refreshingSet}
            checkinInFlightSet={checkinInFlightSet}
            fetchQuotaEnabled={fetchQuotaEnabled}
            maskIdentity={maskIdentity}
            sortMode={sortMode}
            onToggleSessionQuotaSort={() =>
              setSortMode((cur) => (cur === 'sessionQuota' ? 'default' : 'sessionQuota'))
            }
            onEdit={openEdit}
            onLogout={setPendingLogout}
            onDelete={setPendingDelete}
          />
        ) : (
          <section className="flex flex-col gap-3.5" data-testid="accounts-pool-list">
            {orderedGroups.map(({ backend, accounts, totalAccountCount, hasSystemDefault, channel }) => (
              <AccountPoolGroup
                key={backend.id}
                backend={backend}
                accounts={accounts}
                totalAccountCount={totalAccountCount}
                hasSystemDefault={hasSystemDefault}
                providers={providers}
                protocolGatewayEnabled={protocolGatewayEnabled}
                channel={channel}
                refreshingSet={refreshingSet}
                checkinInFlightSet={checkinInFlightSet}
                fetchQuotaEnabled={fetchQuotaEnabled}
                maskIdentity={maskIdentity}
                onAdd={() => openAdd(backend.id)}
                onEdit={openEdit}
                onLogout={setPendingLogout}
                onDelete={setPendingDelete}
              />
            ))}
          </section>
        )}
      </div>

      {/* 自动切号与定时刷新弹窗 */}
      <AccountAutomationDialog
        open={automationOpen}
        onOpenChange={setAutomationOpen}
        automation={accountsState.automation}
        checkingIn={checkinInFlightSet.size > 0}
      />

      {/* 导入 / 导出备份弹窗 */}
      <AccountPortabilityDialog
        open={portabilityOpen}
        onOpenChange={setPortabilityOpen}
        backends={backends}
      />

      {/* 添加（Magpie 订阅网格选择器） / 编辑官方账号弹窗 */}
      <AccountEditorDialog
        editor={editor}
        backends={backends}
        multiAccountBackends={multiAccountBackends}
        accountCountsByBackend={totalAccountsByBackend}
        formError={formError}
        onChange={setEditor}
        onClearError={() => setFormError(undefined)}
        onOpenImport={() => setPortabilityOpen(true)}
        onClose={closeEditor}
        onSubmit={submitEditor}
      />

      {/* 退出登录二次确认弹窗 */}
      <Dialog
        open={Boolean(pendingLogout)}
        onOpenChange={(open) => {
          if (!open) setPendingLogout(undefined);
        }}
      >
        <DialogContent className="sm:max-w-sm" data-testid="account-logout-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.accounts.logoutConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {pendingLogout?.isSystemDefault
                ? t('settings.accounts.logoutSystemConfirmDesc', pendingLogout.label)
                : t('settings.accounts.logoutConfirmDesc', pendingLogout?.label ?? '')}
            </DialogDescription>
          </DialogHeader>
          {pendingLogout && isAccountActive(pendingLogout) ? (
            <div
              data-testid="account-logout-active-warning"
              className="flex items-start gap-2 rounded-lg bg-orange-tint/70 px-3 py-2 text-caption text-orange dark:bg-orange/15"
            >
              <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span>{t('settings.accounts.logoutActiveWarning')}</span>
            </div>
          ) : null}
          <DialogFooter className="gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="account-logout-cancel"
              onClick={() => setPendingLogout(undefined)}
            >
              {t('settings.accounts.form.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="account-logout-confirm"
              onClick={confirmLogout}
            >
              <span>{t('settings.accounts.logoutConfirmAction')}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除二次确认弹窗 */}
      <Dialog open={Boolean(pendingDelete)} onOpenChange={(open) => (!open ? setPendingDelete(undefined) : undefined)}>
        <DialogContent className="sm:max-w-sm" data-testid="account-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.accounts.deleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {pendingDelete?.isSystemDefault
                ? t('settings.accounts.deleteSystemConfirmDesc', pendingDelete.label)
                : t('settings.accounts.deleteConfirmDesc', pendingDelete?.label ?? '')}
            </DialogDescription>
          </DialogHeader>
          {pendingDelete && (isAccountActive(pendingDelete) || pendingDelete.status === 'logging-in') ? (
            <div className="flex flex-col gap-1.5">
              {isAccountActive(pendingDelete) ? (
                <div
                  data-testid="account-delete-active-warning"
                  className="flex items-start gap-2 rounded-lg bg-orange-tint/70 px-3 py-2 text-caption text-orange dark:bg-orange/15"
                >
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>{t('settings.accounts.deleteActiveWarning')}</span>
                </div>
              ) : null}
              {pendingDelete.status === 'logging-in' ? (
                <div
                  data-testid="account-delete-logging-in-warning"
                  className="flex items-start gap-2 rounded-lg bg-orange-tint/70 px-3 py-2 text-caption text-orange dark:bg-orange/15"
                >
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>{t('settings.accounts.deleteLoggingInWarning')}</span>
                </div>
              ) : null}
            </div>
          ) : null}
          <DialogFooter className="gap-1.5">
            <Button type="button" variant="outline" size="sm" onClick={() => setPendingDelete(undefined)}>
              {t('settings.accounts.form.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="account-delete-confirm"
              onClick={confirmDelete}
            >
              {t('settings.accounts.deleteConfirmAction')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 官方登录进度弹窗 */}
      <AccountLoginDialog loginProgress={accountsState.loginProgress} />
    </TooltipProvider>
  );
}
