import type { BackendView, McpServerConfig } from '@harness-deck/shared';
import { GlobeIcon, MoreIcon, PencilIcon, TerminalIcon, TrashIcon } from '../../icons.tsx';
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
  server,
}: {
  agents: readonly Pick<BackendView, 'id' | 'name'>[];
  openEdit: (server: McpServerConfig) => void;
  toggleServerEnabled: (server: McpServerConfig, enabled: boolean) => void;
  setServerAgents: (server: McpServerConfig, nextAgents: string[]) => void;
  deleteServer: (id: string) => void;
  server: McpServerConfig;
}) {
  const t = useT();
  const envCount = server.env ? Object.keys(server.env).length : 0;
  const headerCount = server.headers ? Object.keys(server.headers).length : 0;
  const summary = serverSummary(server);
  const isRemote = server.transport !== 'stdio';

  const metaParts: string[] = [server.transport.toUpperCase()];
  if (server.importedFrom) metaParts.push(t('settings.mcp.importedFrom', server.importedFrom));
  if (envCount > 0) metaParts.push(t('settings.mcp.envCount', envCount));
  if (headerCount > 0) metaParts.push(t('settings.mcp.headerCount', headerCount));

  return (
    <Card
      className={cn(
        'gap-0 overflow-hidden rounded-2xl border-0 bg-field/55 py-0 shadow-none transition-opacity dark:bg-surface/65',
        server.enabled ? '' : 'opacity-60',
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
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="truncate font-mono text-[13.5px] font-semibold text-ink">
                {server.name}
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
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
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
            <DropdownMenuContent align="end" className="min-w-36">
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

      <div className="mx-4 border-t border-line/55 py-3">
        <AgentMultiSelect
          agents={agents}
          value={server.agents}
          variant="icon"
          ariaLabel={t('settings.mcp.agentsLabel')}
          testIdPrefix={`mcp-agent-${server.id}`}
          emptyHint={t('settings.mcp.noAgentsSelected')}
          onChange={(next) => setServerAgents(server, next)}
        />
      </div>
    </Card>
  );
}
