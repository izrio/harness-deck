/**
 * 协作圈「进化资产」结构化视图：
 * - Tab 1: 结构化错题本 LESSONS（不同日复发计数、三振晋升一键审批、归档、一键跑约束 GC）
 * - Tab 2: 跨仓路由与验证探针（私有化 GitLab 多独立仓库映射 + 受保护门禁路径）
 * - Tab 3: 成对 Eval 样本库（触发输入 + 失败 Diff + 人类纠偏）
 */
import type {
  CircleEvalSample,
  CircleLessonView,
  CircleRepoRoute,
  CircleSharedMcpServer,
  CircleSharedSkill,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useT } from '../../../i18n.ts';
import { useView } from '../../../store.ts';
import {
  ArchiveIcon,
  BookIcon,
  CheckCircleIcon,
  DownloadIcon,
  GitBranchIcon,
  GitMergeIcon,
  LockIcon,
  PanelRightIcon,
  PlugIcon,
  PlusIcon,
  RouteIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TrashIcon,
} from '../../icons.tsx';

export interface CircleAssetsViewProps {
  readonly lessons: readonly CircleLessonView[];
  readonly repoRoutes: readonly CircleRepoRoute[];
  readonly evalSamples: readonly CircleEvalSample[];
  readonly sharedSkills?: readonly CircleSharedSkill[];
  readonly sharedMcpServers?: readonly CircleSharedMcpServer[];
  readonly radarOpen?: boolean;
  readonly onToggleRadar?: () => void;
  readonly onOpenAddLesson: () => void;
  readonly onOpenAddRoute: () => void;
  readonly onOpenAddSkill?: () => void;
  readonly onOpenAddMcp?: () => void;
  readonly onImportLocalSkill?: (localSkillId: string) => void;
  readonly onDeleteSharedSkill?: (skillId: string) => void;
  readonly onImportLocalMcp?: (localServerId: string) => void;
  readonly onDeleteSharedMcp?: (serverId: string) => void;
  readonly onApprovePromotion: (lessonId: string) => void;
  readonly onArchiveLesson: (lessonId: string) => void;
  readonly onDeleteRoute: (repoKey: string) => void;
  readonly onRunGc: () => void;
}

export function CircleAssetsView({
  lessons,
  repoRoutes,
  evalSamples,
  sharedSkills = [],
  sharedMcpServers = [],
  radarOpen = true,
  onToggleRadar,
  onOpenAddLesson,
  onOpenAddRoute,
  onOpenAddSkill,
  onOpenAddMcp,
  onImportLocalSkill,
  onDeleteSharedSkill,
  onImportLocalMcp,
  onDeleteSharedMcp,
  onApprovePromotion,
  onArchiveLesson,
  onDeleteRoute,
  onRunGc,
}: CircleAssetsViewProps) {
  const t = useT();
  const localSkills = useView((s) => s.extensions.skills.items);
  const localMcpServers = useView((s) => s.extensions.mcp.servers);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas" data-testid="circle-assets-view">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-line/55 bg-canvas/85 px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <h2 className="m-0 truncate text-heading-sm font-semibold tracking-tight text-ink">{t('circle.assets.tab')}</h2>
          <span className="hidden truncate text-caption text-ink-3 md:inline">{t('circle.assets.subtitle')}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" variant="outline" size="xs" data-testid="circle-run-gc-btn" onClick={onRunGc}>
            <SparklesIcon className="size-3" />
            <span>{t('circle.assets.runGc')}</span>
          </Button>
          <Button type="button" variant="secondary" size="xs" data-testid="circle-add-lesson-btn" onClick={onOpenAddLesson}>
            <PlusIcon className="size-3" />
            <span>{t('circle.assets.addLesson')}</span>
          </Button>
          <Button type="button" variant="secondary" size="xs" data-testid="circle-add-route-btn" onClick={onOpenAddRoute}>
            <RouteIcon className="size-3" />
            <span>{t('circle.assets.addRoute')}</span>
          </Button>
          {onToggleRadar ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="circle-toggle-radar-btn"
              aria-label={t('circle.header.toggleRadar')}
              aria-pressed={radarOpen}
              onClick={onToggleRadar}
            >
              <PanelRightIcon className="size-3.5 text-ink-2" />
            </Button>
          ) : null}
        </div>
      </div>

      <Tabs defaultValue="lessons" className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pt-3">
        <TabsList className="w-fit">
          <TabsTrigger value="lessons" data-testid="circle-assets-tab-lessons">
            {t('circle.assets.lessonsTab')} ({lessons.length})
          </TabsTrigger>
          <TabsTrigger value="routes" data-testid="circle-assets-tab-routes">
            {t('circle.assets.routesTab')} ({repoRoutes.length})
          </TabsTrigger>
          <TabsTrigger value="evals" data-testid="circle-assets-tab-evals">
            {t('circle.assets.evalsTab')} ({evalSamples.length})
          </TabsTrigger>
          <TabsTrigger value="rules-mcp" data-testid="circle-assets-tab-rules-mcp">
            {t('circle.assets.rulesMcpTab')} ({sharedSkills.length + sharedMcpServers.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="lessons" className="mt-3 flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="min-h-0 flex-1 pb-6">
            {lessons.length === 0 ? (
              <div className="rounded-2xl bg-field/50 px-6 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/50">
                {t('circle.assets.emptyLessons')}
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 px-4 ring-1 ring-inset ring-line/45 dark:bg-surface/65">
                {lessons.map((lesson) => {
                  const statusKey = `circle.assets.status.${lesson.status}` as const;
                  return (
                    <div key={lesson.id} className="flex flex-col gap-2 py-3.5" data-testid={`lesson-row-${lesson.id}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-caption font-semibold text-ink">{lesson.id}</span>
                          <Badge variant="outline" className="text-micro font-normal">
                            {lesson.scope}
                          </Badge>
                          <Badge
                            variant="secondary"
                            className={
                              lesson.status === 'promotion_proposed'
                                ? 'bg-orange-tint text-orange text-micro font-semibold tabular-nums'
                                : lesson.status === 'promoted'
                                  ? 'bg-green-tint text-green text-micro font-medium tabular-nums'
                                  : 'text-micro font-normal tabular-nums'
                            }
                          >
                            {t(statusKey)} · Seen {lesson.distinctDatesCount}×
                          </Badge>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {lesson.status === 'promotion_proposed' ? (
                            <Button
                              type="button"
                              variant="default"
                              size="xs"
                              onClick={() => onApprovePromotion(lesson.id)}
                              className="gap-1"
                            >
                              <GitMergeIcon className="size-3" />
                              <span>{t('circle.card.promoApprove')}</span>
                            </Button>
                          ) : null}
                          {lesson.status !== 'archived' ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => onArchiveLesson(lesson.id)}
                              className="gap-1 text-ink-3"
                            >
                              <ArchiveIcon className="size-3" />
                              <span>{t('circle.assets.archive')}</span>
                            </Button>
                          ) : null}
                        </div>
                      </div>
                      <div className="text-body-sm font-medium text-ink">{lesson.pattern}</div>
                      <div className="text-caption text-ink-3">{lesson.triggerCondition}</div>
                      {lesson.occurrences.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {lesson.occurrences.slice(-4).map((occ) => (
                            <span
                              key={occ.id}
                              className="rounded-md bg-canvas/80 px-2 py-0.5 text-micro text-ink-3 tabular-nums dark:bg-page/60"
                            >
                              {occ.dateKey} · {occ.source}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </TabsContent>

        <TabsContent value="routes" className="mt-3 flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="min-h-0 flex-1 pb-6">
            {repoRoutes.length === 0 ? (
              <div className="rounded-2xl bg-field/50 px-6 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/50">
                {t('circle.assets.emptyRoutes')}
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 px-4 ring-1 ring-inset ring-line/45 dark:bg-surface/65">
                {repoRoutes.map((route) => (
                  <div key={route.repoKey} className="flex flex-col gap-2 py-3.5" data-testid={`route-row-${route.repoKey}`}>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <GitBranchIcon className="size-4 text-accent-ink" />
                        <span className="text-[13px] font-semibold text-ink">{route.repoKey}</span>
                        <Badge variant="secondary" className="text-micro font-normal">
                          {route.roleTag}
                        </Badge>
                        <span className="font-mono text-caption text-ink-3">{route.gitlabProjectPath}</span>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t('common.delete')}
                        onClick={() => onDeleteRoute(route.repoKey)}
                      >
                        <TrashIcon className="size-3.5 text-ink-3" />
                      </Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-caption text-ink-2">
                      {route.ownerHandles.map((h) => (
                        <Badge key={h} variant="outline" className="text-micro text-accent-ink">
                          @{h}
                        </Badge>
                      ))}
                      {route.probes.singleTest ? (
                        <span className="inline-flex items-center gap-1 rounded-md bg-canvas/75 px-2 py-0.5 font-mono text-micro text-ink-3 dark:bg-page/50">
                          <ShieldCheckIcon className="size-3 text-green" />
                          {route.probes.singleTest}
                        </span>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </TabsContent>

        <TabsContent value="evals" className="mt-3 flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="min-h-0 flex-1 pb-6">
            {evalSamples.length === 0 ? (
              <div className="rounded-2xl bg-field/50 px-6 py-10 text-center text-body-sm text-ink-3 dark:bg-surface/50">
                {t('circle.assets.emptyEvals')}
              </div>
            ) : (
              <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 px-4 ring-1 ring-inset ring-line/45 dark:bg-surface/65">
                {evalSamples.map((sample) => (
                  <div key={sample.id} className="flex flex-col gap-1.5 py-3.5">
                    <div className="flex items-center gap-2">
                      <CheckCircleIcon className="size-3.5 text-accent-ink" />
                      <span className="font-mono text-caption font-medium text-ink">{sample.id}</span>
                      <Badge variant="outline" className="text-micro">
                        {sample.scope}
                      </Badge>
                      {sample.lessonId ? (
                        <Badge variant="secondary" className="font-mono text-micro">
                          {sample.lessonId}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="text-caption text-ink-3">{sample.triggerInput}</div>
                    <div className="text-body-sm font-medium text-ink">{sample.humanFeedback}</div>
                  </div>
                ))}
              </div>
            )}
          </ScrollArea>
        </TabsContent>

        <TabsContent value="rules-mcp" className="mt-3 flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea className="min-h-0 flex-1 pb-6">
            <div className="flex flex-col gap-6">
              {/* 圈子共享 Skills / 规则包 */}
              <section className="flex flex-col gap-2.5" data-testid="circle-shared-skills-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold tracking-tight text-ink">
                      {t('circle.assets.sharedSkillsTitle')}
                    </div>
                    <div className="text-caption text-ink-3">{t('circle.assets.sharedSkillsSub')}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {onImportLocalSkill ? (
                      <Popover>
                        <PopoverTrigger asChild>
                          <Button type="button" variant="outline" size="xs" data-testid="circle-import-skill-trigger">
                            <DownloadIcon className="size-3" />
                            <span>{t('circle.assets.importLocalSkill')}</span>
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent align="end" className="w-64 p-1.5">
                          {localSkills.length === 0 ? (
                            <div className="px-2.5 py-2 text-caption text-ink-3">{t('circle.assets.noLocalSkills')}</div>
                          ) : (
                            <div className="flex flex-col gap-0.5">
                              {localSkills.map((sk) => (
                                <button
                                  key={sk.id}
                                  type="button"
                                  data-testid={`circle-import-local-skill-${sk.id}`}
                                  onClick={() => onImportLocalSkill(sk.id)}
                                  className="flex flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
                                >
                                  <span className="truncate text-body-sm font-medium text-ink">{sk.name}</span>
                                  {sk.description ? (
                                    <span className="truncate text-micro text-ink-3">{sk.description}</span>
                                  ) : null}
                                </button>
                              ))}
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                    ) : null}
                    {onOpenAddSkill ? (
                      <Button type="button" variant="secondary" size="xs" data-testid="circle-add-skill-btn" onClick={onOpenAddSkill}>
                        <PlusIcon className="size-3" />
                        <span>{t('circle.assets.addSkill')}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                {sharedSkills.length === 0 ? (
                  <div className="rounded-2xl bg-field/50 px-5 py-7 text-center text-body-sm text-ink-3 dark:bg-surface/50">
                    {t('circle.assets.emptySharedSkills')}
                  </div>
                ) : (
                  <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 px-4 ring-1 ring-inset ring-line/45 dark:bg-surface/65">
                    {sharedSkills.map((sk) => (
                      <div key={sk.id} className="flex items-start justify-between gap-3 py-3.5" data-testid={`shared-skill-row-${sk.id}`}>
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <BookIcon className="size-3.5 shrink-0 text-accent-ink" />
                            <span className="text-[13px] font-semibold text-ink">{sk.name}</span>
                            {sk.scope ? (
                              <Badge variant="outline" className="text-micro font-normal">
                                {sk.scope}
                              </Badge>
                            ) : null}
                            {sk.importedFrom ? (
                              <Badge variant="secondary" className="text-micro font-normal">
                                {sk.importedFrom}
                              </Badge>
                            ) : null}
                          </div>
                          {sk.description ? <div className="text-caption text-ink-3">{sk.description}</div> : null}
                          <div className="line-clamp-2 font-mono text-micro text-ink-3">{sk.content}</div>
                        </div>
                        {onDeleteSharedSkill ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t('common.delete')}
                            onClick={() => onDeleteSharedSkill(sk.id)}
                          >
                            <TrashIcon className="size-3.5 text-ink-3" />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* 圈子共享 MCP 池 */}
              <section className="flex flex-col gap-2.5" data-testid="circle-shared-mcp-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[13px] font-semibold tracking-tight text-ink">
                      {t('circle.assets.sharedMcpTitle')}
                    </div>
                    <div className="text-caption text-ink-3">{t('circle.assets.sharedMcpSub')}</div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {onImportLocalMcp ? (
                      <Popover>
                        <PopoverTrigger asChild>
                          <Button type="button" variant="outline" size="xs" data-testid="circle-import-mcp-trigger">
                            <DownloadIcon className="size-3" />
                            <span>{t('circle.assets.importLocalMcp')}</span>
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent align="end" className="w-64 p-1.5">
                          {localMcpServers.length === 0 ? (
                            <div className="px-2.5 py-2 text-caption text-ink-3">{t('circle.assets.noLocalMcp')}</div>
                          ) : (
                            <div className="flex flex-col gap-0.5">
                              {localMcpServers.map((srv) => (
                                <button
                                  key={srv.id}
                                  type="button"
                                  data-testid={`circle-import-local-mcp-${srv.id}`}
                                  onClick={() => onImportLocalMcp(srv.id)}
                                  className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
                                >
                                  <span className="truncate text-body-sm font-medium text-ink">{srv.name}</span>
                                  <Badge variant="secondary" className="shrink-0 font-mono text-micro uppercase">
                                    {srv.transport}
                                  </Badge>
                                </button>
                              ))}
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>
                    ) : null}
                    {onOpenAddMcp ? (
                      <Button type="button" variant="secondary" size="xs" data-testid="circle-add-mcp-btn" onClick={onOpenAddMcp}>
                        <PlusIcon className="size-3" />
                        <span>{t('circle.assets.addMcp')}</span>
                      </Button>
                    ) : null}
                  </div>
                </div>

                {sharedMcpServers.length === 0 ? (
                  <div className="rounded-2xl bg-field/50 px-5 py-7 text-center text-body-sm text-ink-3 dark:bg-surface/50">
                    {t('circle.assets.emptySharedMcp')}
                  </div>
                ) : (
                  <div className="flex flex-col divide-y divide-line/50 overflow-hidden rounded-2xl bg-field/55 px-4 ring-1 ring-inset ring-line/45 dark:bg-surface/65">
                    {sharedMcpServers.map((srv) => (
                      <div key={srv.id} className="flex items-start justify-between gap-3 py-3.5" data-testid={`shared-mcp-row-${srv.id}`}>
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <PlugIcon className="size-3.5 shrink-0 text-accent-ink" />
                            <span className="text-[13px] font-semibold text-ink">{srv.name}</span>
                            <Badge variant="secondary" className="font-mono text-micro uppercase">
                              {srv.transport}
                            </Badge>
                            {srv.hasSecretHeaders || srv.hasSecretEnv ? (
                              <Badge variant="outline" className="gap-1 text-micro font-normal text-green">
                                <LockIcon className="size-2.5" />
                                <span>{t('circle.assets.secretProtected')}</span>
                              </Badge>
                            ) : null}
                          </div>
                          <div className="truncate font-mono text-micro text-ink-3">
                            {srv.transport === 'stdio'
                              ? `${srv.command ?? ''} ${(srv.args ?? []).join(' ')}`.trim()
                              : srv.url}
                          </div>
                        </div>
                        {onDeleteSharedMcp ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t('common.delete')}
                            onClick={() => onDeleteSharedMcp(srv.id)}
                          >
                            <TrashIcon className="size-3.5 text-ink-3" />
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </div>
  );
}
