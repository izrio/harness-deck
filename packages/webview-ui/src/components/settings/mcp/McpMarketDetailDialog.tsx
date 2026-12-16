/**
 * MCP 市场详情弹窗：
 * 点击 mcpmarket.com MCP 服务器卡片后按需拉取完整详情（mcpmarket.com 页面 + GitHub README + 工具清单），
 * 支持查看源码 / 在 mcpmarket.com 打开、复制启动命令并一键安装或打开配置弹窗。
 */
import { useState } from 'react';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import type { McpMarketDetail } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GlobeIcon,
  SlidersIcon,
  SpinnerIcon,
  TerminalIcon,
} from '../../icons.tsx';
import { Markdown } from '../../Markdown.tsx';
import { MarketItemTile } from '../../workbench/marketplace/MarketItemTile.tsx';

function formatStars(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(count);
}

export function McpMarketDetailDialog({
  detail,
  installed,
  onClose,
  onInstall,
}: {
  readonly detail: McpMarketDetail | undefined;
  readonly installed: boolean;
  readonly onClose: () => void;
  readonly onInstall: (detail: McpMarketDetail) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const handleCopyCommand = () => {
    if (!detail?.installCommand) return;
    void copyTextToClipboard(detail.installCommand).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <Dialog open={detail !== undefined} onOpenChange={(open) => !open && onClose()}>
      {detail ? (
        <DialogContent
          data-testid="mcp-market-detail-dialog"
          aria-modal="true"
          className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        >
          <DialogHeader className="shrink-0 border-b border-line/60 px-5 py-4">
            <DialogTitle className="flex flex-wrap items-center gap-2 pr-6 text-heading">
              <MarketItemTile
                kind="mcp"
                id={detail.id}
                name={detail.name}
                {...(detail.brand ? { brand: detail.brand } : {})}
                {...(detail.url ? { url: detail.url } : {})}
                description={detail.description}
                size="sm"
              />
              <span className="font-mono">{detail.name}</span>
              <ValuePill
                tone={detail.transport === 'stdio' ? 'neutral' : 'accent'}
                className="px-1.5 py-0.5 font-mono text-micro uppercase"
              >
                {detail.transport}
              </ValuePill>
              {detail.version ? (
                <ValuePill tone="neutral" className="px-1.5 py-0.5 font-mono text-micro">
                  v{detail.version}
                </ValuePill>
              ) : null}
              {detail.stars !== undefined && detail.stars > 0 ? (
                <ValuePill tone="neutral" className="px-1.5 py-0.5 font-mono text-micro tabular-nums">
                  ★ {formatStars(detail.stars)}
                </ValuePill>
              ) : null}
            </DialogTitle>
            <DialogDescription className="mt-1 text-body-sm leading-relaxed text-ink-2">
              {detail.description}
            </DialogDescription>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              {detail.slug || detail.marketUrl.startsWith('https://mcpmarket.com/') ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="mcp-detail-open-market"
                  onClick={() => postToHost({ type: 'openExternal', payload: { url: detail.marketUrl } })}
                >
                  <GlobeIcon className="size-3" />
                  <span>{t('settings.mcp.market.detail.openMarket')}</span>
                  <ExternalLinkIcon className="size-3 text-ink-3" />
                </Button>
              ) : null}
              {detail.repositoryUrl ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  title={t('settings.mcp.market.detail.openRepo')}
                  aria-label={t('settings.mcp.market.detail.openRepo')}
                  data-testid="mcp-detail-open-repo"
                  onClick={() => postToHost({ type: 'openExternal', payload: { url: detail.repositoryUrl! } })}
                >
                  <GitBranchIcon className="size-3" />
                  <span className="max-w-44 truncate font-mono">
                    {detail.repositoryUrl.replace(/^https?:\/\/github\.com\//iu, '')}
                  </span>
                  <ExternalLinkIcon className="size-3 text-ink-3" />
                </Button>
              ) : null}
              {detail.npmPackage ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-testid="mcp-detail-open-npm"
                  onClick={() =>
                    postToHost({
                      type: 'openExternal',
                      payload: { url: `https://www.npmjs.com/package/${encodeURIComponent(detail.npmPackage!)}` },
                    })
                  }
                >
                  <span className="max-w-40 truncate font-mono">{detail.npmPackage}</span>
                  <ExternalLinkIcon className="size-3 text-ink-3" />
                </Button>
              ) : null}
            </div>

            {detail.features && detail.features.length > 0 ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5" data-testid="mcp-detail-features">
                {detail.features.slice(0, 12).map((feat) => (
                  <ValuePill key={feat} tone="neutral" className="px-2 py-0.5 text-micro">
                    {feat}
                  </ValuePill>
                ))}
              </div>
            ) : null}

            {detail.installCommand ? (
              <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-field/70 px-3 py-2 dark:bg-page/55">
                <TerminalIcon className="size-3.5 shrink-0 text-ink-3" />
                <code className="min-w-0 flex-1 truncate font-mono text-caption text-ink">
                  {detail.installCommand}
                </code>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="shrink-0 text-ink-2 hover:text-ink"
                  data-testid="mcp-detail-copy-cmd"
                  onClick={handleCopyCommand}
                >
                  {copied ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                  <span>
                    {copied
                      ? t('settings.mcp.market.detail.copied')
                      : t('settings.mcp.market.detail.copyCommand')}
                  </span>
                </Button>
              </div>
            ) : null}
          </DialogHeader>

          <div
            className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
            data-testid="mcp-market-detail-body"
          >
            {detail.loading ? (
              <div className="flex items-center justify-center gap-2 py-12 text-body-sm text-ink-3">
                <SpinnerIcon className="size-4" />
                <span>{t('settings.mcp.market.detail.loading')}</span>
              </div>
            ) : detail.markdown ? (
              <Markdown text={detail.markdown} />
            ) : (
              <div className="flex flex-col gap-2 rounded-xl bg-field/55 p-4 text-body-sm leading-relaxed text-ink-2 dark:bg-page/45">
                <p className="m-0">{t('settings.mcp.market.detail.noDoc')}</p>
                {detail.error ? (
                  <p className="m-0 font-mono text-caption text-ink-3">{detail.error}</p>
                ) : null}
              </div>
            )}
          </div>

          <DialogFooter className="shrink-0 border-t border-line/60 px-5 py-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="mcp-detail-close"
              onClick={onClose}
            >
              {t('common.close')}
            </Button>
            {installed ? (
              <Button type="button" variant="secondary" size="sm" disabled data-testid="mcp-detail-installed">
                <CheckIcon className="size-3.5 text-green" />
                <span>{t('settings.mcp.market.installed')}</span>
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                data-testid="mcp-detail-install"
                onClick={() => onInstall(detail)}
              >
                {detail.needsConfig ? <SlidersIcon className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
                <span>
                  {detail.needsConfig
                    ? t('settings.mcp.market.configure')
                    : t('settings.mcp.market.install')}
                </span>
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
