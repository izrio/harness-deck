/**
 * 协作圈欢迎引导首页与接入设置面板（严格遵循 Halo 极简视觉与 macOS 设置规范）：
 * - 未连接态默认呈现大气「引导首页」：生图模型渲染的星轨光环视觉背景 + 品牌标志 + 核心双环价值亮点 + 本机 DiceBear 名片预览 + 一键「加入已有圈子 / 新建团队圈子 / 本机内嵌体验」入口；
 * - 点击对应入口进入聚焦式配置流（全响应式布局，移动端与窄侧栏下标签与输入框自动纵向排布，绝不挤压换行）；
 * - 已连接态从设置齿轮进入时直接展示当前圈子服务端实时参数（免重启 Docker）与个人资料设置。
 */
import { useRef, useState } from 'react';
import type {
  CircleDirectoryItem,
  CircleLocalConfig,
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
import haloCircleHeroBg from '../../../assets/halo-circle-hero-bg.jpg?inline';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { HaloCircleLogo } from '../../HaloCircleLogo.tsx';
import {
  ArrowLeftIcon,
  AtSignIcon,
  ChevronRightIcon,
  CopyIcon,
  LogInIcon,
  MoonIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SaveIcon,
  ServerIcon,
  SparklesIcon,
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
  readonly onBack?: () => void;
}

type SetupViewMode = 'welcome' | 'join' | 'create';

export function CircleSetupPanel({
  config,
  connected,
  connecting,
  error,
  webhookUrl,
  serverSettings,
  availableCircles,
  onBack,
}: CircleSetupPanelProps) {
  const t = useT();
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
        dndEnabled,
        dailyQuotaLimit: Math.max(1, Math.min(1000, Number(dailyQuotaLimit) || 40)),
        maxHops: Math.max(1, Math.min(8, Number(maxHops) || 3)),
        gitlabBaseUrl: gitlabBaseUrl.trim(),
        gitlabUsername: gitlabUsername.trim(),
        ...(gitlabToken.trim() ? { gitlabToken: gitlabToken.trim() } : {}),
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

  // ---- 默认未连接引导首页：生图模型背景 + 极简行动入口 + 双环核心亮点 ----
  if (!connected && viewMode === 'welcome') {
    const featureCards = [
      {
        icon: <AtSignIcon className="size-4 text-accent-ink" />,
        title: t('circle.hero.featureMentionTitle'),
        desc: t('circle.hero.featureMentionDesc'),
      },
      {
        icon: <ZapIcon className="size-4 text-orange" />,
        title: t('circle.hero.featureBotTitle'),
        desc: t('circle.hero.featureBotDesc'),
      },
      {
        icon: <MoonIcon className="size-4 text-accent-ink" />,
        title: t('circle.hero.featureEvolutionTitle'),
        desc: t('circle.hero.featureEvolutionDesc'),
      },
    ];

    return (
      <ScrollArea className="h-full min-h-0 flex-1 bg-canvas" data-testid="circle-onboarding-hero">
        <div className="relative isolate flex min-h-full flex-col">
          {/* 生图模型生成的星轨大气背景（离线内联打包，自适应移动端与桌面端裁剪，底部自然融入画布） */}
          <div className="pointer-events-none absolute inset-x-0 top-0 h-[440px] overflow-hidden sm:h-[480px]">
            <img
              src={haloCircleHeroBg}
              alt=""
              aria-hidden="true"
              draggable={false}
              data-testid="circle-hero-bg"
              className="size-full select-none object-cover object-top opacity-90 dark:opacity-100"
            />
            <div className="absolute inset-0 bg-gradient-to-b from-canvas/15 via-canvas/75 to-canvas dark:from-canvas/10 dark:via-canvas/50 dark:to-canvas" />
          </div>

          <div className="relative z-10 mx-auto flex w-full max-w-3xl flex-1 flex-col items-center px-5 pt-12 pb-10 sm:px-8 sm:pt-16">
            {/* 顶部悬浮品牌图标与特性胶囊 */}
            <div className="flex flex-col items-center text-center">
              <div className="rounded-3xl bg-surface/65 p-2 shadow-raised backdrop-blur-md ring-1 ring-line/50 dark:bg-surface/45">
                <HaloCircleLogo className="size-16 rounded-2xl" />
              </div>

              <Badge
                variant="secondary"
                className="mt-5 gap-1.5 rounded-full bg-surface/80 px-3 py-1 text-caption font-medium text-ink-2 shadow-hairline backdrop-blur-md dark:bg-surface/65"
              >
                <SparklesIcon className="size-3.5 text-accent-ink" />
                <span>{t('circle.hero.badge')}</span>
              </Badge>

              <h1 className="mt-4 mb-0 text-2xl font-semibold tracking-tight text-ink sm:text-3xl">
                {t('circle.hero.title')}
              </h1>
              <p className="mt-2.5 mb-0 max-w-xl text-body-sm leading-relaxed text-ink-2 sm:text-[15px]">
                {t('circle.hero.subtitle')}
              </p>
            </div>

            {error ? (
              <div
                data-testid="circle-hero-error"
                className="mt-5 w-full max-w-lg rounded-xl bg-red-tint px-3.5 py-2.5 text-center text-body-sm text-red"
              >
                {error}
              </div>
            ) : null}

            {/* 核心行动按钮组（欢迎页使用 size="lg" 强调主次动作，全宽度自适应移动端） */}
            <div className="mt-7 flex w-full max-w-md flex-col items-stretch justify-center gap-2.5 sm:max-w-none sm:flex-row sm:items-center">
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
                className="gap-2 bg-surface/80 backdrop-blur-md sm:min-w-44 dark:bg-surface/65"
              >
                <PlusIcon className="size-4" />
                <span>{t('circle.hero.createCta')}</span>
              </Button>
            </div>

            {/* 一键本机体验快速入口 */}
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

            {/* 本机 AI 名片预览条（一眼看到自己的 DiceBear 头像与自动化等级，点击可编辑资料） */}
            <button
              type="button"
              data-testid="circle-hero-identity-pill"
              onClick={() => setViewMode('join')}
              className="mt-6 flex w-full max-w-md items-center justify-between gap-3 rounded-2xl bg-surface/75 px-3.5 py-2.5 text-left shadow-hairline backdrop-blur-md transition-colors hover:bg-surface dark:bg-surface/65 dark:hover:bg-surface/85"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <CircleAvatar name={displayName || handle} handle={handle} avatar={avatar} size="sm" />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-ink">{displayName || handle}</span>
                    <Badge variant="secondary" className="text-micro font-medium">
                      {trustLevel}
                    </Badge>
                  </div>
                  <div className="truncate text-micro text-ink-3">
                    @{handle} · {roleTag}
                  </div>
                </div>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1 text-caption text-ink-3">
                <span>{t('circle.hero.editProfile')}</span>
                <ChevronRightIcon className="size-3.5" />
              </span>
            </button>

            {/* 三大双环核心价值卡片 */}
            <div className="mt-8 grid w-full grid-cols-1 gap-3 sm:grid-cols-3">
              {featureCards.map((card) => (
                <div
                  key={card.title}
                  className="flex flex-col gap-2 rounded-2xl bg-field/65 p-4 backdrop-blur-sm dark:bg-surface/65"
                >
                  <div className="inline-flex size-8 items-center justify-center rounded-xl bg-surface/90 shadow-hairline dark:bg-field/80">
                    {card.icon}
                  </div>
                  <div className="text-[13px] font-semibold tracking-tight text-ink">{card.title}</div>
                  <p className="m-0 text-caption leading-relaxed text-ink-3">{card.desc}</p>
                </div>
              ))}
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
