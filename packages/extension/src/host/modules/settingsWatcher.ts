import type {
  AppearanceState,
  BackendChannelBinding,
  HostToWebview,
  PreferencesState,
  SessionListItem,
} from '@harness-deck/shared';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import type { WorkbenchHub } from '../../hub/WorkbenchHub.ts';
import { getLocale } from '../../i18n.ts';
import type { UnifiedTabsModel } from '../../vm/UnifiedTabs.ts';
import type { HostPlatform } from '../HostPlatform.ts';
import type { AccountsProvidersModule } from './accountsProvidersModule.ts';

export interface WatcherManagedEntry {
  readonly backend: RunningBackend;
  readonly profileSignature: string;
  readonly pinnedChannel?: BackendChannelBinding;
}

export interface SettingsWatcherDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly applyLocale: () => void;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly fallbackBackendId: () => string;
  readonly resolveBackendId: (rawId: string | undefined) => string;
  readonly getDefaultBackendId: () => string;
  readonly setDefaultBackendId: (id: string) => void;
  readonly setTargetBackendId: (id: string) => void;
  readonly persistBackendKeys: (id: string) => Promise<void>;
  readonly persistDefaultBackend: (id: string) => Promise<void>;
  readonly getActive: () => WatcherManagedEntry | undefined;
  readonly setActive: (entry: WatcherManagedEntry | undefined) => void;
  readonly getCurrentBackend: () => RunningBackend | undefined;
  readonly managedBackends: Map<string, WatcherManagedEntry>;
  readonly worktreeBackends: Map<string, WatcherManagedEntry>;
  readonly getAllLiveManagedBackends: () => readonly WatcherManagedEntry[];
  readonly isBackendRunningTurn: (entry: WatcherManagedEntry) => boolean;
  readonly isUnifiedTabsRestored: () => boolean;
  readonly unifiedTabs: UnifiedTabsModel;
  readonly isAnyClientVisible: () => boolean;
  readonly enqueueBackendTransition: (task: () => Promise<void>) => Promise<void>;
  readonly stopAndDeleteManagedBackend: (id: string) => Promise<void>;
  readonly activateBackend: (id: string, forceReload?: boolean) => Promise<void>;
  readonly selectBackendForCurrentTab: (id: string, persistDefault?: boolean) => Promise<void>;
  readonly checkAvailability: () => Promise<void>;
  readonly clearManagedOverride?: (id: string) => void;
  readonly isQuotaFetchEnabled: () => boolean;
  readonly readPreferences: () => PreferencesState;
  readonly readAppearance: () => AppearanceState;
  readonly filterSessionsForBackend: (
    backendId: string,
    sessions: readonly SessionListItem[],
    activeSessionId?: string,
  ) => readonly SessionListItem[];
  readonly pushBackends: () => void;
  readonly pushUnifiedTabs: () => void;
  readonly pushProjects: () => void;
  readonly pushExtensions: () => void;
  readonly reloadActiveIfExtensionsChanged: () => void;
  readonly onOrchestrationChanged?: () => void;
  readonly onKeepAwakeChanged?: () => void;
  readonly updateStatusBar: () => void;
  readonly syncManagedBackendsForChannelChange: (onlyBackendId?: string) => void;
  readonly getHub: () => WorkbenchHub | undefined;
  readonly accountsProviders: AccountsProvidersModule;
}

const RUNTIME_SETTING_NOTICES: readonly (readonly [string, string])[] = [
  ['dsh', 'dsh 运行时设置已修改，执行「Halo：重启智能体」后生效'],
  ['zcode', 'ZCode 运行时设置已修改，执行「Halo：重启智能体」后生效'],
  ['claude', 'Claude Code 运行时设置已修改，执行「Halo：重启智能体」后生效'],
  ['pi', 'Pi 运行时设置已修改，执行「Halo：重启智能体」后生效'],
  ['codex', 'Codex 运行时设置已修改，执行「Halo：重启智能体」后生效'],
  ['codebuddy', 'CodeBuddy 运行时设置已修改，执行「Halo：重启智能体」后生效'],
];

const UI_APPEARANCE_KEYS = [
  'ui.theme',
  'ui.preset',
  'ui.highContrast',
  'ui.motion',
  'ui.fontSize',
  'ui.fontFamily',
  'ui.lineHeight',
  'ui.paragraphSpacing',
  'ui.contentWidth',
  'ui.codeFontFamily',
  'ui.terminalFontSize',
  'ui.terminalLineHeight',
] as const;

export function registerHostSettingsWatcher(deps: SettingsWatcherDeps): () => void {
  const { platform, post, log, accountsProviders } = deps;

  return platform.settings.onDidChange((changedKeys) => {
    const affects = (prefix: string): boolean => {
      if (changedKeys.has('*') || changedKeys.has(prefix)) return true;
      const dot = `${prefix}.`;
      for (const k of changedKeys) {
        if (k.startsWith(dot) || prefix.startsWith(`${k}.`)) return true;
      }
      return false;
    };
    const chat = deps.getCurrentBackend()?.controller;
    const pushPreferences = (): void => {
      if (chat) chat.preferencesChanged();
      else post({ type: 'preferences', payload: deps.readPreferences() });
    };

    for (const [key, notice] of RUNTIME_SETTING_NOTICES) {
      if (affects(key)) {
        log(notice);
        pushPreferences();
      }
    }

    if (affects('defaultBackend')) {
      const configured = platform.settings.get<string>('defaultBackend', '').trim();
      if (configured) {
        const resolved = deps.resolveBackendId(configured);
        if (resolved !== deps.getDefaultBackendId()) {
          deps.setDefaultBackendId(resolved);
          void deps.persistBackendKeys(resolved);
          if (resolved !== deps.getActive()?.backend.profile.id) {
            void deps.selectBackendForCurrentTab(resolved, false);
          } else {
            deps.pushBackends();
          }
        }
      }
    }

    if (affects('backends')) {
      const currentProfiles = deps.getProfiles();
      const byId = new Map(currentProfiles.map((p) => [p.id, p]));
      if (!byId.has(deps.getDefaultBackendId())) {
        const nextDefault = deps.fallbackBackendId();
        deps.setDefaultBackendId(nextDefault);
        void deps.persistDefaultBackend(nextDefault);
      }
      if (deps.isUnifiedTabsRestored()) {
        for (const tab of [...deps.unifiedTabs.items]) {
          if (!byId.has(tab.backendId)) {
            deps.unifiedTabs.removeBackend(tab.backendId, deps.getDefaultBackendId());
          }
        }
      }
      for (const [id, entry] of [...deps.managedBackends.entries()]) {
        const updated = byId.get(id);
        if (!updated) {
          if (id === deps.getActive()?.backend.profile.id) {
            void deps.enqueueBackendTransition(async () => {
              await deps.stopAndDeleteManagedBackend(id);
              await deps.activateBackend(deps.getDefaultBackendId());
            });
          } else {
            void deps.enqueueBackendTransition(async () => {
              await deps.stopAndDeleteManagedBackend(id);
              deps.pushBackends();
              deps.pushUnifiedTabs();
            });
          }
          continue;
        }
        if (JSON.stringify(updated) !== entry.profileSignature) {
          if (deps.isBackendRunningTurn(entry)) continue;
          void deps.enqueueBackendTransition(async () => {
            const current = deps.managedBackends.get(id);
            if (!current || deps.isBackendRunningTurn(current)) return;
            if (deps.getActive() === current) {
              deps.setTargetBackendId(updated.id);
              await deps.activateBackend(updated.id, true);
            } else {
              await deps.stopAndDeleteManagedBackend(id);
              deps.pushBackends();
            }
          });
        }
      }
      for (const [poolKey, entry] of [...deps.worktreeBackends.entries()]) {
        const id = entry.backend.profile.id;
        const updated = byId.get(id);
        if (!updated || (JSON.stringify(updated) !== entry.profileSignature && !deps.isBackendRunningTurn(entry))) {
          void deps.enqueueBackendTransition(async () => {
            const current = deps.worktreeBackends.get(poolKey);
            if (!current || (updated && deps.isBackendRunningTurn(current))) return;
            deps.worktreeBackends.delete(poolKey);
            if (deps.getActive() === current) deps.setActive(undefined);
            await current.backend.stop().catch((error: unknown) => log(`停止并行底层失败：${String(error)}`));
            deps.pushBackends();
          });
        }
      }
      deps.pushBackends();
      deps.pushUnifiedTabs();
      void deps.checkAvailability();
    }

    const pathSettings: readonly (readonly [string, string])[] = [
      ['dsh.path', 'dsh'],
      ['zcode.path', 'zcode'],
      ['claude.path', 'claude'],
      ['pi.path', 'pi'],
      ['codex.path', 'codex'],
      ['codebuddy.path', 'codebuddy'],
    ];
    let anyPathAffected = false;
    for (const [settingKey, backendId] of pathSettings) {
      if (affects(settingKey)) {
        anyPathAffected = true;
        deps.clearManagedOverride?.(backendId);
      }
    }
    if (anyPathAffected) {
      void deps.checkAvailability();
    }

    if (affects('context')) {
      chat?.workspaceChanged();
      pushPreferences();
    }

    if (UI_APPEARANCE_KEYS.some((key) => affects(key))) {
      if (chat) chat.appearanceChanged();
      else post({ type: 'appearance', payload: deps.readAppearance() });
    }

    if (affects('ui.showTurnChanges')) {
      chat?.workspaceChanged();
      pushPreferences();
    }

    if (affects('quota.enabled')) {
      if (!deps.isQuotaFetchEnabled()) {
        accountsProviders.clearAccountQuotaCache();
      }
      accountsProviders.pushAccounts();
      pushPreferences();
    }

    if (affects('sessions') || affects('sessions.expirationDays')) {
      pushPreferences();
      const active = deps.getActive();
      if (active && deps.isAnyClientVisible()) {
        const snap = active.backend.controller.peekSnapshot?.() ?? active.backend.controller.snapshot();
        post({
          type: 'sessions',
          payload: deps.filterSessionsForBackend(active.backend.profile.id, snap.sessions, snap.session.id),
        });
      }
      deps.getHub()?.pushNow();
    }

    if (affects('notifications') || affects('backendTrace') || affects('schedules') || affects('chatCommands')) {
      pushPreferences();
    }

    if (affects('orchestration')) {
      pushPreferences();
      deps.onOrchestrationChanged?.();
    }

    if (affects('power') || affects('power.keepAwakeWhileRunning')) {
      pushPreferences();
      deps.onKeepAwakeChanged?.();
    }

    if (affects('projects')) {
      deps.pushProjects();
    }

    if (affects('mcpServers')) {
      deps.pushExtensions();
      deps.reloadActiveIfExtensionsChanged();
    }

    if (affects('providers') || affects('protocolGateway') || affects('accounts') || affects('backendChannels')) {
      void (async () => {
        if (accountsProviders.readProtocolGatewayEnabled()) {
          await accountsProviders.providerProxy
            .ensureStarted()
            .catch((err: unknown) => log(`启动本地协议转换网关失败：${String(err)}`));
        } else if (!accountsProviders.hasAnyProviderUsingBackend()) {
          await accountsProviders.providerProxy.dispose();
        }
        await accountsProviders.refreshProviderSecretFlags();
        accountsProviders.pushProviders();
        accountsProviders.pushAccounts();
        deps.syncManagedBackendsForChannelChange();
      })();
    }

    if (affects('ui.language')) {
      deps.applyLocale();
      if (chat) chat.localeChanged();
      else post({ type: 'locale', payload: getLocale() });
      pushPreferences();
      deps.pushBackends();
      deps.pushUnifiedTabs();
      deps.updateStatusBar();
    }
  });
}
