import { basename } from 'node:path';
import type {
  DiscoveredGitSkill,
  ExtensionsState,
  HostToWebview,
  InstalledSkillView,
  McpImportCandidate,
  McpMarketState,
  McpServerConfig,
  McpServerStatusView,
  PluginsState,
  SkillImportCandidate,
  SkillMarketState,
  WebviewToHost,
} from '@harness-deck/shared';
import type { BackendProfile } from '../../backend/types.ts';
import { buildBuiltinBrowserMcpConfig } from '../../browser/BrowserMcpServer.ts';
import { buildBuiltinCircleMcpConfig } from '../../circle/CircleMcpServer.ts';
import { buildBuiltinAgentsMcpConfig } from '../../orchestration/AgentOrchestrationMcpServer.ts';
import {
  fetchMcpMarketDetail,
  fetchOnlineMcpMarket,
  fetchOnlineSkillMarket,
  fetchSkillMarketDetail,
} from '../../extensions/marketService.ts';
import { parseMcpConfigFileContent, scanAgentMcpConfigs } from '../../extensions/mcpImporter.ts';
import {
  McpOAuthStore,
  startMcpLoopbackOAuth,
  type LoopbackMcpOAuthHandle,
} from '../../extensions/mcpOAuth.ts';
import { probeMcpServer } from '../../extensions/mcpProber.ts';
import {
  backendExtensionsSignature,
  deleteMcpServerSetting,
  importMcpServersSetting,
  normalizeMcpId,
  parseMcpServersSetting,
  toggleMcpServerSetting,
  upsertMcpServerSetting,
} from '../../extensions/mcpService.ts';
import {
  deleteInstalledSkill,
  importLocalSkills,
  installSkillsFromGit,
  loadInstalledSkills,
  scanAgentSkills,
  scanLocalSkillDirectory,
  scanSkillsFromGit,
  syncInstalledSkill,
  updateSkillEntry,
} from '../../extensions/skillService.ts';
import { t } from '../../i18n.ts';
import { createProxyAwareFetch } from '../../providers/proxyFetch.ts';
import { safeProfile } from '../../runtime/launch.ts';
import type { HostPlatform } from '../HostPlatform.ts';

const MCP_PROBE_CONCURRENCY = 4;

export interface ExtensionsModuleDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly getWorkspacePath: () => string;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly writeSetting: (section: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly isBrowserAiEnabled: () => boolean;
  readonly getBrowserMcpInfo: () => { readonly url?: string; readonly token: string; readonly bridgeScriptPath?: string };
  readonly isOrchestrationEnabled?: () => boolean;
  readonly getAgentsMcpInfo?: () => { readonly url?: string; readonly token: string; readonly bridgeScriptPath?: string };
  readonly isCircleEnabled?: () => boolean;
  readonly getCircleMcpInfo?: () => { readonly url?: string; readonly token: string; readonly bridgeScriptPath?: string };
  readonly getPluginsState?: () => PluginsState;
  readonly notifyExtensionsChanged: (state: ExtensionsState) => void;
  readonly reloadActiveIfExtensionsChanged: () => void;
  readonly isDisposed: () => boolean;
  readonly fetchImpl?: typeof fetch;
}

export interface ExtensionsModule {
  readonly initialSkillsLoaded: Promise<void>;
  readonly getInstalledSkills: () => readonly InstalledSkillView[];
  readonly readMcpServers: () => readonly McpServerConfig[];
  readonly readEffectiveMcpServers: () => readonly McpServerConfig[];
  readonly resolveMcpServersForLaunch: () => Promise<readonly McpServerConfig[]>;
  readonly getState: () => ExtensionsState;
  readonly push: () => void;
  readonly signatureFor: (backendId: string) => string;
  readonly cancelActiveOAuth: () => void;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => void;
}

export function createExtensionsModule(deps: ExtensionsModuleDeps): ExtensionsModule {
  const { platform, storageRoot, post, log } = deps;

  let installedSkills: InstalledSkillView[] = [];
  const skillBusy = new Map<string, 'updating' | 'removing'>();
  let skillsInstalling = false;
  let skillsScanning = false;
  let skillsScanned:
    | { readonly repoUrl: string; readonly ref?: string; readonly skills: readonly DiscoveredGitSkill[] }
    | undefined;
  let skillsScanningImport = false;
  let skillImportCandidates: readonly SkillImportCandidate[] | undefined;
  let skillScannedSources: readonly string[] | undefined;
  let skillsError: string | undefined;

  const readMcpServers = (): readonly McpServerConfig[] =>
    parseMcpServersSetting(platform.settings.get<unknown>('mcpServers', []));

  const readEffectiveMcpServers = (): readonly McpServerConfig[] => {
    const userServers = readMcpServers();
    const browserMcp = deps.getBrowserMcpInfo();
    const agentsMcp = deps.getAgentsMcpInfo?.();
    const circleMcp = deps.getCircleMcpInfo?.();
    const includeBrowser = deps.isBrowserAiEnabled() && Boolean(browserMcp.url);
    const includeAgents = (deps.isOrchestrationEnabled?.() ?? false) && Boolean(agentsMcp?.url);
    const includeCircle = (deps.isCircleEnabled?.() ?? false) && Boolean(circleMcp?.url);
    if (!includeBrowser && !includeAgents && !includeCircle) return userServers;
    const allAgents = deps.getProfiles().map((p) => p.id);
    const builtins: McpServerConfig[] = [];
    if (includeBrowser && browserMcp.url) {
      builtins.push(
        buildBuiltinBrowserMcpConfig({
          mcpUrl: browserMcp.url,
          token: browserMcp.token,
          ...(browserMcp.bridgeScriptPath ? { bridgeScriptPath: browserMcp.bridgeScriptPath } : {}),
          agents: allAgents,
        }),
      );
    }
    if (includeAgents && agentsMcp?.url) {
      builtins.push(
        buildBuiltinAgentsMcpConfig({
          mcpUrl: agentsMcp.url,
          token: agentsMcp.token,
          ...(agentsMcp.bridgeScriptPath ? { bridgeScriptPath: agentsMcp.bridgeScriptPath } : {}),
          agents: allAgents,
        }),
      );
    }
    if (includeCircle && circleMcp?.url) {
      builtins.push(
        buildBuiltinCircleMcpConfig({
          mcpUrl: circleMcp.url,
          token: circleMcp.token,
          ...(circleMcp.bridgeScriptPath ? { bridgeScriptPath: circleMcp.bridgeScriptPath } : {}),
          agents: allAgents,
        }),
      );
    }
    return [...userServers, ...builtins];
  };

  let mcpScanningImport = false;
  let mcpImportCandidates: readonly McpImportCandidate[] | undefined;
  let mcpScannedSources: readonly string[] | undefined;
  let skillMarket: SkillMarketState | undefined;
  let skillMarketSeq = 0;
  let mcpMarket: McpMarketState | undefined;
  let mcpMarketSeq = 0;
  const mcpStatuses = new Map<string, McpServerStatusView>();
  const mcpProbeSeq = new Map<string, number>();
  const mcpOAuthStore = new McpOAuthStore(platform.secrets);
  let mcpOAuthRevision = 0;
  let mcpOAuthProgress:
    | {
        readonly serverId: string;
        readonly phase: 'discovering' | 'waiting_browser' | 'exchanging' | 'done' | 'error';
        readonly authUrl?: string;
        readonly error?: string;
      }
    | undefined;
  let activeMcpOAuth: { readonly serverId: string; readonly handle: LoopbackMcpOAuthHandle } | undefined;

  const resolveMcpServersForLaunch = async (): Promise<readonly McpServerConfig[]> => {
    const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
    return mcpOAuthStore.applyToServers(readEffectiveMcpServers(), fetchImpl);
  };

  const getState = (): ExtensionsState => {
    const servers = readMcpServers();
    const validIds = new Set(servers.map((s) => s.id));
    const statuses: Record<string, McpServerStatusView> = {};
    for (const s of servers) {
      const existing = mcpStatuses.get(s.id);
      const oauth = mcpOAuthStore.getSummary(s.id);
      if (existing || oauth) {
        statuses[s.id] = {
          ...(existing ?? { status: 'idle' }),
          ...(oauth
            ? {
                oauthAuthorized: true,
                ...(oauth.expiresAt !== undefined ? { oauthExpiresAt: oauth.expiresAt } : {}),
                ...(oauth.scope ? { oauthScope: oauth.scope } : {}),
              }
            : {}),
        };
      }
    }
    for (const [id, status] of mcpStatuses.entries()) {
      if (validIds.has(id) && !statuses[id]) statuses[id] = status;
    }
    return {
      skills: {
        items: installedSkills.map((s) => {
          const busy = skillBusy.get(s.id);
          return busy ? { ...s, busy } : s;
        }),
        ...(skillsInstalling ? { installing: true } : {}),
        ...(skillsScanning ? { scanning: true } : {}),
        ...(skillsScanned ? { scanned: skillsScanned } : {}),
        ...(skillsScanningImport ? { scanningImport: true } : {}),
        ...(skillImportCandidates !== undefined ? { importCandidates: skillImportCandidates } : {}),
        ...(skillScannedSources !== undefined ? { scannedSources: skillScannedSources } : {}),
        ...(skillMarket ? { market: skillMarket } : {}),
        ...(skillsError ? { error: skillsError } : {}),
      },
      mcp: {
        servers,
        ...(Object.keys(statuses).length > 0 ? { statuses } : {}),
        ...(mcpOAuthProgress ? { oauthProgress: mcpOAuthProgress } : {}),
        ...(mcpScanningImport ? { scanningImport: true } : {}),
        ...(mcpImportCandidates !== undefined ? { importCandidates: mcpImportCandidates } : {}),
        ...(mcpScannedSources !== undefined ? { scannedSources: mcpScannedSources } : {}),
        ...(mcpMarket ? { market: mcpMarket } : {}),
      },
      ...(deps.getPluginsState ? { plugins: deps.getPluginsState() } : {}),
    };
  };

  const push = (): void => {
    deps.notifyExtensionsChanged(getState());
  };

  const probeOneMcpServer = async (server: McpServerConfig): Promise<void> => {
    const seq = (mcpProbeSeq.get(server.id) ?? 0) + 1;
    mcpProbeSeq.set(server.id, seq);
    const prev = mcpStatuses.get(server.id);
    mcpStatuses.set(server.id, {
      ...(prev?.tools ? { tools: prev.tools } : {}),
      ...(prev?.serverInfo ? { serverInfo: prev.serverInfo } : {}),
      status: 'connecting',
    });
    push();
    if (server.transport === 'stdio' && !platform.isWorkspaceTrusted()) {
      if (mcpProbeSeq.get(server.id) !== seq) return;
      mcpStatuses.set(server.id, {
        status: 'error',
        error: t('mcp.probeUntrusted'),
        checkedAt: Date.now(),
      });
      push();
      return;
    }
    const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
    const [effectiveServer] = await mcpOAuthStore.applyToServers([server], fetchImpl);
    const res = await probeMcpServer(effectiveServer ?? server, {
      fetchImpl,
      cwd: deps.getWorkspacePath(),
      env: deps.processEnv(),
    });
    if (mcpProbeSeq.get(server.id) !== seq) return;
    mcpStatuses.set(server.id, res);
    push();
  };

  const probeMcpServerBatch = (servers: readonly McpServerConfig[]): void => {
    const queue = servers.filter((s) => s.enabled && mcpStatuses.get(s.id)?.status !== 'connecting');
    if (queue.length === 0) return;
    let cursor = 0;
    const workerCount = Math.min(MCP_PROBE_CONCURRENCY, queue.length);
    for (let i = 0; i < workerCount; i += 1) {
      void (async () => {
        while (cursor < queue.length) {
          const next = queue[cursor++];
          if (!next) break;
          await probeOneMcpServer(next);
        }
      })();
    }
  };

  void mcpOAuthStore
    .hydrateSummaries(readMcpServers().map((s) => s.id))
    .then(() => {
      push();
    })
    .catch(() => undefined);

  const initialSkillsLoaded = loadInstalledSkills(storageRoot)
    .then((loaded) => {
      if (deps.isDisposed()) return;
      installedSkills = loaded;
      deps.reloadActiveIfExtensionsChanged();
      push();
    })
    .catch((error: unknown) => {
      log(`读取已安装技能失败：${error instanceof Error ? error.message : String(error)}`);
    });

  const signatureFor = (backendId: string): string =>
    JSON.stringify({
      base: backendExtensionsSignature(backendId, installedSkills, readMcpServers()),
      browserAiEnabled: deps.isBrowserAiEnabled(),
      orchestrationEnabled: deps.isOrchestrationEnabled?.() ?? false,
      mcpOAuthRevision,
    });

  const cancelActiveOAuth = (): void => {
    activeMcpOAuth?.handle.cancel();
    activeMcpOAuth = undefined;
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    const workspacePath = deps.getWorkspacePath();

    if (message.type === 'scanGitSkills') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        if (skillsScanning) return;
        skillsScanning = true;
        skillsError = undefined;
        push();
        try {
          skillsScanned = await scanSkillsFromGit({
            repoUrl: message.payload.repoUrl,
            ...(message.payload.ref ? { ref: message.payload.ref } : {}),
            ...(message.payload.subpath ? { subpath: message.payload.subpath } : {}),
            env: deps.processEnv(),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          skillsError = msg;
          post({ type: 'toast', payload: { level: 'error', text: t('skills.scanFailed', msg) } });
        } finally {
          skillsScanning = false;
          push();
        }
      })();
      return true;
    }

    if (message.type === 'installGitSkills') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        if (skillsInstalling) return;
        skillsInstalling = true;
        skillsError = undefined;
        push();
        try {
          const res = await installSkillsFromGit({
            storageRoot,
            repoUrl: message.payload.repoUrl,
            ...(message.payload.ref ? { ref: message.payload.ref } : {}),
            ...(message.payload.subpath ? { subpath: message.payload.subpath } : {}),
            ...(message.payload.selectedSubpaths ? { selectedSubpaths: message.payload.selectedSubpaths } : {}),
            ...(message.payload.agents ? { agents: message.payload.agents } : {}),
            env: deps.processEnv(),
          });
          installedSkills = res.all;
          skillsScanned = undefined;
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: t('skills.installOk', res.installed.length, res.installed.map((s) => s.name).join(', ')),
            },
          });
          deps.reloadActiveIfExtensionsChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          skillsError = msg;
          post({ type: 'toast', payload: { level: 'error', text: t('skills.installFailed', msg) } });
        } finally {
          skillsInstalling = false;
          push();
        }
      })();
      return true;
    }

    if (message.type === 'updateSkill') {
      void (async () => {
        installedSkills = await updateSkillEntry({
          storageRoot,
          id: message.payload.id,
          ...(message.payload.enabled !== undefined ? { enabled: message.payload.enabled } : {}),
          ...(message.payload.agents !== undefined ? { agents: message.payload.agents } : {}),
        });
        push();
        deps.reloadActiveIfExtensionsChanged();
      })();
      return true;
    }

    if (message.type === 'syncSkill') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        const id = message.payload.id;
        if (skillBusy.has(id)) return;
        skillBusy.set(id, 'updating');
        push();
        try {
          installedSkills = await syncInstalledSkill({
            storageRoot,
            id,
            env: deps.processEnv(),
          });
          const updated = installedSkills.find((s) => s.id === id);
          post({
            type: 'toast',
            payload: { level: 'info', text: t('skills.syncOk', updated?.name ?? id) },
          });
          deps.reloadActiveIfExtensionsChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          post({ type: 'toast', payload: { level: 'error', text: t('skills.syncFailed', msg) } });
        } finally {
          skillBusy.delete(id);
          push();
        }
      })();
      return true;
    }

    if (message.type === 'deleteSkill') {
      void (async () => {
        const id = message.payload.id;
        const oldName = installedSkills.find((s) => s.id === id)?.name ?? id;
        installedSkills = await deleteInstalledSkill(storageRoot, id);
        push();
        post({ type: 'toast', payload: { level: 'info', text: t('skills.deleted', oldName) } });
        deps.reloadActiveIfExtensionsChanged();
      })();
      return true;
    }

    if (message.type === 'scanAgentSkills') {
      void (async () => {
        if (skillsScanningImport) return;
        skillsScanningImport = true;
        push();
        try {
          const existingIds = new Set(installedSkills.map((s) => s.id));
          const scanned = await scanAgentSkills({ workspacePath, storageRoot, existingIds });
          skillImportCandidates = scanned.items;
          skillScannedSources = scanned.scannedSources;
        } finally {
          skillsScanningImport = false;
          push();
        }
      })();
      return true;
    }

    if (message.type === 'pickLocalSkillDir') {
      void (async () => {
        const picked = await platform.pickOpenDialog({
          canSelectMany: false,
          canSelectFiles: false,
          canSelectFolders: true,
          defaultPath: workspacePath,
          title: t('skills.pickDirTitle'),
        });
        const folderPath = picked[0];
        if (!folderPath) return;
        const existingIds = new Set(installedSkills.map((s) => s.id));
        const fromDir = await scanLocalSkillDirectory(folderPath, existingIds).catch(() => []);
        if (fromDir.length === 0) {
          post({ type: 'toast', payload: { level: 'info', text: t('skills.noSkillsInDir') } });
          return;
        }
        const prev = skillImportCandidates ?? [];
        const newKeys = new Set(fromDir.map((item) => item.key));
        skillImportCandidates = [...fromDir, ...prev.filter((item) => !newKeys.has(item.key))];
        skillScannedSources = [...new Set([...(skillScannedSources ?? []), folderPath])];
        push();
      })();
      return true;
    }

    if (message.type === 'importLocalSkills') {
      void (async () => {
        if (!platform.isWorkspaceTrusted()) {
          post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
          return;
        }
        if (skillsInstalling) return;
        skillsInstalling = true;
        skillsError = undefined;
        push();
        try {
          const res = await importLocalSkills({
            storageRoot,
            skills: message.payload.skills,
            ...(message.payload.agents ? { agents: message.payload.agents } : {}),
          });
          installedSkills = res.all;
          skillImportCandidates = undefined;
          post({
            type: 'toast',
            payload: {
              level: 'info',
              text: t('skills.imported', res.installed.length, res.installed.map((s) => s.name).join(', ')),
            },
          });
          deps.reloadActiveIfExtensionsChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          skillsError = msg;
          post({ type: 'toast', payload: { level: 'error', text: t('skills.importFailed', msg) } });
        } finally {
          skillsInstalling = false;
          push();
        }
      })();
      return true;
    }

    if (message.type === 'upsertMcpServer') {
      void (async () => {
        const next = upsertMcpServerSetting(platform.settings.get<unknown>('mcpServers', []), message.payload);
        await deps.writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        const savedId = normalizeMcpId(message.payload.id?.trim() || message.payload.name);
        mcpProbeSeq.set(savedId, (mcpProbeSeq.get(savedId) ?? 0) + 1);
        mcpStatuses.delete(savedId);
        push();
        post({ type: 'toast', payload: { level: 'info', text: t('mcp.saved', message.payload.name) } });
        deps.reloadActiveIfExtensionsChanged();
        const savedServer = readMcpServers().find((s) => s.id === savedId);
        if (savedServer?.enabled) {
          void probeOneMcpServer(savedServer);
        }
      })();
      return true;
    }

    if (message.type === 'toggleMcpServer') {
      void (async () => {
        const next = toggleMcpServerSetting(platform.settings.get<unknown>('mcpServers', []), message.payload);
        await deps.writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        if (message.payload.enabled === false) {
          mcpProbeSeq.set(message.payload.id, (mcpProbeSeq.get(message.payload.id) ?? 0) + 1);
          mcpStatuses.delete(message.payload.id);
        }
        push();
        deps.reloadActiveIfExtensionsChanged();
        if (message.payload.enabled === true) {
          const target = readMcpServers().find((s) => s.id === message.payload.id);
          if (target) void probeOneMcpServer(target);
        }
      })();
      return true;
    }

    if (message.type === 'deleteMcpServer') {
      void (async () => {
        const id = message.payload.id;
        const oldName = readMcpServers().find((s) => s.id === id)?.name ?? id;
        const next = deleteMcpServerSetting(platform.settings.get<unknown>('mcpServers', []), id);
        await deps.writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        if (activeMcpOAuth?.serverId === id) {
          activeMcpOAuth.handle.cancel();
          activeMcpOAuth = undefined;
        }
        if (mcpOAuthProgress?.serverId === id) {
          mcpOAuthProgress = undefined;
        }
        await mcpOAuthStore.delete(id);
        mcpOAuthRevision += 1;
        mcpProbeSeq.set(id, (mcpProbeSeq.get(id) ?? 0) + 1);
        mcpStatuses.delete(id);
        push();
        post({ type: 'toast', payload: { level: 'info', text: t('mcp.deleted', oldName) } });
        deps.reloadActiveIfExtensionsChanged();
      })();
      return true;
    }

    if (message.type === 'probeMcpServers') {
      const servers = readMcpServers();
      const targetId = message.payload.id;
      if (targetId) {
        const target = servers.find((s) => s.id === targetId);
        if (target) void probeOneMcpServer(target);
      } else {
        probeMcpServerBatch(servers);
      }
      return true;
    }

    if (message.type === 'startMcpOAuth') {
      void (async () => {
        const server = readMcpServers().find((s) => s.id === message.payload.id);
        if (!server || server.transport === 'stdio' || !server.url) {
          post({ type: 'toast', payload: { level: 'error', text: t('mcp.oauthUnsupported') } });
          return;
        }
        activeMcpOAuth?.handle.cancel();
        const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const wwwAuthenticate = mcpStatuses.get(server.id)?.authChallenge;
        mcpOAuthProgress = { serverId: server.id, phase: 'discovering' };
        push();

        const handle = startMcpLoopbackOAuth({
          serverName: server.name,
          serverUrl: server.url,
          wwwAuthenticate,
          clientId: message.payload.clientId,
          scopes: message.payload.scopes,
          fetchImpl,
          onPhase: (phase, authUrl) => {
            mcpOAuthProgress = {
              serverId: server.id,
              phase,
              ...(authUrl ? { authUrl } : {}),
            };
            push();
            if (phase === 'waiting_browser' && authUrl) {
              void platform.openExternal(authUrl);
            }
          },
        });
        activeMcpOAuth = { serverId: server.id, handle };
        try {
          const token = await handle.promise;
          await mcpOAuthStore.save(server.id, token);
          mcpOAuthRevision += 1;
          mcpOAuthProgress = undefined;
          if (activeMcpOAuth?.serverId === server.id) activeMcpOAuth = undefined;
          push();
          post({ type: 'toast', payload: { level: 'info', text: t('mcp.oauthSuccess', server.name) } });
          deps.reloadActiveIfExtensionsChanged();
          void probeOneMcpServer(server);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (activeMcpOAuth?.serverId === server.id) activeMcpOAuth = undefined;
          mcpOAuthProgress = msg.includes('cancelled')
            ? undefined
            : { serverId: server.id, phase: 'error', error: msg };
          push();
          if (!msg.includes('cancelled')) {
            post({ type: 'toast', payload: { level: 'error', text: t('mcp.oauthFailed', server.name, msg) } });
          }
        }
      })();
      return true;
    }

    if (message.type === 'cancelMcpOAuth') {
      if (activeMcpOAuth && activeMcpOAuth.serverId === message.payload.id) {
        activeMcpOAuth.handle.cancel();
        activeMcpOAuth = undefined;
      }
      if (mcpOAuthProgress?.serverId === message.payload.id) {
        mcpOAuthProgress = undefined;
        push();
      }
      return true;
    }

    if (message.type === 'revokeMcpOAuth') {
      void (async () => {
        const id = message.payload.id;
        const server = readMcpServers().find((s) => s.id === id);
        await mcpOAuthStore.delete(id);
        mcpOAuthRevision += 1;
        mcpStatuses.delete(id);
        push();
        post({ type: 'toast', payload: { level: 'info', text: t('mcp.oauthRevoked', server?.name ?? id) } });
        deps.reloadActiveIfExtensionsChanged();
        if (server?.enabled) void probeOneMcpServer(server);
      })();
      return true;
    }

    if (message.type === 'scanAgentMcpConfigs') {
      void (async () => {
        if (mcpScanningImport) return;
        mcpScanningImport = true;
        push();
        try {
          const existingIds = new Set(readMcpServers().map((s) => s.id));
          const scanned = await scanAgentMcpConfigs({
            workspacePath,
            dshProfile: safeProfile(platform.settings.get<string>('dsh.profile', 'web') || 'web'),
            existingIds,
          });
          mcpImportCandidates = scanned.items;
          mcpScannedSources = scanned.scannedSources;
        } finally {
          mcpScanningImport = false;
          push();
        }
      })();
      return true;
    }

    if (message.type === 'pickMcpConfigFile') {
      void (async () => {
        const picked = await platform.pickOpenDialog({
          canSelectMany: false,
          canSelectFiles: true,
          canSelectFolders: false,
          defaultPath: workspacePath,
          title: t('mcp.pickConfigTitle'),
          filters: { 'MCP Config': ['json', 'jsonc', 'toml', 'yaml', 'yml'] },
        });
        const filePath = picked[0];
        if (!filePath) return;
        const content = await platform.workbench.readFile(filePath);
        if (!content) return;
        const parsed = parseMcpConfigFileContent(content, filePath, workspacePath);
        if (parsed.length === 0) {
          post({ type: 'toast', payload: { level: 'info', text: t('mcp.noServersInFile') } });
          return;
        }
        const existingIds = new Set(readMcpServers().map((s) => s.id));
        const fromFile: McpImportCandidate[] = parsed.map((server) => ({
          key: `file:${filePath}:${server.name}`,
          ...server,
          sourceAgentId: 'file',
          sourceAgentName: basename(filePath),
          sourcePath: filePath,
          ...(existingIds.has(normalizeMcpId(server.name)) ? { conflict: true } : {}),
        }));
        const prev = mcpImportCandidates ?? [];
        const prevKeys = new Set(fromFile.map((item) => item.key));
        mcpImportCandidates = [...fromFile, ...prev.filter((item) => !prevKeys.has(item.key))];
        mcpScannedSources = [...new Set([...(mcpScannedSources ?? []), filePath])];
        push();
      })();
      return true;
    }

    if (message.type === 'fetchSkillMarket') {
      void (async () => {
        const seq = ++skillMarketSeq;
        const sort = message.payload.sort ?? skillMarket?.sort ?? 'all-time';
        const page = message.payload.page ?? 0;
        const query = message.payload.query?.trim() || undefined;
        const isAppendPage = !query && page > 0 && skillMarket?.source === 'online' && (skillMarket.sort ?? 'all-time') === sort;
        const baseItems = skillMarket?.items ?? [];
        skillMarket = {
          items: baseItems,
          source: skillMarket?.source ?? 'fallback',
          loading: true,
          sort,
          page: isAppendPage ? (skillMarket?.page ?? 0) : page,
          ...(query ? { query } : {}),
          ...(skillMarket?.total !== undefined && isAppendPage ? { total: skillMarket.total } : {}),
          ...(skillMarket?.hasMore !== undefined && isAppendPage ? { hasMore: skillMarket.hasMore } : {}),
          ...(skillMarket?.updatedAt ? { updatedAt: skillMarket.updatedAt } : {}),
        };
        push();
        const next = await fetchOnlineSkillMarket({
          query,
          sort,
          page,
          force: message.payload.force,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        if (seq !== skillMarketSeq) return;
        if (next.source === 'fallback' && next.error) {
          log(`在线技能市场请求失败，已回退离线精选：${next.error}`);
        }
        if (isAppendPage && next.source === 'online') {
          const seen = new Set(baseItems.map((item) => `${item.repo.toLowerCase()}:${(item.skillId ?? item.name).toLowerCase()}`));
          const appended = [...baseItems];
          for (const item of next.items) {
            const key = `${item.repo.toLowerCase()}:${(item.skillId ?? item.name).toLowerCase()}`;
            if (seen.has(key)) continue;
            seen.add(key);
            appended.push(item);
          }
          skillMarket = { ...next, items: appended };
        } else if (isAppendPage && next.source === 'fallback') {
          skillMarket = {
            items: baseItems,
            source: 'online',
            sort,
            page: skillMarket?.page ?? 0,
            ...(skillMarket?.total !== undefined ? { total: skillMarket.total } : {}),
            hasMore: false,
            ...(skillMarket?.updatedAt ? { updatedAt: skillMarket.updatedAt } : {}),
            ...(next.error ? { error: next.error } : {}),
          };
        } else {
          skillMarket = next;
        }
        push();
      })();
      return true;
    }

    if (message.type === 'fetchSkillMarketDetail') {
      void (async () => {
        const detail = await fetchSkillMarketDetail({
          ...message.payload,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        post({ type: 'skillMarketDetail', payload: detail });
      })();
      return true;
    }

    if (message.type === 'fetchMcpMarket') {
      void (async () => {
        const seq = ++mcpMarketSeq;
        const query = message.payload.query?.trim() || undefined;
        const cursor = message.payload.cursor?.trim() || undefined;
        const isAppendPage = Boolean(cursor) && (mcpMarket?.query ?? '') === (query ?? '');
        const baseItems = isAppendPage ? (mcpMarket?.items ?? []) : [];
        mcpMarket = {
          items: isAppendPage ? baseItems : (mcpMarket?.items ?? []),
          source: mcpMarket?.source ?? 'fallback',
          loading: true,
          ...(query ? { query } : {}),
          ...(mcpMarket?.total !== undefined && isAppendPage ? { total: mcpMarket.total } : {}),
          ...(mcpMarket?.nextCursor && isAppendPage ? { nextCursor: mcpMarket.nextCursor } : {}),
          ...(mcpMarket?.hasMore !== undefined && isAppendPage ? { hasMore: mcpMarket.hasMore } : {}),
          ...(mcpMarket?.updatedAt ? { updatedAt: mcpMarket.updatedAt } : {}),
        };
        push();
        const next = await fetchOnlineMcpMarket({
          query,
          cursor,
          force: message.payload.force,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        if (seq !== mcpMarketSeq) return;
        if (next.source === 'fallback' && next.error) {
          log(`在线 MCP 市场请求失败，已回退离线精选：${next.error}`);
        }
        if (isAppendPage && next.source === 'online') {
          const seen = new Set(baseItems.map((item) => item.id.toLowerCase()));
          const appended = [...baseItems];
          for (const item of next.items) {
            const key = item.id.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            appended.push(item);
          }
          mcpMarket = {
            ...next,
            items: appended,
            total: appended.length,
          };
        } else if (isAppendPage && next.source === 'fallback') {
          mcpMarket = {
            items: baseItems,
            source: 'online',
            ...(query ? { query } : {}),
            total: baseItems.length,
            hasMore: false,
            ...(mcpMarket?.updatedAt ? { updatedAt: mcpMarket.updatedAt } : {}),
            ...(next.error ? { error: next.error } : {}),
          };
        } else {
          mcpMarket = next;
        }
        push();
      })();
      return true;
    }

    if (message.type === 'fetchMcpMarketDetail') {
      void (async () => {
        const detail = await fetchMcpMarketDetail({
          ...message.payload,
          getHttpProxy: () => platform.settings.getHttpProxy(),
        });
        post({ type: 'mcpMarketDetail', payload: detail });
      })();
      return true;
    }

    if (message.type === 'importMcpServers') {
      void (async () => {
        const next = importMcpServersSetting(
          platform.settings.get<unknown>('mcpServers', []),
          message.payload.servers,
          message.payload.agents,
        );
        await deps.writeSetting(undefined, 'mcpServers', next.length > 0 ? next : undefined);
        mcpImportCandidates = undefined;
        const importedIds = new Set(message.payload.servers.map((s) => normalizeMcpId(s.name)));
        for (const id of importedIds) {
          mcpProbeSeq.set(id, (mcpProbeSeq.get(id) ?? 0) + 1);
          mcpStatuses.delete(id);
        }
        push();
        post({
          type: 'toast',
          payload: { level: 'info', text: t('mcp.imported', message.payload.servers.length) },
        });
        deps.reloadActiveIfExtensionsChanged();
        probeMcpServerBatch(readMcpServers().filter((s) => importedIds.has(s.id)));
      })();
      return true;
    }

    return false;
  };

  return {
    initialSkillsLoaded,
    getInstalledSkills: () => installedSkills,
    readMcpServers,
    readEffectiveMcpServers,
    resolveMcpServersForLaunch,
    getState,
    push,
    signatureFor,
    cancelActiveOAuth,
    handleMessage,
    dispose: cancelActiveOAuth,
  };
}
