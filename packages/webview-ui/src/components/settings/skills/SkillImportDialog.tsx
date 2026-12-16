import type { ExtensionsState, SkillImportCandidate } from '@harness-deck/shared';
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
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { DownloadIcon, FolderIcon, RefreshIcon, SpinnerIcon } from '../../icons.tsx';

export function SkillImportDialog({
  open,
  skills,
  importCandidates,
  selectedImportKeys,
  onSelectedImportKeysChange,
  onToggleImportCandidate,
  onSubmit,
  onClose,
}: {
  readonly open: boolean;
  readonly skills: ExtensionsState['skills'];
  readonly importCandidates: readonly SkillImportCandidate[];
  readonly selectedImportKeys: readonly string[];
  readonly onSelectedImportKeysChange: (next: string[]) => void;
  readonly onToggleImportCandidate: (key: string) => void;
  readonly onSubmit: () => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const selectedCount = importCandidates.filter((c) => selectedImportKeys.includes(c.key)).length;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      {open ? (
        <DialogContent data-testid="skill-import-dialog" aria-modal="true" className="sm:max-w-[600px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-heading-sm">
              <DownloadIcon className="size-4 text-accent-ink" />
              <span>{t('settings.skills.import.title')}</span>
            </DialogTitle>
            <DialogDescription className="sr-only">{t('settings.skills.import.desc')}</DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-caption text-ink-3">
                {skills.scanningImport
                  ? t('settings.skills.import.scanning')
                  : importCandidates.length > 0
                    ? t('settings.skills.import.foundCount', skills.scannedSources?.length ?? 1, importCandidates.length)
                    : ''}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={Boolean(skills.scanningImport)}
                  data-testid="skill-import-rescan"
                  onClick={() => postToHost({ type: 'scanAgentSkills', payload: {} })}
                >
                  {skills.scanningImport ? <SpinnerIcon className="size-3" /> : <RefreshIcon className="size-3" />}
                  <span>{t('settings.skills.import.rescan')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="skill-import-pick-dir"
                  onClick={() => postToHost({ type: 'pickLocalSkillDir', payload: {} })}
                >
                  <FolderIcon className="size-3" />
                  <span>{t('settings.skills.import.pickDir')}</span>
                </Button>
              </div>
            </div>

            {skills.scanningImport ? (
              <div className="flex items-center justify-center gap-2 rounded-control bg-field py-6 text-body-sm text-ink-3">
                <SpinnerIcon className="size-4" />
                <span>{t('settings.skills.import.scanning')}</span>
              </div>
            ) : importCandidates.length === 0 ? (
              <div
                className="rounded-xl bg-field/60 px-3 py-6 text-center text-body-sm text-ink-3"
                data-testid="skill-import-empty"
              >
                {t('settings.skills.import.empty')}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <div className="flex justify-end gap-1.5 text-caption">
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto p-0 text-caption text-accent-ink"
                    onClick={() => onSelectedImportKeysChange(importCandidates.map((c) => c.key))}
                  >
                    {t('settings.skills.dialog.selectAll')}
                  </Button>
                  <span className="text-ink-4">·</span>
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto p-0 text-caption text-ink-3"
                    onClick={() => onSelectedImportKeysChange([])}
                  >
                    {t('settings.skills.dialog.selectNone')}
                  </Button>
                </div>

                <div
                  className="flex max-h-56 flex-col gap-1.5 overflow-y-auto rounded-xl bg-field/55 p-2"
                  data-testid="skill-import-candidates"
                >
                  {importCandidates.map((item) => {
                    const checked = selectedImportKeys.includes(item.key);
                    return (
                      <label
                        key={item.key}
                        className="flex cursor-pointer items-start gap-2 rounded-lg bg-canvas/85 px-2.5 py-2 transition-colors hover:bg-canvas dark:bg-page/55"
                        data-testid={`skill-candidate-${item.name}`}
                      >
                        <Checkbox
                          data-testid={`skill-candidate-check-${item.name}`}
                          className="mt-0.5"
                          checked={checked}
                          onCheckedChange={() => onToggleImportCandidate(item.key)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-body-sm font-semibold text-ink">/{item.name}</span>
                            <ValuePill tone="accent" className="text-micro">
                              {item.sourceAgentName}
                            </ValuePill>
                            {item.conflict ? (
                              <ValuePill className="text-micro text-ink-3">
                                {t('settings.skills.import.existsBadge')}
                              </ValuePill>
                            ) : null}
                          </div>
                          {item.description ? (
                            <p className="mt-0.5 mb-0 line-clamp-2 text-caption text-ink-2">{item.description}</p>
                          ) : null}
                          <div className="truncate font-mono text-micro text-ink-4" title={item.sourceDir}>
                            {item.sourceDir}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="skill-import-cancel"
              onClick={onClose}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={selectedCount === 0 || Boolean(skills.installing)}
              data-testid="skill-import-submit"
              onClick={onSubmit}
            >
              {skills.installing ? <SpinnerIcon className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
              <span>{t('settings.skills.import.submit', selectedCount)}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
