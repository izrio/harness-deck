/**
 * 把控制器算出的视图推送给 Webview：记住上次推送的内容，只推送变化的部分。
 * 条目按 id 增量推送；同一个对象（来自缓存的持久事件投影）不再序列化比较。
 */
import { deriveTurns } from '@harness-deck/shared';
import type {
  CommandView,
  ContextState,
  HostToWebview,
  Item,
  ModelState,
  PendingInteraction,
  PermissionState,
  SessionHeader,
  SessionListItem,
  TabsState,
  WorkspaceState,
} from '@harness-deck/shared';

export interface ControllerView {
  readonly sessionKey: string;
  readonly sessions: SessionListItem[];
  readonly tabs: TabsState;
  readonly session: SessionHeader;
  readonly items: Item[];
  readonly models: ModelState;
  readonly interactions: PendingInteraction[];
  readonly permissions: PermissionState;
  readonly workspace: WorkspaceState;
  readonly context: ContextState;
  readonly commands: CommandView[];
}

export class ViewPublisher {
  private sentSessionKey: string | undefined;
  private sentItems = new Map<string, string>();
  private sentObjects = new Map<string, Item>();
  private sentOrder: readonly string[] = [];
  private revision = 0;
  private sentJson = { sessions: '', tabs: '', session: '', models: '', interactions: '', permissions: '', workspace: '', context: '', commands: '' };
  private sentRefs: Partial<{
    sessions: SessionListItem[];
    tabs: TabsState;
    session: SessionHeader;
    models: ModelState;
    interactions: PendingInteraction[];
    permissions: PermissionState;
    workspace: WorkspaceState;
    context: ContextState;
    commands: CommandView[];
  }> = {};
  private cachedTurns: { readonly items: readonly Item[]; readonly running: boolean; readonly turns: NonNullable<SessionHeader['turns']> } | undefined;
  private sentSessionTurns: SessionHeader['turns'] | undefined;

  constructor(
    private readonly post: (message: HostToWebview) => void,
    private readonly onModelChange?: (label: string | undefined) => void,
  ) {}

  /** 保证快照与增量推送中的 session.turns 始终一致，按 (items, running) 缓存结果避免重复计算。 */
  private resolveTurns(view: ControllerView): NonNullable<SessionHeader['turns']> {
    if (view.session.turns !== undefined) return view.session.turns;
    if (this.cachedTurns && this.cachedTurns.items === view.items && this.cachedTurns.running === view.session.running) {
      return this.cachedTurns.turns;
    }
    const turns = deriveTurns(view.items, view.session.running);
    this.cachedTurns = { items: view.items, running: view.session.running, turns };
    return turns;
  }

  private sessionWithTurns(view: ControllerView, turns: NonNullable<SessionHeader['turns']>): SessionHeader {
    return view.session.turns !== undefined ? view.session : { ...view.session, turns };
  }

  /** Webview 取了完整快照：之后的增量都相对于它。 */
  reset(view: ControllerView): void {
    const turns = this.resolveTurns(view);
    const session = this.sessionWithTurns(view, turns);
    this.sentSessionKey = view.sessionKey;
    this.sentItems = new Map(view.items.map((item) => [item.id, JSON.stringify(item)]));
    this.sentObjects = new Map(view.items.map((item) => [item.id, item]));
    this.sentOrder = view.items.map((item) => item.id);
    this.sentSessionTurns = turns;
    this.sentRefs = {
      sessions: view.sessions,
      tabs: view.tabs,
      session: view.session,
      context: view.context,
      commands: view.commands,
      models: view.models,
      interactions: view.interactions,
      permissions: view.permissions,
      workspace: view.workspace,
    };
    this.sentJson = {
      sessions: JSON.stringify(view.sessions),
      tabs: JSON.stringify(view.tabs),
      session: JSON.stringify(session),
      context: JSON.stringify(view.context),
      commands: JSON.stringify(view.commands),
      models: JSON.stringify(view.models),
      interactions: JSON.stringify(view.interactions),
      permissions: JSON.stringify(view.permissions),
      workspace: JSON.stringify(view.workspace),
    };
  }

  /** 推送和上次相比变化的部分。 */
  publish(view: ControllerView): void {
    if (view.sessions !== this.sentRefs.sessions) {
      const sessionsJson = JSON.stringify(view.sessions);
      this.sentRefs.sessions = view.sessions;
      if (sessionsJson !== this.sentJson.sessions) {
        this.sentJson.sessions = sessionsJson;
        this.post({ type: 'sessions', payload: view.sessions });
      }
    }
    if (view.tabs !== this.sentRefs.tabs) {
      const tabsJson = JSON.stringify(view.tabs);
      this.sentRefs.tabs = view.tabs;
      if (tabsJson !== this.sentJson.tabs) {
        this.sentJson.tabs = tabsJson;
        this.post({ type: 'tabs', payload: view.tabs });
      }
    }
    if (view.models !== this.sentRefs.models) {
      const modelsJson = JSON.stringify(view.models);
      this.sentRefs.models = view.models;
      if (modelsJson !== this.sentJson.models) {
        this.sentJson.models = modelsJson;
        this.post({ type: 'models', payload: view.models, sessionKey: view.sessionKey });
        const current = view.models.current;
        const option = view.models.options.find((o) => o.provider === current?.provider && o.model === current?.model);
        this.onModelChange?.(option?.name ?? current?.model);
      }
    }
    const turns = this.resolveTurns(view);
    if (view.session !== this.sentRefs.session || turns !== this.sentSessionTurns) {
      const session = this.sessionWithTurns(view, turns);
      const sessionJson = JSON.stringify(session);
      this.sentRefs.session = view.session;
      this.sentSessionTurns = turns;
      if (sessionJson !== this.sentJson.session) {
        this.sentJson.session = sessionJson;
        this.post({ type: 'session', payload: session, sessionKey: view.sessionKey });
      }
    }
    this.postItems(view.sessionKey, view.items);
    // 卡片放在条目之后推送：Webview 先有条目，再显示末尾的审批
    if (view.interactions !== this.sentRefs.interactions) {
      const interactionsJson = JSON.stringify(view.interactions);
      this.sentRefs.interactions = view.interactions;
      if (interactionsJson !== this.sentJson.interactions) {
        this.sentJson.interactions = interactionsJson;
        this.post({ type: 'interactions', payload: view.interactions, sessionKey: view.sessionKey });
      }
    }
    if (view.permissions !== this.sentRefs.permissions) {
      const permissionsJson = JSON.stringify(view.permissions);
      this.sentRefs.permissions = view.permissions;
      if (permissionsJson !== this.sentJson.permissions) {
        this.sentJson.permissions = permissionsJson;
        this.post({ type: 'permissions', payload: view.permissions, sessionKey: view.sessionKey });
      }
    }
    if (view.context !== this.sentRefs.context) {
      const contextJson = JSON.stringify(view.context);
      this.sentRefs.context = view.context;
      if (contextJson !== this.sentJson.context) {
        this.sentJson.context = contextJson;
        this.post({ type: 'context', payload: view.context, sessionKey: view.sessionKey });
      }
    }
    if (view.commands !== this.sentRefs.commands) {
      const commandsJson = JSON.stringify(view.commands);
      this.sentRefs.commands = view.commands;
      if (commandsJson !== this.sentJson.commands) {
        this.sentJson.commands = commandsJson;
        this.post({ type: 'commands', payload: view.commands });
      }
    }
    if (view.workspace !== this.sentRefs.workspace) {
      const workspaceJson = JSON.stringify(view.workspace);
      this.sentRefs.workspace = view.workspace;
      if (workspaceJson !== this.sentJson.workspace) {
        this.sentJson.workspace = workspaceJson;
        this.post({ type: 'workspace', payload: view.workspace, sessionKey: view.sessionKey });
      }
    }
  }

  private postItems(sessionKey: string, items: readonly Item[]): void {
    const prevSessionKey = this.sentSessionKey;
    const reset = sessionKey !== prevSessionKey;
    const order = items.map((item) => item.id);
    const upsert: Item[] = [];
    const next = new Map<string, string>();
    const objects = new Map<string, Item>();
    for (const item of items) {
      objects.set(item.id, item);
      // 同一个对象（来自缓存的持久事件投影）内容一定没变
      const json = this.sentObjects.get(item.id) === item ? this.sentItems.get(item.id) : JSON.stringify(item);
      next.set(item.id, json ?? JSON.stringify(item));
      if (reset || this.sentItems.get(item.id) !== json) upsert.push(item);
    }
    this.sentObjects = objects;
    const orderChanged = reset || order.length !== this.sentOrder.length || order.some((id, i) => id !== this.sentOrder[i]);
    this.sentSessionKey = sessionKey;
    this.sentItems = next;
    this.sentOrder = order;
    if (!reset && !orderChanged && upsert.length === 0) return;
    this.revision += 1;
    const reason: 'switch' | 'reset' | 'sync' =
      reset ? (prevSessionKey !== undefined ? 'switch' : 'reset') : 'sync';
    this.post({
      type: 'items',
      payload: {
        sessionKey,
        reset,
        order,
        upsert,
        revision: this.revision,
        snapshotAt: Date.now(),
        reason,
      },
    });
  }
}
