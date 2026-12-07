import { useMemo, useState } from 'react';
import type { BackendView, McpServerConfig, McpServerStatusView } from '@harness-deck/shared';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeIcon,
  MoreIcon,
  PencilIcon,
  RefreshIcon,
  SearchIcon,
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

export function McpServerCard({
  agents,
  openEdit,
  toggleServerEnabled,
  setServerAgents,
  deleteServer,
  onProbe,
  status,
  server,
}: {
  agents: readonly Pick<BackendView, 'id' | 'name'>[];
  openEdit: (server: McpServerConfig) => void;
  toggleServerEnabled: (server: McpServerConfig, enabled: boolean) => void;
  setServerAgents: (server: McpServerConfig, nextAgents: string[]) => void;
  deleteServer: (id: string) => void;
  onProbe: (id: string) => void;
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

  const metaParts: string[] = [server.transport.toUpperCase()];
  if (server.importedFrom) metaParts.push(t('settings.mcp.importedFrom', server.importedFrom));
  if (envCount > 0) metaParts.push(t('settings.mcp.envCount', envCount));
  if (headerCount > 0) metaParts.push(t('settings.mcp.headerCount', headerCount));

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
          label: t('settings.mcp.status.connecting'),
          title: t('settings.mcp.status.connecting'),
        };
      case 'error':
        return {
          dotCls: 'bg-red',
          textCls: 'text-red',
          label: t('settings.mcp.status.error'),
          title: status?.error || t('settings.mcp.status.error'),
        };
      case 'disabled':
        return {
          dotCls: 'bg-ink-4',
          textCls: 'text-ink-3',
          label: t('settings.mcp.status.disabled'),
          title: t('settings.mcp.status.disabled'),
        };
      default:
        return {
          dotCls: 'bg-ink-4',
          textCls: 'text-ink-3',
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
        'gap-0 overflow-hidden rounded-2xl border-0 bg-field/55 py-0 shadow-none transition-opacity dark:bg-surface/65',
        server.enabled ? '' : 'opacity-65',
      )}
      data-testid={`mcp-server-${server.id}`}
    >
      <div className="flex items-start justify-between gap-3 px-4 py-3.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <div
            className={cn(
              'mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-xl',
              isRemote
                ? 'bg-accent-tint/70 text-accent-ink'
                : 'bg-canvas/85 text-ink-2 dark:bg-page/55',
            )}
            aria-hidden="true"
          >
            {isRemote ? <GlobeIcon className="size-3.5" /> : <TerminalIcon className="size-3.5" />}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="truncate font-mono text-[13.5px] font-semibold text-ink">
                {server.name}
              </span>
              <span
                data-testid={`mcp-status-${server.id}`}
                data-status={effectiveStatus}
                title={statusMeta.title}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-full bg-canvas/80 px-2 py-0.5 text-[11px] leading-none font-medium dark:bg-page/55',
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
                  <span className="font-mono text-[10px] text-ink-3 tabular-nums">
                    {status.latencyMs}ms
                  </span>
                ) : null}
              </span>
              <span className="truncate font-mono text-[11px] text-ink-3">
                {metaParts.join(' · ')}
              </span>
            </div>

            {summary ? (
              <div
                className="mt-0.5 truncate font-mono text-[11.5px] text-ink-3"
                title={summary}
              >
                {summary}
              </div>
            ) : null}

            {effectiveStatus === 'error' && status?.error ? (
              <div
                data-testid={`mcp-error-${server.id}`}
                className="mt-1.5 rounded-lg bg-red-tint/65 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed break-all text-red"
              >
                {status.error}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={isConnecting}
            data-testid={`probe-mcp-${server.id}`}
            aria-label={t('settings.mcp.testConnection')}
            title={t('settings.mcp.testConnection')}
            onClick={() => onProbe(server.id)}
            className="shrink-0 text-ink-2 hover:text-ink"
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
                size="icon-sm"
                className="shrink-0 text-ink-2 hover:text-ink"
                data-testid={`mcp-actions-${server.id}`}
                aria-label={t('common.moreActions')}
                title={t('common.moreActions')}
              >
                <MoreIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-40">
              <DropdownMenuItem
                className="gap-2 text-[12.5px]"
                disabled={isConnecting}
                onSelect={() => onProbe(server.id)}
              >
                <RefreshIcon className="size-3.5 text-ink-2" />
                <span>{t('settings.mcp.testConnection')}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                className="gap-2 text-[12.5px]"
                data-testid={`edit-mcp-${server.id}`}
                onSelect={() => openEdit(server)}
              >
                <PencilIcon className="size-3.5 text-ink-2" />
                <span>{t('common.edit')}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                className="gap-2 text-[12.5px]"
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

      <div className="mx-4 flex flex-wrap items-center justify-between gap-2 border-t border-line/55 py-3">
        <AgentMultiSelect
          agents={agents}
          value={server.agents}
          variant="icon"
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
          className="shrink-0 gap-1 text-[11.5px] text-ink-2 hover:text-ink"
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
          className="mx-4 mb-3.5 overflow-hidden rounded-xl bg-canvas/70 dark:bg-page/50"
        >
          {isConnecting && tools.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-3 py-4 text-[12px] text-ink-3">
              <SpinnerIcon className="size-3.5" />
              <span>{t('settings.mcp.toolsLoading')}</span>
            </div>
          ) : tools.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-3.5 py-3 text-[12px] text-ink-3">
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
                      className="pl-6.5 text-[11.5px]"
                    />
                  </div>
                </div>
              ) : null}

              {filteredTools.length === 0 ? (
                <div className="px-3.5 py-4 text-center text-[12px] text-ink-3">
                  {t('settings.mcp.toolsNoMatch')}
                </div>
              ) : (
                <div className="max-h-64 divide-y divide-line/45 overflow-y-auto px-3.5">
                  {filteredTools.map((tool) => (
                    <div key={tool.name} className="py-2.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-mono text-[12px] font-medium text-ink">
                          {tool.name}
                        </span>
                        {tool.inputParams && tool.inputParams.length > 0 ? (
                          <span className="font-mono text-[10.5px] text-ink-3">
                            ({tool.inputParams.join(', ')})
                          </span>
                        ) : null}
                      </div>
                      {tool.description ? (
                        <p
                          className="mt-0.5 mb-0 line-clamp-2 text-[11.5px] leading-relaxed text-ink-2"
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
