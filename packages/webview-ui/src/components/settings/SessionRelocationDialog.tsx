/**
 * 项目会话路径安全搬迁弹窗：
 * 支持预览搬迁影响范围（Claude Code / CodeBuddy / Halo 本地索引）、冲突检测与覆盖确认、
 * 一键执行搬迁，以及基于近期搬迁记录的一键回滚。
 */
import { useEffect, useState } from 'react';
import type { Locale, SessionRelocationTargetItem } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ValuePill } from '../beautifului/ValuePill.tsx';
import {
  AlertTriangleIcon,
  CheckIcon,
  FolderTreeIcon,
  RotateCcwIcon,
} from '../icons.tsx';
import { useT } from '../../i18n.ts';
import { useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';

let relocationReqSeq = 1;

function formatStoreLabel(store: SessionRelocationTargetItem['store']): string {
  switch (store) {
    case 'claude':
      return 'Claude Code';
    case 'codebuddy':
      return 'CodeBuddy';
    case 'halo-registry':
      return 'Halo Registry';
    case 'halo-projects':
      return 'Halo Projects';
  }
}

function formatMigratedAt(timestamp: number, locale: Locale): string {
  try {
    return new Date(timestamp).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US', {
      hour12: false,
    });
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function SessionRelocationDialog({
  open,
  onOpenChange,
  initialOldPath,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialOldPath?: string;
}) {
  const t = useT();
  const locale = useView((s) => s.locale);
  const preview = useView((s) => s.sessionRelocationPreview);
  const result = useView((s) => s.sessionRelocationResult);
  const history = useView((s) => s.providers.relocationHistory) ?? [];

  const [oldPath, setOldPath] = useState(initialOldPath ?? '');
  const [newPath, setNewPath] = useState('');
  const [overwrite, setOverwrite] = useState(false);

  useEffect(() => {
    if (open) {
      setOldPath(initialOldPath ?? '');
      setOverwrite(false);
    }
  }, [open, initialOldPath]);

  useEffect(() => {
    setOverwrite(false);
  }, [preview?.requestId]);

  const trimmedOld = oldPath.trim();
  const trimmedNew = newPath.trim();
  const pathsValid = Boolean(trimmedOld) && Boolean(trimmedNew) && trimmedOld !== trimmedNew;

  const plan = preview?.plan;
  const hasAnyConflict = Boolean(plan?.items.some((item) => item.hasConflict));
  const canExecute =
    pathsValid &&
    Boolean(plan && plan.items.length > 0) &&
    (!hasAnyConflict || overwrite);

  const handlePreview = () => {
    if (!pathsValid) return;
    postToHost({
      type: 'previewSessionRelocation',
      payload: {
        requestId: ++relocationReqSeq,
        oldPath: trimmedOld,
        newPath: trimmedNew,
      },
    });
  };

  const handleExecute = () => {
    if (!canExecute) return;
    postToHost({
      type: 'executeSessionRelocation',
      payload: {
        requestId: ++relocationReqSeq,
        oldPath: trimmedOld,
        newPath: trimmedNew,
        overwrite,
      },
    });
  };

  const handleRollback = (relocationId: string) => {
    postToHost({
      type: 'rollbackSessionRelocation',
      payload: {
        requestId: ++relocationReqSeq,
        relocationId,
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="session-relocation-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderTreeIcon className="size-4 text-accent-ink" />
            <span>{t('settings.relocation.title')}</span>
          </DialogTitle>
          <DialogDescription>{t('settings.relocation.desc')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1.5">
              <span className="text-body-sm font-medium text-ink-2">
                {t('settings.relocation.oldPath')}
              </span>
              <Input
                size="sm"
                className="font-mono text-body-sm"
                data-testid="relocation-old-path"
                value={oldPath}
                onChange={(e) => setOldPath(e.target.value)}
              />
            </label>

            <label className="flex flex-col gap-1.5">
              <span className="text-body-sm font-medium text-ink-2">
                {t('settings.relocation.newPath')}
              </span>
              <Input
                size="sm"
                className="font-mono text-body-sm"
                data-testid="relocation-new-path"
                value={newPath}
                placeholder={t('settings.relocation.newPathPlaceholder')}
                onChange={(e) => setNewPath(e.target.value)}
              />
            </label>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!pathsValid}
                data-testid="relocation-preview-btn"
                onClick={handlePreview}
              >
                <FolderTreeIcon className="size-3.5" />
                <span>{t('settings.relocation.previewBtn')}</span>
              </Button>
            </div>
          </div>

          {preview?.error ? (
            <div
              data-testid="relocation-preview-error"
              className="flex items-center gap-2 rounded-xl bg-field/60 px-3 py-2.5 text-caption text-destructive"
            >
              <AlertTriangleIcon className="size-3.5 shrink-0" />
              <span>{preview.error}</span>
            </div>
          ) : null}

          {plan ? (
            <div
              data-testid="relocation-plan"
              className="flex flex-col gap-2.5 rounded-xl bg-field/55 p-3.5 dark:bg-surface/65"
            >
              {plan.items.length === 0 ? (
                <div
                  data-testid="relocation-no-match"
                  className="text-body-sm text-ink-3"
                >
                  {t('settings.relocation.noMatch')}
                </div>
              ) : (
                <>
                  <div
                    data-testid="relocation-summary"
                    className="text-body-sm font-medium text-ink tabular-nums"
                  >
                    {t('settings.relocation.foundSessions', plan.totalSessions, plan.items.length)}
                  </div>

                  <div className="flex flex-col divide-y divide-line/55 rounded-xl bg-canvas/70 px-3 dark:bg-page/50">
                    {plan.items.map((item) => (
                      <div
                        key={`${item.store}:${item.sourcePath}`}
                        data-testid={`relocation-item-${item.store}`}
                        className="flex flex-col gap-1 py-2.5"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-body-sm font-medium text-ink">
                            {formatStoreLabel(item.store)}
                          </span>
                          <ValuePill tone="neutral" className="tabular-nums">
                            {item.sessionCount}
                          </ValuePill>
                          {item.hasConflict ? (
                            <ValuePill
                              tone="orange"
                              data-testid={`relocation-conflict-${item.store}`}
                            >
                              <AlertTriangleIcon className="size-3" />
                              <span>{t('settings.relocation.conflictBadge')}</span>
                            </ValuePill>
                          ) : null}
                        </div>
                        <div className="break-all font-mono text-caption leading-relaxed text-ink-3">
                          {`${item.sourcePath} → ${item.targetPath}`}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {plan.warnings.length > 0 ? (
                <div data-testid="relocation-warnings" className="flex flex-col gap-1.5">
                  {plan.warnings.map((warning, idx) => (
                    <div
                      key={`${idx}:${warning}`}
                      className="flex items-start gap-2 rounded-lg bg-canvas/70 px-2.5 py-2 text-caption text-ink-2 dark:bg-page/50"
                    >
                      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-orange" />
                      <span className="leading-relaxed">{warning}</span>
                    </div>
                  ))}
                </div>
              ) : null}

              {hasAnyConflict ? (
                <label className="flex cursor-pointer items-start gap-2.5 rounded-xl bg-canvas/70 px-3 py-2.5 text-body-sm text-ink dark:bg-page/50">
                  <Checkbox
                    data-testid="relocation-overwrite"
                    checked={overwrite}
                    onCheckedChange={(checked) => setOverwrite(checked === true)}
                    className="mt-0.5"
                  />
                  <span className="leading-relaxed">{t('settings.relocation.overwrite')}</span>
                </label>
              ) : null}
            </div>
          ) : null}

          {result ? (
            <div
              data-testid="relocation-result"
              className="flex flex-wrap items-center gap-2 rounded-xl bg-field/60 px-3 py-2 text-caption text-ink-2"
            >
              <ValuePill tone={result.ok ? 'green' : 'red'}>
                {result.ok ? (
                  <CheckIcon className="size-3" />
                ) : (
                  <AlertTriangleIcon className="size-3" />
                )}
                <span>{result.action}</span>
              </ValuePill>
              <span className="min-w-0 flex-1">{result.message}</span>
            </div>
          ) : null}

          {history.length > 0 ? (
            <div data-testid="relocation-history" className="flex flex-col gap-2">
              <div className="text-body-sm font-medium text-ink-2">
                {t('settings.relocation.historyTitle')}
              </div>
              <div className="flex flex-col divide-y divide-line/55 rounded-xl bg-field/55 px-3 dark:bg-surface/65">
                {history.map((record) => (
                  <div
                    key={record.id}
                    data-testid={`relocation-history-item-${record.id}`}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-caption text-ink">
                        {`${record.oldPath} → ${record.newPath}`}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-micro text-ink-3 tabular-nums">
                        <span>{formatMigratedAt(record.migratedAt, locale)}</span>
                        <span>·</span>
                        <span>{record.totalSessions}</span>
                      </div>
                    </div>
                    <div className="shrink-0">
                      {record.rolledBack ? (
                        <ValuePill
                          tone="neutral"
                          data-testid={`relocation-rolledback-${record.id}`}
                        >
                          {t('settings.relocation.rolledBackBadge')}
                        </ValuePill>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          data-testid={`relocation-rollback-${record.id}`}
                          onClick={() => handleRollback(record.id)}
                        >
                          <RotateCcwIcon className="size-3" />
                          <span>{t('settings.relocation.rollbackBtn')}</span>
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={!canExecute}
            data-testid="relocation-execute-btn"
            onClick={handleExecute}
          >
            {t('settings.relocation.executeBtn')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
