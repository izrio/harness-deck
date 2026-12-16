import type { ExtensionsState } from '@harness-deck/shared';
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
import { useT } from '../../../i18n.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { DownloadIcon, PuzzleIcon, SearchIcon, SpinnerIcon } from '../../icons.tsx';

export function SkillInstallDialog({
  open,
  skills,
  installedNames,
  repoUrl,
  refValue,
  subpath,
  selectedSubpaths,
  formError,
  onRepoUrlChange,
  onRefChange,
  onSubpathChange,
  onSelectedSubpathsChange,
  onToggleDiscoveredSubpath,
  onScan,
  onInstall,
  onClose,
}: {
  readonly open: boolean;
  readonly skills: ExtensionsState['skills'];
  readonly installedNames: ReadonlySet<string>;
  readonly repoUrl: string;
  readonly refValue: string;
  readonly subpath: string;
  readonly selectedSubpaths: readonly string[];
  readonly formError: string | undefined;
  readonly onRepoUrlChange: (v: string) => void;
  readonly onRefChange: (v: string) => void;
  readonly onSubpathChange: (v: string) => void;
  readonly onSelectedSubpathsChange: (next: string[]) => void;
  readonly onToggleDiscoveredSubpath: (sp: string) => void;
  readonly onScan: () => void;
  readonly onInstall: () => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const discovered = skills.scanned?.skills ?? [];
  const hasScannedList = open && skills.scanned !== undefined && discovered.length > 0;

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      {open ? (
        <DialogContent data-testid="skill-install-dialog" aria-modal="true" className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-heading-sm">
              <PuzzleIcon className="size-4 text-accent-ink" />
              <span>{t('settings.skills.dialog.title')}</span>
            </DialogTitle>
            <DialogDescription className="sr-only">{t('settings.skills.dialog.desc')}</DialogDescription>
          </DialogHeader>

          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-body-sm font-medium text-ink-2">{t('settings.skills.dialog.repoUrl')}</span>
              <div className="flex min-w-0 items-center gap-2">
                <Input
                  size="sm"
                  data-testid="skill-repo-url"
                  className="min-w-0 flex-1 font-mono text-body-sm"
                  value={repoUrl}
                  placeholder={t('settings.skills.dialog.repoUrlPlaceholder')}
                  onChange={(e) => onRepoUrlChange(e.target.value)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={Boolean(skills.scanning || skills.installing)}
                  data-testid="skill-scan-btn"
                  onClick={onScan}
                >
                  {skills.scanning ? <SpinnerIcon className="size-3.5" /> : <SearchIcon className="size-3.5" />}
                  <span>
                    {skills.scanning ? t('settings.skills.dialog.scanning') : t('settings.skills.dialog.scan')}
                  </span>
                </Button>
              </div>
            </label>

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.skills.dialog.ref')}</span>
                <Input
                  size="sm"
                  data-testid="skill-repo-ref"
                  className="font-mono text-body-sm"
                  value={refValue}
                  placeholder={t('settings.skills.dialog.refPlaceholder')}
                  onChange={(e) => onRefChange(e.target.value)}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.skills.dialog.subpath')}</span>
                <Input
                  size="sm"
                  data-testid="skill-repo-subpath"
                  className="font-mono text-body-sm"
                  value={subpath}
                  placeholder={t('settings.skills.dialog.subpathPlaceholder')}
                  onChange={(e) => onSubpathChange(e.target.value)}
                />
              </label>
            </div>

            {hasScannedList ? (
              <div className="flex flex-col gap-1.5" data-testid="skill-discovered-list">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-body-sm font-medium text-ink-2">
                    {t('settings.skills.dialog.discovered', discovered.length)}
                  </span>
                  <div className="flex items-center gap-1.5 text-caption">
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="h-auto p-0 text-caption text-accent-ink"
                      onClick={() => onSelectedSubpathsChange(discovered.map((item) => item.subpath))}
                    >
                      {t('settings.skills.dialog.selectAll')}
                    </Button>
                    <span className="text-ink-4">·</span>
                    <Button
                      type="button"
                      variant="link"
                      size="xs"
                      className="h-auto p-0 text-caption text-ink-3"
                      onClick={() => onSelectedSubpathsChange([])}
                    >
                      {t('settings.skills.dialog.selectNone')}
                    </Button>
                  </div>
                </div>

                <div className="flex max-h-48 flex-col gap-1.5 overflow-y-auto rounded-xl bg-field/55 p-2">
                  {discovered.map((item) => {
                    const checked = selectedSubpaths.includes(item.subpath);
                    const already = installedNames.has(item.name.toLowerCase());
                    return (
                      <label
                        key={item.subpath || item.name}
                        className="flex cursor-pointer items-start gap-2 rounded-lg bg-canvas/85 px-2.5 py-2 transition-colors hover:bg-canvas dark:bg-page/55"
                        data-testid={`discovered-skill-${item.name}`}
                      >
                        <Checkbox
                          className="mt-0.5"
                          checked={checked}
                          onCheckedChange={() => onToggleDiscoveredSubpath(item.subpath)}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-body-sm font-semibold text-ink">/{item.name}</span>
                            {item.subpath ? <ValuePill className="font-mono text-micro">{item.subpath}</ValuePill> : null}
                            {already ? (
                              <ValuePill tone="accent" className="text-micro">
                                {t('settings.skills.dialog.alreadyInstalled')}
                              </ValuePill>
                            ) : null}
                          </div>
                          {item.description ? (
                            <p className="mt-0.5 mb-0 line-clamp-2 text-caption text-ink-3">{item.description}</p>
                          ) : null}
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {formError || skills.error ? (
              <div className="text-caption text-red" role="alert" data-testid="skill-install-error">
                {formError ?? skills.error}
              </div>
            ) : null}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={Boolean(skills.installing)}
              data-testid="skill-install-cancel"
              onClick={onClose}
            >
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={Boolean(skills.installing || (hasScannedList && selectedSubpaths.length === 0))}
              data-testid="skill-install-submit"
              onClick={onInstall}
            >
              {skills.installing ? <SpinnerIcon className="size-3.5" /> : <DownloadIcon className="size-3.5" />}
              <span>
                {skills.installing ? t('settings.skills.dialog.installing') : t('settings.skills.dialog.install')}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
