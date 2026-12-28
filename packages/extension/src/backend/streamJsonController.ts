/**
 * Stream-JSON 原生流式底层通用控制器核心（供 `ClaudeController` 与 `CodebuddyController` 复用）：
 * 封装按会话独占 `stream-json` 双向子进程的完整生命周期、多标签隔离、本地历史回放、
 * 队列/排队编辑、模型/思考档位/权限模式持久化、交互审批/提问以及视图快照与 Diff 打开。
 */
import {
  parseTokenLimit,
  type BackendsState,
  type CommandView,
  type ConnectionState,
  type DiffRef,
  type HostSnapshot,
  type ImageView,
  type Item,
  type ModelOption,
  type ModelState,
  type PromptImage,
  type RuntimeStatus,
  type SessionHeader,
  type WebviewToHost,
} from '@harness-deck/shared';
import { isUnrestrictedMode, type StoredSession } from '../acp/AcpController.ts';
import { getLocale, t } from '../i18n.ts';
import { inferModelContextWindow } from '../vm/usage.ts';
import {
  CONTEXT_OPEN,
  isTemplate,
  parseSlash,
  templatePrompt,
  withContext,
  type ContextAttachment,
  type TemplateName,
} from '../vm/context.ts';
import { EditorContext, type GatherOptions } from '../vm/EditorContext.ts';
import { TabsModel } from '../vm/TabsModel.ts';
import { ViewPublisher, type ControllerView } from '../vm/ViewPublisher.ts';
import { noWorkbench, type Workbench } from '../vm/workbench.ts';
import {
  askAboutActiveSelection,
  buildSessionChanges,
  buildTabsState,
  describeAuthOrError,
  discoverWorkspaceSkillCommands,
  findLatestAssistantMarkdown,
  formatErrorMessage,
  openProjectionDiff,
  pinActiveEditorAttachment,
  previewApprovalDiff,
  rememberStoredSession,
  tryHandleCommonWebviewMessage,
  waitUntil,
} from './controllerHelpers.ts';
import {
  buildQueuedStreamJsonItems,
  buildStreamJsonCommands,
  buildStreamJsonPermissions,
  buildStreamJsonSessionList,
  buildStreamJsonSnapshot,
  collectStreamJsonCrossProjectSessions,
  computeStreamJsonModelState,
  nextStreamJsonDraftId,
  pickStreamJsonTitle,
  STREAM_JSON_MAX_TITLE,
  type StreamJsonAdapterConfig,
  type StreamJsonControllerBaseOptions,
  type StreamJsonDiskSession,
  type StreamJsonInteractionManager,
  type StreamJsonLink,
  type StreamJsonPreferredModel,
  type StreamJsonProjection,
  type StreamJsonQueuedPrompt,
  type StreamJsonSessionSpawner,
} from './streamJsonHelpers.ts';
import {
  renderDelay,
  type ChatBackendController,
  type CrossProjectSession,
  type ProgrammaticSessionRequest,
} from './types.ts';

export type {
  StreamJsonAdapterConfig,
  StreamJsonControllerBaseOptions,
  StreamJsonDiskSession,
  StreamJsonInteractionManager,
  StreamJsonLink,
  StreamJsonModeSpec,
  StreamJsonPreferredModel,
  StreamJsonProjection,
  StreamJsonSessionSpawner,
  StreamJsonSpawnSessionParams,
} from './streamJsonHelpers.ts';

const MAX_TITLE = STREAM_JSON_MAX_TITLE;
const MAX_CACHED_CLOSED_PROJECTIONS = 12;
const MAX_SESSION_PREF_ENTRIES = 200;
type QueuedPrompt = StreamJsonQueuedPrompt;
const nextGlobalDraftId = nextStreamJsonDraftId;

export class StreamJsonController implements ChatBackendController {
  protected spawner: StreamJsonSessionSpawner | undefined;
  private runtime: RuntimeStatus = { kind: 'idle' };
  private connection: ConnectionState = 'idle';
  private activeId: string | undefined;
  private workspacePath: string;
  private readonly projections = new Map<string, StreamJsonProjection>();
  private readonly links = new Map<string, StreamJsonLink>();
  /** 每个会话启动或创建时绑定的工作区目录，供跨项目后台运行态上报使用。 */
  private readonly sessionCwds = new Map<string, string>();
  private readonly historyLoaded = new Set<string>();
  private readonly loading = new Set<string>();
  private diskSessions: StreamJsonDiskSession[] = [];
  private stored: StoredSession[];
  private readonly queues = new Map<string, QueuedPrompt[]>();
  private queueCounter = 0;
  private selectedModel: StreamJsonPreferredModel | undefined;
  private readonly sessionModels = new Map<string, StreamJsonPreferredModel>();
  private readonly sessionModes = new Map<string, string>();
  /** 持久化缓存各模型实测上下文窗口（来自实时 `result.modelUsage` / `turnUsage`），用于重启回放 `.jsonl` 历史时还原准确占比。 */
  private readonly modelContextWindows = new Map<string, number>();
  private readonly linkProviderSigs = new Map<string, string>();
  private draftMode: string;
  /** 回复进行中用户切换的权限模式，延后到下一轮发送前生效。 */
  private readonly pendingModes = new Map<string, string>();
  private workspaceSkills: CommandView[] = [];
  private workspaceSkillsSeq = 0;
  private readonly editorContext: EditorContext;
  private readonly tabs: TabsModel;
  private readonly interactions: StreamJsonInteractionManager;
  private readonly publisher: ViewPublisher;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  private diskRefreshInFlight: Promise<void> | undefined;
  private diskRefreshPending = false;

  constructor(
    protected readonly options: StreamJsonControllerBaseOptions,
    protected readonly adapter: StreamJsonAdapterConfig,
  ) {
    this.workspacePath = options.workspacePath;
    this.draftMode = adapter.defaultMode;
    this.activeId = options.loadActiveSessionId();
    this.stored = [...(options.loadSessions() ?? [])].filter((s) => !s.id.startsWith('pending:'));
    this.selectedModel = options.loadPreferredModel?.();
    const restoredSessionModels = options.loadSessionModels?.();
    if (restoredSessionModels) {
      for (const [sid, model] of Object.entries(restoredSessionModels)) {
        if (sid && !sid.startsWith('pending:') && model?.provider && model?.model) {
          this.sessionModels.set(sid, model);
        }
      }
    }
    const savedPreferredPermission = options.loadPreferredPermission?.();
    if (savedPreferredPermission && adapter.modes.some((m) => m.id === savedPreferredPermission)) {
      this.draftMode = savedPreferredPermission;
    }
    const restoredSessionModes = options.loadSessionPermissions?.();
    if (restoredSessionModes) {
      for (const [sid, savedMode] of Object.entries(restoredSessionModes)) {
        if (sid && !sid.startsWith('pending:') && adapter.modes.some((m) => m.id === savedMode)) {
          this.sessionModes.set(sid, savedMode);
        }
      }
    }
    const restoredWindows = options.loadModelContextWindows?.();
    if (restoredWindows) {
      for (const [modelId, size] of Object.entries(restoredWindows)) {
        const key = modelId.trim().toLowerCase();
        if (key && typeof size === 'number' && Number.isFinite(size) && size > 0) {
          this.modelContextWindows.set(key, Math.round(size));
        }
      }
    }
    this.publisher = new ViewPublisher(options.post, options.onModelChange);
    this.editorContext = new EditorContext(
      () => this.workbench,
      () => this.options.includeActiveEditor?.() ?? true,
      () => this.workspacePath,
    );
    this.interactions = adapter.createInteractions(
      () => this.workspacePath,
      () => this.workbench.dirtyFiles(),
      () => this.scheduleRender(),
    );
    this.tabs = new TabsModel({
      keyPrefix: adapter.tabKeyPrefix,
      load: () => this.options.loadOpenTabs?.()?.filter((id) => !id.startsWith('pending:')),
      save: (ids) => this.options.saveOpenTabs?.(ids.filter((id) => !id.startsWith('pending:'))),
      onActivate: (sessionId) => this.setActive(sessionId),
      onClose: (tab) => {
        if (tab.sessionId) {
          this.interactions.clear(tab.sessionId);
          void this.closeSessionLink(tab.sessionId);
          this.evictProjections();
        }
      },
      onChange: () => this.scheduleRender(),
    });
    this.tabs.restore(this.activeId);
    void this.refreshWorkspaceSkills();
  }

  private get workbench(): Workbench {
    return this.options.workbench ?? noWorkbench;
  }

  // ---------------------------------------------------------------- 子类可扩展钩子

  protected getNativeModelOptions(): readonly ModelOption[] {
    return this.adapter.fallbackModels;
  }

  protected getDiscoveredDefaultModelId(): string | undefined {
    return undefined;
  }

  protected getAgentCommands(): readonly CommandView[] {
    return [];
  }

  protected onWorkspaceReset(): void {
    // 默认无需清理额外状态
  }

  protected onProjectionEvent(_projection: StreamJsonProjection): void {
    // 默认无需额外处理
  }

  protected async onAfterSpawn(_link: StreamJsonLink, _sessionKey: string): Promise<void> {
    // 默认无需额外握手
  }

  protected onTurnResultError(_sessionKey: string, _errorText: string): void {
    // 默认无需额外处理
  }

  protected disposeLink(sessionKey: string): void {
    const link = this.links.get(sessionKey);
    if (!link) return;
    this.links.delete(sessionKey);
    this.linkProviderSigs.delete(sessionKey);
    void link.dispose().catch(() => undefined);
  }

  // ---------------------------------------------------------------- 生命周期

  setSpawner(spawner: StreamJsonSessionSpawner | undefined): void {
    if (!spawner) {
      for (const link of this.links.values()) {
        void link.dispose();
      }
      this.links.clear();
      this.linkProviderSigs.clear();
      this.sessionCwds.clear();
      this.interactions.clear();
    }
    this.spawner = spawner;
    this.connection = spawner ? 'connected' : 'idle';
    this.options.post({ type: 'connection', payload: this.connection });
    if (spawner) {
      void this.refreshDiskSessions();
      if (this.activeId) void this.openExisting(this.activeId);
    }
    this.scheduleRender();
  }

  setRuntimeStatus(status: RuntimeStatus): void {
    this.runtime = status;
    this.options.post({ type: 'runtimeStatus', payload: status });
    this.scheduleRender();
  }

  dispose(): void {
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.interactions.clear();
    for (const link of this.links.values()) {
      void link.dispose();
    }
    this.links.clear();
  }

  private buildSnapshot(view: ControllerView, includeWorkbench: boolean): HostSnapshot {
    return buildStreamJsonSnapshot({
      view,
      includeWorkbench,
      runtime: this.runtime,
      connection: this.connection,
      backends: this.backends(),
      hostOptions: this.options,
    });
  }

  snapshot(): HostSnapshot {
    const view = this.compute();
    this.publisher.reset(view);
    return this.buildSnapshot(view, true);
  }

  peekSnapshot(): HostSnapshot {
    return this.buildSnapshot(this.compute(), false);
  }

  modelState(): ModelState {
    return this.buildModelState();
  }

  allWorkspaceSessions(): readonly CrossProjectSession[] {
    return collectStreamJsonCrossProjectSessions({
      waiting: this.interactions.sessionsWaiting(),
      diskSessions: this.diskSessions,
      stored: this.stored,
      projections: this.projections,
      sessionCwds: this.sessionCwds,
      links: this.links,
      titleOf: (id) => this.titleOf(id),
      ...(this.options.isHiddenSession ? { isHiddenSession: this.options.isHiddenSession } : {}),
    });
  }

  async startProgrammaticSession(req: ProgrammaticSessionRequest): Promise<string | undefined> {
    const spawner = await waitUntil(() => this.spawner, 15_000, 50);
    if (!spawner) {
      this.toast('error', t('notConnected'));
      return undefined;
    }
    this.tabs.openNew();
    const pendingKey = nextGlobalDraftId();
    this.activeId = pendingKey;
    this.tabs.setCurrentSession(pendingKey);
    const projection = this.projectionFor(pendingKey);

    if (req.title?.trim()) projection.title = req.title.trim();
    if (req.model?.model) {
      await this.selectModel(req.model.provider ?? this.adapter.nativeProvider, req.model.model, req.model.reasoningEffort);
    }
    if (req.permissionPreset) {
      projection.mode =
        req.permissionPreset === 'danger-full-access'
          ? 'bypassPermissions'
          : req.permissionPreset === 'read-only'
            ? 'plan'
            : 'acceptEdits';
    }
    const trimmedPrompt = req.prompt?.trim() ?? '';
    const images = req.images ?? [];
    if (trimmedPrompt || images.length > 0) {
      void this.dispatchSend(pendingKey, trimmedPrompt, images, false);
    }
    this.scheduleRender();
    return this.activeId;
  }

  latestAssistantText(sessionId: string): string | undefined {
    return findLatestAssistantMarkdown(this.projections.get(sessionId)?.snapshotItems() ?? []);
  }

  workspaceChanged(): void {
    this.scheduleRender();
  }

  localeChanged(): void {
    this.options.post({ type: 'locale', payload: getLocale() });
    this.scheduleRender();
  }

  appearanceChanged(): void {
    this.options.post({ type: 'appearance', payload: this.options.appearance?.() ?? {} });
  }

  preferencesChanged(): void {
    if (this.options.preferences) {
      this.options.post({ type: 'preferences', payload: this.options.preferences() });
    }
  }

  backendsChanged(): void {
    this.options.post({ type: 'backends', payload: this.backends() });
  }

  private boundProviderSig(sessionId?: string): string {
    if (this.options.providerSignature) return this.options.providerSignature(sessionId);
    return JSON.stringify(this.options.boundProvider?.(sessionId) ?? null);
  }

  private persistSessionModels(): void {
    if (!this.options.saveSessionModels) return;
    const entries = [...this.sessionModels.entries()].filter(([sid]) => sid && !sid.startsWith('pending:'));
    if (entries.length > MAX_SESSION_PREF_ENTRIES) {
      for (const [sid] of entries.slice(0, entries.length - MAX_SESSION_PREF_ENTRIES)) {
        this.sessionModels.delete(sid);
      }
    }
    const trimmed = entries.length > MAX_SESSION_PREF_ENTRIES ? entries.slice(-MAX_SESSION_PREF_ENTRIES) : entries;
    this.options.saveSessionModels(Object.fromEntries(trimmed));
  }

  private persistSessionModes(): void {
    if (!this.options.saveSessionPermissions) return;
    const entries = [...this.sessionModes.entries()].filter(([sid]) => !sid.startsWith('pending:'));
    if (entries.length > MAX_SESSION_PREF_ENTRIES) {
      for (const [sid] of entries.slice(0, entries.length - MAX_SESSION_PREF_ENTRIES)) {
        this.sessionModes.delete(sid);
      }
    }
    const trimmed = entries.length > MAX_SESSION_PREF_ENTRIES ? entries.slice(-MAX_SESSION_PREF_ENTRIES) : entries;
    this.options.saveSessionPermissions(Object.fromEntries(trimmed));
  }

  isSessionRunning(sessionId?: string): boolean {
    const key = sessionId ?? this.activeId;
    if (!key) return false;
    return this.projections.get(key)?.running === true;
  }

  hasRunningSession(): boolean {
    for (const projection of this.projections.values()) {
      if (projection.running) return true;
    }
    return false;
  }

  liveSessionIds(): readonly string[] {
    return [...this.links.keys()];
  }

  async onSessionChannelChanged(sessionId?: string): Promise<void> {
    if (sessionId) {
      if (!(this.projections.get(sessionId)?.running ?? false)) {
        await this.closeSessionLink(sessionId);
      }
    } else {
      for (const [sessionKey] of [...this.links.entries()]) {
        if (this.projections.get(sessionKey)?.running) continue;
        if (this.linkProviderSigs.get(sessionKey) !== this.boundProviderSig(sessionKey)) {
          await this.closeSessionLink(sessionKey);
        }
      }
    }
    void this.refreshDiskSessions();
    this.scheduleRender();
  }

  providersChanged(): void {
    if (this.options.providers) {
      this.options.post({ type: 'providers', payload: this.options.providers() });
    }
    for (const [sessionKey, projection] of this.projections.entries()) {
      this.applyKnownContextWindow(sessionKey, projection);
    }
    for (const [sessionKey] of [...this.links.entries()]) {
      if (this.projections.get(sessionKey)?.running) continue;
      if (this.linkProviderSigs.get(sessionKey) !== this.boundProviderSig(sessionKey)) {
        void this.closeSessionLink(sessionKey);
      }
    }
    this.scheduleRender();
  }

  accountsChanged(): void {
    if (this.options.accounts) {
      this.options.post({ type: 'accounts', payload: this.options.accounts() });
    }
    this.providersChanged();
  }

  projectsChanged(): void {
    if (this.options.projects) {
      this.options.post({ type: 'projects', payload: this.options.projects() });
    }
  }

  extensionsChanged(): void {
    if (this.options.extensions) {
      this.options.post({ type: 'extensions', payload: this.options.extensions() });
    }
    void this.refreshWorkspaceSkills();
    this.scheduleRender();
  }

  setWorkspace(path: string, options?: { readonly skipAutoOpen?: boolean }): void {
    if (path === this.workspacePath) return;
    // 新会话切换项目与其他标签完全隔离：保留其他标签正在运行或存活的子进程、投影与待审批交互
    this.workspacePath = path;
    this.onWorkspaceReset();
    this.workspaceSkills = [];
    this.editorContext.clearPinned();
    this.stored = [...(this.options.loadSessions() ?? [])].filter((s) => !s.id.startsWith('pending:'));
    this.activeId = options?.skipAutoOpen ? undefined : this.options.loadActiveSessionId();
    this.tabs.restore(this.activeId);
    void this.refreshWorkspaceSkills();
    if (this.spawner) {
      void this.refreshDiskSessions();
      if (this.activeId) void this.openExisting(this.activeId);
    }
    this.scheduleRender();
  }

  private async refreshWorkspaceSkills(): Promise<void> {
    const seq = ++this.workspaceSkillsSeq;
    const cwd = this.workspacePath;
    const skills = await discoverWorkspaceSkillCommands(cwd, this.adapter.backendId, { includeUserHome: true });
    if (seq !== this.workspaceSkillsSeq || cwd !== this.workspacePath) return;
    this.workspaceSkills = skills;
    this.scheduleRender();
  }

  async askAboutSelection(template: TemplateName): Promise<void> {
    await askAboutActiveSelection(template, this.editorContext, this.options.post, (text, opts) =>
      this.send(text, opts),
    );
  }

  pinActiveEditor(): void {
    pinActiveEditorAttachment(this.editorContext, this.options.post, () => this.scheduleRender());
  }

  async renameSession(explicitTitle?: string): Promise<void> {
    const sessionId = this.activeId;
    if (!sessionId || sessionId.startsWith('pending:')) {
      this.toast('info', t('rename.needsSession'));
      return;
    }
    const title =
      explicitTitle !== undefined
        ? explicitTitle
        : await this.workbench.input({ title: t('rename.title'), value: this.titleOf(sessionId) });
    if (!title?.trim()) return;
    const trimmed = title.trim();
    this.remember(sessionId, trimmed, true);
    if (this.adapter.onRenamePersistedSession) {
      const targetCwd = this.sessionCwds.get(sessionId) ?? this.workspacePath;
      await this.adapter.onRenamePersistedSession(sessionId, trimmed, targetCwd);
    }
    this.scheduleRender();
  }

  async configureApiKey(): Promise<void> {
    this.toast('info', this.options.signInHint ?? this.adapter.defaultApiKeyHint());
  }

  async handle(message: WebviewToHost): Promise<void> {
    const common = tryHandleCommonWebviewMessage(message, {
      options: this.options,
      workbench: this.workbench,
      editorContext: this.editorContext,
      tabs: this.tabs,
      workspacePath: () => this.workspacePath,
      snapshot: () => this.snapshot(),
      send: (text, opts) => this.send(text, opts),
      queueAction: (payload) => this.queueAction(payload),
      renameSession: (title) => this.renameSession(title),
      compactSession: (instructions) => this.compactSession(instructions),
      configureApiKey: () => this.configureApiKey(),
      interrupt: (sessionId) => this.interrupt(sessionId),
      restartRuntime: () => this.options.restartRuntime(),
      openDiff: (ref) => this.openDiff(ref),
      appearanceChanged: () => this.appearanceChanged(),
      preferencesChanged: () => this.preferencesChanged(),
      scheduleRender: () => this.scheduleRender(),
      toast: (level, text) => this.toast(level, text),
    });
    if (common) return common;

    switch (message.type) {
      case 'selectModel':
        return this.selectModel(message.payload.provider, message.payload.model, message.payload.reasoningEffort);
      case 'openWebUI':
        this.toast('info', t('acp.noWebUI', this.adapter.displayName));
        return;
      case 'respondApproval': {
        const outcome = this.interactions.respondApproval(message.payload.id, message.payload.decision);
        if (!outcome.ok && outcome.error) {
          this.toast(outcome.error === t('approval.dirty') ? 'error' : 'info', outcome.error);
        }
        return;
      }
      case 'previewApproval': {
        const diff = this.interactions.approvalDiffs(message.payload.id)[0];
        if (diff) await previewApprovalDiff(diff, this.workspacePath, this.workbench);
        return;
      }
      case 'answerQuestion':
        if (!this.interactions.answerQuestion(message.payload)) {
          this.toast('info', t('question.ended'));
        }
        return;
      case 'selectPermission':
        await this.setMode(message.payload.preset, message.payload.confirmed);
        return;
      case 'loadImage':
        this.options.post({ type: 'imageData', payload: { attachmentId: message.payload.attachmentId } });
        return;
      default:
        return;
    }
  }

  // ---------------------------------------------------------------- 会话生命周期

  private setActive(sessionId: string | undefined): void {
    this.tabs.setCurrentSession(sessionId);
    if (sessionId === this.activeId) return;
    this.activeId = sessionId;
    if (!sessionId || !sessionId.startsWith('pending:')) {
      this.options.saveActiveSessionId(sessionId);
    }
    if (sessionId && !sessionId.startsWith('pending:')) {
      void this.openExisting(sessionId);
    }
    this.scheduleRender();
  }

  private async openExisting(sessionId: string): Promise<void> {
    if (this.historyLoaded.has(sessionId) || this.loading.has(sessionId) || this.links.has(sessionId)) return;
    this.loading.add(sessionId);
    this.scheduleRender();
    try {
      const knownDisk = this.diskSessions.find((s) => s.id === sessionId);
      const filePath =
        knownDisk?.filePath ??
        (await this.adapter.findSessionFile(sessionId, this.workspacePath, this.adapter.configDir(sessionId)));
      if (filePath) {
        const records = await this.adapter.readSessionEvents(filePath);
        if (this.links.has(sessionId) || this.projections.get(sessionId)?.running) return;
        const projection = this.projectionFor(sessionId);
        projection.applyHistoryRecords(records);
        this.applyKnownContextWindow(sessionId, projection);
        if (projection.title) this.remember(sessionId, projection.title);
      }
      this.historyLoaded.add(sessionId);
    } catch (error) {
      this.options.log(`读取 ${this.adapter.displayName} 会话历史 ${sessionId} 失败：${formatErrorMessage(error)}`);
    } finally {
      this.loading.delete(sessionId);
      this.scheduleRender();
    }
  }

  private refreshDiskSessions(): Promise<void> {
    if (this.diskRefreshInFlight) {
      this.diskRefreshPending = true;
      return this.diskRefreshInFlight;
    }
    this.diskRefreshInFlight = (async () => {
      try {
        do {
          this.diskRefreshPending = false;
          try {
            const extraProjects = this.options.projects?.().recent.map((p) => p.path) ?? [];
            this.diskSessions = await this.adapter.scanSessions(
              this.workspacePath,
              this.adapter.configDir(this.activeId),
              extraProjects,
            );
            this.scheduleRender();
          } catch (error) {
            this.options.log(`扫描 ${this.adapter.displayName} 历史会话跳过：${formatErrorMessage(error)}`);
          }
        } while (this.diskRefreshPending);
      } finally {
        this.diskRefreshInFlight = undefined;
      }
    })();
    return this.diskRefreshInFlight;
  }

  private readonly inFlightSpawns = new Set<string>();
  private readonly abortedSpawns = new Set<string>();

  private async closeSessionLink(sessionKey: string): Promise<void> {
    if (this.inFlightSpawns.has(sessionKey)) {
      this.abortedSpawns.add(sessionKey);
    }
    const link = this.links.get(sessionKey);
    this.linkProviderSigs.delete(sessionKey);
    if (!link) return;
    this.links.delete(sessionKey);
    await link.dispose();
  }

  private rekeyPendingSession(oldKey: string, realSessionId: string, initialTitle?: string): void {
    if (oldKey === realSessionId || !oldKey.startsWith('pending:')) return;
    const projection = this.projections.get(oldKey);
    if (projection) {
      this.projections.delete(oldKey);
      this.projections.set(realSessionId, projection);
    }
    const link = this.links.get(oldKey);
    if (link) {
      this.links.delete(oldKey);
      this.links.set(realSessionId, link);
    }
    const cwd = this.sessionCwds.get(oldKey);
    if (cwd) {
      this.sessionCwds.delete(oldKey);
      this.sessionCwds.set(realSessionId, cwd);
    }
    const linkSig = this.linkProviderSigs.get(oldKey);
    if (linkSig !== undefined) {
      this.linkProviderSigs.delete(oldKey);
      this.linkProviderSigs.set(realSessionId, linkSig);
    }
    const sessionModel = this.sessionModels.get(oldKey);
    if (sessionModel) {
      this.sessionModels.delete(oldKey);
      if (!this.sessionModels.has(realSessionId)) {
        this.sessionModels.set(realSessionId, sessionModel);
      }
      this.persistSessionModels();
    }
    const sessionMode = this.sessionModes.get(oldKey) ?? projection?.mode;
    if (sessionMode) {
      this.sessionModes.delete(oldKey);
      if (!this.sessionModes.has(realSessionId)) {
        this.sessionModes.set(realSessionId, sessionMode);
      }
      this.persistSessionModes();
    }
    const queue = this.queues.get(oldKey);
    if (queue) {
      this.queues.delete(oldKey);
      this.queues.set(realSessionId, queue);
    }
    const pendingMode = this.pendingModes.get(oldKey);
    if (pendingMode !== undefined) {
      this.pendingModes.delete(oldKey);
      this.pendingModes.set(realSessionId, pendingMode);
    }
    this.interactions.rekeySession(oldKey, realSessionId);
    this.historyLoaded.add(realSessionId);

    for (const tab of this.tabs.items) {
      if (tab.sessionId === oldKey) {
        tab.sessionId = realSessionId;
      }
    }
    if (this.activeId === oldKey) {
      this.activeId = realSessionId;
      this.options.saveActiveSessionId(realSessionId);
      this.tabs.setCurrentSession(realSessionId);
    }
    const title = initialTitle || projection?.title || t('acp.untitled');
    this.remember(realSessionId, title);
    this.options.onSessionRekey?.(oldKey, realSessionId);
  }

  private async ensureSessionLink(
    sessionKey: string,
    isResume: boolean,
    initialPromptTitle?: string,
  ): Promise<{ readonly key: string; readonly link: StreamJsonLink }> {
    let currentKey = sessionKey;
    const existing = this.links.get(currentKey);
    const projection = this.projectionFor(currentKey);
    if (existing?.running) {
      if (projection.running || this.linkProviderSigs.get(currentKey) === this.boundProviderSig(currentKey)) {
        return { key: currentKey, link: existing };
      }
      await this.closeSessionLink(currentKey);
    }
    if (!this.spawner) throw new Error(t('notConnected'));

    const modelState = this.buildModelState(currentKey);
    const chosenModel = modelState.current?.model;
    const chosenEffort = modelState.current?.reasoningEffort;
    const mode = projection.mode ?? this.sessionModes.get(currentKey) ?? this.draftMode;
    // 启动前先锁定当前会话期望权限，避免恢复旧会话或 bypassPermissions(--permission-mode default) 收到 system.init 时被回退成 default
    projection.mode = mode;
    if (!this.sessionModes.has(currentKey)) {
      this.sessionModes.set(currentKey, mode);
      if (!currentKey.startsWith('pending:')) this.persistSessionModes();
    }
    // bypassPermissions 通过客户端拦截器立即放行 can_use_tool，避免 root 或环境差异下仍拦截
    const cliMode = mode === 'bypassPermissions' ? 'default' : mode;
    const pinnedCwd = this.sessionCwds.get(currentKey) ?? this.workspacePath;

    this.inFlightSpawns.add(sessionKey);
    let link: StreamJsonLink;
    try {
      link = await this.spawner({
        sessionId: currentKey,
        ...(isResume && !currentKey.startsWith('pending:') ? { resumeSessionId: currentKey } : {}),
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(chosenEffort ? { effort: chosenEffort } : {}),
        ...(cliMode ? { permissionMode: cliMode } : {}),
        cwd: pinnedCwd,
        onEvent: (event) => {
          const emittedId =
            typeof event.session_id === 'string' && event.session_id
              ? event.session_id
              : typeof event.sessionId === 'string' && event.sessionId
                ? event.sessionId
                : undefined;
          if (emittedId && currentKey.startsWith('pending:')) {
            const prevKey = currentKey;
            currentKey = emittedId;
            this.rekeyPendingSession(prevKey, emittedId, initialPromptTitle);
          }

          const proj = this.projectionFor(currentKey);
          const wasRunning = proj.running;
          const desiredModeBeforeInit = proj.mode;
          proj.applyEvent(event);
          if (proj.hasAuthoritativeContextWindow && proj.contextWindowSize && proj.model) {
            this.rememberModelContextWindow(proj.model, proj.contextWindowSize);
          } else if (!proj.hasAuthoritativeContextWindow) {
            this.applyKnownContextWindow(currentKey, proj);
          }
          if (
            event.type === 'system' &&
            event.subtype === 'init' &&
            desiredModeBeforeInit &&
            desiredModeBeforeInit !== 'bypassPermissions' &&
            typeof event.permissionMode === 'string' &&
            event.permissionMode &&
            event.permissionMode !== desiredModeBeforeInit
          ) {
            const activeLink = this.links.get(currentKey);
            if (activeLink?.running) {
              void activeLink
                .sendControlRequest({ subtype: 'set_permission_mode', mode: desiredModeBeforeInit }, 8_000)
                .catch(() => undefined);
            }
          }
          this.onProjectionEvent(proj);
          if (proj.title) this.remember(currentKey, proj.title);

          if (wasRunning && !proj.running && event.type === 'result') {
            if (event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'))) {
              const errText = typeof event.result === 'string' ? event.result : '';
              this.onTurnResultError(currentKey, errText);
            }
            void this.refreshDiskSessions();
            void this.drainQueue(currentKey);
            this.evictProjections();
          }
          this.scheduleRender();
        },
        onControlRequest: async (_reqId, request) => {
          const proj = this.projectionFor(currentKey);
          const effectiveMode = proj.mode ?? this.draftMode;
          if (effectiveMode === 'bypassPermissions' && request.subtype === 'can_use_tool') {
            const bypassed = this.adapter.tryBypassControlRequest(request);
            if (bypassed) return bypassed;
          }
          return this.interactions.handleControlRequest(currentKey, request);
        },
        onExit: (code, signal, stderr) => {
          this.links.delete(currentKey);
          this.linkProviderSigs.delete(currentKey);
          this.interactions.clear(currentKey);
          const proj = this.projections.get(currentKey);
          if (proj?.running) {
            const errDetail = stderr.split('\n').slice(-5).join('\n').trim() || `Exited (${signal ?? code})`;
            proj.endTurn(Date.now(), 'failed', this.describeError(errDetail));
          }
          this.scheduleRender();
        },
      });
    } finally {
      this.inFlightSpawns.delete(sessionKey);
    }

    const wasClosedDuringSpawn =
      this.abortedSpawns.delete(sessionKey) || this.abortedSpawns.delete(currentKey);
    if (!this.spawner || wasClosedDuringSpawn) {
      await link.dispose().catch(() => undefined);
      throw new Error(t('notConnected'));
    }
    if (link.running) {
      this.links.set(currentKey, link);
      // 在 spawner 完成后记录签名，确保包含刚启动的 ProviderProxy origin
      this.linkProviderSigs.set(currentKey, this.boundProviderSig(currentKey));
      this.sessionCwds.set(currentKey, pinnedCwd);
    }
    await this.onAfterSpawn(link, currentKey);
    if (!link.running) {
      this.links.delete(currentKey);
    }
    return { key: currentKey, link };
  }

  /** 通过原生 stream-json 通道执行 `/compact` 压缩当前会话上下文（Claude Code / CodeBuddy）。 */
  private async compactSession(instructions?: string): Promise<void> {
    const sessionKey = this.activeId;
    if (!sessionKey || sessionKey.startsWith('pending:')) {
      this.toast('info', t('compact.noSession'));
      return;
    }
    if (this.projections.get(sessionKey)?.running) {
      this.toast('info', t('compact.running'));
      return;
    }
    const focus = instructions?.trim();
    const line = focus ? `/compact ${focus}` : '/compact';
    this.toast('info', t('compact.started'));
    await this.send(line, { includeActive: false });
  }

  // ---------------------------------------------------------------- 消息发送、队列与中断

  async send(text: string, options: GatherOptions & { images?: readonly PromptImage[] } = {}): Promise<boolean> {
    const slash = parseSlash(text);
    if (slash?.name === 'new') {
      this.tabs.openNew();
      return slash.args.trim() ? this.send(slash.args, options) : true;
    }
    if (slash?.name === 'plan') {
      const currentMode = this.currentMode();
      const fallbackMode = this.adapter.defaultMode;
      const nextMode =
        slash.args.trim() === 'off' ? fallbackMode : currentMode === 'plan' && !slash.args.trim() ? fallbackMode : 'plan';
      await this.setMode(nextMode);
      return slash.args.trim() && slash.args.trim() !== 'off' ? this.send(slash.args, options) : true;
    }

    let prompt = text;
    let attachments: ContextAttachment[];
    if (slash && isTemplate(slash.name)) {
      attachments = this.editorContext.gather({ ...options, diagnostics: options.diagnostics ?? slash.name === 'fix' });
      if (attachments.length === 0 && !slash.args.trim()) {
        this.toast('info', t('template.needsContext', slash.name));
        return false;
      }
      prompt = templatePrompt(slash.name, slash.args);
    } else {
      attachments = slash ? [] : this.editorContext.gather(options);
    }

    const full = withContext(prompt, attachments, this.workspacePath);
    if (!this.spawner) {
      this.toast('error', t('notConnected'));
      return false;
    }

    let sessionKey = this.activeId;
    let isResume = Boolean(sessionKey && !sessionKey.startsWith('pending:'));
    if (!sessionKey) {
      const initialModel = this.buildModelState(undefined).current;
      sessionKey = nextGlobalDraftId();
      isResume = false;
      this.activeId = sessionKey;
      this.tabs.setCurrentSession(sessionKey);
      if (initialModel) {
        this.sessionModels.set(sessionKey, {
          provider: initialModel.provider,
          model: initialModel.model,
          ...(initialModel.reasoningEffort ? { effort: initialModel.reasoningEffort } : {}),
        });
      }
      const proj = this.projectionFor(sessionKey);
      proj.title = (prompt || t('acp.image')).replace(/\s+/gu, ' ').trim().slice(0, MAX_TITLE);
      proj.mode = this.draftMode;
      this.sessionModes.set(sessionKey, this.draftMode);
    } else if (!this.sessionModels.has(sessionKey)) {
      const snapModel = this.buildModelState(sessionKey).current;
      if (snapModel) {
        this.sessionModels.set(sessionKey, {
          provider: snapModel.provider,
          model: snapModel.model,
          ...(snapModel.reasoningEffort ? { effort: snapModel.reasoningEffort } : {}),
        });
        this.persistSessionModels();
      }
    }

    this.editorContext.clearPinned();
    const projection = this.projectionFor(sessionKey);
    const images = options.images ?? [];
    if (projection.running) {
      const queue = this.queues.get(sessionKey) ?? [];
      queue.push({ id: `q${++this.queueCounter}`, text: full, images });
      this.queues.set(sessionKey, queue);
      this.scheduleRender();
      return true;
    }

    await this.dispatchSend(sessionKey, full, images, isResume, prompt || t('acp.image'));
    return true;
  }

  private async dispatchSend(
    sessionKey: string,
    text: string,
    images: readonly PromptImage[],
    isResume: boolean,
    titleHint?: string,
  ): Promise<void> {
    const projection = this.projectionFor(sessionKey);
    projection.addUserMessage(
      text,
      images.map((img): ImageView => ({
        localId: img.localId,
        mediaType: img.mediaType,
        ...(img.name ? { name: img.name } : {}),
      })),
    );
    projection.startTurn(Date.now());
    this.scheduleRender();

    const content: string | readonly Record<string, unknown>[] =
      images.length > 0
        ? [
            ...(text.trim() ? [{ type: 'text', text }] : []),
            ...images.map((img) => ({
              type: 'image',
              source: {
                type: 'base64',
                media_type: img.mediaType,
                data: img.data,
              },
            })),
          ]
        : text;

    try {
      const pendingMode = this.pendingModes.get(sessionKey);
      if (pendingMode !== undefined) {
        this.pendingModes.delete(sessionKey);
        projection.mode = pendingMode;
      }
      const { key, link } = await this.ensureSessionLink(sessionKey, isResume, titleHint);
      if (pendingMode !== undefined && link.running) {
        const cliMode = pendingMode === 'bypassPermissions' ? 'default' : pendingMode;
        await link.sendControlRequest({ subtype: 'set_permission_mode', mode: cliMode }, 8_000).catch(() => undefined);
      }
      const sid = key.startsWith('pending:') ? '' : key;
      link.sendUserMessage(content, sid);
      if (!key.startsWith('pending:')) {
        this.remember(key, this.titleOf(key));
      }
    } catch (error) {
      projection.endTurn(Date.now(), 'failed', this.describeError(error));
      this.scheduleRender();
    }
  }

  private async drainQueue(sessionKey: string): Promise<void> {
    const next = this.queues.get(sessionKey)?.shift();
    if (!next) return;
    await this.dispatchSend(sessionKey, next.text, next.images, !sessionKey.startsWith('pending:'));
  }

  private async interrupt(targetSessionId?: string): Promise<void> {
    const sessionKey = targetSessionId ?? this.activeId;
    if (!sessionKey) return;
    this.interactions.clear(sessionKey);
    const link = this.links.get(sessionKey);
    if (link?.running) {
      await link.sendControlRequest({ subtype: 'interrupt' }, 5_000).catch(() => undefined);
    }
    const projection = this.projections.get(sessionKey);
    if (projection?.running) {
      projection.endTurn(Date.now(), 'cancelled');
    }
    this.scheduleRender();
  }

  private async queueAction(payload: Extract<WebviewToHost, { type: 'queueAction' }>['payload']): Promise<void> {
    const sessionKey = this.activeId;
    const queue = sessionKey ? this.queues.get(sessionKey) : undefined;
    if (!sessionKey || !queue) return;
    const index = queue.findIndex((q) => q.id === payload.itemId);
    if (index < 0) return;

    if (payload.action === 'remove') {
      queue.splice(index, 1);
    } else if (payload.action === 'edit') {
      const original = queue[index]!;
      const at = original.text.lastIndexOf(`\n\n${CONTEXT_OPEN}\n`);
      const text = at >= 0 ? `${payload.text}${original.text.slice(at)}` : payload.text;
      queue[index] = { ...original, text };
    } else if (payload.action === 'send' || payload.action === 'steer') {
      const [item] = queue.splice(index, 1);
      if (!item) return;
      const running = this.projections.get(sessionKey)?.running ?? false;
      if (!running) {
        this.scheduleRender();
        await this.dispatchSend(sessionKey, item.text, item.images, !sessionKey.startsWith('pending:'));
        return;
      }
      queue.unshift(item);
    }
    this.scheduleRender();
  }

  // ---------------------------------------------------------------- 模型与权限模式

  private modelEntryFor(sessionKey?: string): StreamJsonPreferredModel | undefined {
    return (sessionKey ? this.sessionModels.get(sessionKey) : undefined) ?? this.selectedModel;
  }

  private buildModelState(sessionKey: string | undefined = this.activeId): ModelState {
    return computeStreamJsonModelState({
      bound: this.options.boundProvider?.(sessionKey),
      nativeOptions: this.getNativeModelOptions(),
      picked: this.modelEntryFor(sessionKey),
      discoveredDefaultModelId: this.getDiscoveredDefaultModelId(),
      adapter: this.adapter,
      sessionKey,
      ...(this.options.onProviderModelSelected ? { onProviderModelSelected: this.options.onProviderModelSelected } : {}),
    });
  }

  private async selectModel(provider: string, model: string, effort?: string): Promise<void> {
    const sessionKey = this.activeId;
    const bound = this.options.boundProvider?.(sessionKey);
    const isRoutingGroup = Boolean(bound && model.startsWith('group/') && (provider === 'group' || provider === bound.id));
    if (bound && (provider === bound.id || isRoutingGroup)) {
      this.options.onProviderModelSelected?.(bound.id, model, sessionKey);
    }
    const prev = this.modelEntryFor(sessionKey);
    const prevModel = prev?.model;
    const prevProvider = prev?.provider;
    const prevEffort = prev?.effort;
    const effectiveProvider = isRoutingGroup ? 'group' : provider;
    const nextModel: StreamJsonPreferredModel = { provider: effectiveProvider, model, ...(effort ? { effort } : {}) };
    if (sessionKey) {
      this.sessionModels.set(sessionKey, nextModel);
      this.persistSessionModels();
      const proj = this.projections.get(sessionKey);
      if (proj) this.applyKnownContextWindow(sessionKey, proj, model);
    } else {
      this.selectedModel = nextModel;
      this.options.savePreferredModel?.(nextModel);
    }

    if (sessionKey) {
      const link = this.links.get(sessionKey);
      if (link?.running) {
        const modelChanged = this.adapter.respawnOnModelChangeWhenIdle && model !== prevModel;
        const needsRespawn =
          (modelChanged || effort !== prevEffort || provider !== prevProvider) &&
          !(this.projections.get(sessionKey)?.running ?? false);
        if (needsRespawn) {
          await this.closeSessionLink(sessionKey);
        } else {
          await link.sendControlRequest({ subtype: 'set_model', model }, 8_000).catch(() => undefined);
        }
      }
    }
    this.scheduleRender();
  }

  private currentMode(): string {
    return (
      (this.activeId
        ? (this.pendingModes.get(this.activeId) ??
          this.projections.get(this.activeId)?.mode ??
          this.sessionModes.get(this.activeId))
        : undefined) ??
      this.draftMode
    );
  }

  private async setMode(mode: string, preConfirmed?: boolean): Promise<void> {
    if (mode === this.currentMode()) return;
    const labelInfo = this.adapter.modes.find((m) => m.id === mode);
    const displayName = labelInfo ? (getLocale() === 'zh' ? labelInfo.zh : labelInfo.en) : mode;
    if (preConfirmed !== true && isUnrestrictedMode(mode, displayName)) {
      if (
        !(await this.workbench.confirm(
          t('acp.dangerTitle', displayName),
          t('acp.dangerDetail', this.adapter.displayName, displayName),
          t('acp.dangerAllow', displayName),
        ))
      ) {
        return;
      }
    }
    this.draftMode = mode;
    this.options.savePreferredPermission?.(mode);
    if (this.activeId) {
      this.sessionModes.set(this.activeId, mode);
      if (!this.activeId.startsWith('pending:')) this.persistSessionModes();
      const projection = this.projectionFor(this.activeId);
      if (projection.running) {
        // 正在回复中：记录待应用权限，延后到下一轮发送前再通知底层，不打断当前回合
        this.pendingModes.set(this.activeId, mode);
        this.toast('info', t('permission.nextTurn', displayName));
        this.scheduleRender();
        return;
      }
      this.pendingModes.delete(this.activeId);
      projection.mode = mode;
      const link = this.links.get(this.activeId);
      if (link?.running) {
        const cliMode = mode === 'bypassPermissions' ? 'default' : mode;
        await link.sendControlRequest({ subtype: 'set_permission_mode', mode: cliMode }, 8_000).catch(() => undefined);
      }
    }
    this.scheduleRender();
  }

  // ---------------------------------------------------------------- Diff 与视图渲染

  private async openDiff(ref: DiffRef): Promise<void> {
    await openProjectionDiff({
      ref,
      projection: this.activeId ? this.projections.get(this.activeId) : undefined,
      workspacePath: this.workspacePath,
      workbench: this.workbench,
      toast: (level, text) => this.toast(level, text),
    });
  }

  protected scheduleRender(): void {
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      this.render();
    }, renderDelay(this.options));
  }

  render(): void {
    const view = this.compute();
    this.publisher.publish(view);
    const lastItem = view.items.at(-1);
    const turnAborted =
      (lastItem?.kind === 'turnDone' && !lastItem.completed) ||
      (lastItem?.kind === 'notice' && lastItem.level === 'error');
    const hasTurnOutput = view.items.some((item) => item.kind === 'assistant' || item.kind === 'turnDone');
    this.options.onSessionObserve?.({
      ...(view.session.id && !view.session.id.startsWith('pending:') ? { sessionId: view.session.id } : {}),
      title: view.session.title,
      running: view.session.running,
      sync: view.session.sync,
      interactionIds: view.interactions.map((i) => i.id),
      ...(turnAborted ? { turnAborted: true } : {}),
      ...(hasTurnOutput ? { hasTurnOutput: true } : {}),
      ...(view.session.goal ? { goalPhase: view.session.goal.phase, goalObjective: view.session.goal.objective } : {}),
    });
  }

  private compute(): ControllerView {
    const sessionKey = this.activeId;
    const projection = sessionKey ? this.projections.get(sessionKey) : undefined;
    const running = projection?.running ?? false;
    const queue = sessionKey ? (this.queues.get(sessionKey) ?? []) : [];
    const items: Item[] = [
      ...(projection?.snapshotItems() ?? []),
      ...buildQueuedStreamJsonItems(queue),
    ];

    const usage = projection?.usage;
    const contextDetail = projection?.contextDetail();
    const mode = this.currentMode();
    const changes = buildSessionChanges(projection, this.workspacePath);
    const session: SessionHeader = {
      ...(sessionKey ? { id: sessionKey } : {}),
      title: this.titleOf(sessionKey),
      running,
      hasOlder: false,
      loadingOlder: false,
      sync: !sessionKey ? 'idle' : this.loading.has(sessionKey) || !this.spawner ? 'opening' : 'live',
      ...(usage && usage.used > 0 && usage.size > 0
        ? {
            contextUsage: Math.min(1, usage.used / usage.size),
            contextTokens: { used: usage.used, window: usage.size },
          }
        : {}),
      ...(contextDetail ? { contextDetail } : {}),
      ...(mode === 'plan' ? { planMode: true } : {}),
      ...(projection?.todos?.length ? { todos: projection.todos } : {}),
      ...(projection?.goal ? { goal: projection.goal } : {}),
      ...(running && projection?.runningSince !== undefined ? { runningSince: projection.runningSince } : {}),
      ...(this.options.folderLabel?.() ? { folder: this.options.folderLabel() } : {}),
      ...(changes ? { changes } : {}),
    };

    const waiting = this.interactions.sessionsWaiting();
    const sessions = buildStreamJsonSessionList({
      workspacePath: this.workspacePath,
      diskSessions: this.diskSessions,
      stored: this.stored,
      projections: this.projections,
      waiting,
      titleOf: (id) => this.titleOf(id),
      ...(this.options.isHiddenSession ? { isHiddenSession: this.options.isHiddenSession } : {}),
    });
    const permissions = buildStreamJsonPermissions(this.adapter.modes, mode);
    const commands = buildStreamJsonCommands({
      agentCommands: this.getAgentCommands(),
      workspaceSkills: this.workspaceSkills,
      hostOptions: this.options,
      backendId: this.adapter.backendId,
    });

    return {
      sessionKey: sessionKey ?? '',
      sessions,
      tabs: buildTabsState({
        tabs: this.tabs,
        current: session,
        waitingSessions: waiting,
        titleOf: (sid) => this.titleOf(sid),
        isRunning: (sid) => this.projections.get(sid)?.running ?? false,
      }),
      session,
      items,
      models: this.buildModelState(),
      interactions: this.interactions.viewsFor(sessionKey),
      permissions,
      workspace: { dirtyFiles: this.workbench.dirtyFiles().length },
      context: this.editorContext.state(),
      commands,
    };
  }

  private projectionFor(sessionKey: string): StreamJsonProjection {
    let p = this.projections.get(sessionKey);
    if (p) {
      this.projections.delete(sessionKey);
      this.projections.set(sessionKey, p);
      return p;
    }
    p = this.adapter.createProjection(this.workspacePath);
    this.applyKnownContextWindow(sessionKey, p);
    this.projections.set(sessionKey, p);
    this.evictProjections();
    return p;
  }

  private evictProjections(): void {
    if (this.projections.size <= MAX_CACHED_CLOSED_PROJECTIONS) return;
    const pinned = new Set<string>();
    if (this.activeId) pinned.add(this.activeId);
    for (const tab of this.tabs.items) {
      if (tab.sessionId) pinned.add(tab.sessionId);
    }
    for (const id of this.links.keys()) pinned.add(id);
    for (const id of this.loading) pinned.add(id);
    for (const id of this.inFlightSpawns) pinned.add(id);
    for (const [id, q] of this.queues) {
      if (q.length > 0) pinned.add(id);
    }
    for (const id of this.interactions.sessionsWaiting()) pinned.add(id);

    let closedCount = 0;
    for (const [id, proj] of this.projections) {
      if (!pinned.has(id) && !proj.running) closedCount++;
    }
    if (closedCount <= MAX_CACHED_CLOSED_PROJECTIONS) return;

    for (const [id, proj] of [...this.projections.entries()]) {
      if (closedCount <= MAX_CACHED_CLOSED_PROJECTIONS) break;
      if (pinned.has(id) || proj.running) continue;
      this.projections.delete(id);
      this.historyLoaded.delete(id);
      this.sessionCwds.delete(id);
      this.pendingModes.delete(id);
      this.queues.delete(id);
      closedCount--;
    }
  }

  /** 按「实测缓存 > 服务商显式配置 > 模型名推断」优先级解析当前会话模型的上下文窗口。 */
  private resolveKnownContextWindow(
    sessionKey: string,
    explicitModel?: string,
  ): { readonly size: number; readonly authoritative: boolean } | undefined {
    const candidateModels = [
      explicitModel,
      this.projections.get(sessionKey)?.model,
      this.modelEntryFor(sessionKey)?.model,
    ].filter((m): m is string => typeof m === 'string' && m.trim().length > 0);

    for (const candidate of candidateModels) {
      const cached = this.modelContextWindows.get(candidate.trim().toLowerCase());
      if (cached && cached > 0) return { size: cached, authoritative: true };
    }

    const bound = this.options.boundProvider?.(sessionKey);
    if (bound?.models.length) {
      for (const candidate of candidateModels) {
        const lower = candidate.trim().toLowerCase();
        const hit = bound.models.find((m) => m.id.trim().toLowerCase() === lower);
        const parsed = hit ? parseTokenLimit(hit.contextWindow) : undefined;
        if (parsed && parsed > 0) return { size: parsed, authoritative: true };
      }
    }

    for (const candidate of candidateModels) {
      const inferred = inferModelContextWindow(candidate);
      if (inferred && inferred > 0) return { size: inferred, authoritative: false };
    }
    return undefined;
  }

  private applyKnownContextWindow(
    sessionKey: string,
    projection: StreamJsonProjection,
    explicitModel?: string,
  ): void {
    if (!projection.setContextWindow) return;
    const resolved = this.resolveKnownContextWindow(sessionKey, explicitModel ?? projection.model);
    if (resolved) {
      projection.setContextWindow(resolved.size, resolved.authoritative);
    }
  }

  private rememberModelContextWindow(modelId: string, size: number): void {
    const key = modelId.trim().toLowerCase();
    if (!key || !Number.isFinite(size) || size <= 0) return;
    const rounded = Math.round(size);
    if (this.modelContextWindows.get(key) === rounded) return;
    this.modelContextWindows.set(key, rounded);
    while (this.modelContextWindows.size > 64) {
      const oldest = this.modelContextWindows.keys().next().value;
      if (!oldest) break;
      this.modelContextWindows.delete(oldest);
    }
    this.options.saveModelContextWindows?.(Object.fromEntries(this.modelContextWindows.entries()));
  }

  private remember(sessionId: string, title: string, force = false): void {
    if (sessionId.startsWith('pending:')) return;
    this.stored = rememberStoredSession(this.stored, sessionId, title, MAX_TITLE, force);
    this.options.saveSessions(this.stored.slice(0, 200));
  }

  private titleOf(sessionId: string | undefined): string {
    return pickStreamJsonTitle({
      sessionId,
      stored: this.stored,
      projections: this.projections,
      diskSessions: this.diskSessions,
    });
  }

  private describeError(error: unknown): string {
    return describeAuthOrError(error, this.options.signInHint, this.adapter.authErrorPattern);
  }

  private backends(): BackendsState {
    return this.options.backends?.() ?? { items: [], active: '' };
  }

  private toast(level: 'info' | 'error', text: string): void {
    this.options.post({ type: 'toast', payload: { level, text } });
  }
}
