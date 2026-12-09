import type { NodeEnvState } from '@harness-deck/shared';
import type { MessageKey } from '../../../i18n.ts';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { ErrorIcon, GlobeIcon, NodeJsIcon, NpmIcon, RefreshIcon, SpinnerIcon } from '../../icons.tsx';
import { Button } from '@/components/ui/button';

export const NODE_DOWNLOAD_URL = 'https://nodejs.org/';

export function NodeEnvBanner({
  nodeEnv,
  onRefresh,
  variant = 'card',
}: {
  readonly nodeEnv?: NodeEnvState;
  readonly onRefresh?: () => void;
  readonly variant?: 'card' | 'inline';
}) {
  const t = useT();
  const refresh = onRefresh ?? (() => postToHost({ type: 'checkBackendEnv', payload: {} }));

  if (!nodeEnv || !nodeEnv.checked) {
    if (variant === 'inline') {
      return (
        <div
          className="inline-flex h-8 min-w-0 items-center gap-2 rounded-lg border border-line/65 bg-field/55 pr-1 pl-2.5 text-caption text-ink-3 dark:bg-surface/65"
          data-testid="node-env-checking"
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <SpinnerIcon className="size-3 shrink-0" />
            <span className="truncate">{t('settings.node.checking')}</span>
          </span>
          <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 text-ink-3 hover:text-ink"
            data-testid="settings-refresh-env"
            title={t('settings.refresh')}
            aria-label={t('settings.refresh')}
            onClick={refresh}
          >
            <RefreshIcon className="size-3.5" />
          </Button>
        </div>
      );
    }
    return (
      <div
        className="flex items-center justify-between gap-3 rounded-2xl bg-field/45 px-4 py-2.5 text-body-sm text-ink-3 dark:bg-surface/50"
        data-testid="node-env-checking"
      >
        <div className="flex items-center gap-2">
          <SpinnerIcon className="size-3.5" />
          <span>{t('settings.node.checking')}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="settings-refresh-env"
          title={t('settings.refresh')}
          aria-label={t('settings.refresh')}
          onClick={refresh}
        >
          <RefreshIcon className="size-3.5 text-ink-3" />
        </Button>
      </div>
    );
  }

  if (!nodeEnv.hasNode || !nodeEnv.hasNpm) {
    const msgKey: MessageKey =
      !nodeEnv.hasNode && !nodeEnv.hasNpm
        ? 'settings.node.missingBoth'
        : !nodeEnv.hasNode
          ? 'settings.node.missingNode'
          : 'settings.node.missingNpm';
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-orange/25 bg-orange-tint px-4 py-3 text-body-sm"
        role="alert"
        data-testid="node-env-missing"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2 leading-snug text-ink">
          <ErrorIcon className="mt-0.5 size-3.5 shrink-0 text-orange" />
          <span>{t(msgKey)}</span>
        </div>
        <div className="flex shrink-0 flex-wrap gap-1.5">
          <Button
            type="button"
            size="sm"
            data-testid="install-node-btn"
            onClick={() => postToHost({ type: 'openExternal', payload: { url: NODE_DOWNLOAD_URL } })}
          >
            <GlobeIcon className="size-3.5" />
            <span>{t('settings.node.install')}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="settings-refresh-env"
            onClick={refresh}
          >
            <RefreshIcon className="size-3.5" />
            <span>{t('settings.refresh')}</span>
          </Button>
        </div>
      </div>
    );
  }

  if (variant === 'inline') {
    const nodeVer = nodeEnv.nodeVersion ?? '';
    const npmVer = nodeEnv.npmVersion ?? '';
    return (
      <div
        className="inline-flex h-8 min-w-0 items-center gap-2 rounded-lg border border-line/65 bg-field/55 pr-1 pl-2.5 dark:bg-surface/65 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
        title={t('settings.node.ready', nodeVer, npmVer)}
        data-testid="node-env-ok"
      >
        <span
          className="inline-flex items-center gap-1.5 text-caption leading-none"
          title={`Node.js ${nodeVer}`}
        >
          <NodeJsIcon className="size-3.5 shrink-0" />
          <span className="font-mono font-medium text-ink tabular-nums">{nodeVer}</span>
        </span>
        {npmVer ? (
          <>
            <span className="h-3 w-px shrink-0 bg-line/70" aria-hidden="true" />
            <span
              className="inline-flex items-center gap-1.5 text-caption leading-none"
              title={`npm ${npmVer}`}
            >
              <NpmIcon className="size-3.5 shrink-0 rounded-[2px]" />
              <span className="font-mono text-ink-2 tabular-nums">{npmVer}</span>
            </span>
          </>
        ) : null}
        <span className="h-3.5 w-px shrink-0 bg-line/70" aria-hidden="true" />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-ink-3 hover:text-ink"
          data-testid="settings-refresh-env"
          title={t('settings.refresh')}
          aria-label={t('settings.refresh')}
          onClick={refresh}
        >
          <RefreshIcon className="size-3.5" />
        </Button>
      </div>
    );
  }

  const nodeVer = nodeEnv.nodeVersion ?? '';
  const npmVer = nodeEnv.npmVersion ?? '';
  return (
    <div
      className="flex items-center justify-between gap-3 rounded-2xl bg-field/45 px-4 py-2.5 text-body-sm text-ink-2 dark:bg-surface/50"
      title={t('settings.node.ready', nodeVer, npmVer)}
      data-testid="node-env-ok"
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="inline-flex items-center gap-1.5 text-caption leading-none" title={`Node.js ${nodeVer}`}>
          <NodeJsIcon className="size-3.5 shrink-0" />
          <span className="font-mono font-medium text-ink tabular-nums">{nodeVer}</span>
        </span>
        {npmVer ? (
          <>
            <span className="h-3 w-px shrink-0 bg-line/70" aria-hidden="true" />
            <span className="inline-flex items-center gap-1.5 text-caption leading-none" title={`npm ${npmVer}`}>
              <NpmIcon className="size-3.5 shrink-0 rounded-[2px]" />
              <span className="font-mono text-ink-2 tabular-nums">{npmVer}</span>
            </span>
          </>
        ) : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0 text-ink-3 hover:text-ink"
        data-testid="settings-refresh-env"
        title={t('settings.refresh')}
        aria-label={t('settings.refresh')}
        onClick={refresh}
      >
        <RefreshIcon className="size-3.5" />
      </Button>
    </div>
  );
}
