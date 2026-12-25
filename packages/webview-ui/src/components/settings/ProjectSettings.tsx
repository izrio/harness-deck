/**
 * 设置 -> 项目：
 * macOS 设置风格：无外框浅底圆角卡片 + 卡片内缩极细横线分割 + 宽松行距呼吸感。
 */
import { useEffect, useRef, useState } from 'react';
import type {
  CloudEnvironmentStatus,
  CloudEnvironmentView,
  WorktreeProjectConfig,
  WorktreeStartupPolicy,
} from '@harness-deck/shared';
import { SettingsSection } from './SettingsSection.tsx';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import { setProjectsLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloudIcon,
  CloudOffIcon,
  PencilIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderTreeIcon,
  GitBranchIcon,
  MoreIcon,
  PlusIcon,
  TerminalIcon,
  TrashIcon,
} from '../icons.tsx';
import { CloudEnvironmentDialog } from '../CloudEnvironmentDialog.tsx';
import { SessionRelocationDialog } from './SessionRelocationDialog.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

const EMPTY_CONFIG: WorktreeProjectConfig = {
  copyFiles: [],
  setupCommands: [],
  verifyCommands: [],
};

function toLines(items: readonly string[]): string {
  return items.join('\n');
}

function fromLines(raw: string): string[] {
  return raw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function mergeOrderedUnique(first: readonly string[], second: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...first, ...second]) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parsePortOffsetStep(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(num) || num < 1) return undefined;
  return Math.min(num, 10_000);
}

export function ProjectSettings() {
  const t = useT();
  const projects = useView((s) => s.projects);
  const worktreeRemoveBlocked = useView((s) => s.worktreeRemoveBlocked);
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const isMobileRemote = clientSurface === 'mobile-web';
  const remoteReadOnly = isMobileRemote && clientScope === 'read-only';
  const canManageCloud = !remoteReadOnly;
  const folder = useView((s) => s.session.folder);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectPath, setAddProjectPath] = useState('');
  const [createWtOpen, setCreateWtOpen] = useState(false);
  const [createWtBranch, setCreateWtBranch] = useState('');
  const [removeWtOpen, setRemoveWtOpen] = useState(false);
  const [dismissedBlockedN, setDismissedBlockedN] = useState<number | undefined>(undefined);
  const [repoPreviewOpen, setRepoPreviewOpen] = useState(false);
  const [cloudDialogOpen, setCloudDialogOpen] = useState(false);
  const [editingCloudEnv, setEditingCloudEnv] = useState<CloudEnvironmentView | null>(null);
  const [relocationOpen, setRelocationOpen] = useState(false);
  const cloudEnvironments = projects.cloudEnvironments ?? [];
  const activeCloud = projects.activeEnvironment?.kind === 'cloud' ? projects.activeEnvironment : undefined;

  const cloudStatusLabel = (status: CloudEnvironmentStatus): string => {
    switch (status) {
      case 'connected':
        return t('cloud.status.connected');
      case 'connecting':
        return t('cloud.status.connecting');
      case 'reconnecting':
        return t('cloud.status.reconnecting');
      case 'error':
        return t('cloud.status.error');
      default:
        return t('cloud.status.disconnected');
    }
  };
  const [selectedPath, setSelectedPath] = useState<string | undefined>(() => projects.currentPath ?? projects.recent[0]?.path);
  const activePath =
    selectedPath && projects.recent.some((r) => r.path === selectedPath)
      ? selectedPath
      : (projects.currentPath ?? projects.recent[0]?.path);
  const activeProject = projects.recent.find((r) => r.path === activePath);

  const savedConfig = (activePath ? projects.configs[activePath] : undefined) ?? EMPTY_CONFIG;
  const repoConfigSummary = activePath ? projects.repoConfigs?.[activePath] : undefined;
  const [copyFilesText, setCopyFilesText] = useState(() => toLines(savedConfig.copyFiles));
  const [setupText, setSetupText] = useState(() => toLines(savedConfig.setupCommands));
  const [verifyText, setVerifyText] = useState(() => toLines(savedConfig.verifyCommands));
  const [archiveText, setArchiveText] = useState(() => toLines(savedConfig.archiveCommands ?? []));
  const [startupPolicy, setStartupPolicy] = useState<WorktreeStartupPolicy>(
    () => savedConfig.setupAgentStartupPolicy ?? 'wait-for-setup',
  );
  const [portOffsetStepText, setPortOffsetStepText] = useState(() =>
    savedConfig.portOffsetStep !== undefined ? String(savedConfig.portOffsetStep) : '',
  );
  const [justSaved, setJustSaved] = useState(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(savedTimerRef.current), []);

  useEffect(() => {
    const cfg = (activePath ? projects.configs[activePath] : undefined) ?? EMPTY_CONFIG;
    setCopyFilesText(toLines(cfg.copyFiles));
    setSetupText(toLines(cfg.setupCommands));
    setVerifyText(toLines(cfg.verifyCommands));
    setArchiveText(toLines(cfg.archiveCommands ?? []));
    setStartupPolicy(cfg.setupAgentStartupPolicy ?? 'wait-for-setup');
    setPortOffsetStepText(cfg.portOffsetStep !== undefined ? String(cfg.portOffsetStep) : '');
    setJustSaved(false);
  }, [activePath, projects.configs]);

  const forceRemoveOpen = Boolean(worktreeRemoveBlocked && worktreeRemoveBlocked.n !== dismissedBlockedN);

  const dismissForceRemove = () => {
    if (worktreeRemoveBlocked) {
      setDismissedBlockedN(worktreeRemoveBlocked.n);
    }
  };

  const mergedPreview = repoConfigSummary
    ? {
        copyFiles: mergeOrderedUnique(repoConfigSummary.config.copyFiles, fromLines(copyFilesText)),
        setupCommands: mergeOrderedUnique(repoConfigSummary.config.setupCommands, fromLines(setupText)),
        verifyCommands: mergeOrderedUnique(repoConfigSummary.config.verifyCommands, fromLines(verifyText)),
        archiveCommands: mergeOrderedUnique(
          repoConfigSummary.config.archiveCommands ?? [],
          fromLines(archiveText),
        ),
        setupAgentStartupPolicy:
          startupPolicy !== 'wait-for-setup' || savedConfig.setupAgentStartupPolicy !== undefined
            ? startupPolicy
            : (repoConfigSummary.config.setupAgentStartupPolicy ?? 'wait-for-setup'),
        portOffsetStep:
          parsePortOffsetStep(portOffsetStepText) ?? repoConfigSummary.config.portOffsetStep ?? 100,
      }
    : undefined;

  const saveConfig = () => {
    if (!activePath) return;
    const copyFiles = fromLines(copyFilesText);
    const setupCommands = fromLines(setupText);
    const verifyCommands = fromLines(verifyText);
    const archiveCommands = fromLines(archiveText);
    const portOffsetStep = parsePortOffsetStep(portOffsetStepText);
    const includeArchive = archiveCommands.length > 0 || savedConfig.archiveCommands !== undefined;
    const includePolicy =
      startupPolicy !== 'wait-for-setup' || savedConfig.setupAgentStartupPolicy !== undefined;
    const includePortStep = portOffsetStep !== undefined;

    const nextConfig: WorktreeProjectConfig = {
      copyFiles,
      setupCommands,
      verifyCommands,
      ...(includeArchive ? { archiveCommands } : {}),
      ...(includePolicy ? { setupAgentStartupPolicy: startupPolicy } : {}),
      ...(includePortStep ? { portOffsetStep } : {}),
      ...(savedConfig.defaultTabs !== undefined ? { defaultTabs: savedConfig.defaultTabs } : {}),
    };
    setProjectsLocal({
      ...projects,
      configs: { ...projects.configs, [activePath]: nextConfig },
    });
    postToHost({
      type: 'setProjectWorktreeConfig',
      payload: {
        path: activePath,
        copyFiles,
        setupCommands,
        verifyCommands,
        ...(includeArchive ? { archiveCommands } : {}),
        ...(includePolicy ? { setupAgentStartupPolicy: startupPolicy } : {}),
        ...(includePortStep ? { portOffsetStep } : {}),
      },
    });
    setJustSaved(true);
    clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setJustSaved(false), 1800);
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-projects">
      <SettingsSection
        title={t('settings.projects.recent')}
        actions={
          !remoteReadOnly ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid="project-relocate-sessions-btn"
                onClick={() => setRelocationOpen(true)}
              >
                <FolderTreeIcon className="size-3" />
                <span>{t('settings.relocation.trigger')}</span>
              </Button>
              {!isMobileRemote && folder ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-ink-2 hover:text-ink"
                  data-testid="project-switch-folder-btn"
                  onClick={() => postToHost({ type: 'selectFolder', payload: {} })}
                >
                  <FolderIcon className="size-3.5 text-ink-3" />
                  <span>{t('header.folder')}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="project-add-btn"
                onClick={() => {
                  if (isMobileRemote) {
                    setAddProjectPath('');
                    setAddProjectOpen(true);
                  } else {
                    postToHost({ type: 'addRecentProject', payload: {} });
                  }
                }}
              >
                <PlusIcon className="size-3.5" />
                <span>{t('settings.projects.add')}</span>
              </Button>
            </>
          ) : undefined
        }
      >
        {projects.recent.length === 0 ? (
          <div className="px-4 py-10 text-center text-body-sm text-ink-3" data-testid="projects-empty">
            {t('settings.projects.empty')}
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-line/55 px-4">
            {projects.recent.map((project, index) => {
              const selected = project.path === activePath;
              return (
                <div
                  key={project.path}
                  data-testid={`recent-project-${index}`}
                  className="flex items-center gap-3.5 py-3.5"
                >
                  <button
                    type="button"
                    className="group flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                    onClick={() => setSelectedPath(project.path)}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'inline-flex size-7 shrink-0 items-center justify-center rounded-lg transition-colors',
                        selected
                          ? 'bg-accent-tint/70 text-accent-ink'
                          : 'bg-canvas/80 text-ink-3 group-hover:text-ink-2 dark:bg-page/55',
                      )}
                    >
                      <FolderIcon className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span
                          className={cn(
                            'truncate text-body leading-5 transition-colors',
                            selected ? 'font-semibold text-ink' : 'font-medium text-ink-2 group-hover:text-ink',
                          )}
                        >
                          {project.name}
                        </span>
                        {project.isCurrent ? (
                          <span className="inline-flex items-center rounded-md bg-canvas/85 px-1.5 py-0.5 text-micro leading-4 font-medium text-ink-2 dark:bg-page/55">
                            {t('settings.projects.current')}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-caption leading-4 text-ink-3">
                        {project.path}
                      </span>
                    </span>
                    {selected && projects.recent.length > 1 ? (
                      <CheckIcon className="size-3.5 shrink-0 text-accent-ink" />
                    ) : null}
                  </button>
                  {!isMobileRemote ? (
                    <div className="shrink-0">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            className="shrink-0 text-ink-2 hover:text-ink"
                            data-testid={`project-actions-${index}`}
                            aria-label={t('common.moreActions')}
                            title={t('common.moreActions')}
                          >
                            <MoreIcon className="size-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-36">
                          {!project.isCurrent ? (
                            <>
                              <DropdownMenuItem
                                className="gap-2 text-body-sm"
                                data-testid={`project-open-${index}`}
                                onSelect={() => postToHost({ type: 'openProject', payload: { path: project.path } })}
                              >
                                <FolderOpenIcon className="size-3.5 text-ink-2" />
                                <span>{t('settings.projects.open')}</span>
                              </DropdownMenuItem>
                              <DropdownMenuSeparator />
                            </>
                          ) : null}
                          <DropdownMenuItem
                            variant="destructive"
                            className="gap-2 text-body-sm"
                            data-testid={`project-remove-${index}`}
                            onSelect={() => postToHost({ type: 'removeRecentProject', payload: { path: project.path } })}
                          >
                            <TrashIcon className="size-3.5" />
                            <span>{t('settings.projects.remove')}</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  ) : !remoteReadOnly ? (
                    <div className="flex shrink-0 items-center gap-1">
                      {!project.isCurrent ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="shrink-0 text-ink-2 hover:text-ink"
                          data-testid={`project-mobile-open-${index}`}
                          onClick={() => postToHost({ type: 'openProject', payload: { path: project.path, inPlace: true } })}
                        >
                          <FolderOpenIcon className="size-3.5" />
                          <span>{t('settings.projects.open')}</span>
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="shrink-0 text-ink-3 hover:text-err"
                        data-testid={`project-remove-${index}`}
                        aria-label={t('settings.projects.remove')}
                        title={t('settings.projects.remove')}
                        onClick={() => postToHost({ type: 'removeRecentProject', payload: { path: project.path } })}
                      >
                        <TrashIcon className="size-3.5" />
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      {canManageCloud || cloudEnvironments.length > 0 ? (
        <SettingsSection
          title={t('settings.projects.cloudTitle')}
          testId="settings-cloud-environments"
          actions={
            canManageCloud ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="settings-cloud-add-btn"
                onClick={() => {
                  setEditingCloudEnv(null);
                  setCloudDialogOpen(true);
                }}
              >
                <PlusIcon className="size-3.5" />
                <span>{t('composer.connectCloud')}</span>
              </Button>
            ) : undefined
          }
        >
          {cloudEnvironments.length === 0 ? (
            <div className="px-4 py-10 text-center text-body-sm text-ink-3" data-testid="settings-cloud-empty">
              {t('settings.projects.cloudEmpty')}
            </div>
          ) : (
            <div className="flex flex-col divide-y divide-line/55 px-4">
              {cloudEnvironments.map((env) => {
                const isActive = activeCloud?.envId === env.id;
                const dotClass =
                  env.status === 'connected'
                    ? 'bg-ok'
                    : env.status === 'connecting' || env.status === 'reconnecting'
                      ? 'bg-warn animate-pulse'
                      : env.status === 'error'
                        ? 'bg-err'
                        : 'bg-ink-3/45';
                return (
                  <div
                    key={env.id}
                    data-testid={`settings-cloud-env-${env.id}`}
                    className="flex items-center gap-3.5 py-3.5"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        'relative inline-flex size-7 shrink-0 items-center justify-center rounded-lg',
                        isActive
                          ? 'bg-accent-tint/70 text-accent-ink'
                          : 'bg-canvas/80 text-ink-3 dark:bg-page/55',
                      )}
                    >
                      <CloudIcon className="size-3.5" />
                      <span
                        className={cn(
                          'absolute right-0.5 bottom-0.5 size-1.5 rounded-full ring-1 ring-surface',
                          dotClass,
                        )}
                      />
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="truncate text-body leading-5 font-medium text-ink">
                          {env.remoteProjectName ? `${env.name} · ${env.remoteProjectName}` : env.name}
                        </span>
                        <span className="inline-flex items-center rounded-md bg-canvas/85 px-1.5 py-0.5 text-micro leading-4 font-medium text-ink-2 dark:bg-page/55">
                          {cloudStatusLabel(env.status)}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-caption leading-4 text-ink-3">
                        {env.remoteProjectPath ? `${env.remoteProjectPath} · ${env.endpointUrl}` : env.endpointUrl}
                      </div>
                      {env.error ? (
                        <div className="mt-0.5 truncate text-caption leading-4 text-err">{env.error}</div>
                      ) : null}
                    </div>

                    {canManageCloud ? (
                      <div className="flex shrink-0 items-center gap-1.5">
                        {isActive ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            data-testid={`settings-cloud-disconnect-${env.id}`}
                            onClick={() => postToHost({ type: 'disconnectCloudEnvironment', payload: {} })}
                          >
                            <CloudOffIcon className="size-3" />
                            <span>{t('settings.projects.cloudDisconnect')}</span>
                          </Button>
                        ) : (
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            data-testid={`settings-cloud-connect-${env.id}`}
                            onClick={() => {
                              if (!env.hasCredentials) {
                                setEditingCloudEnv(env);
                                setCloudDialogOpen(true);
                                return;
                              }
                              postToHost({ type: 'connectCloudEnvironment', payload: { id: env.id } });
                            }}
                          >
                            <span>{t('settings.projects.cloudConnect')}</span>
                          </Button>
                        )}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className="shrink-0 text-ink-2 hover:text-ink"
                              aria-label={t('common.moreActions')}
                            >
                              <MoreIcon className="size-3.5" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="min-w-36">
                            <DropdownMenuItem
                              className="gap-2 text-body-sm"
                              onSelect={() => {
                                setEditingCloudEnv(env);
                                setCloudDialogOpen(true);
                              }}
                            >
                              <PencilIcon className="size-3.5 text-ink-2" />
                              <span>{t('settings.projects.cloudEdit')}</span>
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              variant="destructive"
                              className="gap-2 text-body-sm"
                              onSelect={() => postToHost({ type: 'removeCloudEnvironment', payload: { id: env.id } })}
                            >
                              <TrashIcon className="size-3.5" />
                              <span>{t('settings.projects.cloudRemove')}</span>
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </SettingsSection>
      ) : null}

      {activePath ? (
        <SettingsSection
          title={t('settings.projects.worktreeTitle')}
          testId="project-worktree-editor"
          actions={
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={remoteReadOnly}
                className="text-ink-2 hover:text-ink"
                data-testid="project-create-wt-btn"
                onClick={() => {
                  if (isMobileRemote) {
                    setCreateWtBranch('');
                    setCreateWtOpen(true);
                  } else {
                    postToHost({ type: 'createWorktree', payload: { path: activePath } });
                  }
                }}
              >
                <GitBranchIcon className="size-3" />
                <span>{t('settings.projects.createWorktree')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={remoteReadOnly}
                className="text-ink-2 hover:text-ink"
                data-testid="project-remove-wt-btn"
                onClick={() => {
                  if (isMobileRemote) {
                    setRemoveWtOpen(true);
                  } else {
                    postToHost({ type: 'removeWorktree', payload: { path: activePath } });
                  }
                }}
              >
                <TrashIcon className="size-3" />
                <span>{t('settings.projects.removeWorktree')}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={remoteReadOnly}
                className="text-ink-2 hover:text-ink"
                data-testid="project-run-verify-btn"
                onClick={() => postToHost({ type: 'runProjectVerify', payload: { path: activePath } })}
              >
                <TerminalIcon className="size-3" />
                <span>{t('settings.projects.runVerify')}</span>
              </Button>
            </>
          }
        >
          <div className="flex flex-col divide-y divide-line/55 px-4">
            {repoConfigSummary ? (
              <div className="flex flex-col gap-2.5 py-3.5" data-testid="project-repo-config">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {repoConfigSummary.sourceFile ? (
                      <Badge variant="secondary" data-testid="project-repo-config-badge">
                        {t('settings.projects.repoConfigBadge', repoConfigSummary.sourceFile)}
                      </Badge>
                    ) : null}
                    {repoConfigSummary.hasWorktreeInclude ? (
                      <Badge variant="outline" data-testid="project-repo-config-include">
                        {t('settings.projects.repoConfigInclude')}
                      </Badge>
                    ) : null}
                  </div>
                  {!repoConfigSummary.error ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-ink-2 hover:text-ink"
                      data-testid="project-repo-config-toggle"
                      onClick={() => setRepoPreviewOpen((open) => !open)}
                    >
                      {repoPreviewOpen ? (
                        <ChevronDownIcon className="size-3" />
                      ) : (
                        <ChevronRightIcon className="size-3" />
                      )}
                      <span>
                        {repoPreviewOpen
                          ? t('settings.projects.repoConfigHide')
                          : t('settings.projects.repoConfigPreview')}
                      </span>
                    </Button>
                  ) : null}
                </div>

                {repoConfigSummary.error ? (
                  <div
                    role="alert"
                    data-testid="project-repo-config-error"
                    className="flex items-start gap-2 rounded-xl bg-err/10 px-3 py-2 text-body-sm text-err"
                  >
                    <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span className="min-w-0 break-words">
                      {t('settings.projects.repoConfigError', repoConfigSummary.error)}
                    </span>
                  </div>
                ) : null}

                {repoPreviewOpen && mergedPreview && !repoConfigSummary.error ? (
                  <div
                    data-testid="project-repo-config-preview"
                    className="flex flex-col gap-2 rounded-xl bg-canvas/70 px-3 py-2.5 text-caption text-ink-2 dark:bg-page/45"
                  >
                    <div className="text-ink-3">{t('settings.projects.repoConfigMergedNote')}</div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      <div>
                        <span className="font-medium text-ink">{t('settings.projects.copyFiles')}: </span>
                        <span className="font-mono">
                          {mergedPreview.copyFiles.length > 0
                            ? mergedPreview.copyFiles.join(', ')
                            : t('settings.projects.repoConfigEmpty')}
                        </span>
                      </div>
                      <div>
                        <span className="font-medium text-ink">{t('settings.projects.setupCommands')}: </span>
                        <span className="font-mono">
                          {mergedPreview.setupCommands.length > 0
                            ? mergedPreview.setupCommands.join(' && ')
                            : t('settings.projects.repoConfigEmpty')}
                        </span>
                      </div>
                      <div>
                        <span className="font-medium text-ink">{t('settings.projects.verifyCommands')}: </span>
                        <span className="font-mono">
                          {mergedPreview.verifyCommands.length > 0
                            ? mergedPreview.verifyCommands.join(' && ')
                            : t('settings.projects.repoConfigEmpty')}
                        </span>
                      </div>
                      <div>
                        <span className="font-medium text-ink">{t('settings.projects.archiveCommands')}: </span>
                        <span className="font-mono">
                          {mergedPreview.archiveCommands.length > 0
                            ? mergedPreview.archiveCommands.join(' && ')
                            : t('settings.projects.repoConfigEmpty')}
                        </span>
                      </div>
                      <div>
                        <span className="font-medium text-ink">{t('settings.projects.startupPolicy')}: </span>
                        <span className="font-mono">{mergedPreview.setupAgentStartupPolicy}</span>
                      </div>
                      <div>
                        <span className="font-medium text-ink">{t('settings.projects.portOffsetStep')}: </span>
                        <span className="font-mono tabular-nums">{mergedPreview.portOffsetStep}</span>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            <label className="flex flex-col gap-2 py-4">
              <span className="text-body leading-5 font-medium text-ink">{t('settings.projects.copyFiles')}</span>
              <Textarea
                data-testid="project-copy-files"
                rows={2}
                className="min-h-14 resize-none rounded-xl border-line/60 bg-canvas/70 px-3 py-2.5 font-mono text-body-sm leading-relaxed shadow-none dark:bg-page/45"
                disabled={remoteReadOnly}
                value={copyFilesText}
                placeholder={t('settings.projects.copyFilesPlaceholder')}
                onChange={(e) => setCopyFilesText(e.target.value)}
              />
            </label>

            <label className="flex flex-col gap-2 py-4">
              <span className="text-body leading-5 font-medium text-ink">{t('settings.projects.setupCommands')}</span>
              <Textarea
                data-testid="project-setup-commands"
                rows={2}
                className="min-h-14 resize-none rounded-xl border-line/60 bg-canvas/70 px-3 py-2.5 font-mono text-body-sm leading-relaxed shadow-none dark:bg-page/45"
                disabled={remoteReadOnly}
                value={setupText}
                placeholder={t('settings.projects.setupCommandsPlaceholder')}
                onChange={(e) => setSetupText(e.target.value)}
              />
            </label>

            <label className="flex flex-col gap-2 py-4">
              <span className="text-body leading-5 font-medium text-ink">{t('settings.projects.verifyCommands')}</span>
              <Textarea
                data-testid="project-verify-commands"
                rows={2}
                className="min-h-14 resize-none rounded-xl border-line/60 bg-canvas/70 px-3 py-2.5 font-mono text-body-sm leading-relaxed shadow-none dark:bg-page/45"
                disabled={remoteReadOnly}
                value={verifyText}
                placeholder={t('settings.projects.verifyCommandsPlaceholder')}
                onChange={(e) => setVerifyText(e.target.value)}
              />
            </label>

            <label className="flex flex-col gap-2 py-4">
              <span className="text-body leading-5 font-medium text-ink">{t('settings.projects.archiveCommands')}</span>
              <Textarea
                data-testid="project-archive-commands"
                rows={2}
                className="min-h-14 resize-none rounded-xl border-line/60 bg-canvas/70 px-3 py-2.5 font-mono text-body-sm leading-relaxed shadow-none dark:bg-page/45"
                disabled={remoteReadOnly}
                value={archiveText}
                placeholder={t('settings.projects.archiveCommandsPlaceholder')}
                onChange={(e) => setArchiveText(e.target.value)}
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-body leading-5 text-ink">{t('settings.projects.startupPolicy')}</div>
                <div className="mt-1 text-body-sm leading-relaxed text-ink-3">
                  {t('settings.projects.startupPolicyHint')}
                </div>
              </div>
              <div className="w-48 shrink-0">
                <Select
                  value={startupPolicy}
                  disabled={remoteReadOnly}
                  onValueChange={(value) => setStartupPolicy(value as WorktreeStartupPolicy)}
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full"
                    data-testid="project-startup-policy"
                    aria-label={t('settings.projects.startupPolicy')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="wait-for-setup">{t('settings.projects.startupPolicyWait')}</SelectItem>
                    <SelectItem value="parallel">{t('settings.projects.startupPolicyParallel')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-body leading-5 text-ink">{t('settings.projects.portOffsetStep')}</div>
                <div className="mt-1 text-body-sm leading-relaxed text-ink-3">
                  {t('settings.projects.portOffsetStepHint')}
                </div>
              </div>
              <div className="w-28 shrink-0">
                <Input
                  type="number"
                  size="sm"
                  min={1}
                  max={10000}
                  step={1}
                  className="font-mono tabular-nums"
                  data-testid="project-port-offset-step"
                  aria-label={t('settings.projects.portOffsetStep')}
                  disabled={remoteReadOnly}
                  value={portOffsetStepText}
                  placeholder={t('settings.projects.portOffsetStepPlaceholder')}
                  onChange={(e) => setPortOffsetStepText(e.target.value)}
                />
              </div>
            </div>

            {!remoteReadOnly ? (
              <div className="flex items-center justify-between gap-4 py-3.5">
                <div className="flex min-w-0 items-center gap-2 text-body-sm text-ink-3">
                  {justSaved ? (
                    <span className="inline-flex items-center gap-1.5 text-green">
                      <CheckIcon className="size-3.5 shrink-0" />
                      <span>{t('settings.projects.saved')}</span>
                    </span>
                  ) : activeProject ? (
                    <span className="truncate font-mono text-caption">{activeProject.name}</span>
                  ) : null}
                </div>
                <Button type="button" size="sm" data-testid="project-save-btn" onClick={saveConfig}>
                  {t('settings.projects.saveConfig')}
                </Button>
              </div>
            ) : null}
          </div>
        </SettingsSection>
      ) : null}

      <Dialog open={addProjectOpen} onOpenChange={setAddProjectOpen}>
        <DialogContent data-testid="mobile-add-project-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.projects.addPathTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('settings.projects.addPathPlaceholder')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            className="font-mono text-body-sm"
            data-testid="mobile-add-project-input"
            value={addProjectPath}
            placeholder={t('settings.projects.addPathPlaceholder')}
            onChange={(e) => setAddProjectPath(e.target.value)}
            onKeyDown={(e) => {
              const trimmed = addProjectPath.trim();
              if (e.key === 'Enter' && trimmed) {
                postToHost({ type: 'addRecentProject', payload: { path: trimmed } });
                setAddProjectOpen(false);
              }
            }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setAddProjectOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!addProjectPath.trim()}
              data-testid="mobile-add-project-confirm"
              onClick={() => {
                const trimmed = addProjectPath.trim();
                if (!trimmed) return;
                postToHost({ type: 'addRecentProject', payload: { path: trimmed } });
                setAddProjectOpen(false);
              }}
            >
              {t('settings.projects.add')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={createWtOpen} onOpenChange={setCreateWtOpen}>
        <DialogContent data-testid="mobile-create-worktree-dialog">
          <DialogHeader>
            <DialogTitle>{t('mobile.confirm.worktreeCreateTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('mobile.confirm.worktreePlaceholder')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            data-testid="mobile-create-worktree-input"
            value={createWtBranch}
            placeholder={t('mobile.confirm.worktreePlaceholder')}
            onChange={(e) => setCreateWtBranch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && activePath) {
                postToHost({ type: 'createWorktree', payload: { path: activePath, branch: createWtBranch.trim() } });
                setCreateWtOpen(false);
              }
            }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setCreateWtOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="mobile-create-worktree-confirm"
              onClick={() => {
                if (!activePath) return;
                postToHost({ type: 'createWorktree', payload: { path: activePath, branch: createWtBranch.trim() } });
                setCreateWtOpen(false);
              }}
            >
              {t('settings.projects.createWorktree')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={removeWtOpen} onOpenChange={setRemoveWtOpen}>
        <DialogContent data-testid="mobile-remove-worktree-dialog">
          <DialogHeader>
            <DialogTitle>{t('mobile.confirm.removeWorktreeTitle')}</DialogTitle>
            <DialogDescription>
              {t('mobile.confirm.removeWorktreeDetail', activePath ?? '')}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setRemoveWtOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="mobile-remove-worktree-confirm"
              onClick={() => {
                if (!activePath) return;
                postToHost({ type: 'removeWorktree', payload: { path: activePath, confirmed: true } });
                setRemoveWtOpen(false);
              }}
            >
              {t('settings.projects.removeWorktree')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={forceRemoveOpen} onOpenChange={(open) => !open && dismissForceRemove()}>
        <DialogContent data-testid="force-remove-worktree-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AlertTriangleIcon className="size-4 text-err" />
              <span>{t('settings.projects.forceRemoveTitle')}</span>
            </DialogTitle>
            <DialogDescription>
              {t('settings.projects.forceRemoveDesc', worktreeRemoveBlocked?.path ?? '')}
            </DialogDescription>
          </DialogHeader>
          {worktreeRemoveBlocked ? (
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline" className="border-err/35 bg-err/10 text-err tabular-nums" data-testid="force-remove-dirty-count">
                {t('settings.projects.forceRemoveDirtyCount', worktreeRemoveBlocked.dirtyFilesCount)}
              </Badge>
              <Badge variant="outline" className="border-warn/35 bg-warn/10 text-warn tabular-nums" data-testid="force-remove-unmerged-count">
                {t('settings.projects.forceRemoveUnmergedCount', worktreeRemoveBlocked.unmergedCommitsCount)}
              </Badge>
            </div>
          ) : null}
          {worktreeRemoveBlocked?.reason ? (
            <div className="rounded-xl bg-canvas/70 px-3 py-2 font-mono text-caption text-ink-2 dark:bg-page/45">
              {worktreeRemoveBlocked.reason}
            </div>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" data-testid="force-remove-worktree-cancel" onClick={dismissForceRemove}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              data-testid="force-remove-worktree-confirm"
              onClick={() => {
                if (!worktreeRemoveBlocked) return;
                postToHost({
                  type: 'removeWorktree',
                  payload: { path: worktreeRemoveBlocked.path, confirmed: true, force: true },
                });
                dismissForceRemove();
              }}
            >
              <TrashIcon className="size-3.5" />
              <span>{t('settings.projects.forceRemoveAction')}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <CloudEnvironmentDialog
        open={cloudDialogOpen}
        onOpenChange={setCloudDialogOpen}
        editing={editingCloudEnv}
      />
      <SessionRelocationDialog
        open={relocationOpen}
        onOpenChange={setRelocationOpen}
        initialOldPath={activePath}
      />
    </div>
  );
}
