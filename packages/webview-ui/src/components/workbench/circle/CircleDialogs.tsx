/**
 * 协作圈交互弹窗集合（统一使用 shadcn-ui `size="sm"` 等高表单控件）：
 * 1. `RejectLessonDialog`：打回交付并沉淀错题 + Eval 成对样本
 * 2. `CreateBotDialog`：新建云端 Docker Bot（6 大双环预置模板 + 托管 / BYO-Docker）
 * 3. `RecordLessonDialog`：手动录错题（支持填写事故日期验证三振晋升）
 * 4. `RepoRouteDialog`：配置私有 GitLab 多仓路由、门禁路径与验证探针（支持编辑）
 * 5. `SharedSkillDialog`：新建或编辑圈子共享规则包 / Skill
 * 6. `SharedMcpDialog`：新建或编辑圈子共享 MCP 服务器
 * 7. `CreateChannelDialog`：新建自定义协作频道
 */
import { useEffect, useState } from 'react';
import type {
  CircleBotBackendKind,
  CircleBotPermission,
  CircleBotReasoningEffort,
  CircleBotTemplateId,
  CircleBotView,
  CircleRepoRoute,
  CircleSharedMcpServer,
  CircleSharedSkill,
  CircleTaskView,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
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
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../../i18n.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';

interface BotTemplatePreset {
  readonly id: CircleBotTemplateId;
  readonly label: string;
  readonly handle: string;
  readonly name: string;
  readonly loopKind: 'fast' | 'slow';
  readonly cron: string;
  readonly prompt: string;
}

const BOT_PRESETS: readonly BotTemplatePreset[] = [
  {
    id: 'daily-code-scan',
    label: '快环 · 每日代码巡检官',
    handle: 'daily-code-scan',
    name: '每日代码巡检官',
    loopKind: 'fast',
    cron: '30 8 * * 1-5',
    prompt: '每日扫描多仓代码安全隐患、空指针与幂等缺陷，按 CODEOWNERS 与 git blame 自动 @对应成员 AI 准备修复方案。',
  },
  {
    id: 'api-contract-guard',
    label: '快环 · 跨仓契约漂移哨兵',
    handle: 'api-contract-guard',
    name: '跨仓契约漂移哨兵',
    loopKind: 'fast',
    cron: '0 9 * * 1-5',
    prompt: '同时比对后端 DTO/OpenAPI 与前端 TS API Client，发现字段名或可空性漂移后在同线程联合 @前后端 AI 对账。',
  },
  {
    id: 'mr-impact-radar',
    label: '快环 · GitLab MR 影响雷达',
    handle: 'mr-impact-radar',
    name: 'GitLab MR 影响雷达',
    loopKind: 'fast',
    cron: '',
    prompt: '监听私有 GitLab MR Webhook，分析上游契约变动对下游前端仓库的调用影响并派单预适配。',
  },
  {
    id: 'ci-red-rescue',
    label: '快环 · CI 红灯急救员',
    handle: 'ci-red-rescue',
    name: 'CI 红灯急救员',
    loopKind: 'fast',
    cron: '',
    prompt: '监听 GitLab Pipeline 失败事件，分析失败日志并 @提交人的 AI 在独立 Worktree 中准备修复补丁。',
  },
  {
    id: 'nightly-retro',
    label: '慢环 · 夜间复盘官（错题三振）',
    handle: 'nightly-retro',
    name: '夜间复盘官',
    loopKind: 'slow',
    cron: '0 2 * * *',
    prompt: '每晚扫描过去 24h 的 Git 返工、GitLab MR Review 评论、圈子打回样本与门禁拦截记录，去重沉淀错题并在不同日期三振时发起硬门禁晋升提案。',
  },
  {
    id: 'constraint-gc',
    label: '慢环 · 约束 GC 园丁',
    handle: 'constraint-gc',
    name: '约束 GC 园丁',
    loopKind: 'slow',
    cron: '0 22 * * 0',
    prompt: '每周日清理已晋升为业务仓 CI 门禁的重复软规则，归档 60 天未复发的沉睡错题。',
  },
  {
    id: 'custom',
    label: '自定义云端 Bot',
    handle: 'custom-bot',
    name: '自定义巡检 Bot',
    loopKind: 'fast',
    cron: '0 10 * * 1-5',
    prompt: '请描述该云端 Bot 的巡检目标、检查清单与发现问题后需要 @ 的负责人规则。',
  },
];

export function RejectLessonDialog({
  task,
  onClose,
}: {
  readonly task: CircleTaskView | undefined;
  readonly onClose: () => void;
}) {
  const t = useT();
  const [reason, setReason] = useState('');
  const [scope, setScope] = useState(task?.repoKey || 'cross-repo');
  const [recordLesson, setRecordLesson] = useState(true);

  useEffect(() => {
    if (task) {
      setReason('');
      setScope(task.repoKey || 'cross-repo');
      setRecordLesson(true);
    }
  }, [task]);

  if (!task) return null;

  const submit = () => {
    const clean = reason.trim();
    if (!clean) return;
    postToHost({
      type: 'circleRejectTask',
      payload: {
        taskId: task.id,
        reason: clean,
        recordLesson,
        scope: scope.trim() || 'cross-repo',
      },
    });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="circle-reject-dialog">
        <DialogHeader>
          <DialogTitle>{t('circle.rejectDialog.title')}</DialogTitle>
          <DialogDescription>{t('circle.rejectDialog.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="reject-reason">{t('circle.rejectDialog.reasonLabel')}</Label>
            <Textarea
              id="reject-reason"
              data-testid="circle-reject-reason"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={t('circle.rejectDialog.reasonPlaceholder')}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="reject-scope">{t('circle.rejectDialog.scopeLabel')}</Label>
            <Input
              id="reject-scope"
              size="sm"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
            />
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-body-sm text-ink">
            <Checkbox checked={recordLesson} onCheckedChange={(v) => setRecordLesson(v === true)} />
            <span>{t('circle.rejectDialog.recordToggle')}</span>
          </label>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={!reason.trim()}
            data-testid="circle-reject-submit"
            onClick={submit}
          >
            {t('circle.rejectDialog.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const BOT_BACKEND_OPTIONS: readonly {
  readonly id: CircleBotBackendKind;
  readonly labelKey:
    | 'circle.botDialog.backendAuto'
    | 'circle.botDialog.backendClaude'
    | 'circle.botDialog.backendCodex'
    | 'circle.botDialog.backendPi'
    | 'circle.botDialog.backendDsh'
    | 'circle.botDialog.backendZcode'
    | 'circle.botDialog.backendCodebuddy'
    | 'circle.botDialog.backendAcp'
    | 'circle.botDialog.backendApiAgent';
}[] = [
  { id: 'auto', labelKey: 'circle.botDialog.backendAuto' },
  { id: 'claude', labelKey: 'circle.botDialog.backendClaude' },
  { id: 'codex', labelKey: 'circle.botDialog.backendCodex' },
  { id: 'pi', labelKey: 'circle.botDialog.backendPi' },
  { id: 'dsh', labelKey: 'circle.botDialog.backendDsh' },
  { id: 'zcode', labelKey: 'circle.botDialog.backendZcode' },
  { id: 'codebuddy', labelKey: 'circle.botDialog.backendCodebuddy' },
  { id: 'acp', labelKey: 'circle.botDialog.backendAcp' },
  { id: 'api-agent', labelKey: 'circle.botDialog.backendApiAgent' },
];

export function CreateBotDialog({
  open,
  bot,
  sharedSkills = [],
  sharedMcpServers = [],
  onClose,
}: {
  readonly open: boolean;
  readonly bot?: CircleBotView;
  readonly sharedSkills?: readonly CircleSharedSkill[];
  readonly sharedMcpServers?: readonly CircleSharedMcpServer[];
  readonly onClose: () => void;
}) {
  const t = useT();
  const discoveredModels = useView((s) => s.models.options);
  const isEditing = Boolean(bot);

  const [templateId, setTemplateId] = useState<CircleBotTemplateId>('daily-code-scan');
  const [handle, setHandle] = useState('daily-code-scan-2');
  const [name, setName] = useState('每日代码巡检官');
  const [loopKind, setLoopKind] = useState<'fast' | 'slow'>('fast');
  const [runtimeMode, setRuntimeMode] = useState<'managed' | 'byo-docker'>('managed');
  const [cron, setCron] = useState('30 8 * * 1-5');
  const [targetRepos, setTargetRepos] = useState('');
  const [backendKind, setBackendKind] = useState<CircleBotBackendKind>('auto');
  const [acpCommand, setAcpCommand] = useState('');
  const [acpArgs, setAcpArgs] = useState('');
  const [model, setModel] = useState('');
  const [reasoningEffort, setReasoningEffort] = useState<'default' | CircleBotReasoningEffort>('default');
  const [permission, setPermission] = useState<CircleBotPermission>('read-only');
  const [useRepoRules, setUseRepoRules] = useState(true);
  const [useCircleLessons, setUseCircleLessons] = useState(true);
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([]);
  const [customRules, setCustomRules] = useState('');
  const [builtinMcpCircle, setBuiltinMcpCircle] = useState(true);
  const [builtinMcpGitlab, setBuiltinMcpGitlab] = useState(true);
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([]);
  const [prompt, setPrompt] = useState(BOT_PRESETS[0]!.prompt);

  useEffect(() => {
    if (!open) return;
    if (bot) {
      setTemplateId(bot.templateId);
      setHandle(bot.handle);
      setName(bot.name);
      setLoopKind(bot.loopKind);
      setRuntimeMode(bot.runtimeMode);
      setCron(bot.cronExpression ?? '');
      setTargetRepos(bot.targetRepos.join(', '));
      setBackendKind(bot.backendKind ?? 'auto');
      setAcpCommand(bot.acpCommand ?? '');
      setAcpArgs((bot.acpArgs ?? []).join(' '));
      setModel(bot.model ?? '');
      setReasoningEffort(bot.reasoningEffort ?? 'default');
      setPermission(bot.permission ?? 'read-only');
      setUseRepoRules(bot.useRepoRules ?? bot.loopKind === 'fast');
      setUseCircleLessons(bot.useCircleLessons ?? true);
      setSelectedSkillIds([...(bot.skillIds ?? [])]);
      setCustomRules(bot.customRules ?? '');
      setBuiltinMcpCircle(bot.builtinMcpCircle ?? true);
      setBuiltinMcpGitlab(bot.builtinMcpGitlab ?? true);
      setSelectedMcpIds([...(bot.mcpServerIds ?? [])]);
      setPrompt(bot.prompt);
    } else {
      setTemplateId('daily-code-scan');
      setHandle('daily-code-scan-2');
      setName(BOT_PRESETS[0]!.name);
      setLoopKind(BOT_PRESETS[0]!.loopKind);
      setRuntimeMode('managed');
      setCron(BOT_PRESETS[0]!.cron);
      setTargetRepos('');
      setBackendKind('auto');
      setAcpCommand('');
      setAcpArgs('');
      setModel('');
      setReasoningEffort('default');
      setPermission('read-only');
      setUseRepoRules(true);
      setUseCircleLessons(true);
      setSelectedSkillIds([]);
      setCustomRules('');
      setBuiltinMcpCircle(true);
      setBuiltinMcpGitlab(true);
      setSelectedMcpIds([]);
      setPrompt(BOT_PRESETS[0]!.prompt);
    }
  }, [open, bot]);

  const applyPreset = (id: CircleBotTemplateId) => {
    setTemplateId(id);
    const preset = BOT_PRESETS.find((p) => p.id === id);
    if (!preset) return;
    setHandle(preset.handle);
    setName(preset.name);
    setLoopKind(preset.loopKind);
    setCron(preset.cron);
    setPrompt(preset.prompt);
    setUseRepoRules(preset.loopKind === 'fast');
  };

  const toggleId = (list: string[], id: string, checked: boolean): string[] =>
    checked ? (list.includes(id) ? list : [...list, id]) : list.filter((item) => item !== id);

  const submit = () => {
    const cleanHandle = handle.trim().replace(/^@/u, '');
    if (!cleanHandle || !name.trim() || !prompt.trim()) return;
    const repos = targetRepos
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const parsedAcpArgs = acpArgs
      .split(/\s+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    postToHost({
      type: 'circleUpsertBot',
      payload: {
        ...(bot ? { id: bot.id } : {}),
        handle: cleanHandle,
        name: name.trim(),
        description: prompt.trim().slice(0, 140),
        loopKind,
        templateId,
        runtimeMode,
        enabled: bot ? bot.enabled : true,
        triggers: cron.trim() ? ['cron', 'mention'] : ['gitlab_webhook', 'mention'],
        // 编辑已有 Bot 时显式下发空串，确保用户清空字段能真正清除 Hub 端旧值。
        ...(bot ? { cronExpression: cron.trim() } : cron.trim() ? { cronExpression: cron.trim() } : {}),
        targetRepos: repos,
        prompt: prompt.trim(),
        backendKind,
        ...(backendKind === 'acp' && acpCommand.trim() ? { acpCommand: acpCommand.trim() } : {}),
        ...(backendKind === 'acp' && parsedAcpArgs.length > 0 ? { acpArgs: parsedAcpArgs } : {}),
        ...(bot ? { model: model.trim() } : model.trim() ? { model: model.trim() } : {}),
        ...(reasoningEffort !== 'default' ? { reasoningEffort } : {}),
        permission,
        useRepoRules,
        useCircleLessons,
        skillIds: selectedSkillIds,
        ...(bot ? { customRules: customRules.trim() } : customRules.trim() ? { customRules: customRules.trim() } : {}),
        builtinMcpCircle,
        builtinMcpGitlab,
        mcpServerIds: selectedMcpIds,
      },
    });
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-xl" data-testid="circle-create-bot-dialog">
        <DialogHeader>
          <DialogTitle>{isEditing ? t('circle.botDialog.editTitle') : t('circle.botDialog.title')}</DialogTitle>
          <DialogDescription>{t('circle.botDialog.desc')}</DialogDescription>
        </DialogHeader>
        <ScrollArea className="max-h-[68vh] pr-3">
          <div className="flex flex-col gap-4 py-1">
            {!isEditing ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-template">{t('circle.botDialog.template')}</Label>
                <Select value={templateId} onValueChange={(v) => applyPreset(v as CircleBotTemplateId)}>
                  <SelectTrigger id="bot-template" size="sm" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {BOT_PRESETS.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-handle">{t('circle.botDialog.handle')}</Label>
                <Input
                  id="bot-handle"
                  size="sm"
                  data-testid="circle-bot-handle-input"
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-name">{t('circle.botDialog.name')}</Label>
                <Input
                  id="bot-name"
                  size="sm"
                  data-testid="circle-bot-name-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-loop">{t('circle.botDialog.loopKind')}</Label>
                <Select value={loopKind} onValueChange={(v) => setLoopKind(v as 'fast' | 'slow')}>
                  <SelectTrigger id="bot-loop" size="sm" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="fast">{t('circle.botDialog.loopFast')}</SelectItem>
                    <SelectItem value="slow">{t('circle.botDialog.loopSlow')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-runtime">{t('circle.botDialog.runtimeMode')}</Label>
                <Select value={runtimeMode} onValueChange={(v) => setRuntimeMode(v as 'managed' | 'byo-docker')}>
                  <SelectTrigger id="bot-runtime" size="sm" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="managed">{t('circle.radar.managedBadge')}</SelectItem>
                    <SelectItem value="byo-docker">{t('circle.radar.byoBadge')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-cron">{t('circle.botDialog.cron')}</Label>
                <Input
                  id="bot-cron"
                  size="sm"
                  value={cron}
                  onChange={(e) => setCron(e.target.value)}
                  placeholder="30 8 * * 1-5"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bot-repos">{t('circle.botDialog.targetRepos')}</Label>
                <Input
                  id="bot-repos"
                  size="sm"
                  value={targetRepos}
                  onChange={(e) => setTargetRepos(e.target.value)}
                  placeholder="web-admin, order-service"
                />
              </div>
            </div>

            {/* 区块：底层运行时与模型 */}
            <div className="flex flex-col gap-3 rounded-xl bg-field/55 p-3 ring-1 ring-inset ring-line/50 dark:bg-surface/60">
              <div className="text-caption font-semibold text-ink">{t('circle.botDialog.runtimeSection')}</div>
              <div className="grid grid-cols-2 gap-3">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="bot-backend">{t('circle.botDialog.backendKind')}</Label>
                  <Select value={backendKind} onValueChange={(v) => setBackendKind(v as CircleBotBackendKind)}>
                    <SelectTrigger id="bot-backend" size="sm" data-testid="circle-bot-backend-select" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {BOT_BACKEND_OPTIONS.map((opt) => (
                        <SelectItem key={opt.id} value={opt.id}>
                          {t(opt.labelKey)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="bot-permission">{t('circle.botDialog.permission')}</Label>
                  <Select value={permission} onValueChange={(v) => setPermission(v as CircleBotPermission)}>
                    <SelectTrigger id="bot-permission" size="sm" data-testid="circle-bot-permission-select" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="read-only">{t('circle.botDialog.permReadOnly')}</SelectItem>
                      <SelectItem value="workspace-write">{t('circle.botDialog.permWrite')}</SelectItem>
                      <SelectItem value="danger-full-access">{t('circle.botDialog.permFull')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2 flex flex-col gap-1.5">
                  <Label htmlFor="bot-model">{t('circle.botDialog.model')}</Label>
                  <Input
                    id="bot-model"
                    size="sm"
                    data-testid="circle-bot-model-input"
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={t('circle.botDialog.modelPlaceholder')}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="bot-effort">{t('circle.botDialog.effort')}</Label>
                  <Select
                    value={reasoningEffort}
                    onValueChange={(v) => setReasoningEffort(v as 'default' | CircleBotReasoningEffort)}
                  >
                    <SelectTrigger id="bot-effort" size="sm" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="default">{t('circle.botDialog.effortDefault')}</SelectItem>
                      <SelectItem value="low">Low</SelectItem>
                      <SelectItem value="medium">Medium</SelectItem>
                      <SelectItem value="high">High</SelectItem>
                      <SelectItem value="max">Max</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {discoveredModels.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-micro text-ink-3">{t('circle.botDialog.modelPickHint')}:</span>
                  {discoveredModels.slice(0, 6).map((m) => (
                    <Button
                      key={`${m.provider}-${m.model}`}
                      type="button"
                      variant={model === m.model ? 'default' : 'outline'}
                      size="xs"
                      onClick={() => setModel(m.model)}
                    >
                      {m.name || m.model}
                    </Button>
                  ))}
                </div>
              ) : null}

              {backendKind === 'acp' ? (
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="bot-acp-cmd">{t('circle.botDialog.acpCommand')}</Label>
                    <Input
                      id="bot-acp-cmd"
                      size="sm"
                      value={acpCommand}
                      onChange={(e) => setAcpCommand(e.target.value)}
                      placeholder="omp"
                    />
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="bot-acp-args">{t('circle.botDialog.acpArgs')}</Label>
                    <Input
                      id="bot-acp-args"
                      size="sm"
                      value={acpArgs}
                      onChange={(e) => setAcpArgs(e.target.value)}
                      placeholder="acp"
                    />
                  </div>
                </div>
              ) : null}
            </div>

            {/* 区块：巡检 Rules 与 Skills（三层自动合成） */}
            <div className="flex flex-col gap-2.5 rounded-xl bg-field/55 p-3 ring-1 ring-inset ring-line/50 dark:bg-surface/60">
              <div className="text-caption font-semibold text-ink">{t('circle.botDialog.rulesSection')}</div>
              <label className="flex cursor-pointer items-center gap-2 text-body-sm text-ink-2">
                <Checkbox
                  data-testid="circle-bot-repo-rules"
                  checked={useRepoRules}
                  onCheckedChange={(v) => setUseRepoRules(v === true)}
                />
                <span>{t('circle.botDialog.useRepoRules')}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-body-sm text-ink-2">
                <Checkbox
                  data-testid="circle-bot-circle-lessons"
                  checked={useCircleLessons}
                  onCheckedChange={(v) => setUseCircleLessons(v === true)}
                />
                <span>{t('circle.botDialog.useCircleLessons')}</span>
              </label>

              <div className="flex flex-col gap-1.5 pt-1">
                <div className="text-micro font-medium text-ink-3">{t('circle.botDialog.sharedSkills')}</div>
                {sharedSkills.length === 0 ? (
                  <div className="text-micro text-ink-3">{t('circle.botDialog.sharedSkillsEmpty')}</div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {sharedSkills.map((sk) => (
                      <label
                        key={sk.id}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-canvas/75 px-2.5 py-1.5 text-caption text-ink ring-1 ring-inset ring-line/45 dark:bg-page/55"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Checkbox
                            data-testid={`circle-bot-skill-${sk.id}`}
                            checked={selectedSkillIds.includes(sk.id)}
                            onCheckedChange={(v) => setSelectedSkillIds((prev) => toggleId(prev, sk.id, v === true))}
                          />
                          <span className="truncate font-medium">{sk.name}</span>
                        </span>
                        {sk.scope ? (
                          <Badge variant="outline" className="shrink-0 text-micro font-normal">
                            {sk.scope}
                          </Badge>
                        ) : null}
                      </label>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-1.5 pt-1">
                <Label htmlFor="bot-custom-rules">{t('circle.botDialog.customRules')}</Label>
                <Textarea
                  id="bot-custom-rules"
                  data-testid="circle-bot-custom-rules"
                  rows={2}
                  value={customRules}
                  onChange={(e) => setCustomRules(e.target.value)}
                  placeholder={t('circle.botDialog.customRulesPlaceholder')}
                />
              </div>
            </div>

            {/* 区块：巡检 MCP 挂载 */}
            <div className="flex flex-col gap-2.5 rounded-xl bg-field/55 p-3 ring-1 ring-inset ring-line/50 dark:bg-surface/60">
              <div className="text-caption font-semibold text-ink">{t('circle.botDialog.mcpSection')}</div>
              <label className="flex cursor-pointer items-center gap-2 text-body-sm text-ink-2">
                <Checkbox
                  data-testid="circle-bot-mcp-circle"
                  checked={builtinMcpCircle}
                  onCheckedChange={(v) => setBuiltinMcpCircle(v === true)}
                />
                <span>{t('circle.botDialog.builtinMcpCircle')}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2 text-body-sm text-ink-2">
                <Checkbox
                  data-testid="circle-bot-mcp-gitlab"
                  checked={builtinMcpGitlab}
                  onCheckedChange={(v) => setBuiltinMcpGitlab(v === true)}
                />
                <span>{t('circle.botDialog.builtinMcpGitlab')}</span>
              </label>

              <div className="flex flex-col gap-1.5 pt-1">
                <div className="text-micro font-medium text-ink-3">{t('circle.botDialog.sharedMcp')}</div>
                {sharedMcpServers.length === 0 ? (
                  <div className="text-micro text-ink-3">{t('circle.botDialog.sharedMcpEmpty')}</div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {sharedMcpServers.map((srv) => (
                      <label
                        key={srv.id}
                        className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-canvas/75 px-2.5 py-1.5 text-caption text-ink ring-1 ring-inset ring-line/45 dark:bg-page/55"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Checkbox
                            data-testid={`circle-bot-mcp-${srv.id}`}
                            checked={selectedMcpIds.includes(srv.id)}
                            onCheckedChange={(v) => setSelectedMcpIds((prev) => toggleId(prev, srv.id, v === true))}
                          />
                          <span className="truncate font-medium">{srv.name}</span>
                        </span>
                        <Badge variant="secondary" className="shrink-0 font-mono text-micro uppercase">
                          {srv.transport}
                        </Badge>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="bot-prompt">{t('circle.botDialog.prompt')}</Label>
              <Textarea id="bot-prompt" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </div>
          </div>
        </ScrollArea>
        <DialogFooter className="flex items-center gap-2">
          {bot ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="circle-bot-delete"
              className="mr-auto text-ink-3 hover:bg-red-tint hover:text-red"
              onClick={() => {
                postToHost({ type: 'circleDeleteBot', payload: { botId: bot.id } });
                onClose();
              }}
            >
              {t('circle.botDialog.delete')}
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="button" variant="default" size="sm" data-testid="circle-bot-submit" onClick={submit}>
            {isEditing ? t('circle.botDialog.save') : t('circle.botDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RecordLessonDialog({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const t = useT();
  const [scope, setScope] = useState('cross-repo');
  const [trigger, setTrigger] = useState('');
  const [pattern, setPattern] = useState('');
  const [summary, setSummary] = useState('');
  const [dateKey, setDateKey] = useState(() => new Date().toISOString().slice(0, 10));

  // 每次打开弹窗时刷新为当天日期，避免跨天打开仍沿用旧日期。
  useEffect(() => {
    if (open) setDateKey(new Date().toISOString().slice(0, 10));
  }, [open]);

  const submit = () => {
    if (!pattern.trim() || !trigger.trim()) return;
    postToHost({
      type: 'circleRecordLesson',
      payload: {
        scope: scope.trim() || 'cross-repo',
        triggerCondition: trigger.trim(),
        pattern: pattern.trim(),
        summary: summary.trim() || pattern.trim(),
        source: 'manual',
        ...(/^\d{4}-\d{2}-\d{2}$/u.test(dateKey.trim()) ? { dateKey: dateKey.trim() } : {}),
      },
    });
    setTrigger('');
    setPattern('');
    setSummary('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md" data-testid="circle-record-lesson-dialog">
        <DialogHeader>
          <DialogTitle>{t('circle.lessonDialog.title')}</DialogTitle>
          <DialogDescription className="sr-only">{t('circle.lessonDialog.title')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lsn-scope">{t('circle.lessonDialog.scope')}</Label>
              <Input id="lsn-scope" size="sm" value={scope} onChange={(e) => setScope(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="lsn-date">{t('circle.lessonDialog.dateKey')}</Label>
              <Input id="lsn-date" size="sm" value={dateKey} onChange={(e) => setDateKey(e.target.value)} />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lsn-trigger">{t('circle.lessonDialog.trigger')}</Label>
            <Input
              id="lsn-trigger"
              size="sm"
              value={trigger}
              onChange={(e) => setTrigger(e.target.value)}
              placeholder="处理订单优惠金额展示或计算时"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lsn-pattern">{t('circle.lessonDialog.pattern')}</Label>
            <Textarea
              id="lsn-pattern"
              rows={2}
              value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              placeholder="严禁直接对后端返回的 discountAmount 调用 .toFixed()，必须先判空并统一走 formatMoney"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="lsn-summary">{t('circle.lessonDialog.summary')}</Label>
            <Input id="lsn-summary" size="sm" value={summary} onChange={(e) => setSummary(e.target.value)} />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={!pattern.trim() || !trigger.trim()}
            onClick={submit}
          >
            {t('circle.lessonDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RepoRouteDialog({
  open,
  route,
  onClose,
}: {
  readonly open: boolean;
  readonly route?: CircleRepoRoute;
  readonly onClose: () => void;
}) {
  const t = useT();
  const isEditing = Boolean(route);
  const [repoKey, setRepoKey] = useState('');
  const [gitlabPath, setGitlabPath] = useState('');
  const [roleTag, setRoleTag] = useState('frontend');
  const [owners, setOwners] = useState('');
  const [protectedPaths, setProtectedPaths] = useState('.oxlintrc.json, tsconfig.json, .gitlab-ci.yml');
  const [singleTest, setSingleTest] = useState('pnpm vitest run {testFile}');
  const [typecheck, setTypecheck] = useState('pnpm typecheck');
  const [lint, setLint] = useState('pnpm lint');

  useEffect(() => {
    if (!open) return;
    if (route) {
      setRepoKey(route.repoKey);
      setGitlabPath(route.gitlabProjectPath);
      setRoleTag(route.roleTag);
      setOwners(route.ownerHandles.join(', '));
      setProtectedPaths(route.protectedPaths.join(', '));
      setSingleTest(route.probes.singleTest ?? '');
      setTypecheck(route.probes.typecheck ?? '');
      setLint(route.probes.lint ?? '');
    } else {
      setRepoKey('');
      setGitlabPath('');
      setRoleTag('frontend');
      setOwners('');
      setProtectedPaths('.oxlintrc.json, tsconfig.json, .gitlab-ci.yml');
      setSingleTest('pnpm vitest run {testFile}');
      setTypecheck('pnpm typecheck');
      setLint('pnpm lint');
    }
  }, [open, route]);

  const submit = () => {
    if (!repoKey.trim() || !gitlabPath.trim()) return;
    postToHost({
      type: 'circleUpsertRepoRoute',
      payload: {
        repoKey: repoKey.trim(),
        gitlabProjectPath: gitlabPath.trim(),
        defaultBranch: route?.defaultBranch ?? 'main',
        roleTag: roleTag.trim() || 'fullstack',
        ownerHandles: owners
          .split(',')
          .map((s) => s.trim().replace(/^@/u, ''))
          .filter(Boolean),
        protectedPaths: protectedPaths
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        probes: {
          ...(singleTest.trim() ? { singleTest: singleTest.trim() } : {}),
          ...(typecheck.trim() ? { typecheck: typecheck.trim() } : {}),
          ...(lint.trim() ? { lint: lint.trim() } : {}),
          ...(route?.probes.build ? { build: route.probes.build } : {}),
          ...(route?.probes.fullTest ? { fullTest: route.probes.fullTest } : {}),
        },
      },
    });
    setRepoKey('');
    setGitlabPath('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="circle-route-dialog">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? t('circle.routeDialog.editTitle') : t('circle.routeDialog.title')}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {isEditing ? t('circle.routeDialog.editTitle') : t('circle.routeDialog.title')}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="route-key">{t('circle.routeDialog.repoKey')}</Label>
              <Input
                id="route-key"
                size="sm"
                value={repoKey}
                onChange={(e) => setRepoKey(e.target.value)}
                placeholder="web-admin"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="route-gl">{t('circle.routeDialog.gitlabPath')}</Label>
              <Input
                id="route-gl"
                size="sm"
                value={gitlabPath}
                onChange={(e) => setGitlabPath(e.target.value)}
                placeholder="ecommerce/web-admin"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="route-role">{t('circle.routeDialog.roleTag')}</Label>
              <Input id="route-role" size="sm" value={roleTag} onChange={(e) => setRoleTag(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="route-owners">{t('circle.routeDialog.owners')}</Label>
              <Input
                id="route-owners"
                size="sm"
                value={owners}
                onChange={(e) => setOwners(e.target.value)}
                placeholder="xiaoli-ai"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="route-protected">{t('circle.routeDialog.protectedPaths')}</Label>
            <Input
              id="route-protected"
              size="sm"
              value={protectedPaths}
              onChange={(e) => setProtectedPaths(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="route-test">{t('circle.routeDialog.singleTest')}</Label>
            <Input id="route-test" size="sm" value={singleTest} onChange={(e) => setSingleTest(e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="route-tc">{t('circle.routeDialog.typecheck')}</Label>
              <Input id="route-tc" size="sm" value={typecheck} onChange={(e) => setTypecheck(e.target.value)} />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="route-lint">{t('circle.routeDialog.lint')}</Label>
              <Input id="route-lint" size="sm" value={lint} onChange={(e) => setLint(e.target.value)} />
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="button" variant="default" size="sm" disabled={!repoKey.trim() || !gitlabPath.trim()} onClick={submit}>
            {t('circle.routeDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function parseKeyValueLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function SharedSkillDialog({
  open,
  skill,
  onClose,
}: {
  readonly open: boolean;
  readonly skill?: CircleSharedSkill;
  readonly onClose: () => void;
}) {
  const t = useT();
  const isEditing = Boolean(skill);
  const [name, setName] = useState('');
  const [scope, setScope] = useState('');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState('');

  useEffect(() => {
    if (!open) return;
    if (skill) {
      setName(skill.name);
      setScope(skill.scope ?? '');
      setDescription(skill.description);
      setContent(skill.content);
    } else {
      setName('');
      setScope('');
      setDescription('');
      setContent('');
    }
  }, [open, skill]);

  const submit = () => {
    if (!name.trim() || !content.trim()) return;
    postToHost({
      type: 'circleUpsertSharedSkill',
      payload: {
        ...(skill ? { id: skill.id } : {}),
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        content: content.trim(),
        ...(scope.trim() ? { scope: scope.trim() } : {}),
        sourceKind: skill?.sourceKind ?? 'manual',
        enabled: skill ? skill.enabled : true,
      },
    });
    setName('');
    setScope('');
    setDescription('');
    setContent('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="circle-shared-skill-dialog">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? t('circle.skillDialog.editTitle') : t('circle.skillDialog.title')}
          </DialogTitle>
          <DialogDescription>{t('circle.skillDialog.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="csk-name">{t('circle.skillDialog.name')}</Label>
              <Input
                id="csk-name"
                size="sm"
                data-testid="circle-skill-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="security-audit"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="csk-scope">{t('circle.skillDialog.scope')}</Label>
              <Input
                id="csk-scope"
                size="sm"
                value={scope}
                onChange={(e) => setScope(e.target.value)}
                placeholder="order-service"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="csk-desc">{t('circle.skillDialog.description')}</Label>
            <Input
              id="csk-desc"
              size="sm"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="csk-content">{t('circle.skillDialog.content')}</Label>
            <Textarea
              id="csk-content"
              data-testid="circle-skill-content-input"
              rows={5}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder={t('circle.skillDialog.contentPlaceholder')}
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="circle-skill-submit"
            disabled={!name.trim() || !content.trim()}
            onClick={submit}
          >
            {t('circle.skillDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function formatKeyValueLines(entries: Readonly<Record<string, string>> | undefined): string {
  if (!entries) return '';
  return Object.entries(entries)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

export function SharedMcpDialog({
  open,
  server,
  onClose,
}: {
  readonly open: boolean;
  readonly server?: CircleSharedMcpServer;
  readonly onClose: () => void;
}) {
  const t = useT();
  const isEditing = Boolean(server);
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'http' | 'sse' | 'stdio'>('http');
  const [url, setUrl] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [kvLines, setKvLines] = useState('');

  useEffect(() => {
    if (!open) return;
    if (server) {
      setName(server.name);
      setTransport(server.transport);
      setUrl(server.url ?? '');
      setCommand(server.command ?? '');
      setArgs((server.args ?? []).join(' '));
      // 仅回显非敏感请求头；stdio 的密钥环境变量仅存于 Hub，不再在界面伪造空值占位。
      setKvLines(server.transport === 'stdio' ? '' : formatKeyValueLines(server.headers));
    } else {
      setName('');
      setTransport('http');
      setUrl('');
      setCommand('');
      setArgs('');
      setKvLines('');
    }
  }, [open, server]);

  const submit = () => {
    if (!name.trim()) return;
    if (transport === 'stdio' && !command.trim()) return;
    if (transport !== 'stdio' && !url.trim()) return;
    const kv = parseKeyValueLines(kvLines);
    const parsedArgs = args
      .split(/\s+/u)
      .map((s) => s.trim())
      .filter(Boolean);
    // 编辑既有服务时若用户未填写键值行，则不下发 headers/env（空对象或 undefined），
    // 由 Hub 端合并并保留已有的隐藏密钥；仅在确实有键值输入时才下发。
    const hasKv = Object.keys(kv).length > 0;
    postToHost({
      type: 'circleUpsertSharedMcp',
      payload: {
        ...(server ? { id: server.id } : {}),
        name: name.trim(),
        transport,
        ...(transport !== 'stdio' ? { url: url.trim() } : {}),
        ...(transport !== 'stdio' && hasKv ? { headers: kv } : {}),
        ...(transport === 'stdio' ? { command: command.trim() } : {}),
        ...(transport === 'stdio' && parsedArgs.length > 0 ? { args: parsedArgs } : {}),
        ...(transport === 'stdio' && hasKv ? { env: kv } : {}),
        enabled: server ? server.enabled : true,
        readOnlyHint: server ? (server.readOnlyHint ?? true) : true,
      },
    });
    setName('');
    setUrl('');
    setCommand('');
    setArgs('');
    setKvLines('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="circle-shared-mcp-dialog">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? t('circle.mcpDialog.editTitle') : t('circle.mcpDialog.title')}
          </DialogTitle>
          <DialogDescription>{t('circle.mcpDialog.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="cmcp-name">{t('circle.mcpDialog.name')}</Label>
              <Input
                id="cmcp-name"
                size="sm"
                data-testid="circle-mcp-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="sentry-ro"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="cmcp-transport">{t('circle.mcpDialog.transport')}</Label>
              <Select value={transport} onValueChange={(v) => setTransport(v as 'http' | 'sse' | 'stdio')}>
                <SelectTrigger id="cmcp-transport" size="sm" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="http">HTTP (Streamable)</SelectItem>
                  <SelectItem value="sse">SSE</SelectItem>
                  <SelectItem value="stdio">STDIO (Container CLI)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {transport !== 'stdio' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="cmcp-url">{t('circle.mcpDialog.url')}</Label>
              <Input
                id="cmcp-url"
                size="sm"
                data-testid="circle-mcp-url-input"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://mcp.internal/sentry"
              />
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="cmcp-cmd">{t('circle.mcpDialog.command')}</Label>
                <Input
                  id="cmcp-cmd"
                  size="sm"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npx"
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="cmcp-args">{t('circle.mcpDialog.args')}</Label>
                <Input
                  id="cmcp-args"
                  size="sm"
                  value={args}
                  onChange={(e) => setArgs(e.target.value)}
                  placeholder="-y @upstash/context7-mcp"
                />
              </div>
            </div>
          )}

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="cmcp-kv">{t('circle.mcpDialog.headersOrEnv')}</Label>
            <Textarea
              id="cmcp-kv"
              rows={3}
              value={kvLines}
              onChange={(e) => setKvLines(e.target.value)}
              placeholder={transport !== 'stdio' ? 'Authorization=Bearer team-readonly-token' : 'SENTRY_TOKEN=team-ro-xxx'}
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="circle-mcp-submit"
            disabled={!name.trim() || (transport === 'stdio' ? !command.trim() : !url.trim())}
            onClick={submit}
          >
            {t('circle.mcpDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function CreateChannelDialog({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const t = useT();
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');

  useEffect(() => {
    if (!open) return;
    setName('');
    setSlug('');
    setDescription('');
  }, [open]);

  const submit = () => {
    if (!name.trim()) return;
    const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '');
    const cleanDesc = description.trim();
    postToHost({
      type: 'circleCreateChannel',
      payload: {
        name: name.trim(),
        ...(cleanSlug ? { slug: cleanSlug } : {}),
        ...(cleanDesc ? { description: cleanDesc } : {}),
      },
    });
    setName('');
    setSlug('');
    setDescription('');
    onClose();
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg" data-testid="circle-create-channel-dialog">
        <DialogHeader>
          <DialogTitle>{t('circle.channelDialog.title')}</DialogTitle>
          <DialogDescription>{t('circle.channelDialog.desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ch-name">{t('circle.channelDialog.name')}</Label>
              <Input
                id="ch-name"
                size="sm"
                data-testid="circle-channel-name-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('circle.channelDialog.namePlaceholder')}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ch-slug">{t('circle.channelDialog.slug')}</Label>
              <Input
                id="ch-slug"
                size="sm"
                data-testid="circle-channel-slug-input"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="release-sync"
              />
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ch-desc">{t('circle.channelDialog.description')}</Label>
            <Input
              id="ch-desc"
              size="sm"
              data-testid="circle-channel-description-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            data-testid="circle-create-channel-submit"
            disabled={!name.trim()}
            onClick={submit}
          >
            {t('circle.channelDialog.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
