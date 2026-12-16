/**
 * 已安装技能分组列表（对齐 Kettu Installed `.mx-list` 行列表规范）：
 * 无外框柔和浅底圆角卡片 + 极细横线分割，每行展示专属图标块、名称/描述/来源、查看文档、启用开关与操作菜单；
 * 默认所有智能体均可使用，不再展示冗杂的按智能体勾选栏。
 */
import type { InstalledSkillView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { requestMarkdownPreview } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import {
  EyeIcon,
  FolderIcon,
  GitBranchIcon,
  MoreIcon,
  RefreshIcon,
  SparklesIcon,
  SpinnerIcon,
  TrashIcon,
} from '../../icons.tsx';
import { MarketItemTile } from '../../workbench/marketplace/MarketItemTile.tsx';

function shortRepoLabel(repoUrl: string): string {
  return repoUrl
    .replace(/^https?:\/\/github\.com\//iu, '')
    .replace(/^git@github\.com:/iu, '')
    .replace(/\.git$/iu, '');
}

export function InstalledSkillsTab({
  totalCount,
  skills,
  onOpenMarket,
  onToggleEnabled,
}: {
  readonly totalCount: number;
  readonly skills: readonly InstalledSkillView[];
  readonly onOpenMarket: () => void;
  readonly onToggleEnabled: (skill: InstalledSkillView, enabled: boolean) => void;
}) {
  const t = useT();

  if (totalCount === 0) {
    return (
      <div
        className="flex flex-col items-center gap-3 rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
        data-testid="skills-empty"
      >
        <span>{t('settings.skills.empty')}</span>
        <Button type="button" variant="secondary" size="xs" onClick={onOpenMarket}>
          <SparklesIcon className="size-3" />
          <span>{t('wb.market.goDiscover')}</span>
        </Button>
      </div>
    );
  }

  if (skills.length === 0) {
    return (
      <div
        className="rounded-2xl bg-field/45 px-4 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/45"
        data-testid="skills-search-empty"
      >
        {t('settings.skills.searchEmpty')}
      </div>
    );
  }

  return (
    <div
      className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 dark:bg-surface/65"
      data-testid="skills-installed-grid"
    >
      {skills.map((skill) => (
        <InstalledSkillRow
          key={skill.id}
          skill={skill}
          onToggleEnabled={(enabled) => onToggleEnabled(skill, enabled)}
        />
      ))}
    </div>
  );
}

function InstalledSkillRow({
  skill,
  onToggleEnabled,
}: {
  readonly skill: InstalledSkillView;
  readonly onToggleEnabled: (enabled: boolean) => void;
}) {
  const t = useT();
  const busy = skill.busy !== undefined;
  const versionTag = skill.ref ? `${skill.ref}${skill.commit ? `@${skill.commit}` : ''}` : skill.commit;

  return (
    <div
      className={cn(
        'flex items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-hover/40',
        !skill.enabled && 'opacity-65',
      )}
      data-testid={`skill-item-${skill.id}`}
    >
      <MarketItemTile
        kind="skill"
        name={skill.name}
        repo={skill.repoUrl}
        description={skill.description}
        size="md"
      />

      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-[14px] leading-5 font-medium text-ink" title={`/${skill.name}`}>
            <span className={skill.enabled ? 'text-accent-ink' : 'text-ink-3'}>/</span>
            <span>{skill.name}</span>
          </span>
          {!skill.enabled ? (
            <span className="shrink-0 rounded-full bg-canvas/80 px-1.5 py-0.5 text-micro leading-none text-ink-3 dark:bg-page/60">
              {t('settings.mcp.status.disabled')}
            </span>
          ) : null}
        </div>

        {skill.description ? (
          <p className="m-0 truncate text-body-sm leading-5 text-ink-2" title={skill.description}>
            {skill.description}
          </p>
        ) : null}

        <div className="flex min-w-0 items-center gap-1.5 text-caption leading-4.5 text-ink-3">
          {skill.sourceKind === 'local' ? (
            <>
              <FolderIcon className="size-3 shrink-0" />
              <span className="truncate">
                {skill.importedFrom
                  ? t('settings.mcp.importedFrom', skill.importedFrom)
                  : t('settings.skills.localPrefix')}
              </span>
            </>
          ) : (
            <>
              <GitBranchIcon className="size-3 shrink-0" />
              <span className="truncate font-mono" title={skill.repoUrl}>
                {shortRepoLabel(skill.repoUrl)}
              </span>
              {versionTag ? (
                <>
                  <span className="shrink-0 text-ink-3/60">·</span>
                  <span className="shrink-0 font-mono">{versionTag}</span>
                </>
              ) : null}
              {skill.subpath ? (
                <>
                  <span className="shrink-0 text-ink-3/60">·</span>
                  <span className="truncate font-mono">{skill.subpath}</span>
                </>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={`skill-preview-${skill.id}`}
          onClick={() => requestMarkdownPreview(skill.skillMdPath)}
          className="hidden gap-1 text-caption text-ink-3 hover:text-ink sm:inline-flex"
        >
          <EyeIcon className="size-3.5" />
          <span>{t('settings.skills.preview')}</span>
        </Button>

        <Switch
          size="default"
          checked={skill.enabled}
          disabled={busy}
          aria-label={skill.name}
          data-testid={`skill-toggle-${skill.id}`}
          onCheckedChange={onToggleEnabled}
        />

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={busy}
              className="shrink-0 text-ink-3 hover:text-ink"
              data-testid={`skill-actions-${skill.id}`}
              aria-label={t('common.moreActions')}
              title={t('common.moreActions')}
            >
              {busy ? <SpinnerIcon className="size-3.5" /> : <MoreIcon className="size-3.5" />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-40">
            <DropdownMenuItem
              className="gap-2 text-body-sm"
              onSelect={() => requestMarkdownPreview(skill.skillMdPath)}
            >
              <EyeIcon className="size-3.5 text-ink-2" />
              <span>{t('settings.skills.preview')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="gap-2 text-body-sm"
              data-testid={`skill-sync-${skill.id}`}
              onSelect={() => postToHost({ type: 'syncSkill', payload: { id: skill.id } })}
            >
              <RefreshIcon className="size-3.5 text-ink-2" />
              <span>{t('settings.skills.sync')}</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              className="gap-2 text-body-sm"
              data-testid={`skill-delete-${skill.id}`}
              onSelect={() => postToHost({ type: 'deleteSkill', payload: { id: skill.id } })}
            >
              <TrashIcon className="size-3.5" />
              <span>{t('settings.skills.delete')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
