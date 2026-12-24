import type {
  AccountsState,
  AppearanceState,
  BackendsState,
  BrowserState,
  ContextState,
  HostSnapshot,
  HostToWebview,
  Item,
  Locale,
  ModelState,
  PermissionState,
  PreferencesState,
  PrivacyCategoryKey,
  PrivacyMaskAction,
  PrivacyPreviewMatch,
  PrivacyPreviewResult,
  ProjectsState,
  ProvidersState,
  QuotaView,
  RoutingDecisionTrace,
  RoutingGroupView,
  SceneProfile,
  ScheduleRule,
  SubSessionsState,
  SubSessionView,
  TabView,
  WebviewToHost,
  WorkbenchState,
} from '@harness-deck/shared';
import { MCP_MARKET_CATALOG } from '../components/settings/mcp/mcpCatalog.ts';
import { SKILL_MARKET_CATALOG } from '../components/settings/skillCatalog.ts';
import {
  createInitialSessionList,
  createInitialSessions,
  createInitialSubSessions,
  createInitialWorkbench,
  PREVIEW_ACCOUNTS,
  PREVIEW_BACKENDS,
  PREVIEW_COMMANDS,
  PREVIEW_EXTENSIONS,
  PREVIEW_FILES,
  PREVIEW_MODELS,
  PREVIEW_PERMISSIONS,
  PREVIEW_PREFERENCES,
  PREVIEW_PROJECTS,
  PREVIEW_PROVIDERS,
  PREVIEW_WORKSPACE_PATH,
  type PreviewSessionData,
} from './mockData.ts';

const STATE_STORAGE_KEY = 'harness-deck:preview-persisted-state';

function readPersistedState(): unknown {
  try {
    const raw = window.localStorage.getItem(STATE_STORAGE_KEY);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function writePersistedState(state: unknown): void {
  try {
    window.localStorage.setItem(STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors in restricted browser contexts
  }
}

function postToWebview(message: HostToWebview): void {
  window.postMessage(message, '*');
}

function resolveLocale(pref: PreferencesState['language']): Locale {
  if (pref === 'zh' || pref === 'en') return pref;
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function syncPreviewBodyClass(theme: AppearanceState['theme']): void {
  const mode = theme ?? 'dark';
  const isDark =
    mode === 'dark' ||
    (mode === 'system' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.body.classList.toggle('vscode-dark', isDark);
  document.body.classList.toggle('vscode-light', !isDark);
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

function installMockHost(): void {
  const sessions: Record<string, PreviewSessionData> = createInitialSessions();
  let sessionList = createInitialSessionList(sessions);
  let backends: BackendsState = PREVIEW_BACKENDS;
  const backendNameOf = (id: string): string => backends.items.find((b) => b.id === id)?.name ?? id;
  let tabs: TabView[] = [
    {
      key: 'tab-main',
      sessionId: 'session-preview-main',
      backendId: 'dsh',
      backendName: backendNameOf('dsh'),
      title: sessions['session-preview-main']!.header.title,
      running: false,
    },
    {
      key: 'tab-approval',
      sessionId: 'session-preview-approval',
      backendId: 'claude',
      backendName: backendNameOf('claude'),
      title: sessions['session-preview-approval']!.header.title,
      running: false,
      needsAttention: true,
    },
  ];
  let activeTabKey = 'tab-main';
  let models: ModelState = PREVIEW_MODELS;
  let permissions: PermissionState = PREVIEW_PERMISSIONS;
  let preferences: PreferencesState = PREVIEW_PREFERENCES;
  let appearance: AppearanceState = { theme: 'dark' };
  let locale: Locale = resolveLocale(preferences.language);
  let providers: ProvidersState = PREVIEW_PROVIDERS;
  let accounts: AccountsState = PREVIEW_ACCOUNTS;
  let projects: ProjectsState = PREVIEW_PROJECTS;
  let workbench: WorkbenchState = createInitialWorkbench();
  let subSessions: SubSessionsState = createInitialSubSessions();
  let browserState: BrowserState = {
    status: 'stopped',
    url: 'about:blank',
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    viewportWidth: 1024,
    viewportHeight: 720,
    viewportPreset: 'responsive',
    aiEnabled: true,
    mcpUrl: 'http://127.0.0.1:41234/mcp',
    detectedExecutable: '/usr/bin/google-chrome (preview mock)',
    consoleLogs: [],
  };
  let context: ContextState = {
    includeActiveByDefault: true,
    active: { kind: 'file', path: 'packages/webview-ui/src/App.tsx', key: 'preview-active' },
    pinned: [],
  };

  let activeStreamTimer: number | undefined;
  let activeStreamSessionId: string | undefined;

  syncPreviewBodyClass(appearance.theme);

  const currentTab = (): TabView | undefined => tabs.find((t) => t.key === activeTabKey) ?? tabs[0];

  const currentSessionId = (): string | undefined => currentTab()?.sessionId;

  const emptyHeader = () => ({
    title: locale === 'zh' ? '新对话' : 'New chat',
    running: false,
    hasOlder: false,
    loadingOlder: false,
    sync: 'live' as const,
    folder: 'harness-deck',
  });

  const currentSessionData = (): PreviewSessionData => {
    const id = currentSessionId();
    return id && sessions[id] ? sessions[id]! : { header: emptyHeader(), items: [], interactions: [] };
  };

  const syncTabsAndList = (): void => {
    tabs = tabs.map((tab) => {
      if (!tab.sessionId || !sessions[tab.sessionId]) return tab;
      const data = sessions[tab.sessionId]!;
      return {
        ...tab,
        title: data.header.title,
        running: data.header.running,
        needsAttention: data.interactions.length > 0,
      };
    });
    sessionList = Object.entries(sessions).map(([id, data], idx) => ({
      id,
      title: data.header.title,
      updatedAt: Date.now() - idx * 60_000,
      running: data.header.running,
      needsAttention: data.interactions.length > 0,
    }));
    postToWebview({ type: 'tabs', payload: { items: tabs, active: activeTabKey } });
    postToWebview({ type: 'sessions', payload: sessionList });
  };

  const pushActiveSession = (): void => {
    const data = currentSessionData();
    const sessionKey = data.header.id ?? '';
    postToWebview({ type: 'session', payload: data.header });
    postToWebview({
      type: 'items',
      payload: { sessionKey, reset: true, order: data.items.map((i) => i.id), upsert: data.items },
    });
    postToWebview({ type: 'interactions', payload: data.interactions });
  };

  const buildSnapshot = (): HostSnapshot => {
    const data = currentSessionData();
    return {
      hostKind: 'vscode',
      runtime: { kind: 'connected', version: '0.4.0', newerThanTested: false },
      connection: 'connected',
      sessions: sessionList,
      tabs: { items: tabs, active: activeTabKey },
      session: data.header,
      items: data.items,
      models,
      interactions: data.interactions,
      permissions,
      workspace: { dirtyFiles: 0 },
      context,
      commands: PREVIEW_COMMANDS,
      locale,
      appearance,
      preferences,
      backends,
      providers,
      accounts,
      projects,
      extensions: PREVIEW_EXTENSIONS,
      workbench,
      subSessions,
      browser: browserState,
    };
  };

  const stopStream = (interrupted: boolean): void => {
    if (activeStreamTimer !== undefined) {
      window.clearInterval(activeStreamTimer);
      activeStreamTimer = undefined;
    }
    const sid = activeStreamSessionId;
    activeStreamSessionId = undefined;
    if (!sid || !sessions[sid]) return;
    const prev = sessions[sid]!;
    const nextItems = prev.items.map((item) =>
      item.kind === 'assistant' && item.streaming ? { ...item, streaming: false, ...(interrupted ? { interrupted: true } : {}) } : item,
    );
    sessions[sid] = {
      ...prev,
      header: { ...prev.header, running: false, runningSince: undefined },
      items: nextItems,
    };
    syncTabsAndList();
    if (currentSessionId() === sid) pushActiveSession();
  };

  const simulateReply = (sessionId: string, prompt: string): void => {
    stopStream(false);
    const data = sessions[sessionId];
    if (!data) return;

    const userItem: Item = { kind: 'user', id: nextId('u'), text: prompt };
    const assistantId = nextId('a');
    const startedAt = Date.now();
    const reasoning = '浏览器本地预览模式正在模拟推理与流式工具输出，用于验证排版、代码块高亮和状态栏响应。';
    const replyChunks = [
      `已收到你的消息：**「${prompt.slice(0, 60)}${prompt.length > 60 ? '…' : ''}」**\n\n`,
      '这是浏览器本地预览模式生成的模拟流式回复：\n\n',
      '- 当前底层：`',
      backends.items.find((b) => b.id === backends.active)?.name ?? backends.active,
      '`\n- 当前模型：`',
      models.current?.model ?? 'default',
      '`\n\n',
      '```tsx\nexport function PreviewReady() {\n  return <span>HMR + Mock Host 预览运行中</span>;\n}\n```\n',
    ];

    sessions[sessionId] = {
      ...data,
      header: {
        ...data.header,
        title: data.items.length === 0 ? prompt.slice(0, 28) : data.header.title,
        running: true,
        runningSince: startedAt,
      },
      items: [
        ...data.items,
        userItem,
        { kind: 'assistant', id: assistantId, markdown: '', reasoning, streaming: true },
      ],
    };
    syncTabsAndList();
    if (currentSessionId() === sessionId) pushActiveSession();

    let chunkIdx = 0;
    let accumulated = '';
    activeStreamSessionId = sessionId;
    activeStreamTimer = window.setInterval(() => {
      const latest = sessions[sessionId];
      if (!latest) {
        stopStream(false);
        return;
      }
      if (chunkIdx < replyChunks.length) {
        accumulated += replyChunks[chunkIdx]!;
        chunkIdx += 1;
        const assistantItem: Item = { kind: 'assistant', id: assistantId, markdown: accumulated, reasoning, streaming: true };
        sessions[sessionId] = {
          ...latest,
          items: latest.items.map((item) => (item.id === assistantId ? assistantItem : item)),
        };
        if (currentSessionId() === sessionId) {
          postToWebview({
            type: 'items',
            payload: {
              sessionKey: sessionId,
              reset: false,
              order: sessions[sessionId]!.items.map((i) => i.id),
              upsert: [assistantItem],
            },
          });
        }
        return;
      }

      if (activeStreamTimer !== undefined) {
        window.clearInterval(activeStreamTimer);
        activeStreamTimer = undefined;
      }
      activeStreamSessionId = undefined;
      const doneAssistant: Item = { kind: 'assistant', id: assistantId, markdown: accumulated, reasoning, streaming: false };
      const doneTurn: Item = { kind: 'turnDone', id: nextId('td'), durationMs: Date.now() - startedAt, completed: true };
      sessions[sessionId] = {
        ...latest,
        header: { ...latest.header, running: false, runningSince: undefined },
        items: [...latest.items.map((item) => (item.id === assistantId ? doneAssistant : item)), doneTurn],
      };
      syncTabsAndList();
      if (currentSessionId() === sessionId) pushActiveSession();
    }, 90);
  };

  const handleMessage = (message: WebviewToHost): void => {
    switch (message.type) {
      case 'ready':
        postToWebview({ type: 'snapshot', payload: buildSnapshot() });
        return;

      case 'sendMessage': {
        let sid = currentSessionId();
        if (!sid) {
          const newSid = nextId('session');
          const title = message.payload.text.slice(0, 28) || '新对话';
          sessions[newSid] = {
            header: {
              id: newSid,
              title,
              running: false,
              hasOlder: false,
              loadingOlder: false,
              sync: 'live',
              folder: 'harness-deck',
            },
            items: [],
            interactions: [],
          };
          tabs = tabs.map((t) => (t.key === activeTabKey ? { ...t, sessionId: newSid, title } : t));
          sid = newSid;
        }
        simulateReply(sid, message.payload.text);
        return;
      }

      case 'interrupt':
        stopStream(true);
        return;

      case 'newSession': {
        const key = nextId('tab');
        tabs = [
          ...tabs,
          {
            key,
            backendId: backends.active,
            backendName: backendNameOf(backends.active),
            title: locale === 'zh' ? '新对话' : 'New chat',
            running: false,
          },
        ];
        activeTabKey = key;
        syncTabsAndList();
        pushActiveSession();
        return;
      }

      case 'switchSession': {
        const existing = tabs.find((t) => t.sessionId === message.payload.sessionId);
        if (existing) {
          activeTabKey = existing.key;
          if (existing.backendId && existing.backendId !== backends.active) {
            backends = { ...backends, active: existing.backendId };
            postToWebview({ type: 'backends', payload: backends });
          }
        } else {
          const key = nextId('tab');
          const title = sessions[message.payload.sessionId]?.header.title ?? message.payload.label ?? '会话';
          tabs = [
            ...tabs,
            {
              key,
              sessionId: message.payload.sessionId,
              backendId: backends.active,
              backendName: backendNameOf(backends.active),
              title,
              running: false,
            },
          ];
          activeTabKey = key;
        }
        syncTabsAndList();
        pushActiveSession();
        postToWebview({ type: 'navigateToSession', payload: { sessionId: message.payload.sessionId } });
        return;
      }

      case 'activateTab': {
        activeTabKey = message.payload.key;
        const target = tabs.find((t) => t.key === activeTabKey);
        if (target?.backendId && target.backendId !== backends.active) {
          backends = { ...backends, active: target.backendId };
          postToWebview({ type: 'backends', payload: backends });
        }
        syncTabsAndList();
        pushActiveSession();
        return;
      }

      case 'moveTab': {
        const from = tabs.findIndex((t) => t.key === message.payload.key);
        if (from < 0) return;
        const to = Math.max(0, Math.min(tabs.length - 1, message.payload.toIndex));
        if (to === from) return;
        const next = [...tabs];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved!);
        tabs = next;
        syncTabsAndList();
        return;
      }

      case 'closeTabs': {
        const index = tabs.findIndex((t) => t.key === message.payload.key);
        if (index < 0) return;
        const scope = message.payload.scope;
        const keys = new Set(
          tabs
            .filter((_, i) => (scope === 'others' ? i !== index : scope === 'left' ? i < index : scope === 'right' ? i > index : true))
            .map((t) => t.key),
        );
        tabs = tabs.filter((t) => !keys.has(t.key));
        if (tabs.length === 0) {
          const key = nextId('tab');
          tabs = [
            {
              key,
              backendId: backends.active,
              backendName: backendNameOf(backends.active),
              title: locale === 'zh' ? '新对话' : 'New chat',
              running: false,
            },
          ];
        }
        if (!tabs.some((t) => t.key === activeTabKey)) activeTabKey = tabs[tabs.length - 1]!.key;
        const nextActive = tabs.find((t) => t.key === activeTabKey);
        if (nextActive?.backendId && nextActive.backendId !== backends.active) {
          backends = { ...backends, active: nextActive.backendId };
          postToWebview({ type: 'backends', payload: backends });
        }
        syncTabsAndList();
        pushActiveSession();
        return;
      }

      case 'closeTab': {
        tabs = tabs.filter((t) => t.key !== message.payload.key);
        if (tabs.length === 0) {
          const key = nextId('tab');
          tabs = [
            {
              key,
              backendId: backends.active,
              backendName: backendNameOf(backends.active),
              title: locale === 'zh' ? '新对话' : 'New chat',
              running: false,
            },
          ];
        }
        if (!tabs.some((t) => t.key === activeTabKey)) activeTabKey = tabs[tabs.length - 1]!.key;
        const nextActive = tabs.find((t) => t.key === activeTabKey);
        if (nextActive?.backendId && nextActive.backendId !== backends.active) {
          backends = { ...backends, active: nextActive.backendId };
          postToWebview({ type: 'backends', payload: backends });
        }
        syncTabsAndList();
        pushActiveSession();
        return;
      }

      case 'loadOlder': {
        const sid = currentSessionId();
        if (!sid || !sessions[sid]) return;
        const current = sessions[sid]!;
        const pages = current.olderPages ?? [];
        if (!current.header.hasOlder || current.header.loadingOlder || pages.length === 0) return;
        sessions[sid] = {
          ...current,
          header: { ...current.header, loadingOlder: true },
        };
        postToWebview({ type: 'session', payload: sessions[sid]!.header });
        window.setTimeout(() => {
          const latest = sessions[sid];
          if (!latest) return;
          const remaining = latest.olderPages ?? [];
          const [nextPage, ...rest] = remaining;
          if (!nextPage) {
            sessions[sid] = {
              ...latest,
              header: { ...latest.header, hasOlder: false, loadingOlder: false },
              olderPages: [],
            };
          } else {
            const mergedItems = [...nextPage, ...latest.items];
            sessions[sid] = {
              ...latest,
              header: { ...latest.header, hasOlder: rest.length > 0, loadingOlder: false },
              items: mergedItems,
              olderPages: rest,
            };
            if (currentSessionId() === sid) {
              postToWebview({ type: 'session', payload: sessions[sid]!.header });
              postToWebview({
                type: 'items',
                payload: {
                  sessionKey: sid,
                  reset: false,
                  order: mergedItems.map((i) => i.id),
                  upsert: [...nextPage],
                },
              });
            }
            return;
          }
          if (currentSessionId() === sid) postToWebview({ type: 'session', payload: sessions[sid]!.header });
        }, 180);
        return;
      }

      case 'selectModel':
        models = { ...models, current: message.payload };
        postToWebview({ type: 'models', payload: models });
        return;

      case 'selectPermission':
        permissions = { ...permissions, current: message.payload.preset };
        postToWebview({ type: 'permissions', payload: permissions });
        return;

      case 'selectBackend': {
        const nextIdVal = message.payload.id;
        backends = { ...backends, active: nextIdVal };
        const cur = tabs.find((t) => t.key === activeTabKey);
        if (cur && !cur.sessionId) {
          tabs = tabs.map((t) =>
            t.key === cur.key ? { ...t, backendId: nextIdVal, backendName: backendNameOf(nextIdVal) } : t,
          );
        } else {
          const existing = [...tabs].reverse().find((t) => t.backendId === nextIdVal);
          if (existing) {
            activeTabKey = existing.key;
          } else {
            const key = nextId('tab');
            tabs = [
              ...tabs,
              {
                key,
                backendId: nextIdVal,
                backendName: backendNameOf(nextIdVal),
                title: locale === 'zh' ? '新对话' : 'New chat',
                running: false,
              },
            ];
            activeTabKey = key;
          }
        }
        postToWebview({ type: 'backends', payload: backends });
        syncTabsAndList();
        pushActiveSession();
        return;
      }

      case 'setAppearance': {
        const p = message.payload;
        appearance = {
          ...appearance,
          ...(p.theme !== undefined ? { theme: p.theme ?? undefined } : {}),
          ...(p.preset !== undefined ? { preset: p.preset ?? undefined } : {}),
          ...(p.highContrast !== undefined ? { highContrast: p.highContrast ?? undefined } : {}),
          ...(p.fontSize !== undefined ? { fontSize: p.fontSize ?? undefined } : {}),
          ...(p.fontFamily !== undefined ? { fontFamily: p.fontFamily ?? undefined } : {}),
          ...(p.lineHeight !== undefined ? { lineHeight: p.lineHeight ?? undefined } : {}),
          ...(p.paragraphSpacing !== undefined ? { paragraphSpacing: p.paragraphSpacing ?? undefined } : {}),
          ...(p.contentWidth !== undefined ? { contentWidth: p.contentWidth ?? undefined } : {}),
          ...(p.codeFontFamily !== undefined ? { codeFontFamily: p.codeFontFamily ?? undefined } : {}),
          ...(p.terminalFontSize !== undefined ? { terminalFontSize: p.terminalFontSize ?? undefined } : {}),
          ...(p.terminalLineHeight !== undefined ? { terminalLineHeight: p.terminalLineHeight ?? undefined } : {}),
        };
        syncPreviewBodyClass(appearance.theme);
        postToWebview({ type: 'appearance', payload: appearance });
        return;
      }

      case 'setPreferences': {
        const p = message.payload;
        preferences = {
          ...preferences,
          ...(p.language !== undefined ? { language: p.language } : {}),
          ...(p.includeActiveEditor !== undefined ? { includeActiveEditor: p.includeActiveEditor } : {}),
          ...(p.showTurnChanges !== undefined ? { showTurnChanges: p.showTurnChanges } : {}),
          ...(p.fetchQuota !== undefined ? { fetchQuota: p.fetchQuota } : {}),
          ...(p.sessionExpirationDays !== undefined ? { sessionExpirationDays: p.sessionExpirationDays } : {}),
          ...(p.schedulePermission !== undefined ? { schedulePermission: p.schedulePermission } : {}),
          ...(p.chatCommands !== undefined ? { chatCommands: p.chatCommands } : {}),
          ...(p.notifications && preferences.notifications
            ? { notifications: { ...preferences.notifications, ...p.notifications } }
            : {}),
          ...(p.advanced && preferences.advanced ? { advanced: { ...preferences.advanced, ...p.advanced } } : {}),
          ...(p.orchestration
            ? {
                orchestration: {
                  ...(preferences.orchestration ?? {
                    enabled: true,
                    permissionPolicy: 'inherit-capped',
                    maxConcurrency: 4,
                  }),
                  ...p.orchestration,
                },
              }
            : {}),
        };
        locale = resolveLocale(preferences.language);
        postToWebview({ type: 'preferences', payload: preferences });
        postToWebview({ type: 'locale', payload: locale });
        return;
      }

      case 'searchFiles': {
        const q = message.payload.query.trim().toLowerCase();
        const matched = q ? PREVIEW_FILES.filter((f) => f.path.toLowerCase().includes(q)) : PREVIEW_FILES;
        postToWebview({ type: 'fileCandidates', payload: { requestId: message.payload.requestId, items: matched } });
        return;
      }

      case 'listWorkspaceFiles': {
        const { requestId, dirPath = '', query = '' } = message.payload;
        const trimmed = query.trim().toLowerCase();
        if (trimmed) {
          const matched = PREVIEW_FILES.filter((f) => f.path.toLowerCase().includes(trimmed));
          postToWebview({
            type: 'workspaceFilesListed',
            payload: { requestId, dirPath: '', query: query.trim(), items: matched },
          });
          return;
        }
        const normDir = dirPath.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
        const prefix = normDir ? `${normDir}/` : '';
        const dirs = new Map<string, { path: string; kind: 'directory' }>();
        const files = new Map<string, { path: string; kind: 'file' }>();
        for (const entry of PREVIEW_FILES) {
          const norm = entry.path.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
          if (prefix && !norm.startsWith(prefix)) continue;
          const rest = prefix ? norm.slice(prefix.length) : norm;
          if (!rest) continue;
          const slash = rest.indexOf('/');
          if (slash >= 0) {
            const name = rest.slice(0, slash);
            const full = prefix ? `${prefix}${name}` : name;
            dirs.set(name, { path: full, kind: 'directory' });
          } else if (entry.kind === 'directory') {
            dirs.set(rest, { path: norm, kind: 'directory' });
          } else {
            files.set(rest, { path: norm, kind: 'file' });
          }
        }
        const items = [
          ...[...dirs.values()].sort((a, b) => a.path.localeCompare(b.path)),
          ...[...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
        ];
        postToWebview({
          type: 'workspaceFilesListed',
          payload: { requestId, dirPath: normDir, query: '', items },
        });
        return;
      }

      case 'fetchQuota': {
        // 预览模式按当前后端返回模拟额度形态，方便直接查看双圆环用量标识与悬浮明细。
        const { requestId } = message.payload;
        if (preferences.fetchQuota === false) {
          postToWebview({ type: 'quotaFetched', payload: { requestId, error: 'unavailable' } });
          return;
        }
        const now = Date.now();
        const quota: QuotaView | undefined =
          backends.active === 'dsh'
            ? {
                windows: [
                  { kind: 'weekly', label: '', usedPercent: 24, remainingPercent: 76, resetsAt: now + 4 * 86_400_000, severity: 'normal' },
                  { kind: 'session', label: '', usedPercent: 42, remainingPercent: 58, resetsAt: now + 3 * 60 * 60_000, severity: 'normal' },
                ],
                queriedAt: now,
              }
            : backends.active === 'claude'
            ? {
                windows: [
                  { kind: 'session', label: '', usedPercent: 42, remainingPercent: 58, resetsAt: now + 2 * 60 * 60_000, severity: 'normal' },
                  { kind: 'weekly', label: '', usedPercent: 76, remainingPercent: 24, resetsAt: now + 3 * 86_400_000, severity: 'warning' },
                  { kind: 'weeklyModel', label: 'Fable', usedPercent: 91, remainingPercent: 9, severity: 'critical' },
                ],
                extraUsage: { usedPercent: 18, remainingPercent: 82 },
                queriedAt: now,
              }
            : backends.active === 'codebuddy'
              ? {
                  mode: 'credits',
                  windows: [
                    {
                      kind: 'cycle',
                      label: '',
                      usedPercent: 63,
                      remainingPercent: 37,
                      remainingAmount: 1850,
                      totalAmount: 5000,
                      usedAmount: 3150,
                      resetsAt: now + 5 * 86_400_000,
                    },
                    {
                      kind: 'cycle',
                      label: 'Pro',
                      usedPercent: 58,
                      remainingPercent: 42,
                      remainingAmount: 420,
                      totalAmount: 1000,
                      usedAmount: 580,
                      resetsAt: now + 12 * 86_400_000,
                    },
                  ],
                  queriedAt: now,
                }
              : backends.active === 'antigravity'
                ? {
                    windows: [
                      {
                        kind: 'weekly',
                        label: 'gemini',
                        models: ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 3.8 Flash'],
                        usedPercent: 8,
                        remainingPercent: 92,
                        resetsAt: now + 7 * 86_400_000,
                      },
                      {
                        kind: 'session',
                        label: 'gemini',
                        models: ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini 3.8 Flash'],
                        usedPercent: 27,
                        remainingPercent: 73,
                        resetsAt: now + 4 * 60 * 60_000,
                      },
                      {
                        kind: 'weekly',
                        label: '3p',
                        models: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'],
                        usedPercent: 0,
                        remainingPercent: 100,
                      },
                      {
                        kind: 'session',
                        label: '3p',
                        models: ['Claude Opus 5.5', 'Claude Sonnet 5.5', 'GPT-OSS 120B'],
                        usedPercent: 0,
                        remainingPercent: 100,
                      },
                      {
                        kind: 'weekly',
                        label: 'Gemini 4 Argon',
                        usedPercent: 0,
                        remainingPercent: 100,
                      },
                    ],
                    queriedAt: now,
                  }
                : undefined;
        postToWebview({
          type: 'quotaFetched',
          payload: quota ? { requestId, quota } : { requestId, error: 'unavailable' },
        });
        return;
      }

      case 'removeAttachment':
        context = { ...context, pinned: context.pinned.filter((item) => item.id !== message.payload.id) };
        postToWebview({ type: 'context', payload: context });
        return;

      case 'respondApproval': {
        const sid = currentSessionId();
        if (sid && sessions[sid]) {
          const prev = sessions[sid]!;
          const allowed = message.payload.decision !== 'reject';
          sessions[sid] = {
            ...prev,
            interactions: prev.interactions.filter((i) => i.id !== message.payload.id),
            items: [
              ...prev.items,
              {
                kind: 'assistant',
                id: nextId('a'),
                streaming: false,
                markdown: allowed ? '已批准操作并执行完成（预览模式模拟）。' : '已拒绝本次操作（预览模式模拟）。',
              },
            ],
          };
          syncTabsAndList();
          pushActiveSession();
        }
        return;
      }

      case 'answerQuestion': {
        const sid = currentSessionId();
        if (sid && sessions[sid]) {
          const prev = sessions[sid]!;
          const cancelled = 'cancelled' in message.payload;
          sessions[sid] = {
            ...prev,
            interactions: prev.interactions.filter((i) => i.id !== message.payload.id),
            items: [
              ...prev.items,
              {
                kind: 'assistant',
                id: nextId('a'),
                streaming: false,
                markdown: cancelled ? '已取消本次提问。' : '已收到你的选择，继续按该方案推进（预览模式模拟）。',
              },
            ],
          };
          syncTabsAndList();
          pushActiveSession();
        }
        return;
      }

      case 'openDiff':
        if (message.payload.token !== undefined) {
          postToWebview({ type: 'diffOpened', payload: { token: message.payload.token } });
        }
        postToWebview({ type: 'toast', payload: { level: 'info', text: '浏览器预览模式：Diff 视图需在 IDE 中打开' } });
        return;

      case 'previewFile': {
        const rawPath = message.payload.path;
        const title = rawPath.split('/').pop() ?? rawPath;
        const ext = title.includes('.') ? title.slice(title.lastIndexOf('.') + 1).toLowerCase() : '';
        const langMap: Record<string, string> = {
          ts: 'typescript',
          tsx: 'tsx',
          js: 'javascript',
          jsx: 'jsx',
          css: 'css',
          json: 'json',
          md: 'markdown',
          html: 'html',
          yml: 'yaml',
          yaml: 'yaml',
          sh: 'bash',
        };
        const language = langMap[ext];
        const sample =
          ext === 'md'
            ? `# ${title}\n\n这是内置文件查看器展示的 **${rawPath}** 预览内容。\n\n- 支持在「预览」与「源码」视图间切换\n- 不联动外部 IDE，可作为独立客户端基础能力\n`
            : ext === 'css'
              ? `/* ${rawPath} */\n:root {\n  --accent: #3b82f6;\n  --surface: #14171c;\n}\n`
              : ext === 'json'
                ? `{\n  "file": "${rawPath}",\n  "mode": "inline-preview",\n  "standaloneReady": true\n}\n`
                : `// ${rawPath}\nexport function previewPlaceholder(): string {\n  return 'Built-in viewer for ${title}';\n}\n`;
        postToWebview({
          type: 'diffContent',
          payload: {
            path: rawPath,
            title,
            ...(language ? { language } : {}),
            kind: 'file',
            after: sample,
            readonly: true,
          },
        });
        return;
      }

      case 'openSourceControlDiff': {
        const rawPath = message.payload.path;
        const title = rawPath.split('/').pop() ?? rawPath;
        postToWebview({
          type: 'diffContent',
          payload: {
            path: rawPath,
            title,
            kind: 'pair',
            before: `// ${rawPath}\nexport const version = '0.3.0';\nexport const builtinViewer = false;\n`,
            after: `// ${rawPath}\nexport const version = '0.4.0';\nexport const builtinViewer = true;\n`,
            additions: 2,
            deletions: 2,
          },
        });
        return;
      }

      case 'loadMarkdownImage': {
        const previewSvg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" rx="12" fill="#1e293b"/><text x="160" y="96" text-anchor="middle" fill="#94a3b8" font-family="sans-serif" font-size="14">Preview Image</text></svg>';
        postToWebview({
          type: 'markdownImageData',
          payload: {
            src: message.payload.src,
            dataUrl: `data:image/svg+xml;base64,${btoa(previewSvg)}`,
          },
        });
        return;
      }

      case 'previewMarkdown':
        postToWebview({
          type: 'markdownPreview',
          payload: {
            path: message.payload.path,
            title: message.payload.path.split('/').pop() ?? message.payload.path,
            content: `# ${message.payload.path}\n\n这是浏览器本地预览模式返回的模拟 Markdown 内容。\n\n- 支持 GFM 表格与代码块\n- 支持实时切换主题与阅读排版`,
          },
        });
        return;

      case 'refreshArtifacts':
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'markArtifactSeen':
        workbench = {
          ...workbench,
          artifacts: workbench.artifacts.map((item) =>
            item.id === message.payload.id ? { ...item, seenAt: item.updatedAt } : item,
          ),
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'renameArtifact':
        workbench = {
          ...workbench,
          artifacts: workbench.artifacts.map((item) =>
            item.id === message.payload.id ? { ...item, title: message.payload.title } : item,
          ),
          deletedArtifacts: workbench.deletedArtifacts.map((item) =>
            item.id === message.payload.id ? { ...item, title: message.payload.title } : item,
          ),
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'deleteArtifact': {
        const at = Date.now();
        const target = workbench.artifacts.find((item) => item.id === message.payload.id);
        if (!target) return;
        workbench = {
          ...workbench,
          artifacts: workbench.artifacts.filter((item) => item.id !== target.id),
          deletedArtifacts: [{ ...target, deletedAt: at }, ...workbench.deletedArtifacts],
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;
      }

      case 'restoreArtifact': {
        const target = workbench.deletedArtifacts.find((item) => item.id === message.payload.id);
        if (!target) return;
        const { deletedAt: _deletedAt, ...restored } = target;
        workbench = {
          ...workbench,
          artifacts: [restored, ...workbench.artifacts].sort((a, b) => b.updatedAt - a.updatedAt),
          deletedArtifacts: workbench.deletedArtifacts.filter((item) => item.id !== target.id),
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;
      }

      case 'eraseArtifact':
        workbench = {
          ...workbench,
          artifacts: workbench.artifacts.filter((item) => item.id !== message.payload.id),
          deletedArtifacts: workbench.deletedArtifacts.filter((item) => item.id !== message.payload.id),
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'emptyArtifactsTrash':
        workbench = { ...workbench, deletedArtifacts: [] };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'importArtifacts': {
        const now = Date.now();
        const id = nextId('artifact');
        const item = {
          id,
          title: locale === 'zh' ? '导入的文档' : 'Imported document',
          kind: 'document' as const,
          format: 'md',
          path: `${PREVIEW_WORKSPACE_PATH}/imports/${id}.md`,
          relativePath: `${id}.md`,
          projectPath: PREVIEW_WORKSPACE_PATH,
          projectName: 'harness-deck',
          origin: 'imported' as const,
          size: 1024,
          version: 1,
          createdAt: now,
          updatedAt: now,
          seenAt: now,
        };
        workbench = { ...workbench, artifacts: [item, ...workbench.artifacts] };
        postToWebview({ type: 'workbench', payload: workbench });
        postToWebview({ type: 'toast', payload: { level: 'info', text: locale === 'zh' ? '已导入 1 个产物' : 'Imported 1 artifact' } });
        return;
      }

      case 'readArtifactPreview': {
        const artifact =
          workbench.artifacts.find((item) => item.id === message.payload.id) ??
          workbench.deletedArtifacts.find((item) => item.id === message.payload.id);
        const base = {
          requestId: message.payload.requestId,
          artifactId: message.payload.id,
          format: artifact?.format ?? '',
        };
        if (!artifact) {
          postToWebview({ type: 'artifactPreview', payload: { ...base, previewKind: 'unsupported', error: 'Artifact not found' } });
          return;
        }
        if (artifact.format === 'md') {
          postToWebview({
            type: 'artifactPreview',
            payload: {
              ...base,
              previewKind: 'markdown',
              content: `# ${artifact.title}\n\n这是产物模块返回的模拟 Markdown 预览。\n\n- 支持面板内直接阅读\n- 可以在编辑器或浏览器中打开原文件\n\n\`\`\`ts\nconst artifact = 'preview';\n\`\`\``,
            },
          });
          return;
        }
        if (artifact.format === 'html') {
          postToWebview({
            type: 'artifactPreview',
            payload: {
              ...base,
              previewKind: 'html',
              content: `<!doctype html>\n<html lang="zh-CN">\n  <body>\n    <h1>${artifact.title}</h1>\n  </body>\n</html>`,
            },
          });
          return;
        }
        if (artifact.format === 'csv' || artifact.format === 'tsv') {
          postToWebview({
            type: 'artifactPreview',
            payload: {
              ...base,
              previewKind: 'csv',
              content: '项目,负责人,状态\n类型检查,Ada,通过\n单元测试,Lin,通过\n发布打包,Sam,进行中',
            },
          });
          return;
        }
        postToWebview({ type: 'artifactPreview', payload: { ...base, previewKind: 'unsupported' } });
        return;
      }

      case 'markUnreadRead':
        workbench = {
          ...workbench,
          overview: {
            ...workbench.overview,
            unread: message.payload.all ? [] : workbench.overview.unread.filter((u) => u.id !== message.payload.id),
          },
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'toggleSchedule':
        workbench = {
          ...workbench,
          schedules: workbench.schedules.map((r) => (r.id === message.payload.id ? { ...r, enabled: message.payload.enabled } : r)),
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'upsertSchedule': {
        const p = message.payload;
        const rule: ScheduleRule = {
          id: p.id ?? nextId('sched'),
          name: p.name,
          prompt: p.prompt,
          frequency: p.frequency,
          backendId: p.backendId,
          projectPath: p.projectPath ?? PREVIEW_WORKSPACE_PATH,
          enabled: p.enabled ?? true,
          createdAt: Date.now(),
          runs: [],
        };
        const exists = workbench.schedules.some((r) => r.id === rule.id);
        workbench = {
          ...workbench,
          schedules: exists ? workbench.schedules.map((r) => (r.id === rule.id ? { ...r, ...rule, runs: r.runs } : r)) : [rule, ...workbench.schedules],
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;
      }

      case 'deleteSchedule':
        workbench = { ...workbench, schedules: workbench.schedules.filter((r) => r.id !== message.payload.id) };
        postToWebview({ type: 'workbench', payload: workbench });
        return;

      case 'openProjectSession': {
        const existing = tabs.find((t) => t.sessionId === message.payload.sessionId);
        if (existing) {
          activeTabKey = existing.key;
        } else {
          const key = nextId('tab');
          const title = sessions[message.payload.sessionId]?.header.title ?? '会话';
          tabs = [...tabs, { key, sessionId: message.payload.sessionId, title, running: false }];
          activeTabKey = key;
        }
        syncTabsAndList();
        pushActiveSession();
        postToWebview({ type: 'navigateToSession', payload: { sessionId: message.payload.sessionId } });
        return;
      }

      case 'deleteProjectSession': {
        for (const tab of tabs.filter((t) => t.sessionId === message.payload.sessionId)) {
          handleMessage({ type: 'closeTab', payload: { key: tab.key } });
        }
        workbench = {
          ...workbench,
          sessionGroups: workbench.sessionGroups
            .map((group) => ({
              ...group,
              sessions: group.sessions.filter(
                (s) =>
                  !(
                    s.id === message.payload.sessionId &&
                    (!message.payload.backendId || s.backendId === message.payload.backendId)
                  ),
              ),
            }))
            .filter((group) => group.sessions.length > 0),
        };
        postToWebview({ type: 'workbench', payload: workbench });
        return;
      }

      case 'startProjectSession':
      case 'startAgentSession':
      case 'delegateToAgent':
        handleMessage({ type: 'newSession', payload: {} });
        postToWebview({ type: 'navigateToSession', payload: {} });
        return;

      case 'setProjectWorktreeConfig':
        projects = {
          ...projects,
          configs: {
            ...projects.configs,
            [message.payload.path]: {
              copyFiles: message.payload.copyFiles,
              setupCommands: message.payload.setupCommands,
              verifyCommands: message.payload.verifyCommands,
            },
          },
        };
        postToWebview({ type: 'projects', payload: projects });
        return;

      case 'browserLaunch':
      case 'browserNavigate': {
        const nextUrl = message.payload.url?.trim() || 'http://localhost:5173';
        browserState = {
          ...browserState,
          status: 'running',
          url: nextUrl,
          title: nextUrl,
          cdpUrl: 'http://127.0.0.1:9222',
          consoleLogs: [
            ...browserState.consoleLogs,
            { id: Date.now(), level: 'info', text: `Navigated to ${nextUrl} (preview mode)`, timestamp: Date.now() },
          ],
        };
        postToWebview({ type: 'browserState', payload: browserState });
        return;
      }

      case 'browserStop':
        browserState = { ...browserState, status: 'stopped', cdpUrl: undefined };
        postToWebview({ type: 'browserState', payload: browserState });
        return;

      case 'browserSetAiEnabled':
        browserState = { ...browserState, aiEnabled: message.payload.enabled };
        postToWebview({ type: 'browserState', payload: browserState });
        return;

      case 'browserClearConsole':
        browserState = { ...browserState, consoleLogs: [] };
        postToWebview({ type: 'browserState', payload: browserState });
        return;

      case 'browserSetConsoleOptions':
        browserState = { ...browserState, preserveConsoleLog: message.payload.preserveLog };
        postToWebview({ type: 'browserState', payload: browserState });
        return;

      case 'browserEvalConsole': {
        const expr = message.payload.expression.trim();
        const now = Date.now();
        browserState = {
          ...browserState,
          consoleLogs: [
            ...browserState.consoleLogs,
            { id: now, level: 'info', kind: 'command', text: expr, timestamp: now },
            {
              id: now + 1,
              level: 'log',
              kind: 'result',
              text: '{ ok: true, mode: "preview" }',
              timestamp: now + 1,
              args: [
                {
                  type: 'object',
                  className: 'Object',
                  description: 'Object',
                  objectId: 'mock-obj-1',
                  preview: [
                    { name: 'ok', value: { type: 'boolean', value: true, description: 'true' }, isOwn: true },
                    { name: 'mode', value: { type: 'string', value: 'preview' }, isOwn: true },
                  ],
                },
              ],
            },
          ],
        };
        postToWebview({ type: 'browserState', payload: browserState });
        return;
      }

      case 'browserGetConsoleObject':
        postToWebview({
          type: 'browserConsoleObject',
          payload: {
            requestId: message.payload.requestId,
            objectId: message.payload.objectId,
            properties: [
              { name: 'ok', value: { type: 'boolean', value: true, description: 'true' }, isOwn: true },
              { name: 'mode', value: { type: 'string', value: 'preview' }, isOwn: true },
            ],
          },
        });
        return;

      case 'browserConsoleComplete':
        postToWebview({
          type: 'browserConsoleCompletions',
          payload: {
            requestId: message.payload.requestId,
            prefix: message.payload.expression.split('.').pop() ?? '',
            items: ['document', 'location', 'navigator', 'window', 'console'].filter((item) =>
              item.startsWith(message.payload.expression.trim()),
            ),
          },
        });
        return;

      case 'browserResize':
        browserState = {
          ...browserState,
          viewportWidth: message.payload.width,
          viewportHeight: message.payload.height,
          ...(message.payload.preset ? { viewportPreset: message.payload.preset } : {}),
        };
        postToWebview({ type: 'browserState', payload: browserState });
        return;

      case 'fetchSkillMarket': {
        const q = message.payload.query?.trim().toLowerCase() ?? '';
        const sort = message.payload.sort ?? 'all-time';
        const items = q
          ? SKILL_MARKET_CATALOG.filter(
              (item) =>
                item.name.toLowerCase().includes(q) ||
                item.description.toLowerCase().includes(q) ||
                item.repo.toLowerCase().includes(q),
            )
          : SKILL_MARKET_CATALOG;
        postToWebview({
          type: 'extensions',
          payload: {
            ...PREVIEW_EXTENSIONS,
            skills: {
              ...PREVIEW_EXTENSIONS.skills,
              market: {
                items,
                source: 'online',
                sort,
                page: message.payload.page ?? 0,
                total: items.length,
                hasMore: false,
                ...(q ? { query: message.payload.query?.trim() } : {}),
                updatedAt: Date.now(),
              },
            },
          },
        });
        return;
      }

      case 'fetchSkillMarketDetail': {
        const slug = message.payload.skillId ?? message.payload.name;
        const url = message.payload.url ?? `https://skills.sh/${message.payload.repo}/${encodeURIComponent(slug)}`;
        postToWebview({
          type: 'skillMarketDetail',
          payload: {
            id: message.payload.id,
            name: message.payload.name,
            repo: message.payload.repo,
            ref: message.payload.ref ?? 'main',
            subpath: message.payload.subpath ?? `skills/${slug}`,
            skillId: slug,
            url,
            repoUrl: `https://github.com/${message.payload.repo}`,
            description: message.payload.description ?? `${message.payload.repo} · ${message.payload.name}`,
            markdown: `# ${message.payload.name}\n\n${message.payload.description ?? ''}\n\n\`\`\`bash\nnpx skills add ${message.payload.repo} --skill ${slug}\n\`\`\``,
            ...(message.payload.installs !== undefined ? { installs: message.payload.installs } : {}),
            ...(message.payload.isOfficial ? { isOfficial: true } : {}),
            installCommand: `npx skills add ${message.payload.repo} --skill ${slug}`,
          },
        });
        return;
      }

      case 'fetchMcpMarket': {
        const q = message.payload.query?.trim().toLowerCase() ?? '';
        const items = q
          ? MCP_MARKET_CATALOG.filter(
              (item) =>
                item.name.toLowerCase().includes(q) ||
                item.description.toLowerCase().includes(q),
            )
          : MCP_MARKET_CATALOG;
        postToWebview({
          type: 'extensions',
          payload: {
            ...PREVIEW_EXTENSIONS,
            mcp: {
              ...PREVIEW_EXTENSIONS.mcp,
              market: {
                items,
                source: 'online',
                ...(q ? { query: message.payload.query?.trim() } : {}),
                updatedAt: Date.now(),
              },
            },
          },
        });
        return;
      }

      case 'fetchMcpMarketDetail': {
        const p = message.payload;
        const marketUrl = p.marketUrl ?? (p.slug ? `https://mcpmarket.com/zh/server/${encodeURIComponent(p.slug)}` : 'https://mcpmarket.com/zh');
        const installCommand = p.command ? [p.command, ...(p.args ?? [])].join(' ') : p.url;
        postToWebview({
          type: 'mcpMarketDetail',
          payload: {
            id: p.id,
            name: p.name,
            ...(p.slug ? { slug: p.slug } : {}),
            marketUrl,
            ...(p.repositoryUrl ? { repositoryUrl: p.repositoryUrl } : {}),
            ...(p.npmPackage ? { npmPackage: p.npmPackage } : {}),
            ...(p.author ? { author: p.author } : {}),
            ...(p.stars !== undefined ? { stars: p.stars } : {}),
            ...(p.version ? { version: p.version } : {}),
            transport: p.transport,
            ...(p.command ? { command: p.command } : {}),
            ...(p.args ? { args: [...p.args] } : {}),
            ...(p.envKeys ? { envKeys: [...p.envKeys] } : {}),
            ...(p.url ? { url: p.url } : {}),
            ...(p.needsConfig ? { needsConfig: true } : {}),
            description: p.description ?? p.name,
            ...(installCommand ? { installCommand } : {}),
            markdown: `# ${p.name}\n\n${p.description ?? ''}`,
          },
        });
        return;
      }

      case 'browserRequestFrame':
      case 'browserFrameAck':
      case 'browserMouse':
      case 'browserKey':
      case 'browserBack':
      case 'browserForward':
      case 'browserReload':
        return;

      case 'startSubSession': {
        const p = message.payload;
        const parentSessionId = p.parentSessionId ?? currentSessionId();
        const parentTabKey = p.parentTabKey ?? currentTab()?.key;
        const backendId = p.backendId ?? backends.active;
        const backendName = backends.items.find((b) => b.id === backendId)?.name ?? backendId;
        const agent = p.agentId ? workbench.agents.find((a) => a.id === p.agentId) : undefined;
        const created: SubSessionView = {
          id: nextId('sub'),
          parentKey: parentSessionId ? `${backends.active}:${parentSessionId}` : `tab:${parentTabKey ?? 'preview'}`,
          parentBackendId: backends.active,
          ...(parentSessionId ? { parentSessionId } : {}),
          ...(parentTabKey ? { parentTabKey } : {}),
          backendId,
          backendName,
          ...(agent ? { agentId: agent.id, agentName: agent.name } : {}),
          ...(p.model?.trim() ? { model: p.model.trim() } : agent?.model ? { model: agent.model } : {}),
          ...(p.reasoningEffort?.trim()
            ? { reasoningEffort: p.reasoningEffort.trim() }
            : agent?.reasoningEffort
              ? { reasoningEffort: agent.reasoningEffort }
              : {}),
          title: p.title?.trim() || p.prompt.trim().slice(0, 60),
          prompt: p.prompt,
          projectPath: PREVIEW_WORKSPACE_PATH,
          permission: p.permission ?? 'workspace-write',
          origin: 'user-composer',
          status: 'running',
          ...(p.autoReport !== undefined ? { autoReport: p.autoReport } : {}),
          createdAt: Date.now(),
          startedAt: Date.now(),
        };
        subSessions = { items: [...subSessions.items, created] };
        postToWebview({ type: 'subSessions', payload: subSessions });
        return;
      }

      case 'stopSubSession': {
        const now = Date.now();
        subSessions = {
          items: subSessions.items.map((item) =>
            item.id === message.payload.id ? { ...item, status: 'cancelled', endedAt: now } : item,
          ),
        };
        postToWebview({ type: 'subSessions', payload: subSessions });
        return;
      }

      case 'stopAllSubSessions': {
        const now = Date.now();
        subSessions = {
          items: subSessions.items.map((item) =>
            item.status === 'running' || item.status === 'queued'
              ? { ...item, status: 'cancelled', endedAt: now }
              : item,
          ),
        };
        postToWebview({ type: 'subSessions', payload: subSessions });
        return;
      }

      case 'retrySubSession': {
        const orig = subSessions.items.find((i) => i.id === message.payload.id);
        if (orig) {
          const retried: SubSessionView = {
            ...orig,
            id: nextId('sub'),
            status: 'running',
            retryOf: orig.id,
            createdAt: Date.now(),
            startedAt: Date.now(),
          };
          subSessions = { items: [...subSessions.items, retried] };
          postToWebview({ type: 'subSessions', payload: subSessions });
        }
        return;
      }

      case 'reportSubSessionToParent': {
        subSessions = {
          items: subSessions.items.map((item) =>
            item.id === message.payload.id ? { ...item, reportedToParent: true } : item,
          ),
        };
        postToWebview({ type: 'subSessions', payload: subSessions });
        return;
      }

      case 'dismissSubSession': {
        subSessions = {
          items: subSessions.items.filter((item) => item.id !== message.payload.id),
        };
        postToWebview({ type: 'subSessions', payload: subSessions });
        return;
      }

      case 'clearCompletedSubSessions': {
        subSessions = {
          items: subSessions.items.filter((item) => item.status === 'running' || item.status === 'queued'),
        };
        postToWebview({ type: 'subSessions', payload: subSessions });
        return;
      }

      case 'upsertRoutingGroup': {
        const payload = message.payload;
        const slug = (payload.id?.trim() || payload.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-')) || nextId('rg');
        const existingGroups = providers.routingGroups ?? [];
        const existing = existingGroups.find((g) => g.id === slug);
        const members = payload.members.map((m, idx) => ({
          id: m.id?.trim() || `${slug}-m${idx + 1}`,
          providerId: m.providerId,
          model: m.model,
          ...(m.weight !== undefined ? { weight: m.weight } : {}),
          ...(m.disabled ? { disabled: true } : {}),
        }));
        const nextGroup: RoutingGroupView = {
          id: slug,
          name: payload.name.trim(),
          strategy: payload.strategy,
          cacheSticky: payload.cacheSticky !== false,
          virtualModelId: `group/${slug}`,
          ...(payload.description?.trim() ? { description: payload.description.trim() } : {}),
          members,
          ...(existing?.lastDecision ? { lastDecision: existing.lastDecision } : {}),
          memberStats: members.map((m, idx) => ({
            memberId: m.id,
            providerId: m.providerId,
            model: m.model,
            healthy: !m.disabled,
            latencyMs: 180 + idx * 90,
            recentRequests: idx === 0 ? 12 : 4,
            ...(idx === 0 && !m.disabled ? { active: true } : {}),
          })),
        };
        const nextGroups = existing
          ? existingGroups.map((g) => (g.id === slug ? nextGroup : g))
          : [...existingGroups, nextGroup];
        providers = { ...providers, routingGroups: nextGroups };
        postToWebview({ type: 'providers', payload: providers });
        return;
      }

      case 'deleteRoutingGroup': {
        const nextGroups = (providers.routingGroups ?? []).filter((g) => g.id !== message.payload.id);
        providers = { ...providers, routingGroups: nextGroups };
        postToWebview({ type: 'providers', payload: providers });
        return;
      }

      case 'testRoutingGroup': {
        const { requestId, id } = message.payload;
        const group = (providers.routingGroups ?? []).find((g) => g.id === id);
        const chosen = group?.members.find((m) => !m.disabled) ?? group?.members[0];
        if (!group || !chosen) {
          postToWebview({
            type: 'routingGroupTested',
            payload: { requestId, groupId: id, ok: false, error: 'No enabled member available' },
          });
          return;
        }
        const chosenProvider = providers.items.find((p) => p.id === chosen.providerId);
        const decision: RoutingDecisionTrace = {
          id: nextId('route'),
          timestamp: Date.now(),
          groupId: group.id,
          groupName: group.name,
          strategy: group.strategy,
          selectedProviderId: chosen.providerId,
          selectedProviderName: chosenProvider?.name ?? chosen.providerId,
          selectedModel: chosen.model,
          reason: `${group.strategy}: preview dry-run`,
          latencyMs: 195,
          status: 200,
        };
        postToWebview({
          type: 'routingGroupTested',
          payload: { requestId, groupId: group.id, ok: true, decision },
        });
        return;
      }

      case 'deleteAccount': {
        const target = accounts.items.find((a) => a.id === message.payload.id);
        if (!target) return;
        const nextItems = accounts.items.filter((a) => a.id !== target.id);
        const nextChannels = { ...accounts.channels };
        const cur = nextChannels[target.backendId];
        if (cur?.mode === 'official' && cur.accountId === target.id) {
          const fallback = nextItems.find((a) => a.backendId === target.backendId && !a.disabled);
          if (fallback) {
            nextChannels[target.backendId] = { mode: 'official', accountId: fallback.id };
          }
        }
        accounts = { ...accounts, items: nextItems, channels: nextChannels };
        postToWebview({ type: 'accounts', payload: accounts });
        return;
      }

      case 'upsertSceneProfile': {
        const payload = message.payload;
        const nowTs = Date.now();
        const prevState = accounts.profiles ?? { items: [] };
        const existing = payload.id ? prevState.items.find((p) => p.id === payload.id) : undefined;
        const id = existing?.id ?? nextId('profile');
        const nextProfile: SceneProfile = {
          id,
          name: payload.name.trim(),
          ...(payload.description?.trim() ? { description: payload.description.trim() } : {}),
          ...(payload.icon ? { icon: payload.icon } : {}),
          entries: [...payload.entries],
          ...(typeof payload.privacyMaskingEnabled === 'boolean'
            ? { privacyMaskingEnabled: payload.privacyMaskingEnabled }
            : {}),
          createdAt: existing?.createdAt ?? nowTs,
          updatedAt: nowTs,
        };
        const items = existing
          ? prevState.items.map((p) => (p.id === id ? nextProfile : p))
          : [...prevState.items, nextProfile];
        accounts = {
          ...accounts,
          profiles: { ...prevState, items },
        };
        postToWebview({ type: 'accounts', payload: accounts });
        return;
      }

      case 'captureSceneProfile': {
        const payload = message.payload;
        const nowTs = Date.now();
        const prevState = accounts.profiles ?? { items: [] };
        const id = nextId('profile');
        const entries = backends.items.map((b) => ({
          backendId: b.id,
          channel: accounts.channels[b.id] ?? { mode: 'official' as const, accountId: `system:${b.id}` },
          ...(b.id === backends.active && models.current?.model ? { model: models.current.model } : {}),
          ...(b.id === backends.active && models.current?.reasoningEffort
            ? { reasoningEffort: models.current.reasoningEffort }
            : {}),
        }));
        const nextProfile: SceneProfile = {
          id,
          name: payload.name.trim(),
          ...(payload.description?.trim() ? { description: payload.description.trim() } : {}),
          ...(payload.icon ? { icon: payload.icon } : {}),
          entries,
          ...(typeof payload.privacyMaskingEnabled === 'boolean'
            ? { privacyMaskingEnabled: payload.privacyMaskingEnabled }
            : payload.includePrivacyState
              ? { privacyMaskingEnabled: providers.privacyMasking?.enabled ?? false }
              : {}),
          createdAt: nowTs,
          updatedAt: nowTs,
        };
        accounts = {
          ...accounts,
          profiles: {
            ...prevState,
            items: [...prevState.items, nextProfile],
            previousProfileId: prevState.activeProfileId,
            activeProfileId: id,
          },
        };
        postToWebview({ type: 'accounts', payload: accounts });
        return;
      }

      case 'applySceneProfile': {
        const prevState = accounts.profiles ?? { items: [] };
        const target = prevState.items.find((p) => p.id === message.payload.id);
        if (!target) return;
        const nextChannels = { ...accounts.channels };
        for (const entry of target.entries) {
          nextChannels[entry.backendId] = entry.channel;
        }
        accounts = {
          ...accounts,
          channels: nextChannels,
          profiles: {
            ...prevState,
            previousProfileId:
              prevState.activeProfileId && prevState.activeProfileId !== target.id
                ? prevState.activeProfileId
                : prevState.previousProfileId,
            activeProfileId: target.id,
          },
        };
        if (target.privacyMaskingEnabled !== undefined && providers.privacyMasking) {
          providers = {
            ...providers,
            privacyMasking: {
              ...providers.privacyMasking,
              enabled: target.privacyMaskingEnabled,
            },
          };
          postToWebview({ type: 'providers', payload: providers });
        }
        postToWebview({ type: 'accounts', payload: accounts });
        postToWebview({
          type: 'toast',
          payload: { level: 'info', text: `已应用方案「${target.name}」` },
        });
        return;
      }

      case 'deleteSceneProfile': {
        const prevState = accounts.profiles ?? { items: [] };
        const items = prevState.items.filter((p) => p.id !== message.payload.id);
        accounts = {
          ...accounts,
          profiles: {
            items,
            ...(prevState.activeProfileId && prevState.activeProfileId !== message.payload.id
              ? { activeProfileId: prevState.activeProfileId }
              : {}),
            ...(prevState.previousProfileId && prevState.previousProfileId !== message.payload.id
              ? { previousProfileId: prevState.previousProfileId }
              : {}),
          },
        };
        postToWebview({ type: 'accounts', payload: accounts });
        return;
      }

      case 'setPrivacyMasking': {
        providers = {
          ...providers,
          privacyMasking: {
            enabled: message.payload.enabled,
            maskSecrets: message.payload.maskSecrets,
            maskEmails: message.payload.maskEmails,
            maskIps: message.payload.maskIps,
            ...(message.payload.actions ? { actions: message.payload.actions } : {}),
            customTerms: [...message.payload.customTerms],
            neverMask: [...message.payload.neverMask],
          },
        };
        postToWebview({ type: 'providers', payload: providers });
        return;
      }

      case 'previewPrivacyMasking': {
        const { requestId, text, config } = message.payload;
        const effective = config ?? providers.privacyMasking;
        const actions: Record<PrivacyCategoryKey, PrivacyMaskAction> = effective?.actions ?? {
          secrets: (effective?.maskSecrets ?? true) ? 'mask' : 'off',
          emails: (effective?.maskEmails ?? false) ? 'mask' : 'off',
          ips: (effective?.maskIps ?? false) ? 'mask' : 'off',
          custom: 'mask',
        };
        const neverLower = new Set((effective?.neverMask ?? []).map((t) => t.toLowerCase()));
        let outputText = text;
        let maskedCount = 0;
        let warnedCount = 0;
        const blockedCats = new Set<PrivacyCategoryKey>();
        const matches: PrivacyPreviewMatch[] = [];
        let placeholderIdx = 1;

        const applyPattern = (re: RegExp, category: PrivacyCategoryKey, prefix: string) => {
          const act = actions[category];
          if (act === 'off') return;
          outputText = outputText.replace(re, (m) => {
            if (neverLower.has(m.toLowerCase())) return m;
            const hint = `${m.slice(0, Math.min(4, m.length))}*** (${m.length} chars)`;
            if (act === 'block') {
              blockedCats.add(category);
              matches.push({ category, action: 'block', hint });
              return m;
            }
            if (act === 'warn') {
              warnedCount += 1;
              matches.push({ category, action: 'warn', hint });
              return m;
            }
            maskedCount += 1;
            const ph = `{{${prefix}_${String(placeholderIdx++).padStart(10, '0')}}}`;
            matches.push({ category, action: 'mask', placeholder: ph, hint });
            return ph;
          });
        };

        applyPattern(/\bsk-[A-Za-z0-9_-]{12,}\b/gu, 'secrets', 'SECRET');
        applyPattern(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, 'emails', 'EMAIL');
        applyPattern(/\b(?:\d{1,3}\.){3}\d{1,3}\b/gu, 'ips', 'IP');
        for (const term of effective?.customTerms ?? []) {
          const clean = term.trim();
          if (!clean) continue;
          const escaped = clean.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
          applyPattern(new RegExp(escaped, 'gu'), 'custom', 'TERM');
        }

        const result: PrivacyPreviewResult = {
          outputText,
          maskedCount,
          warnedCount,
          blocked: blockedCats.size > 0,
          blockedCategories: Array.from(blockedCats),
          matches,
        };
        postToWebview({ type: 'privacyMaskingPreviewed', payload: { requestId, result } });
        return;
      }

      case 'clearPrivacyAudit': {
        providers = { ...providers, privacyAudit: [] };
        postToWebview({ type: 'providers', payload: providers });
        return;
      }

      default:
        postToWebview({
          type: 'toast',
          payload: { level: 'info', text: `浏览器预览模式：已模拟触发 ${message.type}` },
        });
    }
  };

  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (raw: WebviewToHost) => {
      window.setTimeout(() => handleMessage(raw), 0);
    },
    getState: readPersistedState,
    setState: writePersistedState,
  });
}

installMockHost();
