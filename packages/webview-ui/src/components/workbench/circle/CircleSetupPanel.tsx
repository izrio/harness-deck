/**
 * 协作圈欢迎引导首页与接入设置面板（严格遵循 Halo 极简视觉与 macOS 设置规范）：
 * - 未连接态默认呈现大气「引导首页」：生图模型渲染的星轨光环视觉背景 + 品牌标志 + 核心双环价值亮点 + 本机 DiceBear 名片预览 + 一键「加入已有圈子 / 新建团队圈子 / 本机内嵌体验」入口；
 * - 点击对应入口进入聚焦式配置流（全响应式布局，移动端与窄侧栏下标签与输入框自动纵向排布，绝不挤压换行）；
 * - 已连接态从设置齿轮进入时直接展示当前圈子服务端实时参数（免重启 Docker）与个人资料设置。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CircleBoundRepoView,
  CircleConnectionTestResult,
  CircleDirectoryItem,
  CircleLocalConfig,
  CircleRepoRoute,
  CircleServerSettingsView,
  CircleTrustLevel,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import haloCircleHeroBgDark from '../../../assets/halo-circle-hero-bg-dark.jpg?inline';
import haloCircleHeroBg from '../../../assets/halo-circle-hero-bg.jpg?inline';
import { useT } from '../../../i18n.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { HaloCircleLogo } from '../../HaloCircleLogo.tsx';
import {
  ArrowLeftIcon,
  AtSignIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  CircleXIcon,
  CopyIcon,
  LogInIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SaveIcon,
  ServerIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TrashIcon,
  UploadIcon,
  ZapIcon,
} from '../../icons.tsx';
import {
  buildDicebearAvatarId,
  CIRCLE_AVATAR_STYLES,
  CircleAvatar,
  compressImageFileToAvatarDataUrl,
  parseDicebearAvatarId,
  type CircleDicebearStyleId,
} from './CircleAvatar.tsx';

export interface CircleSetupPanelProps {
  readonly config: CircleLocalConfig;
  readonly connected: boolean;
  readonly connecting: boolean;
  readonly error?: string;
  readonly webhookUrl?: string;
  readonly serverSettings?: CircleServerSettingsView;
  readonly availableCircles?: readonly CircleDirectoryItem[];
  readonly repoRoutes?: readonly CircleRepoRoute[];
  readonly connectionTest?: CircleConnectionTestResult;
  readonly onBack?: () => void;
}

type SetupViewMode = 'welcome' | 'join' | 'create';

const TRUST_LEVELS: readonly CircleTrustLevel[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

/** Select 中代表「自动选择接待底层」的占位值。 */
const AUTO_BACKEND = '__auto__';

export function CircleSetupPanel({
  config,
  connected,
  connecting,
  error,
  webhookUrl,
  serverSettings,
  availableCircles,
  repoRoutes,
  connectionTest,
  onBack,
}: CircleSetupPanelProps) {
  const t = useT();
  const backends = useView((s) => s.backends.items);
  const modelOptions = useView((s) => s.models.options);
  const [viewMode, setViewMode] = useState<SetupViewMode>('welcome');
  const [hubUrl, setHubUrl] = useState(config.hubUrl);
  const [inviteCode, setInviteCode] = useState(serverSettings?.inviteCode ?? config.inviteCode);
  const [circleName, setCircleName] = useState(serverSettings?.circleName ?? config.circleName);

  // 新建圈子 / 服务端运行期参数（存放在 Hub 数据库，部署服务时无需硬编码）
  const [newCircleName, setNewCircleName] = useState(config.circleName);
  const [newInviteCode, setNewInviteCode] = useState('');
  const [serverGitlabUrl, setServerGitlabUrl] = useState(serverSettings?.gitlabBaseUrl ?? config.gitlabBaseUrl);
  const [serverGitlabToken, setServerGitlabToken] = useState('');
  const [serverWebhookSecret, setServerWebhookSecret] = useState('');
  const [createSecret, setCreateSecret] = useState('');

  // 本机成员 AI 名片与接待策略
  const [handle, setHandle] = useState(config.handle);
  const [displayName, setDisplayName] = useState(config.displayName);
  const initialParsedAvatar = parseDicebearAvatarId(config.avatar);
  const [avatarStyle, setAvatarStyle] = useState<CircleDicebearStyleId>(initialParsedAvatar?.style ?? 'micah');
  const [avatarBatch, setAvatarBatch] = useState(0);
  const [avatar, setAvatar] = useState(
    config.avatar?.startsWith('dicebear:') || config.avatar?.startsWith('data:image/')
      ? config.avatar
      : buildDicebearAvatarId('micah', config.displayName || config.handle),
  );
  const [roleTag, setRoleTag] = useState(config.roleTag);
  const avatarFileInputRef = useRef<HTMLInputElement>(null);

  const baseAvatarSeed = (displayName || handle || 'halo').trim();
  const avatarCandidates = [0, 1, 2, 3, 4, 5].map((idx) =>
    buildDicebearAvatarId(avatarStyle, `${baseAvatarSeed}-${avatarBatch * 6 + idx + 1}`),
  );
  const [trustLevel, setTrustLevel] = useState<CircleTrustLevel>(config.trustLevel);
  const [dndEnabled, setDndEnabled] = useState(config.dndEnabled);
  const [dailyQuotaLimit, setDailyQuotaLimit] = useState(String(config.dailyQuotaLimit));
  const [maxHops, setMaxHops] = useState(String(serverSettings?.maxHops ?? config.maxHops));
  const [gitlabBaseUrl, setGitlabBaseUrl] = useState(config.gitlabBaseUrl);
  const [gitlabUsername, setGitlabUsername] = useState(config.gitlabUsername);
  const [gitlabToken, setGitlabToken] = useState('');

  // 接待底层引擎 & 模型（可选）
  const [receptionBackendId, setReceptionBackendId] = useState(config.receptionBackendId ?? '');
  const [receptionModel, setReceptionModel] = useState(config.receptionModel ?? '');

  // 本机绑定业务仓库（支持多仓）
  const [boundRepos, setBoundRepos] = useState<readonly CircleBoundRepoView[]>(config.boundRepos ?? []);
  const [newRepoKey, setNewRepoKey] = useState('');
  const [newRepoPath, setNewRepoPath] = useState('');
  // 本地路径输入框引用（点击跨仓路由建议时聚焦）
  const newRepoPathInputRef = useRef<HTMLInputElement>(null);

  // 按发起者覆盖接待等级
  const [trustOverrides, setTrustOverrides] = useState<Readonly<Record<string, CircleTrustLevel>>>(
    config.trustOverrides ?? {},
  );
  const [overrideHandle, setOverrideHandle] = useState('');
  const [overrideLevel, setOverrideLevel] = useState<CircleTrustLevel>('L2');

  // .circleignore 敏感文件硬屏蔽规则（每行一条）
  const [ignorePatternsText, setIgnorePatternsText] = useState((config.circleIgnorePatterns ?? []).join('\n'));

  // 最近一次连通性探测结果（优先使用宿主广播的最新测试结果）
  const [localTestResult, setLocalTestResult] = useState<CircleConnectionTestResult | undefined>();
  const [testingHub, setTestingHub] = useState(false);
  const [testingGitlab, setTestingGitlab] = useState(false);

  useEffect(() => {
    if (connectionTest) {
      setLocalTestResult(connectionTest);
      setTestingHub(false);
      setTestingGitlab(false);
    }
  }, [connectionTest]);

  // 宿主快照更新（例如其他成员修改了圈子设置或宿主重新加载配置）时，把外部状态同步回本地表单。
  useEffect(() => {
    setHubUrl(config.hubUrl);
    setInviteCode(serverSettings?.inviteCode ?? config.inviteCode);
    setCircleName(serverSettings?.circleName ?? config.circleName);
    setServerGitlabUrl(serverSettings?.gitlabBaseUrl ?? config.gitlabBaseUrl);
    setMaxHops(String(serverSettings?.maxHops ?? config.maxHops));
    setGitlabBaseUrl(config.gitlabBaseUrl);
    setGitlabUsername(config.gitlabUsername);
    setReceptionBackendId(config.receptionBackendId ?? '');
    setReceptionModel(config.receptionModel ?? '');
    setBoundRepos(config.boundRepos ?? []);
    setTrustOverrides(config.trustOverrides ?? {});
    setIgnorePatternsText((config.circleIgnorePatterns ?? []).join('\n'));
  }, [config, serverSettings]);

  const testResult = localTestResult ?? connectionTest;

  const boundRepoKeys = useMemo(() => new Set(boundRepos.map((r) => r.repoKey)), [boundRepos]);
  const repoRouteSuggestions = useMemo(
    () => (repoRoutes ?? []).filter((r) => !boundRepoKeys.has(r.repoKey)),
    [repoRoutes, boundRepoKeys],
  );

  const overrideEntries = useMemo(
    () => Object.entries(trustOverrides).sort(([a], [b]) => a.localeCompare(b)),
    [trustOverrides],
  );

  const quickModels = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const opt of modelOptions) {
      if (opt.model && !seen.has(opt.model)) {
        seen.add(opt.model);
        out.push(opt.model);
      }
      if (out.length >= 6) break;
    }
    return out;
  }, [modelOptions]);

  const parseIgnorePatterns = (text: string) =>
    text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

  const addBoundRepo = (repoKey: string, localPath: string) => {
    const key = repoKey.trim();
    const path = localPath.trim();
    if (!key || !path) return;
    setBoundRepos((prev) => {
      const rest = prev.filter((r) => r.repoKey !== key);
      return [...rest, { repoKey: key, localPath: path }];
    });
    setNewRepoKey('');
    setNewRepoPath('');
  };

  const removeBoundRepo = (repoKey: string) => {
    setBoundRepos((prev) => prev.filter((r) => r.repoKey !== repoKey));
  };

  const addTrustOverride = () => {
    const cleanHandle = overrideHandle.trim().replace(/^@/u, '');
    if (!cleanHandle) return;
    setTrustOverrides((prev) => ({ ...prev, [cleanHandle]: overrideLevel }));
    setOverrideHandle('');
  };

  const removeTrustOverride = (handleKey: string) => {
    setTrustOverrides((prev) => {
      const next = { ...prev };
      delete next[handleKey];
      return next;
    });
  };

  const runTestConnection = (target: 'hub' | 'gitlab') => {
    const setBusy = target === 'hub' ? setTestingHub : setTestingGitlab;
    setBusy(true);
    postToHost({
      type: 'circleTestConnection',
      payload:
        target === 'hub'
          ? { hubUrl: hubUrl.trim() || config.hubUrl }
          : {
              gitlabBaseUrl: gitlabBaseUrl.trim(),
              ...(gitlabToken.trim() ? { gitlabToken: gitlabToken.trim() } : {}),
            },
    });
  };

  const persistLocalConfig = (nextMode?: 'remote' | 'embedded') => {
    const cleanHandle = handle.trim().replace(/^@/u, '') || config.handle;
    postToHost({
      type: 'circleSaveConfig',
      payload: {
        hubMode: nextMode ?? config.hubMode,
        hubUrl: hubUrl.trim() || config.hubUrl,
        inviteCode: inviteCode.trim() || config.inviteCode,
        circleName: circleName.trim() || config.circleName,
        handle: cleanHandle,
        displayName: displayName.trim() || cleanHandle,
        avatar,
        roleTag: roleTag.trim() || config.roleTag,
        trustLevel,
        trustOverrides,
        receptionBackendId: receptionBackendId === AUTO_BACKEND ? '' : receptionBackendId,
        receptionModel: receptionModel.trim(),
        dndEnabled,
        dailyQuotaLimit: Math.max(1, Math.min(1000, Number(dailyQuotaLimit) || 40)),
        maxHops: Math.max(1, Math.min(8, Number(maxHops) || 3)),
        gitlabBaseUrl: gitlabBaseUrl.trim(),
        gitlabUsername: gitlabUsername.trim(),
        ...(gitlabToken.trim() ? { gitlabToken: gitlabToken.trim() } : {}),
        boundRepos: [...boundRepos],
        circleIgnorePatterns: parseIgnorePatterns(ignorePatternsText),
      },
    });
    setGitlabToken('');
  };

  const handleJoin = (mode: 'remote' | 'embedded') => {
    persistLocalConfig(mode);
    postToHost({ type: 'circleConnect', payload: { mode } });
    onBack?.();
  };

  const handleCreateRemote = () => {
    const cleanName = newCircleName.trim();
    if (!cleanName) return;
    persistLocalConfig('remote');
    postToHost({
      type: 'circleCreateRemote',
      payload: {
        mode: 'remote',
        hubUrl: hubUrl.trim() || config.hubUrl,
        circleName: cleanName,
        ...(newInviteCode.trim() ? { inviteCode: newInviteCode.trim() } : {}),
        ...(serverGitlabUrl.trim() ? { gitlabBaseUrl: serverGitlabUrl.trim() } : {}),
        ...(serverGitlabToken.trim() ? { gitlabToken: serverGitlabToken.trim() } : {}),
        ...(serverWebhookSecret.trim() ? { gitlabWebhookSecret: serverWebhookSecret.trim() } : {}),
        ...(createSecret.trim() ? { createSecret: createSecret.trim() } : {}),
        maxHops: Math.max(1, Math.min(8, Number(maxHops) || 3)),
      },
    });
    setServerGitlabToken('');
    setServerWebhookSecret('');
    setCreateSecret('');
    onBack?.();
  };

  const handleUpdateServerSettings = () => {
    postToHost({
      type: 'circleUpdateServerSettings',
      payload: {
        ...(circleName.trim() ? { circleName: circleName.trim() } : {}),
        ...(inviteCode.trim() ? { inviteCode: inviteCode.trim() } : {}),
        gitlabBaseUrl: serverGitlabUrl.trim(),
        ...(serverGitlabToken.trim() ? { gitlabToken: serverGitlabToken.trim() } : {}),
        ...(serverWebhookSecret.trim() ? { gitlabWebhookSecret: serverWebhookSecret.trim() } : {}),
        maxHops: Math.max(1, Math.min(8, Number(maxHops) || 3)),
      },
    });
    setServerGitlabToken('');
    setServerWebhookSecret('');
  };

  // ---- 默认未连接引导首页：明/暗流体玻璃背景 + 顶部身份栏 + 悬浮启动台 + 双环 Bento 能力矩阵 ----
  if (!connected && viewMode === 'welcome') {
    return (
      <ScrollArea className="h-full min-h-0 flex-1 bg-canvas" data-testid="circle-onboarding-hero">
        <div className="relative isolate flex min-h-full flex-col">
          {/* 明/暗双主题青春科技流体光带背景（离线内联打包，自适应移动端与桌面端裁剪，底部自然融入画布） */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-[460px] overflow-hidden sm:h-[520px]">
            <img
              src={haloCircleHeroBg}
              alt=""
              aria-hidden="true"
              draggable={false}
              data-testid="circle-hero-bg"
              className="block size-full select-none object-cover object-top opacity-95 dark:hidden"
            />
            <img
              src={haloCircleHeroBgDark}
              alt=""
              aria-hidden="true"
              draggable={false}
              data-testid="circle-hero-bg-dark"
              className="hidden size-full select-none object-cover object-top opacity-95 dark:block"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-transparent via-canvas/35 to-canvas dark:from-transparent dark:via-canvas/40 dark:to-canvas" />
          </div>

          <div className="relative z-10 mx-auto flex w-full max-w-4xl flex-1 flex-col px-5 pt-5 pb-10 sm:px-8 sm:pt-7">
            {/* 顶部悬浮信息栏：左侧能力徽章，右侧本机 AI 名片快捷入口 */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <Badge
                variant="secondary"
                className="surface-glass gap-1.5 rounded-full px-3 py-1 text-caption font-medium text-ink-2 shadow-hairline"
              >
                <SparklesIcon className="size-3.5 text-accent-ink" />
                <span>{t('circle.hero.badge')}</span>
              </Badge>

              <button
                type="button"
                data-testid="circle-hero-identity-pill"
                onClick={() => setViewMode('join')}
                className="surface-glass inline-flex max-w-full items-center gap-2 rounded-full py-1 pr-2.5 pl-1.5 text-left shadow-hairline transition-colors hover:bg-surface dark:hover:bg-surface/90"
              >
                <CircleAvatar name={displayName || handle} handle={handle} avatar={avatar} size="xs" />
                <span className="max-w-32 truncate text-caption font-medium text-ink">{displayName || handle}</span>
                <Badge variant="secondary" className="text-micro font-medium">
                  {trustLevel}
                </Badge>
                <span className="hidden text-micro text-ink-3 sm:inline">@{handle}</span>
                <span className="inline-flex shrink-0 items-center gap-0.5 text-micro text-ink-3">
                  <span>{t('circle.hero.editProfile')}</span>
                  <ChevronRightIcon className="size-3" />
                </span>
              </button>
            </div>

            {/* 居中主视觉：发光流体玻璃图标台 + 标题 + 悬浮启动栏 */}
            <div className="mt-8 flex flex-col items-center text-center sm:mt-11">
              <div className="relative flex items-center justify-center">
                <div
                  aria-hidden="true"
                  className="home-emblem-glow pointer-events-none absolute -inset-6 rounded-full opacity-75 blur-2xl"
                />
                <div className="surface-glass relative rounded-[26px] p-2 shadow-raised ring-1 ring-inset ring-line/60">
                  <HaloCircleLogo className="size-16 sm:size-[72px]" />
                </div>
              </div>

              <h1 className="mt-6 mb-0 max-w-2xl text-balance text-2xl font-semibold tracking-tight text-ink sm:text-[32px] sm:leading-[1.2]">
                {t('circle.hero.title')}
              </h1>
              <p className="mt-3 mb-0 max-w-xl text-pretty text-body-sm leading-relaxed text-ink-2 sm:text-[15px]">
                {t('circle.hero.subtitle')}
              </p>

              {error ? (
                <div
                  data-testid="circle-hero-error"
                  className="mt-5 w-full max-w-lg rounded-xl bg-red-tint px-3.5 py-2.5 text-center text-body-sm text-red"
                >
                  {error}
                </div>
              ) : null}

              {/* 悬浮毛玻璃启动栏（主/次操作使用 size="lg" 对齐） */}
              <div className="surface-glass mt-7 flex w-full max-w-md flex-col items-stretch gap-2 rounded-2xl p-2 shadow-card ring-1 ring-inset ring-line/55 sm:w-auto sm:max-w-none sm:flex-row sm:items-center">
                <Button
                  type="button"
                  variant="default"
                  size="lg"
                  disabled={connecting}
                  data-testid="circle-hero-join-btn"
                  onClick={() => setViewMode('join')}
                  className="gap-2 sm:min-w-44"
                >
                  <LogInIcon className="size-4" />
                  <span>{t('circle.hero.joinCta')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  disabled={connecting}
                  data-testid="circle-hero-create-btn"
                  onClick={() => setViewMode('create')}
                  className="gap-2 bg-surface/85 sm:min-w-44 dark:bg-surface/70"
                >
                  <PlusIcon className="size-4" />
                  <span>{t('circle.hero.createCta')}</span>
                </Button>
              </div>

              {/* 一键本机内嵌圈子快速体验 */}
              <div className="mt-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={connecting}
                  data-testid="circle-hero-embedded-btn"
                  onClick={() => handleJoin('embedded')}
                  className="gap-1.5 text-ink-2 hover:text-ink"
                >
                  <PlayIcon className="size-3.5 text-accent-ink" />
                  <span>{t('circle.hero.embeddedCta')}</span>
                </Button>
              </div>
            </div>

            {/* 双环协作 Bento 能力矩阵（2+1 非对称玻璃网格，呈现快环协作 + 慢环自进化闭环） */}
            <div className="mt-10 grid w-full grid-cols-1 gap-3.5 md:grid-cols-12">
              {/* Bento 1：快环跨仓 @ 队友 AI（主推高亮卡） */}
              <div className="bento-card-default flex flex-col justify-between gap-4 rounded-2xl border p-5 md:col-span-7">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="inline-flex size-8 shrink-0 items-center justify-center rounded-xl bg-accent-tint text-accent-ink">
                        <AtSignIcon className="size-4" />
                      </div>
                      <div className="text-body font-semibold tracking-tight text-ink">
                        {t('circle.hero.featureMentionTitle')}
                      </div>
                    </div>
                    <Badge variant="secondary" className="shrink-0 text-micro font-medium">
                      {t('circle.hero.loopFastTag')}
                    </Badge>
                  </div>
                  <p className="mt-2.5 mb-0 text-caption leading-relaxed text-ink-2">
                    {t('circle.hero.featureMentionDesc')}
                  </p>
                </div>

                {/* 轻量协作流程指示条 */}
                <div className="flex flex-wrap items-center gap-1.5 rounded-xl bg-canvas/80 px-3 py-2 ring-1 ring-inset ring-line/55 dark:bg-page/55">
                  <Badge variant="secondary" className="font-mono text-micro font-medium">
                    @{handle || 'teammate'}
                  </Badge>
                  <ChevronRightIcon className="size-3 text-ink-4" />
                  <span className="font-mono text-micro text-ink-2">Worktree · {trustLevel}</span>
                  <ChevronRightIcon className="size-3 text-ink-4" />
                  <span className="inline-flex items-center gap-1 rounded-full bg-green-tint px-2 py-0.5 text-micro font-medium text-green">
                    <ShieldCheckIcon className="size-3" />
                    <span>{t('circle.hero.proofTag')}</span>
                  </span>
                </div>
              </div>

              {/* Bento 2：云端 Docker 巡检 Bot */}
              <div className="surface-glass flex flex-col justify-between gap-4 rounded-2xl p-5 shadow-card ring-1 ring-inset ring-line/55 md:col-span-5">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <div className="inline-flex size-8 shrink-0 items-center justify-center rounded-xl bg-orange-tint text-orange">
                        <ZapIcon className="size-4" />
                      </div>
                      <div className="text-body font-semibold tracking-tight text-ink">
                        {t('circle.hero.featureBotTitle')}
                      </div>
                    </div>
                    <Badge variant="secondary" className="shrink-0 text-micro font-medium">
                      {t('circle.hero.botTag')}
                    </Badge>
                  </div>
                  <p className="mt-2.5 mb-0 text-caption leading-relaxed text-ink-2">
                    {t('circle.hero.featureBotDesc')}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="gap-1 text-micro font-normal text-ink-2">
                    <ServerIcon className="size-3 text-ink-3" />
                    <span>Docker</span>
                  </Badge>
                  <Badge variant="outline" className="text-micro font-normal text-ink-2">
                    GitLab MR
                  </Badge>
                  <Badge variant="outline" className="text-micro font-normal text-ink-2">
                    {t('circle.hero.autoRouteTag')}
                  </Badge>
                </div>
              </div>

              {/* Bento 3：慢环夜间复盘与三振晋升（通栏演化条） */}
              <div className="flex flex-col gap-4 rounded-2xl bg-field/60 p-5 ring-1 ring-inset ring-line/55 backdrop-blur-sm md:col-span-12 md:flex-row md:items-center md:justify-between dark:bg-surface/65">
                <div className="flex min-w-0 items-start gap-3.5">
                  <div className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-surface shadow-hairline dark:bg-field/85">
                    <MoonIcon className="size-4 text-accent-ink" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="text-body font-semibold tracking-tight text-ink">
                        {t('circle.hero.featureEvolutionTitle')}
                      </div>
                      <Badge variant="secondary" className="text-micro font-medium">
                        {t('circle.hero.loopSlowTag')}
                      </Badge>
                    </div>
                    <p className="mt-1.5 mb-0 max-w-xl text-caption leading-relaxed text-ink-2">
                      {t('circle.hero.featureEvolutionDesc')}
                    </p>
                  </div>
                </div>

                {/* 三振晋升阶梯胶囊 */}
                <div className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-xl bg-canvas/80 px-3 py-2 ring-1 ring-inset ring-line/55 dark:bg-page/55">
                  <span className="text-micro tabular-nums text-ink-3">{t('circle.hero.strikeDay1')}</span>
                  <ChevronRightIcon className="size-3 text-ink-4" />
                  <span className="text-micro tabular-nums text-ink-3">{t('circle.hero.strikeDay2')}</span>
                  <ChevronRightIcon className="size-3 text-ink-4" />
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent-tint px-2.5 py-0.5 text-micro font-medium text-accent-ink">
                    <ShieldCheckIcon className="size-3" />
                    <span>{t('circle.hero.strikeDay3')}</span>
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </ScrollArea>
    );
  }

  const entryTab: 'join' | 'create' = viewMode === 'create' ? 'create' : 'join';

  return (
    <ScrollArea className="h-full min-h-0 flex-1 bg-canvas" data-testid="circle-setup-panel">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-8 px-4 py-6 sm:px-6 sm:py-8">
        {/* 顶部导航栏：未连接态返回引导首页，已连接态返回协作圈工作台 */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {!connected ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="circle-setup-back-hero"
                aria-label={t('circle.hero.backHome')}
                onClick={() => setViewMode('welcome')}
                className="shrink-0"
              >
                <ArrowLeftIcon className="size-4 text-ink-2" />
              </Button>
            ) : null}
            <HaloCircleLogo className="size-10 shrink-0 shadow-card" />
            <div className="min-w-0">
              <h1 className="m-0 truncate text-heading font-semibold tracking-tight text-ink">
                {connected
                  ? t('circle.settings')
                  : entryTab === 'create'
                    ? t('circle.config.tabCreate')
                    : t('circle.config.tabJoin')}
              </h1>
              <p className="mt-0.5 mb-0 truncate text-caption text-ink-3">{t('circle.subtitle')}</p>
            </div>
          </div>
          {onBack ? (
            <Button type="button" variant="outline" size="sm" onClick={onBack}>
              {t('circle.back')}
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setViewMode('welcome')}
              className="text-ink-2 hover:text-ink"
            >
              {t('circle.hero.backHome')}
            </Button>
          )}
        </div>

        {error ? (
          <div className="rounded-xl bg-red-tint px-3.5 py-2.5 text-body-sm text-red">{error}</div>
        ) : null}

        {/* 分组 1：未连接时区分「加入已有圈子」与「在纯服务 Hub 上新建圈子」；已连接时展示服务端实时参数 */}
        {!connected ? (
          <section className="flex flex-col gap-3">
            <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">{t('circle.config.hubSection')}</h2>
            <Tabs value={entryTab} onValueChange={(v) => setViewMode(v as 'join' | 'create')}>
              <TabsList className="w-fit">
                <TabsTrigger value="join" data-testid="circle-tab-join">
                  {t('circle.config.tabJoin')}
                </TabsTrigger>
                <TabsTrigger value="create" data-testid="circle-tab-create">
                  {t('circle.config.tabCreate')}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="join" className="mt-3">
                <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.hubUrl')}</span>
                    <div className="flex w-full items-center gap-2 sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        data-testid="circle-hub-url-input"
                        value={hubUrl}
                        onChange={(e) => setHubUrl(e.target.value)}
                        placeholder={t('circle.config.hubUrlPlaceholder')}
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="circle-list-remote-btn"
                        onClick={() => postToHost({ type: 'circleListRemote', payload: { hubUrl: hubUrl.trim() } })}
                        className="shrink-0 gap-1"
                      >
                        <RefreshIcon className="size-3.5" />
                        <span>{t('circle.config.listCircles')}</span>
                      </Button>
                    </div>
                  </div>

                  {availableCircles && availableCircles.length > 0 ? (
                    <div className="flex flex-col gap-2 py-3.5" data-testid="circle-directory-list">
                      <span className="text-caption text-ink-3">{t('circle.config.availableCircles')}</span>
                      <div className="flex flex-wrap gap-1.5">
                        {availableCircles.map((item) => (
                          <Badge key={item.circleId} variant="secondary" className="gap-1.5 py-1 text-caption font-normal">
                            <span className="font-medium text-ink">{item.circleName}</span>
                            <span className="text-ink-3 tabular-nums">({item.memberCount})</span>
                          </Badge>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.inviteCode')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        data-testid="circle-invite-input"
                        value={inviteCode}
                        onChange={(e) => setInviteCode(e.target.value)}
                      />
                    </div>
                  </div>
                </div>
              </TabsContent>

              <TabsContent value="create" className="mt-3">
                <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.hubUrl')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        data-testid="circle-create-hub-url"
                        value={hubUrl}
                        onChange={(e) => setHubUrl(e.target.value)}
                        placeholder={t('circle.config.hubUrlPlaceholder')}
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.circleName')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        data-testid="circle-create-name-input"
                        value={newCircleName}
                        onChange={(e) => setNewCircleName(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.inviteCode')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        data-testid="circle-create-invite-input"
                        value={newInviteCode}
                        onChange={(e) => setNewInviteCode(e.target.value)}
                        placeholder={t('circle.config.inviteOptionalPlaceholder')}
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabBaseUrl')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        data-testid="circle-create-gitlab-url"
                        value={serverGitlabUrl}
                        onChange={(e) => setServerGitlabUrl(e.target.value)}
                        placeholder={t('circle.config.gitlabBaseUrlPlaceholder')}
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabToken')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        type="password"
                        value={serverGitlabToken}
                        onChange={(e) => setServerGitlabToken(e.target.value)}
                        placeholder={t('circle.config.gitlabTokenPlaceholder')}
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.webhookSecret')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        type="password"
                        value={serverWebhookSecret}
                        onChange={(e) => setServerWebhookSecret(e.target.value)}
                        placeholder={t('circle.config.webhookSecretPlaceholder')}
                      />
                    </div>
                  </div>
                  <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                    <span className="text-[13px] leading-5 text-ink">{t('circle.config.createSecret')}</span>
                    <div className="w-full sm:w-80 sm:shrink-0">
                      <Input
                        size="sm"
                        type="password"
                        data-testid="circle-create-secret-input"
                        value={createSecret}
                        onChange={(e) => setCreateSecret(e.target.value)}
                        placeholder={t('circle.config.createSecretPlaceholder')}
                      />
                    </div>
                  </div>
                </div>
              </TabsContent>
            </Tabs>
          </section>
        ) : (
          <section className="flex flex-col gap-2.5" data-testid="circle-server-settings-section">
            <div className="flex items-center justify-between gap-2">
              <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">
                {t('circle.config.serverSection')}
              </h2>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                data-testid="circle-update-server-btn"
                onClick={handleUpdateServerSettings}
                className="shrink-0 gap-1"
              >
                <SaveIcon className="size-3" />
                <span>{t('circle.config.updateServerBtn')}</span>
              </Button>
            </div>
            <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
              {webhookUrl ? (
                <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                  <span className="text-[13px] leading-5 text-ink">{t('circle.config.webhookUrl')}</span>
                  <div className="flex min-w-0 items-center gap-2">
                    <code className="min-w-0 flex-1 truncate rounded-md bg-canvas/80 px-2 py-1 font-mono text-micro text-ink-2 sm:max-w-64 dark:bg-page/60">
                      {webhookUrl}
                    </code>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => postToHost({ type: 'copyToClipboard', payload: { text: webhookUrl } })}
                      className="shrink-0 gap-1"
                    >
                      <CopyIcon className="size-3" />
                      <span>{t('circle.copy')}</span>
                    </Button>
                  </div>
                </div>
              ) : null}
              <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <span className="text-[13px] leading-5 text-ink">{t('circle.config.circleName')}</span>
                <div className="w-full sm:w-72 sm:shrink-0">
                  <Input size="sm" value={circleName} onChange={(e) => setCircleName(e.target.value)} />
                </div>
              </div>
              <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <span className="text-[13px] leading-5 text-ink">{t('circle.config.inviteCode')}</span>
                <div className="w-full sm:w-72 sm:shrink-0">
                  <Input size="sm" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} />
                </div>
              </div>
              <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabBaseUrl')}</span>
                <div className="w-full sm:w-72 sm:shrink-0">
                  <Input
                    size="sm"
                    value={serverGitlabUrl}
                    onChange={(e) => setServerGitlabUrl(e.target.value)}
                    placeholder={t('circle.config.gitlabBaseUrlPlaceholder')}
                  />
                </div>
              </div>
              <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabToken')}</span>
                <div className="w-full sm:w-72 sm:shrink-0">
                  <Input
                    size="sm"
                    type="password"
                    value={serverGitlabToken}
                    onChange={(e) => setServerGitlabToken(e.target.value)}
                    placeholder={
                      serverSettings?.hasGitlabToken
                        ? t('circle.config.gitlabTokenSet')
                        : t('circle.config.gitlabTokenPlaceholder')
                    }
                  />
                </div>
              </div>
              <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <span className="text-[13px] leading-5 text-ink">{t('circle.config.webhookSecret')}</span>
                <div className="w-full sm:w-72 sm:shrink-0">
                  <Input
                    size="sm"
                    type="password"
                    value={serverWebhookSecret}
                    onChange={(e) => setServerWebhookSecret(e.target.value)}
                    placeholder={
                      serverSettings?.hasWebhookSecret
                        ? t('circle.config.webhookSecretSet')
                        : t('circle.config.webhookSecretPlaceholder')
                    }
                  />
                </div>
              </div>
            </div>
          </section>
        )}

        {/* 分组 2：我的圈子资料（头像 + 名字）与 L0~L4 接待策略 */}
        <section className="flex flex-col gap-2.5">
          <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">{t('circle.config.identitySection')}</h2>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            {/* 头像选择与实时预览行 */}
            <div className="flex flex-col gap-3 py-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <CircleAvatar name={displayName || handle} handle={handle} avatar={avatar} size="lg" />
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-ink">{t('circle.config.avatar')}</div>
                    <div className="text-caption text-ink-3">{t('circle.config.avatarHint')}</div>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid="circle-avatar-shuffle-btn"
                    onClick={() => setAvatarBatch((b) => b + 1)}
                    className="gap-1"
                  >
                    <RefreshIcon className="size-3" />
                    <span>{t('circle.config.avatarShuffle')}</span>
                  </Button>
                  <input
                    ref={avatarFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      void compressImageFileToAvatarDataUrl(file)
                        .then((dataUrl) => setAvatar(dataUrl))
                        .catch(() => undefined);
                    }}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid="circle-avatar-upload-btn"
                    onClick={() => avatarFileInputRef.current?.click()}
                    className="gap-1"
                  >
                    <UploadIcon className="size-3" />
                    <span>{t('circle.config.avatarUpload')}</span>
                  </Button>
                </div>
              </div>
              {/* 开源 DiceBear 5 大画风切换胶囊 */}
              <div className="flex flex-wrap items-center gap-1" data-testid="circle-avatar-style-tabs">
                {CIRCLE_AVATAR_STYLES.map((st) => {
                  const active = avatarStyle === st.id;
                  return (
                    <Button
                      key={st.id}
                      type="button"
                      variant={active ? 'secondary' : 'ghost'}
                      size="xs"
                      data-testid={`circle-avatar-style-${st.id}`}
                      onClick={() => {
                        setAvatarStyle(st.id);
                        setAvatar(buildDicebearAvatarId(st.id, `${baseAvatarSeed}-${avatarBatch * 6 + 1}`));
                      }}
                      className={active ? 'font-medium text-ink' : 'text-ink-3 hover:text-ink'}
                    >
                      {t(st.labelKey)}
                    </Button>
                  );
                })}
              </div>
              {/* 当前画风 6 枚即时候选头像 */}
              <div className="flex flex-wrap items-center gap-2.5">
                {avatarCandidates.map((cand, idx) => {
                  const selected = avatar === cand;
                  return (
                    <button
                      key={cand}
                      type="button"
                      data-testid={`circle-avatar-cand-${idx}`}
                      aria-pressed={selected}
                      onClick={() => setAvatar(cand)}
                      className={
                        selected
                          ? 'rounded-full p-0.5 ring-2 ring-accent transition-transform'
                          : 'rounded-full p-0.5 opacity-85 transition-[opacity,transform] hover:scale-105 hover:opacity-100'
                      }
                    >
                      <CircleAvatar name={displayName || handle} handle={handle} avatar={cand} size="md" />
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.displayName')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Input
                  size="sm"
                  data-testid="circle-display-name-input"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t('circle.config.displayNamePlaceholder')}
                />
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.handle')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Input size="sm" value={handle} onChange={(e) => setHandle(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.roleTag')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Input
                  size="sm"
                  value={roleTag}
                  onChange={(e) => setRoleTag(e.target.value)}
                  placeholder={t('circle.config.rolePlaceholder')}
                />
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.trustLevel')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Select value={trustLevel} onValueChange={(v) => setTrustLevel(v as CircleTrustLevel)}>
                  <SelectTrigger size="sm" data-testid="circle-trust-select" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="L0">{t('circle.config.trustL0')}</SelectItem>
                    <SelectItem value="L1">{t('circle.config.trustL1')}</SelectItem>
                    <SelectItem value="L2">{t('circle.config.trustL2')}</SelectItem>
                    <SelectItem value="L3">{t('circle.config.trustL3')}</SelectItem>
                    <SelectItem value="L4">{t('circle.config.trustL4')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('circle.config.dnd')}</span>
              <Switch checked={dndEnabled} onCheckedChange={setDndEnabled} />
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('circle.config.quota')}</span>
              <div className="w-28 shrink-0 sm:w-32">
                <Input size="sm" type="number" min={1} max={1000} value={dailyQuotaLimit} onChange={(e) => setDailyQuotaLimit(e.target.value)} />
              </div>
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <span className="min-w-0 flex-1 text-[13px] leading-5 text-ink">{t('circle.config.maxHops')}</span>
              <div className="w-28 shrink-0 sm:w-32">
                <Input size="sm" type="number" min={1} max={8} value={maxHops} onChange={(e) => setMaxHops(e.target.value)} />
              </div>
            </div>
          </div>
        </section>

        {/* 分组 3：本机个人 GitLab 凭据（用于 L3 以本人身份提 MR） */}
        <section className="flex flex-col gap-2.5">
          <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">{t('circle.config.gitlabSection')}</h2>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabBaseUrl')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Input
                  size="sm"
                  value={gitlabBaseUrl}
                  onChange={(e) => setGitlabBaseUrl(e.target.value)}
                  placeholder={t('circle.config.gitlabBaseUrlPlaceholder')}
                />
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabUsername')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Input size="sm" value={gitlabUsername} onChange={(e) => setGitlabUsername(e.target.value)} />
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabToken')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Input
                  size="sm"
                  type="password"
                  value={gitlabToken}
                  onChange={(e) => setGitlabToken(e.target.value)}
                  placeholder={config.hasGitlabToken ? t('circle.config.gitlabTokenSet') : t('circle.config.gitlabTokenPlaceholder')}
                />
              </div>
            </div>
          </div>
        </section>

        {/* 分组 4：一键连通性诊断（Hub & GitLab） */}
        <section className="flex flex-col gap-2.5" data-testid="circle-connection-diagnostics-section">
          <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">
            {t('circle.config.diagnosticsSection')}
          </h2>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            <div className="flex flex-wrap items-center justify-between gap-2.5 py-3.5">
              <div className="min-w-0">
                <div className="text-[13px] leading-5 text-ink">{t('circle.config.hubUrl')}</div>
                <div className="truncate text-caption text-ink-3">{hubUrl.trim() || config.hubUrl}</div>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={testingHub}
                data-testid="circle-test-hub-btn"
                onClick={() => runTestConnection('hub')}
                className="shrink-0 gap-1.5"
              >
                <ServerIcon className="size-3.5" />
                <span>{t('circle.config.testHubBtn')}</span>
              </Button>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2.5 py-3.5">
              <div className="min-w-0">
                <div className="text-[13px] leading-5 text-ink">{t('circle.config.gitlabBaseUrl')}</div>
                <div className="truncate text-caption text-ink-3">
                  {gitlabBaseUrl.trim() || t('circle.config.gitlabBaseUrlPlaceholder')}
                </div>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={testingGitlab}
                data-testid="circle-test-gitlab-btn"
                onClick={() => runTestConnection('gitlab')}
                className="shrink-0 gap-1.5"
              >
                <ShieldCheckIcon className="size-3.5" />
                <span>{t('circle.config.testGitlabBtn')}</span>
              </Button>
            </div>
            {testResult ? (
              <div
                className="flex items-center gap-2 py-3.5 text-caption"
                data-testid="circle-connection-test-result"
                data-ok={testResult.ok ? 'true' : 'false'}
              >
                {testResult.ok ? (
                  <CheckCircleIcon className="size-4 shrink-0 text-green" />
                ) : (
                  <CircleXIcon className="size-4 shrink-0 text-red" />
                )}
                <span className={testResult.ok ? 'min-w-0 font-medium text-green' : 'min-w-0 font-medium text-red'}>
                  {testResult.summary}
                </span>
              </div>
            ) : null}
          </div>
        </section>

        {/* 分组 5：AI 接待底层引擎与模型 */}
        <section className="flex flex-col gap-2.5" data-testid="circle-reception-section">
          <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">
            {t('circle.config.receptionSection')}
          </h2>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
              <span className="text-[13px] leading-5 text-ink">{t('circle.config.receptionBackend')}</span>
              <div className="w-full sm:w-72 sm:shrink-0">
                <Select
                  value={receptionBackendId || AUTO_BACKEND}
                  onValueChange={(v) => setReceptionBackendId(v === AUTO_BACKEND ? '' : v)}
                >
                  <SelectTrigger
                    size="sm"
                    data-testid="circle-reception-backend-select"
                    className="w-full"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__auto__">{t('circle.config.receptionBackendAuto')}</SelectItem>
                    {backends.map((b) => (
                      <SelectItem key={b.id} value={b.id}>
                        {b.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="flex flex-col gap-2 py-3.5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
                <span className="text-[13px] leading-5 text-ink">{t('circle.config.receptionModel')}</span>
                <div className="w-full sm:w-72 sm:shrink-0">
                  <Input
                    size="sm"
                    data-testid="circle-reception-model-input"
                    value={receptionModel}
                    onChange={(e) => setReceptionModel(e.target.value)}
                    placeholder={t('circle.config.receptionModelPlaceholder')}
                  />
                </div>
              </div>
              {quickModels.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5" data-testid="circle-reception-model-chips">
                  {quickModels.map((model) => (
                    <Button
                      key={model}
                      type="button"
                      variant={receptionModel === model ? 'secondary' : 'ghost'}
                      size="xs"
                      data-testid={`circle-reception-model-chip-${model}`}
                      onClick={() => setReceptionModel(model)}
                      className="font-mono text-micro"
                    >
                      {model}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </section>

        {/* 分组 6：本机绑定业务仓库（多仓） */}
        <section className="flex flex-col gap-2.5" data-testid="circle-bound-repos-section">
          <div className="flex flex-col gap-1">
            <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">
              {t('circle.config.boundReposSection')}
            </h2>
            <p className="m-0 text-caption text-ink-3">{t('circle.config.boundReposHint')}</p>
          </div>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            {boundRepos.length > 0 ? (
              boundRepos.map((repo) => (
                <div
                  key={repo.repoKey}
                  className="flex items-center justify-between gap-3 py-3.5"
                  data-testid={`circle-bound-repo-row-${repo.repoKey}`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-medium text-ink">{repo.repoKey}</div>
                    <div className="truncate font-mono text-caption text-ink-3">{repo.localPath}</div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    data-testid={`circle-remove-bound-repo-${repo.repoKey}`}
                    aria-label={t('circle.config.removeBoundRepo')}
                    onClick={() => removeBoundRepo(repo.repoKey)}
                    className="shrink-0"
                  >
                    <TrashIcon className="size-3.5 text-ink-3" />
                  </Button>
                </div>
              ))
            ) : (
              <div className="py-3.5 text-caption text-ink-3">{t('circle.config.boundReposEmpty')}</div>
            )}
            {repoRouteSuggestions.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 py-3.5" data-testid="circle-bound-repo-suggestions">
                {repoRouteSuggestions.map((route) => (
                  <Button
                    key={route.repoKey}
                    type="button"
                    variant="outline"
                    size="xs"
                    data-testid={`circle-bound-repo-suggestion-${route.repoKey}`}
                    onClick={() => {
                      setNewRepoKey(route.repoKey);
                      newRepoPathInputRef.current?.focus();
                    }}
                    className="gap-1 font-mono text-micro"
                  >
                    <PlusIcon className="size-3" />
                    <span>{route.repoKey}</span>
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:gap-2">
              <Input
                size="sm"
                data-testid="circle-bound-repo-key"
                value={newRepoKey}
                onChange={(e) => setNewRepoKey(e.target.value)}
                placeholder={t('circle.config.repoKeyPlaceholder')}
                className="sm:flex-1"
              />
              <Input
                ref={newRepoPathInputRef}
                size="sm"
                data-testid="circle-bound-repo-path"
                value={newRepoPath}
                onChange={(e) => setNewRepoPath(e.target.value)}
                placeholder={t('circle.config.localPathPlaceholder')}
                className="sm:flex-[1.4]"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!newRepoKey.trim() || !newRepoPath.trim()}
                data-testid="circle-add-bound-repo-btn"
                onClick={() => addBoundRepo(newRepoKey, newRepoPath)}
                className="shrink-0 gap-1"
              >
                <PlusIcon className="size-3.5" />
                <span>{t('circle.config.addBoundRepo')}</span>
              </Button>
            </div>
          </div>
        </section>

        {/* 分组 7：按发起者覆盖接待等级 */}
        <section className="flex flex-col gap-2.5" data-testid="circle-trust-overrides-section">
          <div className="flex flex-col gap-1">
            <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">
              {t('circle.config.trustOverridesSection')}
            </h2>
            <p className="m-0 text-caption text-ink-3">{t('circle.config.trustOverridesHint')}</p>
          </div>
          <div className="flex flex-col divide-y divide-line/55 overflow-hidden rounded-2xl bg-field/55 px-4 dark:bg-surface/65">
            {overrideEntries.length > 0 ? (
              overrideEntries.map(([handleKey, level]) => (
                <div
                  key={handleKey}
                  className="flex items-center justify-between gap-3 py-3.5"
                  data-testid={`circle-trust-override-row-${handleKey}`}
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <AtSignIcon className="size-3.5 shrink-0 text-ink-3" />
                    <span className="truncate text-[13px] font-medium text-ink">{handleKey}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge variant="secondary" className="text-micro font-medium">
                      {level}
                    </Badge>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      data-testid={`circle-remove-trust-override-${handleKey}`}
                      aria-label={t('circle.config.removeTrustOverride')}
                      onClick={() => removeTrustOverride(handleKey)}
                    >
                      <TrashIcon className="size-3.5 text-ink-3" />
                    </Button>
                  </div>
                </div>
              ))
            ) : (
              <div className="py-3.5 text-caption text-ink-3">{t('circle.config.trustOverridesEmpty')}</div>
            )}
            <div className="flex flex-col gap-2 py-3.5 sm:flex-row sm:items-center sm:gap-2">
              <Input
                size="sm"
                data-testid="circle-trust-override-handle"
                value={overrideHandle}
                onChange={(e) => setOverrideHandle(e.target.value)}
                placeholder={t('circle.config.senderHandlePlaceholder')}
                className="sm:flex-1"
              />
              <Select value={overrideLevel} onValueChange={(v) => setOverrideLevel(v as CircleTrustLevel)}>
                <SelectTrigger
                  size="sm"
                  data-testid="circle-trust-override-level-select"
                  className="w-full sm:w-28 sm:shrink-0"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TRUST_LEVELS.map((lvl) => (
                    <SelectItem key={lvl} value={lvl}>
                      {lvl}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!overrideHandle.trim().replace(/^@/u, '')}
                data-testid="circle-add-trust-override-btn"
                onClick={addTrustOverride}
                className="shrink-0 gap-1"
              >
                <PlusIcon className="size-3.5" />
                <span>{t('circle.config.addTrustOverride')}</span>
              </Button>
            </div>
          </div>
        </section>

        {/* 分组 8：.circleignore 敏感文件硬屏蔽 */}
        <section className="flex flex-col gap-2.5" data-testid="circle-ignore-section">
          <div className="flex flex-col gap-1">
            <h2 className="m-0 text-[13px] font-semibold tracking-tight text-ink">
              {t('circle.config.ignorePatternsSection')}
            </h2>
            <p className="m-0 text-caption text-ink-3">{t('circle.config.ignorePatternsHint')}</p>
          </div>
          <div className="overflow-hidden rounded-2xl bg-field/55 p-3 dark:bg-surface/65">
            <Textarea
              data-testid="circle-ignore-patterns-input"
              value={ignorePatternsText}
              onChange={(e) => setIgnorePatternsText(e.target.value)}
              placeholder={t('circle.config.ignorePatternsPlaceholder')}
              rows={4}
              className="font-mono text-caption"
            />
          </div>
        </section>

        {/* 底部操作按钮 */}
        <div className="flex flex-wrap items-center justify-end gap-2.5 pb-6">
          <Button type="button" variant="outline" size="sm" onClick={() => persistLocalConfig()}>
            <SaveIcon className="size-3.5" />
            <span>{t('circle.saveConfig')}</span>
          </Button>
          {!connected ? (
            <>
              {entryTab === 'create' ? (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={connecting || !newCircleName.trim()}
                  data-testid="circle-create-submit-btn"
                  onClick={handleCreateRemote}
                >
                  <PlusIcon className="size-3.5" />
                  <span>{t('circle.config.createBtn')}</span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={connecting}
                  data-testid="circle-connect-remote-btn"
                  onClick={() => handleJoin('remote')}
                >
                  <ServerIcon className="size-3.5" />
                  <span>{t('circle.connect')}</span>
                </Button>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={connecting}
                data-testid="circle-start-embedded-btn"
                onClick={() => handleJoin('embedded')}
              >
                <PlayIcon className="size-3.5" />
                <span>{t('circle.startEmbedded')}</span>
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => postToHost({ type: 'circleDisconnect', payload: {} })}
            >
              {t('circle.disconnect')}
            </Button>
          )}
        </div>
      </div>
    </ScrollArea>
  );
}
