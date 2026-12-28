import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  AccountConfig,
  BackendChannelBinding,
  InstalledSkillView,
  McpServerConfig,
  ProviderConfig,
} from '@harness-deck/shared';
import {
  accountIsolationDir,
  buildAccountIsolationSpec,
  prepareAccountLaunchPatch,
} from '../../accounts/AccountIsolation.ts';
import { prepareCodebuddyOAuthLaunch } from '../../accounts/CodebuddyAuthHandover.ts';
import {
  accountApiKeySecretKey,
  isSystemAccountId,
  systemAccountId,
} from '../../accounts/AccountStore.ts';
import { buildProviderProxyScope } from '../../accounts/SessionIsolationStore.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { buildBrowserSessionScope } from '../../browser/BrowserMcpServer.ts';
import type { SessionIsolationSpec } from '../../daemon/types.ts';
import { prepareBackendLaunch } from '../../extensions/mcpService.ts';
import { BUILTIN_AGENTS_MCP_ID } from '../../orchestration/AgentOrchestrationMcpServer.ts';
import { UnattendedRunner, type UnattendedLaunchContext } from '../../hub/UnattendedRunner.ts';
import type { ProviderProxy } from '../../providers/ProviderProxy.ts';
import {
  prepareAcpProviderRuntime,
  prepareClaudeProviderRuntime,
  prepareCodebuddyProviderRuntime,
  prepareCodexProviderRuntime,
  prepareDshProviderRuntime,
  preparePiProviderRuntime,
  prepareZcodeProviderRuntime,
  writeClaudeProviderSettingsFile,
} from '../../providers/ProviderRuntime.ts';
import { safeProfile } from '../../runtime/launch.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface UnattendedRunnerFactoryDeps {
  readonly platform: HostPlatform;
  readonly storageRoot: string;
  readonly log: (line: string) => void;
  readonly runtimeLog: (line: string, stream: 'stdout' | 'stderr') => void;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly getActiveDshClient: () => ReturnType<NonNullable<RunningBackend['dshClient']>> | undefined;
  readonly ensureBrowserMcpReady: () => Promise<void>;
  readonly ensureAgentsMcpReady?: () => Promise<void>;
  readonly ensureMemoryMcpReady?: () => Promise<void>;
  readonly getInstalledSkills: () => readonly InstalledSkillView[];
  readonly resolveMcpServersForLaunch: () => Promise<readonly McpServerConfig[]>;
  readonly channelFor?: (backendId: string) => BackendChannelBinding;
  readonly effectiveChannelFor: (backendId: string) => BackendChannelBinding;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readAccounts: () => readonly AccountConfig[];
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly providerProxy: ProviderProxy;
  readonly getManagedExecutable?: (id: string) => string | undefined;
  readonly getWorkspacePath?: () => string;
  readonly isBackendRunningTurn?: (backendId: string) => boolean;
  readonly currentSlotOwner?: (backendId: string) => string | undefined;
  readonly setLastActiveCodebuddyAccountId?: (id: string | undefined) => void;
}

type IsolatedUnattendedLaunchContext = UnattendedLaunchContext & {
  readonly isolation?: SessionIsolationSpec;
};

export function createHostUnattendedRunner(deps: UnattendedRunnerFactoryDeps): UnattendedRunner {
  const { platform, storageRoot, log, runtimeLog, processEnv, providerProxy, getManagedExecutable } = deps;

  return new UnattendedRunner({
    getActiveDshClient: deps.getActiveDshClient,
    getDshConfig: () => ({
      configuredPath: getManagedExecutable?.('dsh') || platform.settings.get<string>('dsh.path', ''),
      profile: safeProfile(platform.settings.get<string>('dsh.profile', 'web') || 'web'),
      env: processEnv(),
    }),
    getZcodeConfig: () => ({
      configuredPath: getManagedExecutable?.('zcode') || platform.settings.get<string>('zcode.path', ''),
      env: processEnv(),
    }),
    getClaudeConfig: () => ({
      configuredPath: getManagedExecutable?.('claude') || platform.settings.get<string>('claude.path', ''),
      env: processEnv(),
    }),
    getPiConfig: () => ({
      configuredPath: getManagedExecutable?.('pi') || platform.settings.get<string>('pi.path', ''),
      env: processEnv(),
    }),
    getCodexConfig: () => ({
      configuredPath: getManagedExecutable?.('codex') || platform.settings.get<string>('codex.path', ''),
      env: processEnv(),
    }),
    getCodebuddyConfig: () => ({
      configuredPath: getManagedExecutable?.('codebuddy') || platform.settings.get<string>('codebuddy.path', ''),
      env: processEnv(),
    }),
    getEnvForProfile: (profileEnv) => processEnv(profileEnv),
    prepareBackendLaunch: async (
      targetProfile: BackendProfile,
      options?: { readonly excludeOrchestrationMcp?: boolean; readonly browserSessionId?: string },
    ) => {
      await deps.ensureBrowserMcpReady();
      if (!options?.excludeOrchestrationMcp) {
        await deps.ensureAgentsMcpReady?.();
      }
      await deps.ensureMemoryMcpReady?.();
      const browserSessionId =
        options?.browserSessionId || buildBrowserSessionScope(targetProfile.id, `run-${randomUUID().slice(0, 8)}`);
      return prepareBackendLaunch({
        storageRoot,
        profile: targetProfile,
        skills: deps.getInstalledSkills(),
        mcpServers: await deps.resolveMcpServersForLaunch(),
        env: processEnv(),
        browserSessionId,
        ...(options?.excludeOrchestrationMcp ? { excludeMcpIds: [BUILTIN_AGENTS_MCP_ID] } : {}),
      });
    },
    prepareLaunchContext: async (
      targetProfile,
      baseEnv,
      options?: {
        readonly projectPath?: string;
        readonly command?: string;
        readonly signal?: AbortSignal;
        readonly timeoutMs?: number;
        readonly forceRefreshRejectedToken?: string;
      },
    ): Promise<UnattendedLaunchContext | undefined> => {
      const workspaceDir = options?.projectPath?.trim() || deps.getWorkspacePath?.() || process.cwd();
      const lowerBackend = targetProfile.id.toLowerCase();
      const allAccounts = deps.readAccounts();
      const buildIsolation = (
        accountId: string,
        opts?: {
          readonly configDir?: string;
          readonly isolateSessions?: boolean;
          readonly env?: Readonly<Record<string, string | undefined>>;
          readonly stripEnvKeys?: readonly string[];
        },
      ): SessionIsolationSpec => {
        const siblingAccountIds = allAccounts
          .filter((a) => a.backendId.toLowerCase() === lowerBackend)
          .map((a) => a.id);
        const otherAccountDirs = allAccounts
          .filter((a) => !(a.backendId.toLowerCase() === lowerBackend && a.id === accountId))
          .map((a) => accountIsolationDir(storageRoot, a.backendId, a.id));
        return buildAccountIsolationSpec({
          backendId: targetProfile.id,
          accountId,
          siblingAccountIds,
          otherAccountDirs,
          storageRoot,
          workspaceDir,
          ...(opts?.configDir ? { configDir: opts.configDir } : {}),
          ...(opts?.isolateSessions ? { isolateSessions: true } : {}),
          ...(opts?.stripEnvKeys ? { stripEnvKeys: opts.stripEnvKeys } : {}),
          baseEnv: opts?.env ?? baseEnv,
        });
      };

      const binding = deps.channelFor?.(targetProfile.id) ?? deps.effectiveChannelFor(targetProfile.id);
      if (binding.mode === 'provider') {
        const provider = deps.readProviders().find((p) => p.id === binding.providerId);
        if (!provider) {
          throw new Error(`Bound provider "${binding.providerId}" for ${targetProfile.name} was not found.`);
        }
        const origin = await providerProxy.ensureStarted();
        const runScope = buildProviderProxyScope(targetProfile.id, `unattended-${randomUUID().slice(0, 8)}`);
        const scopedToken = providerProxy.issueScopeToken(runScope);
        const cleanups: (() => Promise<void>)[] = [
          async () => {
            providerProxy.revokeScopeToken(scopedToken);
          },
        ];
        const runCleanup = async (): Promise<void> => {
          await Promise.all(cleanups.map((fn) => fn().catch(() => undefined)));
        };
        const providerIsolation = buildIsolation(systemAccountId(targetProfile.id), { env: baseEnv });
        if (targetProfile.kind === 'claude') {
          const adapted = prepareClaudeProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            baseEnv,
            protocolGatewayEnabled: deps.readProtocolGatewayEnabled(),
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const extraArgs: string[] = [];
          try {
            const settingsPath = await writeClaudeProviderSettingsFile(
              join(storageRoot, 'runtime'),
              provider.id,
              adapted.settingsJson,
              runScope,
            );
            extraArgs.push('--settings', settingsPath);
            cleanups.push(() => rm(settingsPath, { force: true }).catch(() => undefined));
          } catch {
            // 仅环境变量回退
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env,
            extraArgs,
            isolation: { ...providerIsolation },
            cleanup: runCleanup,
          };
          return ctx;
        }
        if (targetProfile.kind === 'pi') {
          const adapted = await preparePiProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            storageDir: storageRoot,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env,
            extraArgs: adapted.args,
            isolation: providerIsolation,
            cleanup: runCleanup,
          };
          return ctx;
        }
        if (targetProfile.kind === 'codex') {
          const adapted = prepareCodexProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env,
            extraArgs: adapted.args,
            isolation: providerIsolation,
            cleanup: runCleanup,
          };
          return ctx;
        }
        if (targetProfile.kind === 'codebuddy') {
          const adapted = prepareCodebuddyProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env,
            isolation: providerIsolation,
            cleanup: runCleanup,
          };
          return ctx;
        }
        if (targetProfile.kind === 'zcode') {
          const adapted = await prepareZcodeProviderRuntime({
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            storageDir: storageRoot,
            baseEnv,
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env,
            isolation: providerIsolation,
            cleanup: runCleanup,
          };
          return ctx;
        }
        if (targetProfile.kind === 'dsh') {
          const adapted = await prepareDshProviderRuntime(provider, origin, scopedToken, storageRoot, runScope);
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env ? processEnv(adapted.env) : baseEnv,
            launcherArgs: adapted.launcherArgs,
            isolation: providerIsolation,
            cleanup: runCleanup,
          };
          return ctx;
        }
        if (targetProfile.kind === 'acp') {
          const adapted = await prepareAcpProviderRuntime({
            profile: targetProfile,
            provider,
            proxyOrigin: origin,
            proxyToken: scopedToken,
            storageDir: storageRoot,
            baseEnv,
            protocolGatewayEnabled: deps.readProtocolGatewayEnabled(),
            proxyScope: runScope,
          });
          if (!adapted) {
            await runCleanup();
            throw new Error(`Provider "${provider.name}" is incompatible with ${targetProfile.name}.`);
          }
          const ctx: IsolatedUnattendedLaunchContext = {
            env: adapted.env,
            extraArgs: adapted.args,
            isolation: providerIsolation,
            cleanup: runCleanup,
          };
          return ctx;
        }
        await runCleanup();
        throw new Error(`Provider mode is not supported for ${(targetProfile as BackendProfile).name}.`);
      }

      const validAccountIds = new Set(allAccounts.map((a) => a.id));
      const accountId = binding.accountId ?? systemAccountId(targetProfile.id);
      if (isSystemAccountId(accountId)) {
        const patch = await prepareAccountLaunchPatch({
          backendId: targetProfile.id,
          accountId,
          storageRoot,
          baseEnv,
          secrets: platform.secrets,
          activateSlot: false,
          validAccountIds,
        });
        let launchEnv: Readonly<Record<string, string | undefined>> = patch.env;
        let launchCleanup: (() => Promise<void>) | undefined = patch.cleanup;
        let codebuddyHandoverAccessToken: string | undefined;
        if (lowerBackend === 'codebuddy' && options?.command) {
          const oauthLaunch = await prepareCodebuddyOAuthLaunch({
            command: options.command,
            accountId,
            storageRoot,
            cwd: workspaceDir,
            baseEnv: patch.env,
            secrets: platform.secrets,
            ...(deps.currentSlotOwner?.(targetProfile.id)
              ? { currentSlotOwner: deps.currentSlotOwner(targetProfile.id) }
              : {}),
            validAccountIds,
            isOtherDiskSlotAccountRunning: () => Boolean(deps.isBackendRunningTurn?.(targetProfile.id)),
            onActivatedDiskSlot: (id) => deps.setLastActiveCodebuddyAccountId?.(id),
            holdLeaseForRun: true,
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            ...(options.forceRefreshRejectedToken
              ? { forceRefreshRejectedToken: options.forceRefreshRejectedToken }
              : {}),
            ...(options.signal ? { signal: options.signal } : {}),
            log,
          });
          launchEnv = oauthLaunch.env;
          launchCleanup = oauthLaunch.cleanup;
          codebuddyHandoverAccessToken = oauthLaunch.handoverAccessToken;
        }
        const ctx: IsolatedUnattendedLaunchContext = {
          env: launchEnv,
          ...(patch.extraArgs ? { extraArgs: patch.extraArgs } : {}),
          ...(codebuddyHandoverAccessToken ? { codebuddyHandoverAccessToken } : {}),
          ...(launchCleanup ? { cleanup: launchCleanup } : {}),
          isolation: buildIsolation(accountId, {
            ...(patch.configDir ? { configDir: patch.configDir } : {}),
            ...(patch.stripEnvKeys ? { stripEnvKeys: patch.stripEnvKeys } : {}),
            env: launchEnv,
          }),
        };
        return ctx;
      }
      const acc = allAccounts.find((a) => a.id === accountId && a.backendId === targetProfile.id);
      if (!acc) {
        throw new Error(`Configured account "${accountId}" for ${targetProfile.name} was not found.`);
      }
      const useCodebuddyHandoverCoordinator = lowerBackend === 'codebuddy' && Boolean(options?.command);
      let activateSlot = false;
      let previousAccountId: string | undefined;
      if (lowerBackend === 'codebuddy' && !useCodebuddyHandoverCoordinator) {
        const ownApiKey = (await platform.secrets.get(accountApiKeySecretKey(accountId)))?.trim();
        if (!ownApiKey) {
          previousAccountId = deps.currentSlotOwner?.(targetProfile.id);
          if (previousAccountId !== accountId && deps.isBackendRunningTurn?.(targetProfile.id)) {
            throw new Error(
              `CodeBuddy is running an active reply on another account; cannot switch OAuth slot to "${acc.label}" for unattended task.`,
            );
          }
          activateSlot = true;
        }
      }
      const patch = await prepareAccountLaunchPatch({
        backendId: targetProfile.id,
        accountId,
        account: acc,
        storageRoot,
        baseEnv,
        secrets: platform.secrets,
        activateSlot,
        validAccountIds,
        ...(previousAccountId ? { previousAccountId } : {}),
      });
      let launchEnv: Readonly<Record<string, string | undefined>> = patch.env;
      let launchCleanup: (() => Promise<void>) | undefined = patch.cleanup;
      let codebuddyHandoverAccessToken: string | undefined;
      let usedCodebuddyDiskSlot = patch.usedCodebuddyDiskSlot;
      if (useCodebuddyHandoverCoordinator && options?.command) {
        const oauthLaunch = await prepareCodebuddyOAuthLaunch({
          command: options.command,
          accountId,
          account: acc,
          storageRoot,
          cwd: workspaceDir,
          baseEnv: patch.env,
          secrets: platform.secrets,
          ...(deps.currentSlotOwner?.(targetProfile.id)
            ? { currentSlotOwner: deps.currentSlotOwner(targetProfile.id) }
            : {}),
          validAccountIds,
          isOtherDiskSlotAccountRunning: () => Boolean(deps.isBackendRunningTurn?.(targetProfile.id)),
          onActivatedDiskSlot: (id) => deps.setLastActiveCodebuddyAccountId?.(id),
          holdLeaseForRun: true,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.forceRefreshRejectedToken
            ? { forceRefreshRejectedToken: options.forceRefreshRejectedToken }
            : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          log,
        });
        launchEnv = oauthLaunch.env;
        launchCleanup = oauthLaunch.cleanup;
        codebuddyHandoverAccessToken = oauthLaunch.handoverAccessToken;
        usedCodebuddyDiskSlot = oauthLaunch.usedCodebuddyDiskSlot;
      }
      if (lowerBackend === 'codebuddy' && usedCodebuddyDiskSlot === true) {
        deps.setLastActiveCodebuddyAccountId?.(accountId);
      }
      const isolation = buildIsolation(accountId, {
        ...(patch.configDir ? { configDir: patch.configDir } : {}),
        ...(acc.isolateSessions ? { isolateSessions: true } : {}),
        ...(patch.stripEnvKeys ? { stripEnvKeys: patch.stripEnvKeys } : {}),
        env: launchEnv,
      });
      const ctx: IsolatedUnattendedLaunchContext = {
        env: launchEnv,
        ...(patch.extraArgs ? { extraArgs: patch.extraArgs } : {}),
        ...(codebuddyHandoverAccessToken ? { codebuddyHandoverAccessToken } : {}),
        ...(launchCleanup ? { cleanup: launchCleanup } : {}),
        isolation,
      };
      return ctx;
    },
    extensionVersion: platform.extensionVersion,
    log,
    runtimeLog,
  });
}
