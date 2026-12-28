/**
 * 会话输入框下方的上下文状态条：
 * - 左侧：项目切换器 + Git 分支切换器（Popover 切换本地分支 / 新建分支 / 抓取）；
 * - 右侧：双圆环订阅用量标识（外环周用量、内环 5h 用量）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CloudEnvironmentStatus, CloudEnvironmentView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { getProjectOptions } from '../lib/workbenchOptions.ts';
import { setMemoryIncognitoLocal, useView } from '../store.ts';
import { postToHost } from '../vscode.ts';
import {
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  CloudOffIcon,
  EyeOffIcon,
  PencilIcon,
  FolderIcon,
  GitBranchIcon,
  GitForkIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
} from './icons.tsx';
import { GlideMenu } from './beautifului/index.ts';
import { CloudEnvironmentDialog } from './CloudEnvironmentDialog.tsx';
import { DeleteBranchDialog } from './DeleteBranchDialog.tsx';
import { UsageBadge } from './UsageBadge.tsx';

function cloudStatusDotClass(status: CloudEnvironmentStatus): string {
  switch (status) {
    case 'connected':
      return 'bg-ok';
    case 'connecting':
    case 'reconnecting':
      return 'bg-warn animate-pulse';
    case 'error':
      return 'bg-err';
    default:
      return 'bg-ink-3/45';
  }
}

export function ComposerFooter({ onNewWorktree }: { readonly onNewWorktree?: () => void } = {}) {
  const t = useT();
  const projects = useView((s) => s.projects);
  const sourceControl = useView((s) => s.workbench.sourceControl);
  const activeTab = useView((s) => s.tabs.items.find((item) => item.key === s.tabs.active));
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const incognito = useView((s) => s.session.incognito ?? s.memory?.incognito ?? false);

  const [projectOpen, setProjectOpen] = useState(false);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectPath, setAddProjectPath] = useState('');
  const [cloudDialogOpen, setCloudDialogOpen] = useState(false);
  const [editingCloudEnv, setEditingCloudEnv] = useState<CloudEnvironmentView | null>(null);
  const [branchOpen, setBranchOpen] = useState(false);
  const [newBranchName, setNewBranchName] = useState('');
  const [branchBusy, setBranchBusy] = useState(false);
  const [deleteBranchTarget, setDeleteBranchTarget] = useState<string | null>(null);
  const lastActionAtRef = useRef<number | undefined>(undefined);

  const isMobileRemote = clientSurface === 'mobile-web';
  const remoteReadOnly = isMobileRemote && clientScope === 'read-only';
  const canManageCloud = !remoteReadOnly;

  const projectOptions = useMemo(() => getProjectOptions(projects), [projects]);
  const cloudEnvironments = projects.cloudEnvironments ?? [];
  const activeCloud = projects.activeEnvironment?.kind === 'cloud' ? projects.activeEnvironment : undefined;
  const cloudRecent = projects.cloudRecent ?? [];
  const currentProjectPath =
    projects.currentPath ?? activeTab?.worktreePath ?? activeTab?.projectPath ?? sourceControl?.root;
  const currentProjectName = useMemo(() => {
    if (currentProjectPath) {
      const hit = projectOptions.find(([p]) => p === currentProjectPath);
      if (hit) return hit[1];
      return currentProjectPath.split(/[\\/]/u).pop() || currentProjectPath;
    }
    return undefined;
  }, [currentProjectPath, projectOptions]);

  const activeCloudLabel = activeCloud
    ? (activeCloud.remoteProjectName
        ? `${activeCloud.name} · ${activeCloud.remoteProjectName}`
        : activeCloud.name)
    : undefined;
  const triggerLabel = activeCloudLabel ?? currentProjectName;
  const triggerTitle = activeCloud
    ? `${activeCloud.name} (${activeCloud.remoteProjectPath ?? activeCloud.endpointUrl})`
    : (currentProjectPath ?? currentProjectName);

  const currentBranch = sourceControl?.available
    ? (sourceControl.branch ?? 'HEAD')
    : activeTab?.worktreeBranch;
  const changesCount = sourceControl?.available ? sourceControl.files.length : 0;
  const branches = useMemo(() => {
    const list = sourceControl?.branches ?? [];
    if (list.length > 0) return list;
    return currentBranch ? [currentBranch] : [];
  }, [sourceControl?.branches, currentBranch]);
  const branchQuery = newBranchName.trim();
  const filteredBranches = useMemo(() => {
    if (!branchQuery) return branches;
    const q = branchQuery.toLowerCase();
    return branches.filter((b) => b.toLowerCase().includes(q));
  }, [branches, branchQuery]);
  const canCreateNewBranch = Boolean(branchQuery) && !branches.includes(branchQuery);

  useEffect(() => {
    const at = sourceControl?.lastAction?.at;
    if (at !== undefined && at !== lastActionAtRef.current) {
      lastActionAtRef.current = at;
      setBranchBusy(false);
      if (sourceControl?.lastAction?.ok && sourceControl.lastAction.kind === 'branch') {
        setNewBranchName('');
        setBranchOpen(false);
      }
      if (sourceControl?.lastAction?.ok && sourceControl.lastAction.kind === 'checkout') {
        setBranchOpen(false);
      }
    }
  }, [sourceControl?.lastAction]);

  const handleSelectProject = (path: string): void => {
    setProjectOpen(false);
    if (!activeCloud && path === currentProjectPath) return;
    postToHost({ type: 'openProject', payload: { path, inPlace: true } });
  };

  const handleSelectCloudEnv = (env: CloudEnvironmentView): void => {
    setProjectOpen(false);
    if (activeCloud?.envId === env.id && env.status === 'connected') return;
    if (!env.hasCredentials) {
      setEditingCloudEnv(env);
      setCloudDialogOpen(true);
      return;
    }
    postToHost({ type: 'connectCloudEnvironment', payload: { id: env.id } });
  };

  const handleDisconnectCloud = (): void => {
    setProjectOpen(false);
    postToHost({ type: 'disconnectCloudEnvironment', payload: {} });
  };

  const handleSwitchCloudFolder = (path: string): void => {
    setProjectOpen(false);
    if (path === activeCloud?.remoteProjectPath) return;
    postToHost({ type: 'switchCloudProject', payload: { path } });
  };

  const openAddCloudDialog = (): void => {
    setProjectOpen(false);
    setEditingCloudEnv(null);
    setCloudDialogOpen(true);
  };

  const openEditCloudDialog = (env: CloudEnvironmentView): void => {
    setProjectOpen(false);
    setEditingCloudEnv(env);
    setCloudDialogOpen(true);
  };

  const handleBranchOpenChange = (open: boolean): void => {
    setBranchOpen(open);
    if (open) {
      postToHost({ type: 'refreshSourceControl', payload: {} });
    } else {
      setNewBranchName('');
    }
  };

  const checkoutBranch = (branch: string): void => {
    if (branchBusy || remoteReadOnly) return;
    if (branch === currentBranch) {
      setBranchOpen(false);
      return;
    }
    setBranchBusy(true);
    postToHost({ type: 'sourceControlCheckoutBranch', payload: { branch } });
  };

  const createNewBranch = (): void => {
    const trimmed = newBranchName.trim();
    if (!trimmed || branchBusy || remoteReadOnly) return;
    setBranchBusy(true);
    postToHost({ type: 'sourceControlCreateBranch', payload: { branch: trimmed } });
  };

  const requestDeleteBranch = (branch: string): void => {
    if (branchBusy || remoteReadOnly || branch === currentBranch) return;
    setBranchOpen(false);
    setDeleteBranchTarget(branch);
  };

  const confirmDeleteBranch = (branch: string, force: boolean): void => {
    if (branchBusy || remoteReadOnly || branch === currentBranch) return;
    setDeleteBranchTarget(null);
    setBranchBusy(true);
    postToHost({
      type: 'sourceControlDeleteBranch',
      payload: { branch, force, confirmed: true },
    });
  };

  const showProject = Boolean(triggerLabel || projectOptions.length > 0 || cloudEnvironments.length > 0 || canManageCloud);
  const showBranch = Boolean(currentBranch);
  const canSwitchBranch = Boolean(sourceControl?.available && !remoteReadOnly);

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

  return (
    <div
      className={cn(
        // 输入舱外侧的极简工作区微状态条（项目 / 分支 / 订阅额度），去横线轻量化处理，避免与输入工具条连成双层厚栏。
        'composer-footer flex min-w-0 items-center justify-between gap-2 px-1 pt-0.5 pb-1.5 max-md:gap-1.5 max-md:px-0.5 max-md:pt-1 max-md:pb-0.5',
        isMobileRemote && 'gap-1.5 px-0.5 pt-1 pb-0.5',
      )}
      data-testid="composer-footer"
    >
      <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-hidden max-md:gap-0.5">
        {showProject ? (
          <Popover open={projectOpen} onOpenChange={setProjectOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={remoteReadOnly}
                data-testid="composer-project-trigger"
                title={triggerTitle}
                className={cn(
                  'w-auto min-w-0 shrink gap-1.5 px-2 leading-4 text-ink-2 hover:bg-hover hover:text-ink max-md:gap-1 max-md:px-1.5',
                  activeCloud && 'text-ink',
                )}
              >
                {activeCloud ? (
                  <span className="relative inline-flex shrink-0 items-center">
                    <CloudIcon className="size-3.5 text-accent-ink" />
                    <span
                      aria-hidden="true"
                      className={cn(
                        'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-surface',
                        cloudStatusDotClass(activeCloud.status),
                      )}
                    />
                  </span>
                ) : (
                  <FolderIcon className="size-3.5 shrink-0 text-ink-3" />
                )}
                <span className="min-w-0 leading-4 whitespace-nowrap max-md:truncate">{triggerLabel ?? t('composer.switchProject')}</span>
                {!remoteReadOnly ? <ChevronDownIcon className="-ml-0.5 size-3 shrink-0 text-ink-3 max-sm:hidden" /> : null}
              </Button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={6}
              className="w-max min-w-64 max-w-[calc(100vw-24px)] p-1.5"
              data-testid="composer-project-popover"
            >
              <ScrollArea className="max-h-72">
                <div className="flex flex-col gap-1">
                  <div className="px-2.5 pt-1 pb-0.5 text-micro font-medium tracking-wider uppercase text-ink-4">
                    {t('composer.localProjects')}
                  </div>
                  {projectOptions.length > 0 ? (
                    <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-lg bg-hover/85">
                      {projectOptions.map(([path, name]) => {
                        const isCurrent = !activeCloud && path === currentProjectPath;
                        return (
                          <button
                            key={path}
                            type="button"
                            data-menu-row
                            data-testid={`composer-project-item-${name}`}
                            title={path}
                            onClick={() => handleSelectProject(path)}
                            className={cn(
                              'relative z-10 flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-body-sm transition-colors duration-100',
                              isCurrent
                                ? 'bg-field/80 font-medium text-ink group-data-[gliding=true]/glide-menu:bg-transparent'
                                : 'text-ink-2 hover:text-ink',
                            )}
                          >
                            <span className="flex min-w-0 flex-1 items-center gap-2">
                              <FolderIcon className={cn('size-3.5 shrink-0', isCurrent ? 'text-ink' : 'text-ink-3')} />
                              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                <span className="block leading-4 break-words">{name}</span>
                                <span className="block font-mono text-micro leading-3.5 break-all text-ink-4">
                                  {path}
                                </span>
                              </span>
                            </span>
                            {isCurrent ? <CheckIcon className="size-3.5 shrink-0 text-ink" strokeWidth={2} /> : null}
                          </button>
                        );
                      })}
                    </GlideMenu>
                  ) : (
                    <div className="px-2.5 py-1.5 text-caption text-ink-4">{t('composer.noProjects')}</div>
                  )}

                  {cloudEnvironments.length > 0 ? (
                    <div className="mt-1 border-t border-line/60 pt-1.5" data-testid="composer-cloud-section">
                      <div className="mb-1 flex items-center justify-between gap-2 px-2.5 pt-0.5 text-micro font-medium tracking-wider uppercase text-ink-4">
                        <span>{t('composer.cloudEnvironments')}</span>
                        {activeCloud ? (
                          <span className="font-normal tracking-normal normal-case text-ink-3">
                            {cloudStatusLabel(activeCloud.status)}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex flex-col gap-0.5">
                        {cloudEnvironments.map((env) => {
                          const isCurrent = activeCloud?.envId === env.id;
                          const subtitle = env.error
                            ? env.error
                            : (env.remoteProjectPath ?? env.endpointUrl);
                          return (
                            <div key={env.id} className="flex flex-col gap-0.5">
                              <div
                                className={cn(
                                  'group relative flex w-full items-center gap-1 rounded-lg px-2.5 py-1.5 text-left text-body-sm transition-colors hover:bg-hover/85',
                                  isCurrent ? 'bg-field/80 font-medium text-ink' : 'text-ink-2 hover:text-ink',
                                )}
                              >
                                <button
                                  type="button"
                                  data-testid={`composer-cloud-item-${env.id}`}
                                  title={`${env.name} · ${env.endpointUrl}`}
                                  onClick={() => handleSelectCloudEnv(env)}
                                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                >
                                  <span className="relative inline-flex shrink-0 items-center">
                                    <CloudIcon
                                      className={cn(
                                        'size-3.5',
                                        isCurrent ? 'text-ink' : 'text-ink-3',
                                      )}
                                    />
                                    <span
                                      aria-hidden="true"
                                      className={cn(
                                        'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-surface',
                                        cloudStatusDotClass(env.status),
                                      )}
                                    />
                                  </span>
                                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    <span className="block leading-4 break-words">
                                      {env.remoteProjectName ? `${env.name} · ${env.remoteProjectName}` : env.name}
                                    </span>
                                    <span
                                      className={cn(
                                        'block font-mono text-micro leading-3.5 break-all',
                                        env.error ? 'text-err' : 'text-ink-4',
                                      )}
                                    >
                                      {subtitle}
                                    </span>
                                  </span>
                                </button>
                                {canManageCloud ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    data-testid={`composer-cloud-edit-${env.id}`}
                                    aria-label={t('composer.editCloud')}
                                    title={t('composer.editCloud')}
                                    onClick={() => openEditCloudDialog(env)}
                                    className="shrink-0 text-ink-3 opacity-0 transition-opacity hover:text-ink group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                                  >
                                    <PencilIcon className="size-3" />
                                  </Button>
                                ) : null}
                                {isCurrent ? <CheckIcon className="size-3.5 shrink-0 text-ink" strokeWidth={2} /> : null}
                              </div>

                              {isCurrent && cloudRecent.length > 1 ? (
                                <div className="ml-4 flex flex-col gap-0.5 border-l border-line/60 pl-2">
                                  <div className="px-1.5 pt-0.5 text-micro font-medium text-ink-4">
                                    {t('composer.cloudFolders')}
                                  </div>
                                  {cloudRecent.map((remoteProj) => {
                                    const isRemoteCurrent = remoteProj.path === activeCloud.remoteProjectPath;
                                    return (
                                      <button
                                        key={remoteProj.path}
                                        type="button"
                                        onClick={() => handleSwitchCloudFolder(remoteProj.path)}
                                        title={remoteProj.path}
                                        className={cn(
                                          'flex w-full items-center justify-between gap-1.5 rounded-lg px-1.5 py-1 text-left text-caption transition-colors hover:bg-hover/85',
                                          isRemoteCurrent ? 'bg-field/70 font-medium text-ink' : 'text-ink-2',
                                        )}
                                      >
                                        <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                          <FolderIcon className="size-3 shrink-0 text-ink-3" />
                                          <span className="break-words">{remoteProj.name}</span>
                                        </span>
                                        {isRemoteCurrent ? (
                                          <CheckIcon className="size-3 shrink-0 text-ink" strokeWidth={2} />
                                        ) : null}
                                      </button>
                                    );
                                  })}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              </ScrollArea>

              {canManageCloud || activeCloud ? (
                <div className="mt-1.5 flex flex-col gap-0.5 border-t border-line/60 pt-1.5">
                  {activeCloud ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="composer-disconnect-cloud"
                      className="w-full justify-start gap-2 rounded-lg px-2.5 text-ink-2 hover:text-ink"
                      onClick={handleDisconnectCloud}
                    >
                      <CloudOffIcon className="size-3.5 shrink-0 text-ink-3" />
                      <span>{t('composer.disconnectCloud')}</span>
                    </Button>
                  ) : null}
                  {!remoteReadOnly ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="composer-add-project"
                      className="w-full justify-start gap-2 rounded-lg px-2.5 text-ink-2 hover:text-ink"
                      onClick={() => {
                        setProjectOpen(false);
                        if (isMobileRemote) {
                          setAddProjectPath('');
                          setAddProjectOpen(true);
                        } else {
                          postToHost({ type: 'addRecentProject', payload: {} });
                        }
                      }}
                    >
                      <PlusIcon className="size-3.5 shrink-0 text-ink-3" />
                      <span>{t('wb.sessions.addProject')}</span>
                    </Button>
                  ) : null}
                  {canManageCloud ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="composer-add-cloud-env"
                      title={t('composer.noCloudEnvironments')}
                      className="w-full justify-between gap-3 rounded-lg px-2.5 text-ink-2 hover:text-ink"
                      onClick={openAddCloudDialog}
                    >
                      <span className="inline-flex items-center gap-2">
                        <CloudIcon className="size-3.5 shrink-0 text-ink-3" />
                        <span>{t('composer.connectCloud')}</span>
                      </span>
                      <span className="font-mono text-micro text-ink-4">{t('composer.connectCloudHint')}</span>
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </PopoverContent>
          </Popover>
        ) : null}

        {activeCloud && activeCloud.status !== 'connected' ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="composer-cloud-status-pill"
            onClick={() => {
              const target = cloudEnvironments.find((e) => e.id === activeCloud.envId);
              if (activeCloud.status === 'error' && target && canManageCloud) {
                openEditCloudDialog(target);
              } else {
                setProjectOpen(true);
              }
            }}
            className={cn(
              'shrink-0 gap-1 px-1.5 text-caption',
              activeCloud.status === 'error' ? 'text-err hover:text-err' : 'text-warn hover:text-warn',
            )}
            title={activeCloud.error ?? cloudStatusLabel(activeCloud.status)}
          >
            <span>{cloudStatusLabel(activeCloud.status)}</span>
          </Button>
        ) : null}

        {showBranch ? (
          canSwitchBranch ? (
            <Popover open={branchOpen} onOpenChange={handleBranchOpenChange}>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="composer-branch-trigger"
                  title={`${t('wb.changes.branch')}: ${currentBranch}`}
                  className="w-auto min-w-0 shrink gap-1.5 px-2 font-mono leading-4 text-ink-2 hover:bg-hover hover:text-ink max-md:gap-1 max-md:px-1.5"
                >
                  <GitBranchIcon className="size-3.5 shrink-0 text-ink-3" />
                  <span className="min-w-0 leading-4 whitespace-nowrap max-md:truncate">{currentBranch}</span>
                  {changesCount > 0 ? (
                    <span
                      data-testid="composer-branch-changes"
                      className="inline-flex min-w-4 shrink-0 items-center justify-center rounded-full bg-orange-tint px-1.5 py-0.5 font-sans text-micro leading-none font-semibold text-orange tabular-nums max-md:px-1"
                    >
                      {changesCount}
                    </span>
                  ) : null}
                  <ChevronDownIcon className="-ml-0.5 size-3 shrink-0 text-ink-3 max-sm:hidden" />
                </Button>
              </PopoverTrigger>
              <PopoverContent
                side="top"
                align="start"
                sideOffset={6}
                className="w-max min-w-60 max-w-[calc(100vw-24px)] overflow-hidden p-1.5"
                data-testid="composer-branch-popover"
              >
                <div className="mb-1 flex items-center justify-between gap-2 px-2 pt-0.5">
                  <span className="whitespace-nowrap text-micro font-medium tracking-wider uppercase text-ink-4">
                    {t('wb.changes.switchBranch')}
                  </span>
                  {sourceControl?.remote ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid="composer-branch-fetch-btn"
                      disabled={branchBusy}
                      aria-label={t('wb.changes.fetch')}
                      title={t('wb.changes.fetch')}
                      className="shrink-0 text-ink-3 hover:text-ink"
                      onClick={() => {
                        setBranchOpen(false);
                        setBranchBusy(true);
                        postToHost({ type: 'sourceControlFetch', payload: {} });
                      }}
                    >
                      <RefreshIcon className={cn('size-3', branchBusy && 'spin')} />
                    </Button>
                  ) : null}
                </div>

                {/* 筛选与新建分支合一输入条 */}
                <div className="relative mb-1.5 px-0.5">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3 -translate-y-1/2 text-ink-4" />
                  <Input
                    size="xs"
                    value={newBranchName}
                    data-testid="composer-new-branch-input"
                    onChange={(e) => setNewBranchName(e.target.value)}
                    placeholder={t('composer.branchFilterPlaceholder')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        if (filteredBranches.length === 1 && !canCreateNewBranch) {
                          checkoutBranch(filteredBranches[0]!);
                        } else if (branchQuery) {
                          createNewBranch();
                        }
                      }
                    }}
                    className="w-full rounded-lg border-line/70 bg-field/55 pr-7 pl-7 font-mono text-caption"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid="composer-create-branch-btn"
                    aria-label={t('wb.changes.createBranch')}
                    title={t('wb.changes.createBranch')}
                    disabled={!branchQuery || branchBusy}
                    onClick={createNewBranch}
                    className={cn(
                      'absolute top-1/2 right-0.5 -translate-y-1/2 rounded-md transition-colors',
                      branchQuery
                        ? 'text-ink hover:bg-hover'
                        : 'text-ink-4 opacity-50',
                    )}
                  >
                    <PlusIcon className="size-3" />
                  </Button>
                </div>

                <ScrollArea className="max-h-44">
                  <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-lg bg-hover/85">
                    {filteredBranches.map((branch) => {
                      const isCurrent = branch === currentBranch;
                      if (isCurrent) {
                        return (
                          <button
                            key={branch}
                            type="button"
                            data-menu-row
                            data-testid={`composer-branch-item-${branch}`}
                            disabled={branchBusy}
                            onClick={() => checkoutBranch(branch)}
                            className="relative z-10 flex w-full items-center justify-between gap-2 rounded-lg bg-field/80 px-2.5 py-1.5 text-left text-body-sm leading-4 font-medium text-ink transition-colors group-data-[gliding=true]/glide-menu:bg-transparent"
                          >
                            <span className="font-mono text-caption leading-4 break-all">{branch}</span>
                            <CheckIcon className="size-3.5 shrink-0 text-ink" strokeWidth={2} />
                          </button>
                        );
                      }
                      return (
                        <div
                          key={branch}
                          data-menu-row
                          className="group/branch relative z-10 flex items-center gap-0.5 rounded-lg transition-colors"
                        >
                          <button
                            type="button"
                            data-testid={`composer-branch-item-${branch}`}
                            disabled={branchBusy}
                            onClick={() => checkoutBranch(branch)}
                            className="flex min-w-0 flex-1 items-center rounded-lg px-2.5 py-1.5 text-left text-body-sm leading-4 text-ink-2 transition-colors hover:text-ink"
                          >
                            <span className="font-mono text-caption leading-4 break-all">{branch}</span>
                          </button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            data-testid={`composer-branch-delete-${branch}`}
                            disabled={branchBusy}
                            aria-label={t('wb.changes.deleteBranchNamed', branch)}
                            title={t('wb.changes.deleteBranch')}
                            onClick={() => requestDeleteBranch(branch)}
                            className="mr-0.5 shrink-0 text-ink-3/65 opacity-0 transition-opacity hover:bg-red-tint hover:text-red group-hover/branch:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                          >
                            <TrashIcon className="size-3" />
                          </Button>
                        </div>
                      );
                    })}
                    {canCreateNewBranch ? (
                      <button
                        type="button"
                        data-menu-row
                        disabled={branchBusy}
                        onClick={createNewBranch}
                        className="relative z-10 flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-caption font-medium text-ink transition-colors"
                      >
                        <PlusIcon className="size-3 shrink-0 text-ink-3" />
                        <span className="break-all">{t('composer.branchCreateInline', branchQuery)}</span>
                      </button>
                    ) : null}
                  </GlideMenu>
                </ScrollArea>

                <div className="mt-1.5 border-t border-line/60 pt-1.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="new-worktree-session"
                    disabled={branchBusy || remoteReadOnly}
                    title={t('wb.sessions.worktreeSession')}
                    className="w-full justify-start gap-2 rounded-lg px-2.5 text-ink-2 hover:text-ink"
                    onClick={() => {
                      setBranchOpen(false);
                      if (onNewWorktree) {
                        onNewWorktree();
                      } else {
                        postToHost({ type: 'newWorktreeSession', payload: {} });
                      }
                    }}
                  >
                    <GitForkIcon className="size-3.5 shrink-0 text-ink-3" />
                    <span>{t('composer.worktreeShort')}</span>
                  </Button>
                </div>
              </PopoverContent>
            </Popover>
          ) : (
            <span
              data-testid="composer-branch-readonly"
              title={`${t('wb.changes.branch')}: ${currentBranch}`}
              className="inline-flex h-6 min-w-0 shrink items-center gap-1.5 rounded-md px-2 font-mono text-xs leading-4 text-ink-3 max-md:gap-1 max-md:px-1.5"
            >
              <GitBranchIcon className="size-3.5 shrink-0" />
              <span className="min-w-0 leading-4 whitespace-nowrap max-md:truncate">{currentBranch}</span>
            </span>
          )
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <Button
          type="button"
          variant={incognito ? 'secondary' : 'ghost'}
          size="xs"
          disabled={remoteReadOnly}
          aria-pressed={incognito}
          data-testid="composer-incognito-toggle"
          title={t('composer.incognito.title')}
          onClick={() => {
            const next = !incognito;
            setMemoryIncognitoLocal(next);
            postToHost({ type: 'setSessionIncognito', payload: { incognito: next } });
          }}
          className={cn(
            'gap-1 px-2 text-ink-3 hover:bg-hover hover:text-ink max-md:px-1.5',
            incognito && 'bg-accent-tint text-accent-ink hover:bg-accent-tint/85 hover:text-accent-ink',
          )}
        >
          <EyeOffIcon className="size-3 shrink-0" />
          <span className="whitespace-nowrap max-sm:hidden">
            {incognito ? t('composer.incognito.on') : t('composer.incognito.label')}
          </span>
        </Button>
        <UsageBadge />
      </div>

      <Dialog open={addProjectOpen} onOpenChange={setAddProjectOpen}>
        <DialogContent data-testid="composer-add-project-dialog">
          <DialogHeader>
            <DialogTitle>{t('settings.projects.addPathTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('settings.projects.addPathPlaceholder')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            className="font-mono text-body-sm"
            data-testid="composer-add-project-input"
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
              data-testid="composer-add-project-confirm"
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

      <DeleteBranchDialog
        branch={deleteBranchTarget}
        busy={branchBusy}
        testIdPrefix="composer-delete-branch"
        onOpenChange={(open) => !open && setDeleteBranchTarget(null)}
        onConfirm={confirmDeleteBranch}
      />
      <CloudEnvironmentDialog
        open={cloudDialogOpen}
        onOpenChange={setCloudDialogOpen}
        editing={editingCloudEnv}
      />
    </div>
  );
}
