import type {
  ChromeRelayState,
  ExtensionsState,
  McpMarketItem,
  MemoryState,
  OrchestrationBriefingView,
  PreferencesState,
  ProjectsState,
  SkillMarketItem,
  WorkbenchModule,
} from '@harness-deck/shared';
import { postToHost, saveState } from '../../vscode.ts';
import { getState, set, setMinValidAccountsExportRequestId } from '../core.ts';
import type {
  OverviewDoneEntry,
  OverviewTab,
  SettingsTab,
  ViewState,
  WorkbenchTabItem,
  WorkbenchTabModule,
} from '../types.ts';
import { setRightPanelOpen } from './rightPanel.ts';

export const VALID_WORKBENCH_TAB_MODULES: ReadonlySet<WorkbenchTabModule> = new Set([
  'overview',
  'artifacts',
  'schedules',
  'marketplace',
  'agents',
  'circle',
]);

export function isWorkbenchTabModule(mod: string | undefined): mod is WorkbenchTabModule {
  return typeof mod === 'string' && VALID_WORKBENCH_TAB_MODULES.has(mod as WorkbenchTabModule);
}

export function allocateWorkbenchTabId(
  existing: readonly WorkbenchTabItem[],
  module: WorkbenchTabModule,
): string {
  const used = new Set(existing.map((item) => item.id));
  let seq = 1;
  while (used.has(`wbtab:${module}:${seq}`)) seq += 1;
  return `wbtab:${module}:${seq}`;
}

export function normalizeWorkbenchTabs(raw: unknown): readonly WorkbenchTabItem[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkbenchTabItem[] = [];
  const seenIds = new Set<string>();
  const seenModules = new Set<WorkbenchTabModule>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as { id?: unknown; module?: unknown };
    if (!isWorkbenchTabModule(typeof obj.module === 'string' ? obj.module : undefined)) continue;
    const mod = obj.module as WorkbenchTabModule;
    if (seenModules.has(mod)) continue;
    const id =
      typeof obj.id === 'string' && obj.id.trim() && !seenIds.has(obj.id)
        ? obj.id
        : allocateWorkbenchTabId(out, mod);
    seenIds.add(id);
    seenModules.add(mod);
    out.push({ id, module: mod });
  }
  return out;
}

/** 合并会话页签 key 与工作台模块页签 id 的统一排序：保留已有顺序，新增项按原序追加。 */
export function mergeTabOrder(
  sessionKeys: readonly string[],
  wbIds: readonly string[],
  existingOrder: readonly string[],
): readonly string[] {
  const valid = new Set<string>([...sessionKeys, ...wbIds]);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of existingOrder) {
    if (valid.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  for (const key of sessionKeys) {
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  for (const id of wbIds) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function persistWorkbenchTabState(
  activeModule: WorkbenchModule,
  workbenchTabs: readonly WorkbenchTabItem[],
  activeWorkbenchTabId: string | undefined,
  tabOrder: readonly string[],
): void {
  try {
    saveState({
      activeModule,
      workbenchTabs: workbenchTabs.map((item) => ({ id: item.id, module: item.module })),
      activeWorkbenchTabId,
      tabOrder,
    });
  } catch {
    // 测试环境中 acquireVsCodeApi 未必已就绪，忽略本地持久化异常
  }
}

/** 字体设置先在本地生效，Host 写完设置后会再推送一次。 */
export function setAppearanceLocal(appearance: ViewState['appearance']): void {
  set({ appearance });
}

/** 通用偏好先在本地生效，Host 写完设置后会再推送一次。 */
export function setPreferencesLocal(preferences: PreferencesState): void {
  set({ preferences });
}

export function setProjectsLocal(projects: ProjectsState): void {
  set({ projects });
}

/** 本地协议转换网关开关先在本地生效，Host 写完设置并启停网关后会推送完整 ProvidersState。 */
export function setProtocolGatewayLocal(enabled: boolean): void {
  const state = getState();
  set({
    providers: {
      ...state.providers,
      protocolGatewayEnabled: enabled,
      ...(enabled ? {} : { protocolGatewayOrigin: undefined }),
    },
  });
}

export function setExtensionsLocal(extensions: ExtensionsState): void {
  set({ extensions });
}

/** 长期记忆状态先在本地生效，Host 完成持久化后会推送最新 MemoryState。 */
export function setMemoryLocal(memory: MemoryState): void {
  set({ memory });
}

/** 切换无痕模式（本地乐观更新，若记忆状态未初始化则创建最小占位）。 */
export function setMemoryIncognitoLocal(incognito: boolean): void {
  const prev = getState().memory;
  if (prev) {
    set({ memory: { ...prev, incognito } });
    return;
  }
  set({
    memory: {
      enabled: true,
      incognito,
      config: { enabled: true, autoRetrieve: true, maxRetrieved: 8, minScore: 0.25 },
      items: [],
      stats: { total: 0, globalCount: 0, projectCount: 0, permanentCount: 0, temporaryCount: 0 },
    },
  });
}

/** 设置或更新待确认的编排战前 Briefing。 */
export function setOrchestrationBriefingLocal(briefing: OrchestrationBriefingView | undefined): void {
  set({ orchestrationBriefing: briefing });
}

/** 清除当前编排战前 Briefing。 */
export function clearOrchestrationBriefingLocal(): void {
  if (getState().orchestrationBriefing !== undefined) {
    set({ orchestrationBriefing: undefined });
  }
}

/** Chrome 扩展接管状态先在本地生效。 */
export function setChromeRelayLocal(chromeRelay: ChromeRelayState): void {
  const state = getState();
  const activeBrowserTabId =
    state.rightPanelTab === 'browser' && state.rightPanelActiveTabId
      ? state.rightPanelActiveTabId
      : 'browser';
  const nextBrowser = { ...state.browser, chromeRelay };
  const existingTabBrowser = state.browsersByTab[activeBrowserTabId];
  set({
    browser: nextBrowser,
    browsersByTab: {
      ...state.browsersByTab,
      [activeBrowserTabId]: existingTabBrowser
        ? { ...existingTabBrowser, chromeRelay }
        : nextBrowser,
    },
  });
}

/** 在顶部标签栏打开工作台模块页签：若同模块页签已存在则直接跳转选中，不再重复打开。 */
export function openWorkbenchTab(
  module: WorkbenchTabModule,
  options?: {
    readonly inspectScheduleRuleId?: string;
    readonly pendingCreateSchedule?: boolean;
  },
): WorkbenchTabItem {
  const state = getState();
  const existing =
    (state.activeWorkbenchTabId !== undefined
      ? state.workbenchTabs.find((item) => item.id === state.activeWorkbenchTabId && item.module === module)
      : undefined) ?? state.workbenchTabs.find((item) => item.module === module);

  if (existing) {
    const updated: WorkbenchTabItem =
      options?.inspectScheduleRuleId !== undefined
        ? { ...existing, inspectScheduleRuleId: options.inspectScheduleRuleId }
        : existing;
    const nextTabs =
      options?.inspectScheduleRuleId !== undefined
        ? state.workbenchTabs.map((item) => (item.id === existing.id ? updated : item))
        : state.workbenchTabs;
    set({
      activeModule: module,
      workbenchTabs: nextTabs,
      activeWorkbenchTabId: existing.id,
      moduleExplicit: true,
      pendingCreateSchedule: Boolean(options?.pendingCreateSchedule),
      settingsOpen: false,
      markdownPreview: undefined,
      diffContent: undefined,
      activePluginPanelId: undefined,
      inspectScheduleRuleId: options?.inspectScheduleRuleId,
    });
    persistWorkbenchTabState(module, nextTabs, existing.id, state.tabOrder);
    return updated;
  }

  const created: WorkbenchTabItem = {
    id: allocateWorkbenchTabId(state.workbenchTabs, module),
    module,
    ...(options?.inspectScheduleRuleId ? { inspectScheduleRuleId: options.inspectScheduleRuleId } : {}),
  };
  const nextTabs = [...state.workbenchTabs, created];
  const nextOrder = mergeTabOrder(
    state.tabs.items.map((t) => t.key),
    nextTabs.map((t) => t.id),
    [...state.tabOrder, created.id],
  );
  set({
    activeModule: module,
    workbenchTabs: nextTabs,
    activeWorkbenchTabId: created.id,
    tabOrder: nextOrder,
    moduleExplicit: true,
    pendingCreateSchedule: Boolean(options?.pendingCreateSchedule),
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    inspectScheduleRuleId: options?.inspectScheduleRuleId,
  });
  persistWorkbenchTabState(module, nextTabs, created.id, nextOrder);
  return created;
}

/** 激活已打开的某个工作台模块页签实例。 */
export function activateWorkbenchTab(tabId: string): void {
  const state = getState();
  const target = state.workbenchTabs.find((item) => item.id === tabId);
  if (!target) return;
  set({
    activeModule: target.module,
    activeWorkbenchTabId: target.id,
    moduleExplicit: true,
    pendingCreateSchedule: false,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    activePluginPanelId: undefined,
    inspectScheduleRuleId: target.inspectScheduleRuleId,
  });
  persistWorkbenchTabState(target.module, state.workbenchTabs, target.id, state.tabOrder);
}

/** 切回会话页签（若传入 key 且不同于当前激活会话标签，则通知 Host 切换）。 */
export function activateSessionTab(sessionTabKey?: string): void {
  const state = getState();
  set({
    activeModule: 'sessions',
    activeWorkbenchTabId: undefined,
    moduleExplicit: true,
    pendingCreateSchedule: false,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    activePluginPanelId: undefined,
    inspectScheduleRuleId: undefined,
  });
  persistWorkbenchTabState('sessions', state.workbenchTabs, undefined, state.tabOrder);
  if (sessionTabKey && sessionTabKey !== state.tabs.active) {
    postToHost({ type: 'activateTab', payload: { key: sessionTabKey } });
  }
}

/** 关闭单个工作台模块页签；若关闭的是当前激活页签，优先切到右侧或左侧相邻页签。 */
export function closeWorkbenchTab(tabId: string): void {
  const state = getState();
  if (!state.workbenchTabs.some((item) => item.id === tabId)) return;
  const sessionKeys = state.tabs.items.map((t) => t.key);
  const unifiedBefore = mergeTabOrder(
    sessionKeys,
    state.workbenchTabs.map((t) => t.id),
    state.tabOrder,
  );
  const closingIndex = unifiedBefore.indexOf(tabId);
  const nextTabs = state.workbenchTabs.filter((item) => item.id !== tabId);
  const nextOrder = unifiedBefore.filter((key) => key !== tabId);

  const wasActive = state.activeModule !== 'sessions' && state.activeWorkbenchTabId === tabId;
  if (!wasActive) {
    set({ workbenchTabs: nextTabs, tabOrder: nextOrder });
    persistWorkbenchTabState(state.activeModule, nextTabs, state.activeWorkbenchTabId, nextOrder);
    return;
  }

  const neighborKey =
    closingIndex >= 0 ? (nextOrder[closingIndex] ?? nextOrder[closingIndex - 1]) : nextOrder[nextOrder.length - 1];
  const neighborWb = neighborKey ? nextTabs.find((item) => item.id === neighborKey) : undefined;
  if (neighborWb) {
    set({
      activeModule: neighborWb.module,
      workbenchTabs: nextTabs,
      activeWorkbenchTabId: neighborWb.id,
      tabOrder: nextOrder,
      moduleExplicit: true,
      pendingCreateSchedule: false,
      inspectScheduleRuleId: neighborWb.inspectScheduleRuleId,
    });
    persistWorkbenchTabState(neighborWb.module, nextTabs, neighborWb.id, nextOrder);
    return;
  }

  set({
    activeModule: 'sessions',
    workbenchTabs: nextTabs,
    activeWorkbenchTabId: undefined,
    tabOrder: nextOrder,
    moduleExplicit: true,
    pendingCreateSchedule: false,
    inspectScheduleRuleId: undefined,
  });
  persistWorkbenchTabState('sessions', nextTabs, undefined, nextOrder);
  if (neighborKey && neighborKey !== state.tabs.active && sessionKeys.includes(neighborKey)) {
    postToHost({ type: 'activateTab', payload: { key: neighborKey } });
  }
}

/** 批量关闭多个工作台模块页签（用于右键菜单关闭左侧/右侧/其他/全部）。 */
export function closeWorkbenchTabs(
  tabIds: readonly string[],
  options?: { readonly activateKey?: string },
): void {
  const state = getState();
  const removeSet = new Set(tabIds);
  if (removeSet.size === 0) return;
  const sessionKeys = state.tabs.items.map((t) => t.key);
  const nextTabs = state.workbenchTabs.filter((item) => !removeSet.has(item.id));
  const nextOrder = mergeTabOrder(
    sessionKeys,
    nextTabs.map((t) => t.id),
    state.tabOrder.filter((key) => !removeSet.has(key)),
  );

  const activeWasRemoved =
    state.activeModule !== 'sessions' &&
    state.activeWorkbenchTabId !== undefined &&
    removeSet.has(state.activeWorkbenchTabId);

  if (!activeWasRemoved) {
    set({ workbenchTabs: nextTabs, tabOrder: nextOrder });
    persistWorkbenchTabState(state.activeModule, nextTabs, state.activeWorkbenchTabId, nextOrder);
    return;
  }

  const preferredKey = options?.activateKey;
  const preferredWb = preferredKey ? nextTabs.find((item) => item.id === preferredKey) : undefined;
  if (preferredWb) {
    set({
      activeModule: preferredWb.module,
      workbenchTabs: nextTabs,
      activeWorkbenchTabId: preferredWb.id,
      tabOrder: nextOrder,
      moduleExplicit: true,
      pendingCreateSchedule: false,
      inspectScheduleRuleId: preferredWb.inspectScheduleRuleId,
    });
    persistWorkbenchTabState(preferredWb.module, nextTabs, preferredWb.id, nextOrder);
    return;
  }

  set({
    activeModule: 'sessions',
    workbenchTabs: nextTabs,
    activeWorkbenchTabId: undefined,
    tabOrder: nextOrder,
    moduleExplicit: true,
    pendingCreateSchedule: false,
    inspectScheduleRuleId: undefined,
  });
  persistWorkbenchTabState('sessions', nextTabs, undefined, nextOrder);
  if (preferredKey && preferredKey !== state.tabs.active && sessionKeys.includes(preferredKey)) {
    postToHost({ type: 'activateTab', payload: { key: preferredKey } });
  }
}

/** 移除某模块全部已打开页签（例如关闭协作圈插件后自动清理协作圈页签）。 */
export function closeWorkbenchTabsByModule(
  module: WorkbenchTabModule,
  fallbackModule: WorkbenchModule = 'sessions',
): void {
  const state = getState();
  const ids = state.workbenchTabs.filter((item) => item.module === module).map((item) => item.id);
  const activeMatches = state.activeModule === module;
  if (ids.length === 0 && !activeMatches) return;
  if (ids.length > 0) {
    closeWorkbenchTabs(ids);
  }
  if (activeMatches) {
    setActiveModule(fallbackModule);
  }
}

/** 拖动重排统一标签栏中的任意页签（会话页签或工作台模块页签），并在会话页签相对次序变化时同步给 Host。 */
export function moveUnifiedTab(key: string, toIndex: number): void {
  const state = getState();
  const sessionKeys = state.tabs.items.map((t) => t.key);
  const wbIds = state.workbenchTabs.map((t) => t.id);
  const unified = [...mergeTabOrder(sessionKeys, wbIds, state.tabOrder)];
  const fromIndex = unified.indexOf(key);
  if (fromIndex < 0 || toIndex < 0 || toIndex >= unified.length || fromIndex === toIndex) return;

  unified.splice(fromIndex, 1);
  unified.splice(toIndex, 0, key);

  set({ tabOrder: unified });
  persistWorkbenchTabState(state.activeModule, state.workbenchTabs, state.activeWorkbenchTabId, unified);

  const oldSessionIndex = sessionKeys.indexOf(key);
  if (oldSessionIndex >= 0) {
    const sessionSet = new Set(sessionKeys);
    const nextSessionOrder = unified.filter((k) => sessionSet.has(k));
    const newSessionIndex = nextSessionOrder.indexOf(key);
    if (newSessionIndex >= 0 && newSessionIndex !== oldSessionIndex) {
      postToHost({ type: 'moveTab', payload: { key, toIndex: newSessionIndex } });
    }
  }
}

export function setActiveModule(activeModule: WorkbenchModule, inspectScheduleRuleId?: string): void {
  if (activeModule === 'changes') {
    setRightPanelOpen(true, 'git');
    return;
  }
  if (activeModule === 'sessions') {
    activateSessionTab();
    return;
  }
  openWorkbenchTab(activeModule, inspectScheduleRuleId ? { inspectScheduleRuleId } : undefined);
}

export function requestCreateSchedule(): void {
  openWorkbenchTab('schedules', { pendingCreateSchedule: true });
}

export function consumePendingCreateSchedule(): void {
  if (getState().pendingCreateSchedule) {
    set({ pendingCreateSchedule: false });
  }
}

export function clearInspectScheduleRuleId(): void {
  if (getState().inspectScheduleRuleId !== undefined) {
    set({ inspectScheduleRuleId: undefined });
  }
}

export function setOverviewTab(tab: OverviewTab): void {
  set({ overviewUi: { ...getState().overviewUi, tab } });
}

export function setOverviewSelectedId(tab: 'open' | 'done', id: string | undefined): void {
  set({
    overviewUi: {
      ...getState().overviewUi,
      ...(tab === 'open' ? { selectedOpenId: id } : { selectedDoneId: id }),
    },
  });
}

export function deferOverviewItem(id: string): void {
  const overviewUi = getState().overviewUi;
  const rest = overviewUi.deferredIds.filter((item) => item !== id);
  set({
    overviewUi: {
      ...overviewUi,
      deferredIds: [...rest, id],
    },
  });
}

export function recordOverviewDone(entry: OverviewDoneEntry): void {
  const overviewUi = getState().overviewUi;
  const next = [entry, ...overviewUi.doneItems.filter((item) => item.id !== entry.id)].slice(0, 50);
  set({
    overviewUi: {
      ...overviewUi,
      doneItems: next,
      deferredIds: overviewUi.deferredIds.filter((id) => id !== entry.id),
    },
  });
}

export function removeOverviewDone(id: string): void {
  const overviewUi = getState().overviewUi;
  set({
    overviewUi: {
      ...overviewUi,
      doneItems: overviewUi.doneItems.filter((item) => item.id !== id),
    },
  });
}

function normalizeSettingsTab(tab: SettingsTab | 'interface' | 'extensions' | 'skills' | 'mcp'): SettingsTab {
  if (tab === 'interface' || tab === 'extensions' || tab === 'skills' || tab === 'mcp') return 'appearance';
  return tab;
}

export function openSettingsPage(tab?: SettingsTab | 'interface' | 'extensions' | 'skills' | 'mcp'): void {
  if (tab === 'extensions' || tab === 'skills' || tab === 'mcp') {
    setActiveModule('marketplace');
    return;
  }
  set({
    settingsOpen: true,
    markdownPreview: undefined,
    diffContent: undefined,
    activePluginPanelId: undefined,
    ...(tab ? { settingsTab: normalizeSettingsTab(tab) } : {}),
  });
}

export function setActivePluginPanel(pluginId: string | undefined): void {
  set({
    activePluginPanelId: pluginId,
    ...(pluginId
      ? {
          settingsOpen: false,
          markdownPreview: undefined,
          diffContent: undefined,
        }
      : {}),
  });
}

export function setSettingsTab(settingsTab: SettingsTab | 'interface' | 'extensions' | 'skills' | 'mcp'): void {
  set({ settingsTab: normalizeSettingsTab(settingsTab) });
}

export function closeSettingsPage(): void {
  set({ settingsOpen: false });
}

export function toggleSettingsPage(): void {
  const nextOpen = !getState().settingsOpen;
  set({ settingsOpen: nextOpen, ...(nextOpen ? { markdownPreview: undefined, diffContent: undefined } : {}) });
}

export function requestMarkdownPreview(path: string): void {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const title = slash >= 0 ? path.slice(slash + 1) : path;
  set({ markdownPreview: { path, title, loading: true } });
  postToHost({ type: 'previewMarkdown', payload: { path } });
}

export function closeMarkdownPreview(): void {
  set({ markdownPreview: undefined });
}

export function requestSkillMarketDetail(item: SkillMarketItem): void {
  const skillSlug = item.skillId?.trim() || item.name;
  const url = item.url?.trim() || `https://skills.sh/${item.repo}/${encodeURIComponent(skillSlug)}`;
  const repoUrl = /^https?:\/\//iu.test(item.repo) ? item.repo : `https://github.com/${item.repo}`;
  set({
    skillMarketDetail: {
      id: item.id,
      name: item.name,
      repo: item.repo,
      ref: item.ref,
      subpath: item.subpath,
      skillId: skillSlug,
      url,
      repoUrl,
      description: item.description,
      ...(item.installs !== undefined ? { installs: item.installs } : {}),
      ...(item.isOfficial ? { isOfficial: true } : {}),
      installCommand: `npx skills add ${item.repo} --skill ${skillSlug}`,
      loading: true,
    },
  });
  postToHost({
    type: 'fetchSkillMarketDetail',
    payload: {
      id: item.id,
      name: item.name,
      repo: item.repo,
      ref: item.ref,
      subpath: item.subpath,
      skillId: skillSlug,
      url,
      ...(item.installs !== undefined ? { installs: item.installs } : {}),
      ...(item.isOfficial ? { isOfficial: true } : {}),
      description: item.description,
    },
  });
}

export function closeSkillMarketDetail(): void {
  set({ skillMarketDetail: undefined });
}

export function requestMcpMarketDetail(item: McpMarketItem): void {
  const marketUrl =
    item.marketUrl?.trim() ||
    (item.slug
      ? `https://mcpmarket.com/zh/server/${encodeURIComponent(item.slug)}`
      : item.repositoryUrl?.trim() || `https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(item.id)}/versions/latest`);
  const installCommand = item.command
    ? [item.command, ...(item.args ?? [])].join(' ')
    : item.npmPackage
      ? `npx -y ${item.npmPackage}`
      : item.url;
  set({
    mcpMarketDetail: {
      id: item.id,
      name: item.name,
      ...(item.slug ? { slug: item.slug } : {}),
      marketUrl,
      ...(item.repositoryUrl ? { repositoryUrl: item.repositoryUrl } : {}),
      ...(item.npmPackage ? { npmPackage: item.npmPackage } : {}),
      ...(item.author ? { author: item.author } : {}),
      ...(item.brand ? { brand: item.brand } : {}),
      ...(item.stars !== undefined ? { stars: item.stars } : {}),
      ...(item.version ? { version: item.version } : {}),
      transport: item.transport,
      ...(item.command ? { command: item.command } : {}),
      ...(item.args ? { args: [...item.args] } : {}),
      ...(item.envKeys ? { envKeys: [...item.envKeys] } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.needsConfig ? { needsConfig: true } : {}),
      description: item.description,
      ...(installCommand ? { installCommand } : {}),
      loading: true,
    },
  });
  postToHost({
    type: 'fetchMcpMarketDetail',
    payload: {
      id: item.id,
      name: item.name,
      ...(item.slug ? { slug: item.slug } : {}),
      ...(item.marketUrl ? { marketUrl: item.marketUrl } : {}),
      ...(item.repositoryUrl ? { repositoryUrl: item.repositoryUrl } : {}),
      ...(item.npmPackage ? { npmPackage: item.npmPackage } : {}),
      ...(item.author ? { author: item.author } : {}),
      ...(item.brand ? { brand: item.brand } : {}),
      ...(item.stars !== undefined ? { stars: item.stars } : {}),
      ...(item.version ? { version: item.version } : {}),
      transport: item.transport,
      ...(item.command ? { command: item.command } : {}),
      ...(item.args ? { args: [...item.args] } : {}),
      ...(item.envKeys ? { envKeys: [...item.envKeys] } : {}),
      ...(item.url ? { url: item.url } : {}),
      ...(item.needsConfig ? { needsConfig: true } : {}),
      description: item.description,
    },
  });
}

export function closeMcpMarketDetail(): void {
  set({ mcpMarketDetail: undefined });
}

export function beginAccountsExportRequest(requestId: number): void {
  setMinValidAccountsExportRequestId(requestId);
  if (getState().accountsExportResult !== undefined) {
    set({ accountsExportResult: undefined });
  }
}

export function clearAccountsExportResult(invalidateUpToRequestId?: number): void {
  if (invalidateUpToRequestId !== undefined) {
    setMinValidAccountsExportRequestId(invalidateUpToRequestId + 1);
  }
  if (getState().accountsExportResult !== undefined) {
    set({ accountsExportResult: undefined });
  }
}
