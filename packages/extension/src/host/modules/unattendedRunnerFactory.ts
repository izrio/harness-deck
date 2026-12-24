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
import { prepareAccountLaunchPatch } from '../../accounts/AccountIsolation.ts';
import { isSystemAccountId, systemAccountId } from '../../accounts/AccountStore.ts';
import { buildProviderProxyScope } from '../../accounts/SessionIsolationStore.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { buildBrowserSessionScope } from '../../browser/BrowserMcpServer.ts';
import { prepareBackendLaunch } from '../../extensions/mcpService.ts';
import { BUILTIN_AGENTS_MCP_ID } from '../../orchestration/AgentOrchestrationMcpServer.ts';
import { UnattendedRunner } from '../../hub/UnattendedRunner.ts';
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
  readonly getInstalledSkills: () => readonly InstalledSkillView[];
  readonly resolveMcpServersForLaunch: () => Promise<readonly McpServerConfig[]>;
  readonly effectiveChannelFor: (backendId: string) => BackendChannelBinding;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly readAccounts: () => readonly AccountConfig[];
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly providerProxy: ProviderProxy;
  readonly getManagedExecutable?: (id: string) => string | undefined;
}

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
    prepareLaunchContext: async (targetProfile, baseEnv) => {
      const binding = deps.effectiveChannelFor(targetProfile.id);
      if (binding.mode === 'provider') {
        const provider = deps.readProviders().find((p) => p.id === binding.providerId);
        if (!provider) return undefined;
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
            return undefined;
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
          return { env: adapted.env, extraArgs, cleanup: runCleanup };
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
            return undefined;
          }
          return { env: adapted.env, extraArgs: adapted.args, cleanup: runCleanup };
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
            return undefined;
          }
          return { env: adapted.env, extraArgs: adapted.args, cleanup: runCleanup };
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
            return undefined;
          }
          return { env: adapted.env, cleanup: runCleanup };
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
            return undefined;
          }
          return { env: adapted.env, cleanup: runCleanup };
        }
        if (targetProfile.kind === 'dsh') {
          const adapted = await prepareDshProviderRuntime(provider, origin, scopedToken, storageRoot, runScope);
          if (!adapted) {
            await runCleanup();
            return undefined;
          }
          return {
            env: adapted.env ? processEnv(adapted.env) : baseEnv,
            launcherArgs: adapted.launcherArgs,
            cleanup: runCleanup,
          };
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
            return undefined;
          }
          return { env: adapted.env, extraArgs: adapted.args, cleanup: runCleanup };
        }
        await runCleanup();
        return undefined;
      }

      const accountId = binding.accountId ?? systemAccountId(targetProfile.id);
      if (isSystemAccountId(accountId)) return undefined;
      const acc = deps.readAccounts().find((a) => a.id === accountId);
      const patch = await prepareAccountLaunchPatch({
        backendId: targetProfile.id,
        accountId,
        ...(acc ? { account: acc } : {}),
        storageRoot,
        baseEnv,
        secrets: platform.secrets,
        activateSlot: false,
      });
      return patch
        ? { env: patch.env, ...(patch.extraArgs ? { extraArgs: patch.extraArgs } : {}) }
        : undefined;
    },
    extensionVersion: platform.extensionVersion,
    log,
    runtimeLog,
  });
}
