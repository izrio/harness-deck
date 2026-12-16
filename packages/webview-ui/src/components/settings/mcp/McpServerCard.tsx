/**
 * 已安装 MCP 服务器行组件（对齐 Kettu Installed `.mx-row` 分组行列表规范）：
 * - 左侧 40×40 品牌/专属图标块 + 中间名称/连接状态/协议/命令摘要 + 右侧查看工具、刷新探测、启用开关与操作菜单；
 * - 默认全部智能体均可使用，不展示按智能体勾选栏；
 * - OAuth 授权进度、错误详情与工具目录列表折叠在行下方按需展开。
 */
import { useMemo, useState } from 'react';
import type { McpOAuthProgressView, McpServerConfig, McpServerStatusView } from '@harness-deck/shared';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  KeyIcon,
  MoreIcon,
  PencilIcon,
  RefreshIcon,
  SearchIcon,
  ShieldCheckIcon,
  SpinnerIcon,
  ToolIcon,
  TrashIcon,
} from '../../icons.tsx';
import { MarketItemTile } from '../../workbench/marketplace/MarketItemTile.tsx';
import { Button } from '@/components/ui/button';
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
  openEdit,
  toggleServerEnabled,
  deleteServer,
  onProbe,
  onStartOAuth,
  onCancelOAuth,
  onRevokeOAuth,
  oauthProgress,
  status,
  server,
}: {
  openEdit: (server: McpServerConfig) => void;
  toggleServerEnabled: (server: McpServerConfig, enabled: boolean) => void;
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

  const summary = serverSummary(server);
  const isRemote = server.transport !== 'stdio';
  const envCount = server.transport === 'stdio' && server.env ? Object.keys(server.env).length : 0;
  const headerCount = server.transport !== 'stdio' && server.headers ? Object.keys(server.headers).length : 0;

  const effectiveStatus = !server.enabled ? 'disabled' : (status?.status ?? 'idle');
  const isConnecting = effectiveStatus === 'connecting';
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
          pillCls: 'bg-green-tint/70 ring-green/25',
          label: t('settings.mcp.status.connected'),
          title:
            status?.latencyMs !== undefined
              ? `${t('settings.mcp.status.connected')} · ${status.latencyMs}ms`
              : t('settings.mcp.status.connected'),
        };
      case 'connecting':
        return {
          dotCls: 'bg-brand',
          textCls: 'text-accent-ink',
          pillCls: 'bg-accent-tint/70 ring-brand/25',
          label: t('settings.mcp.status.connecting'),
          title: t('settings.mcp.status.connecting'),
        };
      case 'auth_required':
        return {
          dotCls: 'bg-orange',
          textCls: 'text-orange',
          pillCls: 'bg-orange-tint/70 ring-orange/25',
          label: t('settings.mcp.status.authRequired'),
          title: status?.error ?? t('settings.mcp.status.authRequired'),
        };
      case 'error':
        return {
          dotCls: 'bg-red',
          textCls: 'text-red',
          pillCls: 'bg-red-tint/70 ring-red/25',
          label: t('settings.mcp.status.error'),
          title: status?.error ?? t('settings.mcp.status.error'),
        };
      case 'disabled':
        return {
          dotCls: 'bg-ink-4',
          textCls: 'text-ink-3',
          pillCls: 'bg-canvas/70 ring-line/50 dark:bg-page/55',
          label: t('settings.mcp.status.disabled'),
          title: t('settings.mcp.status.disabled'),
        };
      default:
        return {
          dotCls: 'bg-ink-3/65',
          textCls: 'text-ink-3',
          pillCls: 'bg-canvas/70 ring-line/50 dark:bg-page/55',
          label: t('settings.mcp.status.idle'),
          title: t('settings.mcp.status.idle'),
        };
    }
  })();

  const secondaryMeta: string[] = [];
  if (envCount > 0) secondaryMeta.push(t('settings.mcp.envCount', envCount));
  if (headerCount > 0) secondaryMeta.push(t('settings.mcp.headerCount', headerCount));
  if (server.importedFrom) secondaryMeta.push(t('settings.mcp.importedFrom', server.importedFrom));

  const handleToggleTools = () => {
    const nextOpen = !toolsOpen;
    setToolsOpen(nextOpen);
    if (nextOpen && !isConnecting && status?.status !== 'connected') {
      onProbe(server.id);
    }
  };

  return (
    <div
      className={cn(
        'flex flex-col gap-2.5 px-4 py-3 transition-colors duration-150 hover:bg-hover/40',
        !server.enabled && 'opacity-65',
      )}
      data-testid={`mcp-server-${server.id}`}
    >
      {/* 主行：图标 + 名称/状态/命令摘要 + 查看工具/探测/开关/菜单 */}
      <div className="flex items-center gap-3">
        <MarketItemTile
          kind="mcp"
          id={server.id}
          name={server.name}
          {...(server.url ? { url: server.url } : {})}
          size="md"
        />

        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span
              className="truncate text-[14px] leading-5 font-medium text-ink"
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
                <span className="font-mono text-micro opacity-75 tabular-nums">{status.latencyMs}ms</span>
              ) : null}
            </span>
            <span className="inline-flex shrink-0 items-center rounded bg-canvas/80 px-1.5 py-0.5 font-mono text-micro leading-none text-ink-3 uppercase dark:bg-page/60">
              {server.transport}
            </span>
            {isRemote && status?.oauthAuthorized ? (
              <span
                data-testid={`mcp-oauth-badge-${server.id}`}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-green-tint/55 px-1.5 py-0.5 text-micro leading-none font-medium text-green"
              >
                <ShieldCheckIcon className="size-3" />
                <span>{t('settings.mcp.oauth.authorized')}</span>
              </span>
            ) : null}
          </div>

          <div className="flex min-w-0 items-center gap-1.5 text-caption leading-4.5 text-ink-3">
            {summary ? (
              <span className="truncate font-mono" title={summary}>
                {summary}
              </span>
            ) : null}
            {secondaryMeta.map((item) => (
              <span key={item} className="shrink-0">
                {summary ? <span className="mr-1.5 text-ink-3/60">·</span> : null}
                {item}
              </span>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {isRemote && effectiveStatus === 'auth_required' && onStartOAuth ? (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              data-testid={`mcp-oauth-cta-${server.id}`}
              onClick={() => onStartOAuth(server.id)}
              className="gap-1"
            >
              <KeyIcon className="size-3" />
              <span>{t('settings.mcp.oauth.authorize')}</span>
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid={`mcp-tools-toggle-${server.id}`}
              aria-expanded={toolsOpen}
              onClick={handleToggleTools}
              className="hidden shrink-0 gap-1 text-caption text-ink-3 hover:text-ink sm:inline-flex"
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
          )}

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
                onSelect={handleToggleTools}
              >
                <ToolIcon className="size-3.5 text-ink-2" />
                <span>
                  {status?.status === 'connected' || tools.length > 0
                    ? t('settings.mcp.toolsCount', tools.length)
                    : t('settings.mcp.toolsInspect')}
                </span>
              </DropdownMenuItem>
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
                  <span>
                    {status?.oauthAuthorized
                      ? t('settings.mcp.oauth.reauthorize')
                      : t('settings.mcp.oauth.authorize')}
                  </span>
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

      {/* 副面板：OAuth 进度 / 错误信息 / 展开工具清单（与文字左对齐） */}
      {isRemote && oauthProgress && oauthProgress.serverId === server.id && oauthProgress.phase !== 'done' ? (
        <div
          data-testid={`mcp-oauth-progress-${server.id}`}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-accent-tint/55 px-3 py-2 text-caption text-ink sm:ml-[52px]"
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
                onClick={() => postToHost({ type: 'openExternal', payload: { url: oauthProgress.authUrl! } })}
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

      {effectiveStatus === 'error' && status?.error ? (
        <div
          data-testid={`mcp-error-${server.id}`}
          className="rounded-xl bg-red-tint/60 px-3 py-1.5 font-mono text-caption leading-relaxed break-all text-red sm:ml-[52px]"
        >
          {status.error}
        </div>
      ) : null}

      {toolsOpen ? (
        <div
          data-testid={`mcp-tools-panel-${server.id}`}
          className="overflow-hidden rounded-xl bg-canvas/75 sm:ml-[52px] dark:bg-page/55"
        >
          {isConnecting && tools.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-3 py-4 text-body-sm text-ink-3">
              <SpinnerIcon className="size-3.5" />
              <span>{t('settings.mcp.toolsLoading')}</span>
            </div>
          ) : tools.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-3.5 py-3 text-body-sm text-ink-3">
              <span>
                {status?.status === 'connected' ? t('settings.mcp.toolsEmpty') : t('settings.mcp.toolsNotChecked')}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isConnecting}
                onClick={() => onProbe(server.id)}
                className="shrink-0 text-ink-2 hover:text-ink"
              >
                <RefreshIcon className="size-3" />
                <span>{t('settings.mcp.testConnection')}</span>
              </Button>
            </div>
          ) : (
            <div className="flex flex-col">
              {tools.length > 6 ? (
                <div className="border-b border-line/45 px-2.5 py-2">
                  <div className="relative">
                    <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                    <Input
                      size="xs"
                      value={toolQuery}
                      onChange={(e) => setToolQuery(e.target.value)}
                      placeholder={t('settings.mcp.toolsSearchPlaceholder')}
                      className="pl-7.5"
                    />
                  </div>
                </div>
              ) : null}
              <div className="max-h-60 divide-y divide-line/40 overflow-y-auto px-3">
                {filteredTools.map((tool) => (
                  <div key={tool.name} className="flex flex-col gap-0.5 py-2">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="font-mono text-caption font-medium text-ink">{tool.name}</span>
                      {tool.inputParams && tool.inputParams.length > 0 ? (
                        <span className="font-mono text-micro text-ink-3">({tool.inputParams.join(', ')})</span>
                      ) : null}
                    </div>
                    {tool.description ? (
                      <p className="m-0 text-caption leading-4.5 text-ink-2">{tool.description}</p>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
