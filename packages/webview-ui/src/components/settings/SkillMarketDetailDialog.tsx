/**
 * 技能市场详情弹窗：
 * 点击 skills.sh 技能卡片后按需拉取完整 SKILL.md 文档、安装命令与仓库链接，支持直接一键安装。
 */
import { useState } from 'react';
import { copyTextToClipboard } from '../../lib/clipboard.ts';
import type { SkillMarketDetail } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useT } from '../../i18n.ts';
import { postToHost } from '../../vscode.ts';
import { ValuePill } from '../beautifului/index.ts';
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GlobeIcon,
  ShieldCheckIcon,
  SpinnerIcon,
  TerminalIcon,
} from '../icons.tsx';
import { Markdown } from '../Markdown.tsx';
import { MarketItemTile } from '../workbench/marketplace/MarketItemTile.tsx';

function formatInstallCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/u, '')}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/u, '')}k`;
  return String(count);
}

export function SkillMarketDetailDialog({
  detail,
  installed,
  installing,
  onClose,
  onInstall,
}: {
  readonly detail: SkillMarketDetail | undefined;
  readonly installed: boolean;
  readonly installing: boolean;
  readonly onClose: () => void;
  readonly onInstall: (detail: SkillMarketDetail) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const handleCopyCommand = () => {
    if (!detail) return;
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
          data-testid="skill-market-detail-dialog"
          aria-modal="true"
          className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        >
          <DialogHeader className="shrink-0 border-b border-line/60 px-5 py-4">
            <DialogTitle className="flex flex-wrap items-center gap-2 pr-6 text-heading">
              <MarketItemTile
                kind="skill"
                id={detail.id}
                name={detail.name}
                repo={detail.repo}
                description={detail.description}
                size="sm"
              />
              <span className="font-mono">/{detail.name}</span>
              {detail.isOfficial ? (
                <ValuePill tone="accent" className="gap-1 px-1.5 py-0.5 text-micro">
                  <ShieldCheckIcon className="size-3" />
                  <span>{t('settings.skills.market.officialBadge')}</span>
                </ValuePill>
              ) : null}
              {detail.installs !== undefined && detail.installs > 0 ? (
                <ValuePill tone="neutral" className="px-1.5 py-0.5 font-mono text-micro tabular-nums">
                  {t('settings.skills.market.detail.installs', formatInstallCount(detail.installs))}
                </ValuePill>
              ) : null}
            </DialogTitle>
            <DialogDescription className="mt-1 text-body-sm leading-relaxed text-ink-2">
              {detail.description}
            </DialogDescription>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="skill-detail-open-skillssh"
                onClick={() => postToHost({ type: 'openExternal', payload: { url: detail.url } })}
              >
                <GlobeIcon className="size-3" />
                <span>{t('settings.skills.market.detail.openSkillsSh')}</span>
                <ExternalLinkIcon className="size-3 text-ink-3" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                title={t('settings.skills.market.detail.openRepo')}
                aria-label={t('settings.skills.market.detail.openRepo')}
                data-testid="skill-detail-open-repo"
                onClick={() => postToHost({ type: 'openExternal', payload: { url: detail.repoUrl } })}
              >
                <GitBranchIcon className="size-3" />
                <span className="max-w-44 truncate font-mono">{detail.repo}</span>
                <ExternalLinkIcon className="size-3 text-ink-3" />
              </Button>
            </div>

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
                data-testid="skill-detail-copy-cmd"
                onClick={handleCopyCommand}
              >
                {copied ? <CheckIcon className="size-3 text-green" /> : <CopyIcon className="size-3" />}
                <span>
                  {copied
                    ? t('settings.skills.market.detail.copied')
                    : t('settings.skills.market.detail.copyCommand')}
                </span>
              </Button>
            </div>
          </DialogHeader>

          <div
            className="min-h-0 flex-1 overflow-y-auto px-5 py-4"
            data-testid="skill-market-detail-body"
          >
            {detail.loading ? (
              <div className="flex items-center justify-center gap-2 py-12 text-body-sm text-ink-3">
                <SpinnerIcon className="size-4" />
                <span>{t('settings.skills.market.detail.loading')}</span>
              </div>
            ) : detail.markdown ? (
              <Markdown text={detail.markdown} />
            ) : (
              <div className="flex flex-col gap-2 rounded-xl bg-field/55 p-4 text-body-sm leading-relaxed text-ink-2 dark:bg-page/45">
                <p className="m-0">{t('settings.skills.market.detail.noDoc')}</p>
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
              data-testid="skill-detail-close"
              onClick={onClose}
            >
              {t('common.close')}
            </Button>
            {installed ? (
              <Button type="button" variant="secondary" size="sm" disabled data-testid="skill-detail-installed">
                <CheckIcon className="size-3.5 text-green" />
                <span>{t('settings.skills.market.installed')}</span>
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={installing}
                data-testid="skill-detail-install"
                onClick={() => onInstall(detail)}
              >
                {installing ? <SpinnerIcon className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
                <span>
                  {installing ? t('settings.skills.dialog.installing') : t('settings.skills.dialog.install')}
                </span>
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
