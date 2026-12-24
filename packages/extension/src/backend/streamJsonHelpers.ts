/**
 * Stream-JSON 控制器无状态类型定义与纯函数视图构建器：
 * 包含配置/投影/交互契约类型、跨项目会话摘要合并、模型选项状态计算、排队消息条目与权限/命令视图映射。
 */
import { deriveTurns } from '@harness-deck/shared';
import type {
  BackendsState,
  CommandView,
  ConnectionState,
  ContextDetail,
  HostSnapshot,
  ImageView,
  Item,
  ModelOption,
  ModelState,
  PendingInteraction,
  PermissionState,
  PromptImage,
  ProviderConfig,
  RuntimeStatus,
  SessionHeader,
  SessionListItem,
  WebviewToHost,
} from '@harness-deck/shared';
import type { StoredSession } from '../acp/AcpController.ts';
import { mergeCommandSkills, skillsForBackend } from '../extensions/skillService.ts';
import { getLocale, t } from '../i18n.ts';
import { isPathInsideProject } from '../projects/ProjectService.ts';
import { pluginCommands, splitContext } from '../vm/context.ts';
import type { ControllerView } from '../vm/ViewPublisher.ts';
import type { DiffableProjection, FileDiffRecord } from './controllerHelpers.ts';
import type { ControllerHostOptions, CrossProjectSession } from './types.ts';

export interface StreamJsonPreferredModel {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

export interface StreamJsonLink {
  readonly running: boolean;
  sendUserMessage(content: string | readonly Record<string, unknown>[], sessionId?: string): void;
  sendControlRequest<T = unknown>(request: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  dispose(): Promise<void>;
}

export interface StreamJsonSpawnSessionParams {
  readonly sessionId?: string;
  readonly resumeSessionId?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly permissionMode?: string;
  readonly cwd: string;
  readonly onEvent: (event: Record<string, unknown>) => void;
  readonly onControlRequest: (requestId: string, request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly onExit: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void;
}

export type StreamJsonSessionSpawner = (params: StreamJsonSpawnSessionParams) => Promise<StreamJsonLink>;

export interface StreamJsonDiskSession {
  readonly id: string;
  readonly title?: string;
  readonly cwd: string;
  readonly updatedAt: number;
  readonly filePath: string;
}

export interface StreamJsonProjection extends DiffableProjection {
  title?: string;
  mode?: string;
  readonly model?: string;
  readonly running: boolean;
  readonly runningSince?: number;
  readonly usage?: { readonly used: number; readonly size: number };
  readonly contextWindowSize?: number;
  readonly hasAuthoritativeContextWindow?: boolean;
  readonly todos?: SessionHeader['todos'];
  readonly goal?: SessionHeader['goal'];
  readonly slashCommands?: readonly string[];
  setContextWindow?(windowTokens: number | undefined, authoritative?: boolean): void;
  applyEvent(event: Record<string, unknown>): void;
  applyHistoryRecords(records: readonly Record<string, unknown>[]): void;
  addUserMessage(text: string, images?: readonly ImageView[]): void;
  startTurn(now: number): void;
  endTurn(now: number, outcome: 'completed' | 'cancelled' | 'failed', errorText?: string): void;
  snapshotItems(): readonly Item[];
  contextDetail(): ContextDetail | undefined;
}

export interface StreamJsonInteractionManager {
  clear(sessionKey?: string): void;
  rekeySession(oldKey: string, newKey: string): void;
  sessionsWaiting(): Set<string>;
  viewsFor(sessionKey: string | undefined): PendingInteraction[];
  handleControlRequest(sessionKey: string, request: Record<string, unknown>): Promise<Record<string, unknown>>;
  respondApproval(id: string, decision: string): { readonly ok: boolean; readonly error?: string };
  approvalDiffs(id: string): readonly FileDiffRecord[];
  answerQuestion(payload: Extract<WebviewToHost, { type: 'answerQuestion' }>['payload']): boolean;
}

export interface StreamJsonModeSpec {
  readonly id: string;
  readonly zh: string;
  readonly en: string;
}

export interface StreamJsonControllerBaseOptions extends ControllerHostOptions {
  readonly workspacePath: string;
  readonly restartRuntime: () => void;
  readonly loadActiveSessionId: () => string | undefined;
  readonly saveActiveSessionId: (sessionId: string | undefined) => void;
  readonly loadSessions: () => readonly StoredSession[] | undefined;
  readonly saveSessions: (sessions: readonly StoredSession[]) => void;
  readonly loadPreferredModel?: () => StreamJsonPreferredModel | undefined;
  readonly savePreferredModel?: (preferred: StreamJsonPreferredModel) => void;
  readonly loadSessionModels?: () => Readonly<Record<string, StreamJsonPreferredModel>> | undefined;
  readonly saveSessionModels?: (models: Readonly<Record<string, StreamJsonPreferredModel>>) => void;
  readonly loadPreferredPermission?: () => string | undefined;
  readonly savePreferredPermission?: (mode: string) => void;
  readonly loadSessionPermissions?: () => Readonly<Record<string, string>> | undefined;
  readonly saveSessionPermissions?: (modes: Readonly<Record<string, string>>) => void;
  readonly loadModelContextWindows?: () => Readonly<Record<string, number>> | undefined;
  readonly saveModelContextWindows?: (windows: Readonly<Record<string, number>>) => void;
  readonly loadOpenTabs?: () => readonly string[] | undefined;
  readonly saveOpenTabs?: (sessionIds: readonly string[]) => void;
  readonly signInHint?: string;
  readonly boundProvider?: (sessionId?: string) => ProviderConfig | undefined;
  readonly providerSignature?: (sessionId?: string) => string;
  readonly onProviderModelSelected?: (providerId: string, model: string, sessionId?: string) => void;
}

export interface StreamJsonAdapterConfig {
  readonly backendId: 'claude' | 'codebuddy';
  readonly displayName: string;
  readonly tabKeyPrefix: string;
  readonly nativeProvider: string;
  readonly acceptLegacyProviders?: readonly string[];
  readonly nativeGroup: string;
  readonly efforts: readonly { readonly id: string; readonly name: string }[];
  readonly fallbackModels: readonly ModelOption[];
  readonly modes: readonly StreamJsonModeSpec[];
  readonly defaultMode: string;
  readonly defaultApiKeyHint: () => string;
  readonly authErrorPattern: RegExp;
  readonly respawnOnModelChangeWhenIdle: boolean;
  readonly configDir: (sessionId?: string) => string | undefined;
  readonly findSessionFile: (sessionId: string, cwd: string, configDir?: string) => Promise<string | undefined>;
  readonly readSessionEvents: (filePath: string) => Promise<Record<string, unknown>[]>;
  readonly scanSessions: (
    cwd: string,
    configDir?: string,
    extraProjects?: readonly string[],
  ) => Promise<StreamJsonDiskSession[]>;
  readonly createProjection: (workspacePath: string) => StreamJsonProjection;
  readonly createInteractions: (
    getWorkspacePath: () => string,
    getDirtyFiles: () => readonly string[],
    onChange: () => void,
  ) => StreamJsonInteractionManager;
  readonly tryBypassControlRequest: (
    request: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;
  readonly onRenamePersistedSession?: (sessionId: string, title: string, cwd: string) => Promise<void>;
}

export interface StreamJsonQueuedPrompt {
  readonly id: string;
  readonly text: string;
  readonly images: readonly PromptImage[];
}

export const STREAM_JSON_MAX_TITLE = 60;

let globalDraftSeq = 0;
export function nextStreamJsonDraftId(): string {
  globalDraftSeq += 1;
  return `pending:${Date.now()}-${globalDraftSeq}`;
}

export function pickStreamJsonTitle(options: {
  readonly sessionId: string | undefined;
  readonly stored: readonly StoredSession[];
  readonly projections: ReadonlyMap<string, StreamJsonProjection>;
  readonly diskSessions: readonly StreamJsonDiskSession[];
}): string {
  const { sessionId, stored, projections, diskSessions } = options;
  if (!sessionId) return t('session.new');
  return (
    stored.find((s) => s.id === sessionId)?.title ||
    projections.get(sessionId)?.title ||
    diskSessions.find((s) => s.id === sessionId)?.title ||
    t('acp.untitled')
  );
}

export function buildStreamJsonSnapshot(options: {
  readonly view: ControllerView;
  readonly includeWorkbench: boolean;
  readonly runtime: RuntimeStatus;
  readonly connection: ConnectionState;
  readonly backends: BackendsState;
  readonly hostOptions: StreamJsonControllerBaseOptions;
}): HostSnapshot {
  const { view, includeWorkbench, runtime, connection, backends, hostOptions } = options;
  return {
    runtime,
    connection,
    sessions: view.sessions,
    tabs: view.tabs,
    session: { ...view.session, turns: deriveTurns(view.items, view.session.running) },
    items: view.items,
    models: view.models,
    interactions: view.interactions,
    permissions: view.permissions,
    workspace: view.workspace,
    context: view.context,
    commands: view.commands,
    locale: getLocale(),
    appearance: hostOptions.appearance?.() ?? {},
    ...(hostOptions.preferences ? { preferences: hostOptions.preferences() } : {}),
    backends,
    ...(hostOptions.providers ? { providers: hostOptions.providers() } : {}),
    ...(hostOptions.accounts ? { accounts: hostOptions.accounts() } : {}),
    ...(hostOptions.projects ? { projects: hostOptions.projects() } : {}),
    ...(hostOptions.extensions ? { extensions: hostOptions.extensions() } : {}),
    ...(includeWorkbench && hostOptions.workbenchState ? { workbench: hostOptions.workbenchState() } : {}),
  };
}

export function collectStreamJsonCrossProjectSessions(options: {
  readonly waiting: ReadonlySet<string>;
  readonly diskSessions: readonly StreamJsonDiskSession[];
  readonly stored: readonly StoredSession[];
  readonly projections: ReadonlyMap<string, StreamJsonProjection>;
  readonly sessionCwds: ReadonlyMap<string, string>;
  readonly links: ReadonlyMap<string, StreamJsonLink>;
  readonly titleOf: (sessionId: string | undefined) => string;
  readonly isHiddenSession?: (sessionId: string) => boolean;
}): readonly CrossProjectSession[] {
  const { waiting, diskSessions, stored, projections, sessionCwds, links, titleOf, isHiddenSession } = options;
  const byId = new Map<string, CrossProjectSession>();
  for (const s of diskSessions) {
    byId.set(s.id, {
      id: s.id,
      title: titleOf(s.id),
      cwd: s.cwd,
      updatedAt: s.updatedAt,
      running: projections.get(s.id)?.running ?? false,
      ...(waiting.has(s.id) ? { needsAttention: true } : {}),
    });
  }
  for (const s of stored) {
    if (!byId.has(s.id) && !s.id.startsWith('pending:')) {
      byId.set(s.id, {
        id: s.id,
        title: s.title,
        cwd: sessionCwds.get(s.id) ?? '',
        updatedAt: s.updatedAt,
        running: projections.get(s.id)?.running ?? false,
        ...(waiting.has(s.id) ? { needsAttention: true } : {}),
      });
    }
  }
  for (const [id, proj] of projections) {
    if (byId.has(id) || id.startsWith('pending:')) continue;
    if (!proj.running && !waiting.has(id) && !links.has(id)) continue;
    byId.set(id, {
      id,
      title: titleOf(id),
      cwd: sessionCwds.get(id) ?? '',
      updatedAt: Date.now(),
      running: proj.running,
      ...(waiting.has(id) ? { needsAttention: true } : {}),
    });
  }
  return [...byId.values()].filter((s) => !isHiddenSession?.(s.id));
}

export function computeStreamJsonModelState(options: {
  readonly bound: ProviderConfig | undefined;
  readonly nativeOptions: readonly ModelOption[];
  readonly picked: StreamJsonPreferredModel | undefined;
  readonly discoveredDefaultModelId: string | undefined;
  readonly adapter: StreamJsonAdapterConfig;
  readonly sessionKey: string | undefined;
  readonly onProviderModelSelected?: (providerId: string, model: string, sessionId?: string) => void;
}): ModelState {
  const { bound, nativeOptions, picked, discoveredDefaultModelId, adapter, sessionKey, onProviderModelSelected } = options;
  const boundOpts: ModelOption[] =
    bound && bound.models.length > 0
      ? bound.models.map((m) => {
          const efforts = (m.efforts ?? []).map((e) => ({ id: e, name: e }));
          return {
            provider: bound.id,
            model: m.id,
            name: m.name || m.id,
            group: bound.name,
            efforts,
            ...(efforts[0] ? { defaultEffort: efforts[0].id } : {}),
          };
        })
      : [];
  const modelOptions = boundOpts.length > 0 ? boundOpts : [...nativeOptions];
  if (modelOptions.length === 0) return { options: [] };

  const defaultFromBound: StreamJsonPreferredModel | undefined =
    bound && (bound.defaultModel || bound.models[0]?.id)
      ? { provider: bound.id, model: bound.defaultModel ?? bound.models[0]!.id }
      : undefined;
  const discoveredDefaultOpt = discoveredDefaultModelId
    ? modelOptions.find((o) => o.model === discoveredDefaultModelId)
    : undefined;
  const firstOpt = discoveredDefaultOpt ?? modelOptions[0]!;
  const fallbackFirst: StreamJsonPreferredModel = {
    provider: firstOpt.provider,
    model: firstOpt.model,
    ...(firstOpt.defaultEffort ? { effort: firstOpt.defaultEffort } : {}),
  };
  const isNativeProvider = (provider: string): boolean =>
    provider === adapter.nativeProvider || (adapter.acceptLegacyProviders?.includes(provider) ?? false);
  const isPickedRoutingGroup = Boolean(
    bound &&
      picked &&
      picked.model.startsWith('group/') &&
      (picked.provider === 'group' || picked.provider === bound.id),
  );
  const current: StreamJsonPreferredModel = isPickedRoutingGroup
    ? { ...picked!, provider: 'group' }
    : picked &&
        (bound
          ? picked.provider === bound.id &&
            (bound.models.length === 0 || bound.models.some((m) => m.id === picked.model))
          : isNativeProvider(picked.provider))
      ? { ...picked, provider: bound ? bound.id : adapter.nativeProvider }
      : (defaultFromBound ?? fallbackFirst);
  if (bound && (current.provider === bound.id || (current.provider === 'group' && current.model.startsWith('group/')))) {
    onProviderModelSelected?.(bound.id, current.model, sessionKey);
  }

  const exists = modelOptions.some((o) => o.provider === current.provider && o.model === current.model);
  const mergedOptions = exists
    ? modelOptions
    : [
        {
          provider: current.provider,
          model: current.model,
          name: current.model,
          group: bound ? bound.name : adapter.nativeGroup,
          efforts: adapter.efforts,
        },
        ...modelOptions,
      ];
  return {
    options: mergedOptions,
    current: {
      provider: current.provider,
      model: current.model,
      ...(current.effort ? { reasoningEffort: current.effort } : {}),
    },
  };
}

export function buildQueuedStreamJsonItems(queue: readonly StreamJsonQueuedPrompt[]): Item[] {
  return queue.map((q): Item => {
    const parsed = splitContext(q.text);
    return {
      kind: 'user',
      id: `q:${q.id}`,
      text: parsed.text,
      ...(parsed.attachments.length ? { attachments: parsed.attachments } : {}),
      ...(q.images.length
        ? {
            images: q.images.map((img): ImageView => ({
              localId: img.localId,
              mediaType: img.mediaType,
              ...(img.name ? { name: img.name } : {}),
            })),
          }
        : {}),
      pending: 'queued',
      queue: { itemId: q.id, target: 'next-turn' },
    };
  });
}

export function buildStreamJsonSessionList(options: {
  readonly workspacePath: string;
  readonly diskSessions: readonly StreamJsonDiskSession[];
  readonly stored: readonly StoredSession[];
  readonly projections: ReadonlyMap<string, StreamJsonProjection>;
  readonly waiting: ReadonlySet<string>;
  readonly titleOf: (sessionId: string | undefined) => string;
  readonly isHiddenSession?: (sessionId: string) => boolean;
}): SessionListItem[] {
  const { workspacePath, diskSessions, stored, projections, waiting, titleOf, isHiddenSession } = options;
  const state = (id: string) => ({
    running: projections.get(id)?.running ?? false,
    ...(waiting.has(id) ? { needsAttention: true } : {}),
  });
  const known = new Map<string, SessionListItem>();
  const otherWorkspaceIds = new Set<string>();
  for (const s of diskSessions) {
    if (isPathInsideProject(workspacePath, s.cwd)) {
      known.set(s.id, { id: s.id, title: titleOf(s.id), updatedAt: s.updatedAt, ...state(s.id) });
    } else {
      otherWorkspaceIds.add(s.id);
    }
  }
  for (const s of stored) {
    if (!known.has(s.id) && !otherWorkspaceIds.has(s.id) && !s.id.startsWith('pending:')) {
      known.set(s.id, { id: s.id, title: s.title, updatedAt: s.updatedAt, ...state(s.id) });
    }
  }
  return [...known.values()]
    .filter((s) => !isHiddenSession?.(s.id))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function buildStreamJsonPermissions(
  modes: readonly StreamJsonModeSpec[],
  currentMode: string,
): PermissionState {
  const locale = getLocale();
  return {
    options: modes.map((m) => m.id),
    current: currentMode,
    labels: Object.fromEntries(modes.map((m) => [m.id, { name: locale === 'zh' ? m.zh : m.en }])),
  };
}

export function buildStreamJsonCommands(options: {
  readonly agentCommands: readonly CommandView[];
  readonly workspaceSkills: readonly CommandView[];
  readonly hostOptions: StreamJsonControllerBaseOptions;
  readonly backendId: 'claude' | 'codebuddy';
}): CommandView[] {
  const hasCompact = options.agentCommands.some((c) => c.name === 'compact');
  const baseCommands: CommandView[] = [
    ...pluginCommands().map((c) => ({ ...c, source: 'plugin' as const })),
    ...(!hasCompact
      ? [{ name: 'compact', description: t('compact.commandDesc'), source: 'agent' as const }]
      : []),
    ...options.agentCommands,
  ];
  const extraSkills: CommandView[] = skillsForBackend(options.hostOptions.extensions?.().skills.items ?? [], options.backendId)
    .map((s) => ({ name: s.name, description: s.description, source: 'skill' as const }));
  return mergeCommandSkills(baseCommands, options.workspaceSkills, extraSkills);
}
