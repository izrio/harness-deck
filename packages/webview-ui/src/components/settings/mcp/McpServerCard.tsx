import { useMemo, useState } from 'react';
import type { BackendView, McpOAuthProgressView, McpServerConfig, McpServerStatusView } from '@harness-deck/shared';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  KeyIcon,
  MoreIcon,
  PencilIcon,
  RefreshIcon,
  SearchIcon,
  ShieldCheckIcon,
  SpinnerIcon,
  TerminalIcon,
  ToolIcon,
  TrashIcon,
} from '../../icons.tsx';
import { AgentMultiSelect } from '../AgentMultiSelect.tsx';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '../../../lib/utils.ts';
import { serverSummary } from './mcpParsers.ts';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';

export function McpServerCard({
  agents,
  openEdit,
  toggleServerEnabled,
  setServerAgents,
  deleteServer,
  onProbe,
  onStartOAuth,
  onCancelOAuth,
  onRevokeOAuth,
  oauthProgress,
  status,
  server,
}: {
  agents: readonly Pick<BackendView, 'id' | 'name'>[];
  openEdit: (server: McpServerConfig) => void;
  toggleServerEnabled: (server: McpServerConfig, enabled: boolean) => void;
  setServerAgents: (server: McpServerConfig, nextAgents: string[]) => void;
  deleteServer: (id: string) => void;
  onProbe: (id: string) => void;
  onStartOAuth?: (id: string) => void;
  onCancelOAuth?: (id: string) => void;
  onRevokeOAuth?: (id: string) => void;
  oauthProgress?: McpOAuthProgressView;
  status?: McpServerStatusView;
  server: McpServerConfig;
}) {
  const t = useT();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolQuery, setToolQuery] = useState('');

  const envCount = server.env ? Object.keys(server.env).length : 0;
  const headerCount = server.headers ? Object.keys(server.headers).length : 0;
  const summary = serverSummary(server);
  const isRemote = server.transport !== 'stdio';

  const secondaryMeta: string[] = [];
  if (server.importedFrom) secondaryMeta.push(t('settings.mcp.importedFrom', server.importedFrom));
  if (envCount > 0) secondaryMeta.push(t('settings.mcp.envCount', envCount));
  if (headerCount > 0) secondaryMeta.push(t('settings.mcp.headerCount', headerCount));

  const isConnecting = status?.status === 'connecting';
  const effectiveStatus =
    !server.enabled && (!status || status.status === 'idle')
      ? 'disabled'
      : (status?.status ?? (server.enabled ? 'idle' : 'disabled'));
  const tools = status?.tools ?? [];

  const filteredTools = useMemo(() => {
    const q = toolQuery.trim().toLowerCase();
    if (!q) return tools;
    return tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q) ||
        (tool.description?.toLowerCase().includes(q) ?? false) ||
        (tool.inputParams?.some((p) => p.toLowerCase().includes(q)) ?? false),
    );
  }, [tools, toolQuery]);

  const statusMeta = (() => {
    switch (effectiveStatus) {
      case 'connected':
        return {
          dotCls: 'bg-green',
          textCls: 'text-green',
          pillCls: 'bg-green-tint/55 ring-green/25',
          label: t('settings.mcp.status.connected'),
          title:
            status?.latencyMs !== undefined
              ? `${t('settings.mcp.status.connected')} (${status.latencyMs}ms)`
              : t('settings.mcp.status.connected'),
        };
      case 'connecting':
        return {
          dotCls: '',
          textCls: 'text-accent-ink',
          pillCls: 'bg-accent-tint/70 ring-brand/25',
          label: t('settings.mcp.status.connecting'),
          title: t('settings.mcp.status.connecting'),
        };
      case 'auth_required':
        return {
          dotCls: 'bg-orange',
          textCls: 'text-orange',
          pillCls: 'bg-orange-tint/65 ring-orange/30',
          label: t('settings.mcp.status.authRequired'),
          title: status?.error || t('settings.mcp.status.authRequired'),
        };
      case 'error':
        return {
          dotCls: 'bg-red',
          textCls: 'text-red',
          pillCls: 'bg-red-tint/60 ring-red/25',
          label: t('settings.mcp.status.error'),
          title: status?.error || t('settings.mcp.status.error'),
        };
      case 'disabled':
        return {
          dotCls: 'bg-ink-4',
          textCls: 'text-ink-3',
          pillCls: 'bg-canvas/75 ring-line/55 dark:bg-page/55',
          label: t('settings.mcp.status.disabled'),
          title: t('settings.mcp.status.disabled'),
        };
      default:
        return {
          dotCls: 'bg-ink-4',
          textCls: 'text-ink-3',
          pillCls: 'bg-canvas/75 ring-line/55 dark:bg-page/55',
          label: t('settings.mcp.status.idle'),
          title: t('settings.mcp.status.idle'),
        };
    }
  })();

  const handleToggleTools = () => {
    const nextOpen = !toolsOpen;
    setToolsOpen(nextOpen);
    if (nextOpen && !isConnecting && status?.status !== 'connected') {
      onProbe(server.id);
    }
  };

  return (
    <Card
      className={cn(
        'flex flex-col justify-between gap-3 rounded-2xl border p-4 shadow-none transition-colors duration-150',
        !server.enabled
          ? 'border-dashed border-line/60 bg-field/30 opacity-65 dark:bg-surface/35'
          : effectiveStatus === 'error'
            ? 'border-red/35 bg-field/60 dark:bg-surface/70'
            : effectiveStatus === 'connected'
              ? 'border-green/30 bg-field/60 hover:border-green/45 dark:bg-surface/70 dark:inset-shadow-[0_1px_rgb(255_255_255/5%)]'
              : 'border-line/75 bg-field/55 hover:border-line-strong hover:bg-field/80 dark:bg-surface/65 dark:hover:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/5%)]',
      )}
      data-testid={`mcp-server-${server.id}`}
    >
      <div className="flex flex-col gap-2.5">
        {/* 卡片顶部：协议图标 + 服务器名/连接状态 + 刷新/开关/菜单 */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <div
              className={cn(
                'flex size-8 shrink-0 items-center justify-center rounded-xl ring-1 ring-inset',
                isRemote
                  ? 'bg-accent-tint/70 text-accent-ink ring-brand/25'
                  : 'bg-canvas/85 text-ink-2 ring-line/55 dark:bg-page/60',
              )}
              aria-hidden="true"
            >
              {isRemote ? <GlobeIcon className="size-3.5" /> : <TerminalIcon className="size-3.5" />}
            </div>

            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <span
                  className={cn(
                    'truncate font-mono text-body-sm leading-5 font-semibold',
                    server.enabled ? 'text-ink' : 'text-ink-2',
                  )}
                  title={server.name}
                >
                  {server.name}
                </span>
                <span
                  data-testid={`mcp-status-${server.id}`}
                  data-status={effectiveStatus}
                  title={statusMeta.title}
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-micro leading-none font-medium ring-1 ring-inset',
                    statusMeta.pillCls,
                    statusMeta.textCls,
                  )}
                >
                  {isConnecting ? (
                    <SpinnerIcon className="size-2.5 shrink-0" />
                  ) : (
                    <span className={cn('size-1.5 shrink-0 rounded-full', statusMeta.dotCls)} aria-hidden="true" />
                  )}
                  <span>{statusMeta.label}</span>
                  {effectiveStatus === 'connected' && status?.latencyMs !== undefined ? (
                    <span className="font-mono text-micro opacity-75 tabular-nums">
                      {status.latencyMs}ms
                    </span>
                  ) : null}
                </span>
              </div>

              {summary ? (
                <div
                  className="truncate font-mono text-caption leading-4 text-ink-3"
                  title={summary}
                >
                  {summary}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={isConnecting}
              data-testid={`probe-mcp-${server.id}`}
              aria-label={t('settings.mcp.testConnection')}
              title={t('settings.mcp.testConnection')}
              onClick={() => onProbe(server.id)}
              className="shrink-0 text-ink-3 hover:text-ink"
            >
              <RefreshIcon className={cn('size-3.5', isConnecting && 'spin')} />
            </Button>
            <Switch
              size="default"
              checked={server.enabled}
              aria-label={server.name}
              data-testid={`toggle-mcp-${server.id}`}
              onCheckedChange={(checked) => toggleServerEnabled(server, checked)}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="shrink-0 text-ink-3 hover:text-ink"
                  data-testid={`mcp-actions-${server.id}`}
                  aria-label={t('common.moreActions')}
                  title={t('common.moreActions')}
                >
                  <MoreIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-40">
                <DropdownMenuItem
                  className="gap-2 text-body-sm"
                  disabled={isConnecting}
                  onSelect={() => onProbe(server.id)}
                >
                  <RefreshIcon className="size-3.5 text-ink-2" />
                  <span>{t('settings.mcp.testConnection')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  className="gap-2 text-body-sm"
                  data-testid={`edit-mcp-${server.id}`}
                  onSelect={() => openEdit(server)}
                >
                  <PencilIcon className="size-3.5 text-ink-2" />
                  <span>{t('common.edit')}</span>
                </DropdownMenuItem>
                {isRemote && onStartOAuth ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`oauth-mcp-${server.id}`}
                    onSelect={() => onStartOAuth(server.id)}
                  >
                    <KeyIcon className="size-3.5 text-ink-2" />
                    <span>{status?.oauthAuthorized ? t('settings.mcp.oauth.reauthorize') : t('settings.mcp.oauth.authorize')}</span>
                  </DropdownMenuItem>
                ) : null}
                {isRemote && status?.oauthAuthorized && onRevokeOAuth ? (
                  <DropdownMenuItem
                    className="gap-2 text-body-sm"
                    data-testid={`revoke-oauth-mcp-${server.id}`}
                    onSelect={() => onRevokeOAuth(server.id)}
                  >
                    <KeyIcon className="size-3.5 text-orange" />
                    <span>{t('settings.mcp.oauth.revoke')}</span>
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  className="gap-2 text-body-sm"
                  data-testid={`delete-mcp-${server.id}`}
                  onSelect={() => deleteServer(server.id)}
                >
                  <TrashIcon className="size-3.5" />
                  <span>{t('common.delete')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* 轻量协议与来源元数据行 */}
        <div className="flex flex-wrap items-center gap-1.5 text-micro">
          <span
            className={cn(
              'inline-flex items-center rounded-md px-1.5 py-0.5 font-mono uppercase ring-1 ring-inset',
              isRemote
                ? 'bg-accent-tint font-medium text-accent-ink ring-brand/30'
                : 'bg-canvas/80 text-ink-3 ring-line/55 dark:bg-page/60',
            )}
          >
            {server.transport}
          </span>
          {secondaryMeta.map((item) => (
            <span
              key={item}
              className="inline-flex items-center rounded-md bg-canvas/80 px-1.5 py-0.5 text-ink-3 ring-1 ring-inset ring-line/50 dark:bg-page/60"
            >
              {item}
            </span>
          ))}
          {isRemote && status?.oauthAuthorized ? (
            <span
              data-testid={`mcp-oauth-badge-${server.id}`}
              className="inline-flex items-center gap-1 rounded-md bg-green-tint/55 px-1.5 py-0.5 font-medium text-green ring-1 ring-inset ring-green/25"
            >
              <ShieldCheckIcon className="size-3" />
              <span>{t('settings.mcp.oauth.authorized')}</span>
            </span>
          ) : null}
        </div>

        {isRemote && oauthProgress && oauthProgress.serverId === server.id && oauthProgress.phase !== 'done' ? (
          <div
            data-testid={`mcp-oauth-progress-${server.id}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-accent-tint/55 px-2.5 py-2 text-caption text-ink ring-1 ring-inset ring-brand/25"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {oauthProgress.phase !== 'error' ? <SpinnerIcon className="size-3.5 shrink-0 text-accent-ink" /> : null}
              <span className="truncate">
                {oauthProgress.phase === 'error'
                  ? oauthProgress.error || t('settings.mcp.oauth.failed')
                  : oauthProgress.phase === 'waiting_browser'
                    ? t('settings.mcp.oauth.waitingBrowser')
                    : oauthProgress.phase === 'exchanging'
                      ? t('settings.mcp.oauth.exchanging')
                      : t('settings.mcp.oauth.discovering')}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {oauthProgress.authUrl ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    postToHost({ type: 'openExternal', payload: { url: oauthProgress.authUrl! } })
                  }
                >
                  <ExternalLinkIcon className="size-3" />
                  <span>{t('settings.mcp.oauth.openPage')}</span>
                </Button>
              ) : null}
              {onCancelOAuth ? (
                <Button type="button" size="xs" variant="ghost" onClick={() => onCancelOAuth(server.id)}>
                  {t('common.cancel')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {isRemote && effectiveStatus === 'auth_required' && onStartOAuth ? (
          <div
            data-testid={`mcp-auth-required-${server.id}`}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-orange-tint/60 px-2.5 py-2 text-caption text-orange ring-1 ring-inset ring-orange/25"
          >
            <span className="min-w-0 flex-1">{t('settings.mcp.oauth.requiredHint')}</span>
            <Button
              type="button"
              size="xs"
              data-testid={`mcp-oauth-cta-${server.id}`}
              onClick={() => onStartOAuth(server.id)}
            >
              <KeyIcon className="size-3" />
              <span>{t('settings.mcp.oauth.authorize')}</span>
            </Button>
          </div>
        ) : null}

        {effectiveStatus === 'error' && status?.error ? (
          <div
            data-testid={`mcp-error-${server.id}`}
            className="rounded-xl bg-red-tint/60 px-2.5 py-1.5 font-mono text-caption leading-relaxed break-all text-red ring-1 ring-inset ring-red/20"
          >
            {status.error}
          </div>
        ) : null}
      </div>

      {/* 底部极细分割脚栏：去噪浮动 Agent 图标行 + 查看工具切换 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/50 pt-2.5">
        <AgentMultiSelect
          agents={agents}
          value={server.agents}
          variant="minimal"
          ariaLabel={t('settings.mcp.agentsLabel')}
          testIdPrefix={`mcp-agent-${server.id}`}
          emptyHint={t('settings.mcp.noAgentsSelected')}
          onChange={(next) => setServerAgents(server, next)}
        />

        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={`mcp-tools-toggle-${server.id}`}
          aria-expanded={toolsOpen}
          onClick={handleToggleTools}
          className="-mr-1.5 shrink-0 gap-1 text-caption text-ink-3 hover:text-ink"
        >
          <ToolIcon className="size-3 shrink-0" />
          <span className="tabular-nums">
            {status?.status === 'connected' || tools.length > 0
              ? t('settings.mcp.toolsCount', tools.length)
              : t('settings.mcp.toolsInspect')}
          </span>
          {toolsOpen ? (
            <ChevronDownIcon className="size-3 shrink-0 text-ink-3" />
          ) : (
            <ChevronRightIcon className="size-3 shrink-0 text-ink-3" />
          )}
        </Button>
      </div>

      {toolsOpen ? (
        <div
          data-testid={`mcp-tools-panel-${server.id}`}
          className="overflow-hidden rounded-xl border border-line/55 bg-canvas/75 dark:bg-page/55"
        >
          {isConnecting && tools.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-3 py-4 text-body-sm text-ink-3">
              <SpinnerIcon className="size-3.5" />
              <span>{t('settings.mcp.toolsLoading')}</span>
            </div>
          ) : tools.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-3.5 py-3 text-body-sm text-ink-3">
              <span>
                {status?.status === 'connected'
                  ? t('settings.mcp.toolsEmpty')
                  : t('settings.mcp.toolsNotChecked')}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isConnecting}
                onClick={() => onProbe(server.id)}
                className="shrink-0 text-ink-2 hover:text-ink"
              >
                <RefreshIcon className={cn('size-3', isConnecting && 'spin')} />
                <span>{t('settings.mcp.testConnection')}</span>
              </Button>
            </div>
          ) : (
            <div className="flex flex-col">
              {tools.length > 6 ? (
                <div className="border-b border-line/45 px-3 py-2">
                  <div className="relative">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-ink-3" />
                    <Input
                      size="xs"
                      data-testid={`mcp-tools-search-${server.id}`}
                      value={toolQuery}
                      onChange={(e) => setToolQuery(e.target.value)}
                      placeholder={t('settings.mcp.toolsSearchPlaceholder')}
                      aria-label={t('settings.mcp.toolsSearchPlaceholder')}
                      className="pl-6.5 text-caption"
                    />
                  </div>
                </div>
              ) : null}

              {filteredTools.length === 0 ? (
                <div className="px-3.5 py-4 text-center text-body-sm text-ink-3">
                  {t('settings.mcp.toolsNoMatch')}
                </div>
              ) : (
                <div className="max-h-64 divide-y divide-line/45 overflow-y-auto px-3.5">
                  {filteredTools.map((tool) => (
                    <div key={tool.name} className="py-2.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-mono text-body-sm font-medium text-ink">
                          {tool.name}
                        </span>
                        {tool.inputParams && tool.inputParams.length > 0 ? (
                          <span className="font-mono text-micro text-ink-3">
                            ({tool.inputParams.join(', ')})
                          </span>
                        ) : null}
                      </div>
                      {tool.description ? (
                        <p
                          className="mt-0.5 mb-0 line-clamp-2 text-caption leading-relaxed text-ink-2"
                          title={tool.description}
                        >
                          {tool.description}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      ) : null}
    </Card>
  );
}
