/**
 * 设置 -> 扩展 -> MCP 服务器：
 * 统一管理 Model Context Protocol 服务器（stdio / http / sse），
 * 选择启动时交给哪些 Agent，并支持从本机与工作区各 Agent 配置文件一键导入。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { McpImportCandidate, McpMarketDetail, McpServerConfig } from '@harness-deck/shared';
import { useT, type MessageKey } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { closeMcpMarketDetail, requestMcpMarketDetail, setExtensionsLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GlobeIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  SlidersIcon,
  SparklesIcon,
  SpinnerIcon,
} from '../icons.tsx';
import { FALLBACK_BACKENDS } from '@/lib/workbenchOptions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  emptyMcpForm,
  formatArgs,
  formFromServer,
  parseKeyValueLines,
  parsePastedMcpSnippet,
  splitCommandArgs,
} from './mcp/mcpParsers.ts';
import type { McpFormState } from './mcp/mcpParsers.ts';
import { MCP_MARKET_CATALOG, type McpMarketCategory, type McpMarketEntry } from './mcp/mcpCatalog.ts';
import { McpServerCard } from './mcp/McpServerCard.tsx';
import { McpImportDialog } from './mcp/McpImportDialog.tsx';
import { McpFormDialog } from './mcp/McpFormDialog.tsx';
import { McpMarketDetailDialog } from './mcp/McpMarketDetailDialog.tsx';

function formatStars(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(count);
}

const MCP_MARKET_CATEGORIES: readonly { readonly id: 'all' | McpMarketCategory; readonly labelKey: MessageKey }[] = [
  { id: 'all', labelKey: 'settings.mcp.market.catAll' },
  { id: 'dev', labelKey: 'settings.mcp.market.catDev' },
  { id: 'web', labelKey: 'settings.mcp.market.catWeb' },
  { id: 'data', labelKey: 'settings.mcp.market.catData' },
  { id: 'collab', labelKey: 'settings.mcp.market.catCollab' },
];

const MCP_MARKET_CATEGORY_LABEL_KEY: Readonly<Record<McpMarketCategory, MessageKey>> = {
  dev: 'settings.mcp.market.catDev',
  web: 'settings.mcp.market.catWeb',
  data: 'settings.mcp.market.catData',
  collab: 'settings.mcp.market.catCollab',
};

export function McpSettings() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const extensions = useView((s) => s.extensions);
  const mcpMarketDetail = useView((s) => s.mcpMarketDetail);
  const backendItems = useView((s) => s.backends.items);
  const agents = backendItems.length > 0 ? backendItems : FALLBACK_BACKENDS;
  const { mcp } = extensions;

  const [activeTab, setActiveTab] = useState<'installed' | 'market'>('installed');
  const [installedQuery, setInstalledQuery] = useState('');
  const [marketQuery, setMarketQuery] = useState('');
  const [marketCategory, setMarketCategory] = useState<'all' | McpMarketCategory>('all');

  const [form, setForm] = useState<McpFormState | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [showJsonPaste, setShowJsonPaste] = useState(false);
  const [jsonText, setJsonText] = useState('');

  const [importOpen, setImportOpen] = useState(false);
  const [selectedCandidateKeys, setSelectedCandidateKeys] = useState<string[]>([]);
  const [importAgents, setImportAgents] = useState<string[]>([]);

  useEffect(() => {
    if (!mcp.importCandidates) return;
    setSelectedCandidateKeys(mcp.importCandidates.filter((c) => !c.conflict).map((c) => c.key));
  }, [mcp.importCandidates]);

  const openAdd = () => {
    setFormError(undefined);
    setShowJsonPaste(false);
    setJsonText('');
    setForm(emptyMcpForm(agents.map((a) => a.id)));
  };

  const openEdit = (server: McpServerConfig) => {
    setFormError(undefined);
    setShowJsonPaste(false);
    setJsonText('');
    setForm(formFromServer(server));
  };

  const closeForm = () => {
    setForm(undefined);
    setFormError(undefined);
    setShowJsonPaste(false);
    setJsonText('');
  };

  const applyPastedJson = () => {
    if (!form) return;
    const patch = parsePastedMcpSnippet(jsonText, form);
    if (!patch) {
      setFormError(t('settings.mcp.form.jsonError'));
      return;
    }
    setFormError(undefined);
    setForm({ ...form, ...patch });
    setShowJsonPaste(false);
    setJsonText('');
  };

  const submitForm = () => {
    if (!form) return;
    const cleanName = form.name.trim();
    if (form.transport === 'stdio') {
      const cleanCmd = form.command.trim();
      if (!cleanName || !cleanCmd) {
        setFormError(t('settings.mcp.form.validationStdio'));
        return;
      }
      const args = splitCommandArgs(form.argsText);
      const env = parseKeyValueLines(form.envText, false);
      const id = form.id ?? (cleanName.toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'mcp-server');
      const nextServer: McpServerConfig = {
        id,
        name: cleanName,
        transport: 'stdio',
        command: cleanCmd,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        enabled: form.enabled,
        agents: [...form.agents],
        ...(form.importedFrom ? { importedFrom: form.importedFrom } : {}),
      };
      const existingIdx = mcp.servers.findIndex((s) => s.id === (form.id ?? id));
      const nextServers =
        existingIdx >= 0
          ? mcp.servers.map((s, idx) => (idx === existingIdx ? nextServer : s))
          : [...mcp.servers, nextServer];
      setExtensionsLocal({ ...extensions, mcp: { ...mcp, servers: nextServers } });
      postToHost({
        type: 'upsertMcpServer',
        payload: {
          ...(form.id ? { id: form.id } : {}),
          name: cleanName,
          transport: 'stdio',
          command: cleanCmd,
          ...(args.length > 0 ? { args } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          enabled: form.enabled,
          agents: [...form.agents],
          ...(form.importedFrom ? { importedFrom: form.importedFrom } : {}),
        },
      });
      closeForm();
      return;
    }

    const cleanUrl = form.url.trim();
    if (!cleanName || !/^https?:\/\/\S+/iu.test(cleanUrl)) {
      setFormError(t('settings.mcp.form.validationHttp'));
      return;
    }
    const headers = parseKeyValueLines(form.headersText, true);
    const id = form.id ?? (cleanName.toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'mcp-server');
    const nextServer: McpServerConfig = {
      id,
      name: cleanName,
      transport: form.transport,
      url: cleanUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      enabled: form.enabled,
      agents: [...form.agents],
      ...(form.importedFrom ? { importedFrom: form.importedFrom } : {}),
    };
    const existingIdx = mcp.servers.findIndex((s) => s.id === (form.id ?? id));
    const nextServers =
      existingIdx >= 0
        ? mcp.servers.map((s, idx) => (idx === existingIdx ? nextServer : s))
        : [...mcp.servers, nextServer];
    setExtensionsLocal({ ...extensions, mcp: { ...mcp, servers: nextServers } });
    postToHost({
      type: 'upsertMcpServer',
      payload: {
        ...(form.id ? { id: form.id } : {}),
        name: cleanName,
        transport: form.transport,
        url: cleanUrl,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        enabled: form.enabled,
        agents: [...form.agents],
        ...(form.importedFrom ? { importedFrom: form.importedFrom } : {}),
      },
    });
    closeForm();
  };

  const toggleServerEnabled = (server: McpServerConfig, enabled: boolean) => {
    setExtensionsLocal({
      ...extensions,
      mcp: {
        ...mcp,
        servers: mcp.servers.map((item) => (item.id === server.id ? { ...item, enabled } : item)),
      },
    });
    postToHost({ type: 'toggleMcpServer', payload: { id: server.id, enabled } });
  };

  const setServerAgents = (server: McpServerConfig, nextAgents: string[]) => {
    setExtensionsLocal({
      ...extensions,
      mcp: {
        ...mcp,
        servers: mcp.servers.map((item) => (item.id === server.id ? { ...item, agents: nextAgents } : item)),
      },
    });
    postToHost({ type: 'toggleMcpServer', payload: { id: server.id, agents: nextAgents } });
  };

  const deleteServer = (id: string) => {
    setExtensionsLocal({
      ...extensions,
      mcp: { ...mcp, servers: mcp.servers.filter((item) => item.id !== id) },
    });
    postToHost({ type: 'deleteMcpServer', payload: { id } });
  };

  const openImportDialog = () => {
    setImportAgents(agents.map((a) => a.id));
    setImportOpen(true);
    postToHost({ type: 'scanAgentMcpConfigs', payload: {} });
  };

  const toggleCandidate = (key: string) => {
    setSelectedCandidateKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  };

  const candidates: readonly McpImportCandidate[] = mcp.importCandidates ?? [];
  const selectedCandidates = candidates.filter((c) => selectedCandidateKeys.includes(c.key));

  const submitImport = () => {
    if (selectedCandidates.length === 0) return;
    postToHost({
      type: 'importMcpServers',
      payload: {
        servers: selectedCandidates.map((item) => ({
          name: item.name,
          transport: item.transport,
          ...(item.command ? { command: item.command } : {}),
          ...(item.args ? { args: [...item.args] } : {}),
          ...(item.env ? { env: { ...item.env } } : {}),
          ...(item.url ? { url: item.url } : {}),
          ...(item.headers ? { headers: { ...item.headers } } : {}),
          importedFrom: item.sourceAgentName,
        })),
        agents: importAgents,
      },
    });
    setImportOpen(false);
  };

  const marketRetriedRef = useRef(false);
  const autoProbedRef = useRef(false);

  useEffect(() => {
    if (activeTab !== 'installed') {
      autoProbedRef.current = false;
      return;
    }
    if (autoProbedRef.current) return;
    const hasUncheckedEnabled = mcp.servers.some((s) => s.enabled && !mcp.statuses?.[s.id]);
    if (!hasUncheckedEnabled) return;
    autoProbedRef.current = true;
    postToHost({ type: 'probeMcpServers', payload: {} });
  }, [activeTab, mcp.servers, mcp.statuses]);

  useEffect(() => {
    if (activeTab !== 'market') {
      marketRetriedRef.current = false;
      return;
    }
    if (!mcp.market) {
      postToHost({ type: 'fetchMcpMarket', payload: {} });
      return;
    }
    if (mcp.market.source === 'fallback' && !mcp.market.loading && !marketRetriedRef.current) {
      marketRetriedRef.current = true;
      const q = marketQuery.trim();
      postToHost({ type: 'fetchMcpMarket', payload: { ...(q ? { query: q } : {}), force: true } });
    }
  }, [activeTab, mcp.market, marketQuery]);

  useEffect(() => {
    if (activeTab !== 'market' || !mcp.market) return;
    const trimmed = marketQuery.trim();
    if (trimmed === (mcp.market.query ?? '')) return;
    const timer = window.setTimeout(() => {
      postToHost({ type: 'fetchMcpMarket', payload: trimmed ? { query: trimmed } : {} });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [activeTab, marketQuery, mcp.market]);

  const marketItems = useMemo(() => {
    if (mcp.market) {
      if (mcp.market.items.length > 0 || (mcp.market.source === 'online' && mcp.market.query)) {
        return mcp.market.items;
      }
    }
    return MCP_MARKET_CATALOG;
  }, [mcp.market]);
  const marketLoading = Boolean(mcp.market?.loading);
  const marketSource = mcp.market?.source;

  const installedServerKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const s of mcp.servers) {
      keys.add(s.id.toLowerCase());
      keys.add(s.name.toLowerCase());
    }
    return keys;
  }, [mcp.servers]);

  const filteredInstalled = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    if (!q) return mcp.servers;
    return mcp.servers.filter((s) => {
      const hay = [
        s.name,
        s.transport,
        s.importedFrom,
        s.transport === 'stdio' ? s.command : s.url,
        ...(s.transport === 'stdio' ? (s.args ?? []) : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [mcp.servers, installedQuery]);

  const filteredMarket = useMemo(() => {
    const q = marketQuery.trim().toLowerCase();
    const serverMatched =
      mcp.market?.source === 'online' &&
      Boolean(q) &&
      (mcp.market.query?.trim().toLowerCase() ?? '') === q;
    return marketItems.filter((entry) => {
      if (marketCategory !== 'all' && entry.category !== marketCategory) return false;
      if (!q || serverMatched) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        (entry.descZh?.toLowerCase().includes(q) ?? false) ||
        (entry.descEn?.toLowerCase().includes(q) ?? false) ||
        (entry.command?.toLowerCase().includes(q) ?? false) ||
        (entry.url?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [marketCategory, marketItems, marketQuery, mcp.market?.query, mcp.market?.source]);

  const installFromMarket = (entry: Pick<McpMarketEntry, 'id' | 'name' | 'transport' | 'command' | 'args' | 'envKeys' | 'url' | 'needsConfig'>) => {
    const defaultAgentIds = agents.map((a) => a.id);
    if (entry.needsConfig) {
      setFormError(undefined);
      setShowJsonPaste(false);
      setJsonText('');
      setForm({
        name: entry.name,
        transport: entry.transport,
        command: entry.command ?? '',
        argsText: formatArgs(entry.args),
        envText: entry.envKeys ? entry.envKeys.map((k) => `${k}=`).join('\n') : '',
        url: entry.url ?? '',
        headersText: '',
        enabled: true,
        agents: defaultAgentIds,
        importedFrom: 'Marketplace',
      });
      return;
    }

    const nextServer: McpServerConfig =
      entry.transport === 'stdio'
        ? {
            id: entry.id,
            name: entry.name,
            transport: 'stdio',
            command: entry.command ?? '',
            ...(entry.args && entry.args.length > 0 ? { args: [...entry.args] } : {}),
            enabled: true,
            agents: defaultAgentIds,
            importedFrom: 'Marketplace',
          }
        : {
            id: entry.id,
            name: entry.name,
            transport: entry.transport,
            url: entry.url ?? '',
            enabled: true,
            agents: defaultAgentIds,
            importedFrom: 'Marketplace',
          };
    const existingIdx = mcp.servers.findIndex((s) => s.id === entry.id);
    const nextServers =
      existingIdx >= 0
        ? mcp.servers.map((s, idx) => (idx === existingIdx ? nextServer : s))
        : [...mcp.servers, nextServer];
    setExtensionsLocal({ ...extensions, mcp: { ...mcp, servers: nextServers } });
    postToHost({
      type: 'upsertMcpServer',
      payload:
        entry.transport === 'stdio'
          ? {
              name: entry.name,
              transport: 'stdio',
              command: entry.command ?? '',
              ...(entry.args && entry.args.length > 0 ? { args: [...entry.args] } : {}),
              enabled: true,
              agents: defaultAgentIds,
              importedFrom: 'Marketplace',
            }
          : {
              name: entry.name,
              transport: entry.transport,
              url: entry.url ?? '',
              enabled: true,
              agents: defaultAgentIds,
              importedFrom: 'Marketplace',
            },
    });
  };

  const installFromDetail = (detail: McpMarketDetail) => {
    closeMcpMarketDetail();
    installFromMarket(detail);
  };

  return (
    <div className="flex flex-col gap-5" data-testid="settings-mcp">
      {/* 统一顶栏：标题 + 协议轻标签 + 导入 / 添加主操作 */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/60 pb-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <h2 className="m-0 truncate text-heading font-semibold tracking-tight text-ink">
            {t('settings.mcp.title')}
          </h2>
          <span className="shrink-0 rounded-md bg-field/85 px-2 py-0.5 font-mono text-micro text-ink-3 ring-1 ring-inset ring-line/65 dark:bg-surface/80">
            {t('settings.mcp.badge')}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-ink-2 hover:text-ink"
            data-testid="mcp-import-btn"
            onClick={openImportDialog}
          >
            <DownloadIcon className="size-3.5" />
            <span>{t('settings.mcp.importBtn')}</span>
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="mcp-add-btn"
            onClick={openAdd}
          >
            <PlusIcon className="size-3.5" />
            <span>{t('settings.mcp.addBtn')}</span>
          </Button>
        </div>
      </div>

      <Tabs
        value={activeTab}
        onValueChange={(v) => setActiveTab(v as 'installed' | 'market')}
        className="gap-4"
      >
        {/* 主次级栏：左侧「已安装 / MCP 市场」分段 Tabs + 右侧情境工具（搜索 / 市场遥测胶囊） */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <TabsList className="h-8 rounded-lg bg-field/70 p-0.5 dark:bg-surface/80">
            <TabsTrigger
              value="installed"
              data-testid="mcp-tab-installed"
              onClick={() => setActiveTab('installed')}
              className="gap-1.5 px-2.5 text-caption"
            >
              <ServerIcon className="size-3.5 shrink-0" />
              <span>{t('settings.mcp.tabInstalled')}</span>
              <span className="font-mono text-micro opacity-70 tabular-nums">
                {mcp.servers.length}
              </span>
            </TabsTrigger>
            <TabsTrigger
              value="market"
              data-testid="mcp-tab-market"
              onClick={() => setActiveTab('market')}
              className="gap-1.5 px-2.5 text-caption"
            >
              <SparklesIcon className="size-3.5 shrink-0" />
              <span>{t('settings.mcp.tabMarket')}</span>
              <span className="font-mono text-micro opacity-70 tabular-nums">
                {marketItems.length}
              </span>
            </TabsTrigger>
          </TabsList>

          {activeTab === 'installed' && mcp.servers.length > 0 ? (
            <div className="relative w-full sm:w-56">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
              <Input
                size="sm"
                data-testid="mcp-installed-search"
                value={installedQuery}
                onChange={(e) => setInstalledQuery(e.target.value)}
                placeholder={t('settings.mcp.searchInstalled')}
                aria-label={t('settings.mcp.searchInstalled')}
                className="pl-8 text-body-sm"
              />
            </div>
          ) : null}

          {activeTab === 'market' ? (
            <div className="inline-flex h-8 items-center gap-0.5 rounded-lg border border-line/65 bg-field/55 px-1 dark:bg-surface/65 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="mcp-market-open-home"
                className="font-mono text-ink-2 hover:text-ink"
                onClick={() => postToHost({ type: 'openExternal', payload: { url: 'https://mcpmarket.com/zh' } })}
              >
                <GlobeIcon className="size-3" />
                <span>mcpmarket.com</span>
                <ExternalLinkIcon className="size-2.5 opacity-70" />
              </Button>
              {marketSource && !marketLoading ? (
                <>
                  <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
                  <span className="inline-flex items-center gap-1.5 px-2 text-caption" title={mcp.market?.error}>
                    <span
                      aria-hidden="true"
                      className={cn(
                        'size-1.5 shrink-0 rounded-full',
                        marketSource === 'online' ? 'bg-green' : 'bg-ink-4',
                      )}
                    />
                    <span
                      data-testid="mcp-market-source"
                      className={cn(marketSource === 'online' ? 'text-green' : 'text-ink-3')}
                    >
                      {marketSource === 'online'
                        ? t('settings.market.sourceOnline')
                        : t('settings.market.sourceFallback')}
                    </span>
                  </span>
                </>
              ) : null}
              <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-ink-2 hover:text-ink"
                disabled={marketLoading}
                data-testid="mcp-market-refresh"
                onClick={() => {
                  const q = marketQuery.trim();
                  postToHost({ type: 'fetchMcpMarket', payload: { ...(q ? { query: q } : {}), force: true } });
                }}
              >
                {marketLoading ? <SpinnerIcon className="size-3.5" /> : <RefreshIcon className="size-3.5" />}
                <span>{t('settings.market.refresh')}</span>
              </Button>
            </div>
          ) : null}
        </div>

        {/* 视图 1：已安装（V2 精修双列 Bento 服务器卡片） */}
        <TabsContent value="installed" className="mt-0" data-testid="mcp-panel-installed">
          {mcp.servers.length === 0 ? (
            <div
              className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-line/75 bg-field/40 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
              data-testid="mcp-empty"
            >
              <span>{t('settings.mcp.empty')}</span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => setActiveTab('market')}
              >
                <SparklesIcon className="size-3" />
                <span>{t('settings.mcp.tabMarket')}</span>
              </Button>
            </div>
          ) : filteredInstalled.length === 0 ? (
            <div
              className="rounded-2xl border border-line/65 bg-field/40 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
              data-testid="mcp-search-empty"
            >
              {t('settings.mcp.searchEmpty')}
            </div>
          ) : (
            <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2" data-testid="mcp-installed-grid">
              {filteredInstalled.map((server) => (
                <McpServerCard
                  key={server.id}
                  agents={agents}
                  openEdit={openEdit}
                  toggleServerEnabled={toggleServerEnabled}
                  setServerAgents={setServerAgents}
                  deleteServer={deleteServer}
                  onProbe={(id) => postToHost({ type: 'probeMcpServers', payload: { id } })}
                  onStartOAuth={(id) => postToHost({ type: 'startMcpOAuth', payload: { id } })}
                  onCancelOAuth={(id) => postToHost({ type: 'cancelMcpOAuth', payload: { id } })}
                  onRevokeOAuth={(id) => postToHost({ type: 'revokeMcpOAuth', payload: { id } })}
                  oauthProgress={mcp.oauthProgress}
                  status={mcp.statuses?.[server.id]}
                  server={server}
                />
              ))}
            </div>
          )}
        </TabsContent>

        {/* 视图 2：MCP 市场（V2 精修搜索/分类 + 双列 Bento 卡片） */}
        <TabsContent value="market" className="mt-0" data-testid="mcp-panel-market">
          <div className="flex flex-col gap-3.5">
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
              <Input
                size="sm"
                data-testid="mcp-market-search"
                value={marketQuery}
                onChange={(e) => setMarketQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    const q = marketQuery.trim();
                    postToHost({ type: 'fetchMcpMarket', payload: { ...(q ? { query: q } : {}), force: true } });
                  }
                }}
                placeholder={t('settings.mcp.market.searchPlaceholder')}
                aria-label={t('settings.mcp.market.searchPlaceholder')}
                className="pl-8 text-body-sm"
              />
            </div>
            {marketSource === 'fallback' && !marketLoading && mcp.market?.error ? (
              <div className="truncate px-1 text-caption text-ink-3" data-testid="mcp-market-error">
                {mcp.market.error}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5">
              {MCP_MARKET_CATEGORIES.map((cat) => {
                const active = marketCategory === cat.id;
                return (
                  <Button
                    key={cat.id}
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid={`mcp-market-cat-${cat.id}`}
                    onClick={() => setMarketCategory(cat.id)}
                    className={cn(
                      'rounded-full px-3',
                      active
                        ? 'bg-accent-tint font-medium text-accent-ink ring-1 ring-inset ring-brand/35 hover:bg-accent-tint hover:text-accent-ink'
                        : 'bg-field/55 text-ink-3 ring-1 ring-inset ring-line/60 hover:bg-field/85 hover:text-ink dark:bg-surface/65',
                    )}
                  >
                    {t(cat.labelKey)}
                  </Button>
                );
              })}
            </div>

            {filteredMarket.length === 0 ? (
              <div className="rounded-2xl border border-line/65 bg-field/40 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45">
                {t('settings.mcp.market.empty')}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="mcp-market-grid">
                {filteredMarket.map((entry) => {
                  const installed =
                    installedServerKeys.has(entry.id.toLowerCase()) ||
                    installedServerKeys.has(entry.name.toLowerCase());
                  const catLabelKey = MCP_MARKET_CATEGORY_LABEL_KEY[entry.category];
                  const sourceMeta = entry.author ? `@${entry.author}` : entry.npmPackage ?? '';

                  return (
                    <div
                      key={entry.id}
                      role="button"
                      tabIndex={0}
                      data-testid={`mcp-market-item-${entry.id}`}
                      onClick={() => requestMcpMarketDetail(entry)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          requestMcpMarketDetail(entry);
                        }
                      }}
                      className={cn(
                        'flex cursor-pointer flex-col justify-between gap-3 rounded-2xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40',
                        installed
                          ? 'border-green/30 bg-field/60 hover:border-green/45 dark:bg-surface/70'
                          : 'border-line/75 bg-field/55 hover:border-line-strong hover:bg-field/80 dark:bg-surface/65 dark:hover:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]',
                      )}
                      style={
                        installed
                          ? {
                              backgroundImage:
                                'radial-gradient(ellipse 65% 85% at 100% 0%, color-mix(in srgb, var(--green) 10%, transparent) 0%, transparent 72%)',
                            }
                          : undefined
                      }
                    >
                      <div className="min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-body-sm font-semibold text-ink">
                            {entry.name}
                          </span>
                          <div className="flex shrink-0 items-center gap-1.5 font-mono text-micro tabular-nums">
                            {entry.stars !== undefined && entry.stars > 0 ? (
                              <span className="inline-flex items-center rounded-full bg-canvas/80 px-2 py-0.5 text-ink-3 ring-1 ring-inset ring-line/55 dark:bg-page/60">
                                ★ {formatStars(entry.stars)}
                              </span>
                            ) : null}
                            <span
                              className={cn(
                                'inline-flex items-center rounded-md px-1.5 py-0.5 uppercase ring-1 ring-inset',
                                entry.transport !== 'stdio'
                                  ? 'bg-accent-tint font-medium text-accent-ink ring-brand/30'
                                  : 'bg-canvas/80 text-ink-3 ring-line/55 dark:bg-page/60',
                              )}
                            >
                              {entry.transport}
                            </span>
                          </div>
                        </div>
                        <p className="mt-1.5 mb-0 line-clamp-2 text-caption leading-relaxed text-ink-2">
                          {locale === 'en'
                            ? (entry.descEn ?? entry.description)
                            : (entry.descZh ?? entry.description)}
                        </p>
                      </div>

                      <div className="flex items-center justify-between gap-2 border-t border-line/50 pt-2.5">
                        <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-mono text-micro text-ink-3">
                          {sourceMeta ? <span className="truncate">{sourceMeta}</span> : null}
                          {entry.version ? (
                            <>
                              {sourceMeta ? <span aria-hidden="true">·</span> : null}
                              <span className="shrink-0">v{entry.version}</span>
                            </>
                          ) : null}
                          {catLabelKey ? (
                            <>
                              {sourceMeta || entry.version ? <span aria-hidden="true">·</span> : null}
                              <span className="shrink-0 font-sans text-ink-3/90">{t(catLabelKey)}</span>
                            </>
                          ) : null}
                        </span>
                        {installed ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-md bg-green-tint/55 px-2 py-0.5 text-micro font-medium text-green ring-1 ring-inset ring-green/25">
                            <CheckIcon className="size-3" />
                            <span>{t('settings.mcp.market.installed')}</span>
                          </span>
                        ) : (
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            className="shrink-0"
                            data-testid={`mcp-market-install-${entry.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              installFromMarket(entry);
                            }}
                          >
                            {entry.needsConfig ? (
                              <SlidersIcon className="size-3" />
                            ) : (
                              <DownloadIcon className="size-3" />
                            )}
                            <span>
                              {entry.needsConfig
                                ? t('settings.mcp.market.configure')
                                : t('settings.mcp.market.install')}
                            </span>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </TabsContent>
      </Tabs>

      {/* 新增 / 编辑 MCP 服务器弹窗 */}
      <McpFormDialog agents={agents} form={form} setForm={setForm} formError={formError} showJsonPaste={showJsonPaste} setShowJsonPaste={setShowJsonPaste} jsonText={jsonText} setJsonText={setJsonText} closeForm={closeForm} applyPastedJson={applyPastedJson} submitForm={submitForm} />

      {/* 从各 Agent 配置导入弹窗 */}
      <McpImportDialog agents={agents} mcp={mcp} importOpen={importOpen} setImportOpen={setImportOpen} selectedCandidateKeys={selectedCandidateKeys} setSelectedCandidateKeys={setSelectedCandidateKeys} importAgents={importAgents} setImportAgents={setImportAgents} toggleCandidate={toggleCandidate} candidates={candidates} selectedCandidates={selectedCandidates} submitImport={submitImport} />

      {/* MCP 市场服务器详情弹窗 */}
      <McpMarketDetailDialog
        detail={mcpMarketDetail}
        installed={Boolean(
          mcpMarketDetail &&
            (installedServerKeys.has(mcpMarketDetail.id.toLowerCase()) ||
              installedServerKeys.has(mcpMarketDetail.name.toLowerCase())),
        )}
        onClose={closeMcpMarketDetail}
        onInstall={installFromDetail}
      />
    </div>
  );
}
