import type {
  ExtensionsState,
  McpMarketItem,
  PreferencesState,
  ProjectsState,
  SkillMarketItem,
  WorkbenchModule,
} from '@harness-deck/shared';
import { postToHost, saveState } from '../../vscode.ts';
import { getState, set } from '../core.ts';
import type { OverviewDoneEntry, OverviewTab, SettingsTab, ViewState } from '../types.ts';
import { setRightPanelOpen } from './rightPanel.ts';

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

export function setActiveModule(activeModule: WorkbenchModule, inspectScheduleRuleId?: string): void {
  if (activeModule === 'changes') {
    setRightPanelOpen(true, 'git');
    return;
  }
  set({
    activeModule,
    moduleExplicit: true,
    pendingCreateSchedule: false,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    inspectScheduleRuleId,
  });
  try {
    saveState({ activeModule });
  } catch {
    // 测试环境中 acquireVsCodeApi 未必已就绪，忽略本地持久化异常
  }
}

export function requestCreateSchedule(): void {
  set({
    activeModule: 'schedules',
    moduleExplicit: true,
    pendingCreateSchedule: true,
    settingsOpen: false,
    markdownPreview: undefined,
    diffContent: undefined,
    inspectScheduleRuleId: undefined,
  });
  try {
    saveState({ activeModule: 'schedules' });
  } catch {
    // ignore in test env
  }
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
    ...(tab ? { settingsTab: normalizeSettingsTab(tab) } : {}),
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
