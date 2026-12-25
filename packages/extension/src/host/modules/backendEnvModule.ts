import { basename } from 'node:path';
import type {
  AcpRegistryState,
  BackendChannelBinding,
  BackendsState,
  HostToWebview,
  ModelState,
  NodeEnvState,
  PermissionState,
  WebviewToHost,
} from '@harness-deck/shared';
import { parseAcpRegistry } from '../../backend/acpRegistry.ts';
import {
  BACKEND_ENV_CACHE_KEY,
  commandSpecForProfile,
  isBackendEnvCacheComplete,
  parseBackendEnvCache,
  type CachedExecutableRecord,
  type PersistedBackendEnvCache,
} from '../../backend/envCache.ts';
import { setNpmGlobalBin } from '../../backend/host.ts';
import {
  MANAGED_BACKEND_VERSIONS_KEY,
  checkNpmOwnership,
  detectNodeEnv,
  fetchAntigravityLatestVersion,
  fetchNpmVersions,
  installManagedNpmPackage,
  installNpmPackage,
  installOrUpdateNativeBackend,
  isValidNpmVersion,
  listNpmGlobalPackages,
  parseManagedBackendVersions,
  probeCommandVersion,
  removeManagedNpmPackage,
  uninstallNpmPackage,
  type ManagedBackendVersionRecord,
} from '../../backend/npmManager.ts';
import {
  DSH_PROFILE,
  deleteBackendSetting,
  nativeInstallerFor,
  npmPackageFor,
  npmPackageForProfile,
  parseProfiles,
  preferredBinNamesFor,
  profileView,
  upsertBackendSetting,
} from '../../backend/profiles.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { locateClaude } from '../../claude/locate.ts';
import { locateCodebuddy } from '../../codebuddy/locate.ts';
import { locateCodex } from '../../codex/locate.ts';
import { t } from '../../i18n.ts';
import { locatePi } from '../../pi/locate.ts';
import { normalizeProjectPath } from '../../projects/ProjectService.ts';
import { createProxyAwareFetch } from '../../providers/proxyFetch.ts';
import { extraSearchDirsForCommand, locateDsh, locateExecutable, verifyExecutableFile } from '../../runtime/locate.ts';
import { isWslEnvironment } from '../../runtime/wsl.ts';
import { locateZcode, verifyZcodeTarget } from '../../zcode/locate.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface BackendEnvManagedView {
  readonly backend: RunningBackend;
}

export interface BackendEnvModuleDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly log: (line: string) => void;
  readonly runtimeLog: (line: string, stream: 'stdout' | 'stderr') => void;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly getBuiltins: () => readonly BackendProfile[];
  readonly getProfiles: () => readonly BackendProfile[];
  readonly getWorkspacePath: () => string;
  readonly getWorkspaceFolders: () => readonly { readonly path: string; readonly name: string }[];
  readonly getActive: () => BackendEnvManagedView | undefined;
  readonly getTargetBackendId: () => string;
  readonly getDefaultBackendId: () => string;
  readonly getManagedBackend: (id: string) => BackendEnvManagedView | undefined;
  readonly getAllManagedForBackend: (id: string) => readonly BackendEnvManagedView[];
  readonly isBackendRunning: (entry: BackendEnvManagedView) => boolean;
  readonly isLastBackendRunning: (id: string) => boolean;
  readonly channelFor: (id: string) => BackendChannelBinding;
  readonly isAnyClientVisible: () => boolean;
  readonly pushBackends: () => void;
  readonly writeSetting: (section: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly enqueueBackendTransition: (task: () => Promise<void>) => Promise<void>;
  readonly stopAndDeleteManagedBackend: (id: string) => Promise<void>;
  readonly activateBackend: (id: string) => Promise<void>;
  readonly createManagedEntry: (profile: BackendProfile) => BackendEnvManagedView;
  readonly getWarmCatalog?: (
    id: string,
  ) => { readonly models?: ModelState; readonly permissions?: PermissionState } | undefined;
  readonly rememberWarmCatalog?: (
    id: string,
    patch: { readonly models?: ModelState; readonly permissions?: PermissionState },
  ) => void;
  readonly fetchImpl?: typeof fetch;
}

export interface BackendEnvModule {
  readonly availability: Map<string, boolean>;
  readonly installedVersions: Map<string, string>;
  readonly cachedExecutables: Map<string, CachedExecutableRecord>;
  readonly getManagedExecutable: (id: string) => string | undefined;
  readonly clearManagedOverride: (id: string) => void;
  readonly isBusy: (id: string) => boolean;
  readonly persistEnvCache: () => void;
  readonly isCacheComplete: () => boolean;
  readonly checkAvailability: () => Promise<void>;
  readonly buildBackendsState: () => BackendsState;
  readonly handleMessage: (message: WebviewToHost) => boolean;
}

export function createBackendEnvModule(deps: BackendEnvModuleDeps): BackendEnvModule {
  const { platform, post, log, runtimeLog } = deps;

  const inWsl = process.platform === 'linux' && isWslEnvironment();
  const restoredEnvCache = parseBackendEnvCache(
    platform.globalState.get<unknown>(BACKEND_ENV_CACHE_KEY),
    process.platform,
    { isWsl: inWsl },
  );
  const availability = new Map<string, boolean>(Object.entries(restoredEnvCache?.availability ?? {}));
  const installedVersions = new Map<string, string>(Object.entries(restoredEnvCache?.installedVersions ?? {}));
  const availableVersions = new Map<string, readonly string[]>(
    Object.entries(restoredEnvCache?.availableVersions ?? {}),
  );
  const cachedExecutables = new Map<string, CachedExecutableRecord>(
    Object.entries(restoredEnvCache?.executables ?? {}),
  );
  const versionsLoading = new Set<string>();
  const versionsError = new Map<string, string>();
  const backendBusy = new Map<string, 'installing' | 'uninstalling' | 'switching' | 'updating' | 'restoring'>();
  const npmOwnership = new Map<string, boolean>();
  const managedVersions = new Map<string, ManagedBackendVersionRecord>(
    Object.entries(
      parseManagedBackendVersions(platform.globalState.get<unknown>(MANAGED_BACKEND_VERSIONS_KEY), {
        platform: process.platform,
        isWsl: inWsl,
      }),
    ),
  );
  let acpRegistry: AcpRegistryState | undefined;
  let nodeEnv: NodeEnvState = restoredEnvCache?.nodeEnv ?? { checked: false, hasNode: false, hasNpm: false };
  let npmCommand: string | undefined = restoredEnvCache?.npmCommand;
  let npmGlobalBin: string | undefined = restoredEnvCache?.npmGlobalBin;
  if (npmGlobalBin) setNpmGlobalBin(npmGlobalBin);

  const persistManagedVersions = (): void => {
    void platform.globalState.update(MANAGED_BACKEND_VERSIONS_KEY, Object.fromEntries(managedVersions));
  };

  const getManagedExecutable = (id: string): string | undefined => managedVersions.get(id)?.executable;

  const clearManagedOverride = (id: string): void => {
    const existing = managedVersions.get(id);
    if (!existing) return;
    managedVersions.delete(id);
    cachedExecutables.delete(id);
    persistManagedVersions();
  };

  const persistEnvCache = (): void => {
    const snapshot: PersistedBackendEnvCache = {
      schemaVersion: 1,
      platform: process.platform,
      ...(inWsl ? { wslIsolated: true } : {}),
      updatedAt: Date.now(),
      nodeEnv,
      ...(npmCommand ? { npmCommand } : {}),
      ...(npmGlobalBin ? { npmGlobalBin } : {}),
      availability: Object.fromEntries(availability),
      installedVersions: Object.fromEntries(installedVersions),
      availableVersions: Object.fromEntries(availableVersions),
      executables: Object.fromEntries(cachedExecutables),
    };
    void platform.globalState.update(BACKEND_ENV_CACHE_KEY, snapshot);
  };

  const effectiveProfilesForCache = (): readonly BackendProfile[] =>
    deps.getProfiles().map((p) => {
      if (p.kind !== 'acp') return p;
      const managedExec = managedVersions.get(p.id)?.executable;
      return managedExec ? { ...p, command: managedExec } : p;
    });

  const isCacheComplete = (): boolean =>
    isBackendEnvCacheComplete(
      { nodeEnv, availability, executables: cachedExecutables },
      effectiveProfilesForCache(),
      managedVersions.get('dsh')?.executable || platform.settings.get<string>('dsh.path', ''),
      managedVersions.get('zcode')?.executable || platform.settings.get<string>('zcode.path', ''),
      managedVersions.get('claude')?.executable || platform.settings.get<string>('claude.path', ''),
      managedVersions.get('pi')?.executable || platform.settings.get<string>('pi.path', ''),
      managedVersions.get('codex')?.executable || platform.settings.get<string>('codex.path', ''),
      managedVersions.get('codebuddy')?.executable || platform.settings.get<string>('codebuddy.path', ''),
    );

  let checking: Promise<void> | undefined;
  let checkDirty = false;
  const checkAvailability = (): Promise<void> => {
    checkDirty = true;
    return (checking ??= (async () => {
      while (checkDirty) {
        checkDirty = false;
        const osPlatform = process.platform;
        const dshPath = platform.settings.get<string>('dsh.path', '');
        const zcodePath = platform.settings.get<string>('zcode.path', '');
        const claudePath = platform.settings.get<string>('claude.path', '');
        const piPath = platform.settings.get<string>('pi.path', '');
        const codexPath = platform.settings.get<string>('codex.path', '');
        const codebuddyPath = platform.settings.get<string>('codebuddy.path', '');
        const detected = await detectNodeEnv({ env: deps.processEnv(), platform: osPlatform });
        nodeEnv = detected.state;
        npmCommand = detected.npmCommand;
        npmGlobalBin = detected.npmGlobalBin;
        setNpmGlobalBin(npmGlobalBin);

        const npmPackages = npmCommand ? await listNpmGlobalPackages(npmCommand, deps.processEnv(), osPlatform) : {};

        await Promise.all(
          deps.getProfiles().map(async (p) => {
            let isAvailable = false;
            let resolvedTarget: string | undefined;
            let isZcodeScript = false;
            let activeManaged = managedVersions.get(p.id);
            if (activeManaged) {
              const verifiedManaged = await verifyExecutableFile(activeManaged.executable, osPlatform);
              if (verifiedManaged) {
                isAvailable = true;
                resolvedTarget = verifiedManaged.command;
              } else {
                managedVersions.delete(p.id);
                persistManagedVersions();
                activeManaged = undefined;
              }
            }

            const effectiveDshPath = p.kind === 'dsh' && activeManaged ? activeManaged.executable : dshPath;
            const effectiveZcodePath = p.kind === 'zcode' && activeManaged ? activeManaged.executable : zcodePath;
            const effectiveClaudePath = p.kind === 'claude' && activeManaged ? activeManaged.executable : claudePath;
            const effectivePiPath = p.kind === 'pi' && activeManaged ? activeManaged.executable : piPath;
            const effectiveCodexPath = p.kind === 'codex' && activeManaged ? activeManaged.executable : codexPath;
            const effectiveCodebuddyPath =
              p.kind === 'codebuddy' && activeManaged ? activeManaged.executable : codebuddyPath;
            const effectiveProfile =
              p.kind === 'acp' && activeManaged ? { ...p, command: activeManaged.executable } : p;
            const cmdSpec = commandSpecForProfile(
              effectiveProfile,
              effectiveDshPath,
              effectiveZcodePath,
              effectiveClaudePath,
              effectivePiPath,
              effectiveCodexPath,
              effectiveCodebuddyPath,
            );

            if (!activeManaged) {
              if (p.kind === 'dsh') {
                const located = await locateDsh({ configuredPath: dshPath, env: deps.processEnv(), platform: osPlatform });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.command;
                }
              } else if (p.kind === 'zcode') {
                const located = await locateZcode({
                  configuredPath: zcodePath,
                  env: deps.processEnv(),
                  platform: osPlatform,
                  fallbackNodePath: process.execPath,
                });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.targetPath;
                  isZcodeScript = located.scriptArgs.length > 0;
                }
              } else if (p.kind === 'claude') {
                const located = await locateClaude({ configuredPath: claudePath, env: deps.processEnv(), platform: osPlatform });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.command;
                }
              } else if (p.kind === 'pi') {
                const located = await locatePi({ configuredPath: piPath, env: deps.processEnv(), platform: osPlatform });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.command;
                }
              } else if (p.kind === 'codex') {
                const located = await locateCodex({ configuredPath: codexPath, env: deps.processEnv(), platform: osPlatform });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.command;
                }
              } else if (p.kind === 'codebuddy') {
                const located = await locateCodebuddy({ configuredPath: codebuddyPath, env: deps.processEnv(), platform: osPlatform });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.command;
                }
              } else {
                const acpEnv = deps.processEnv(p.env);
                const located = await locateExecutable(p.command, {
                  env: acpEnv,
                  platform: osPlatform,
                  extraDirs: extraSearchDirsForCommand(p.command, acpEnv, osPlatform),
                });
                if (located.kind === 'found') {
                  isAvailable = true;
                  resolvedTarget = located.command;
                }
              }
            }

            availability.set(p.id, isAvailable);
            const pkg = npmPackageForProfile(p);
            if (activeManaged) {
              npmOwnership.set(p.id, false);
            } else if (isAvailable && pkg) {
              const owned = await checkNpmOwnership({
                packageName: pkg,
                installedPackages: npmPackages,
                ...(resolvedTarget ? { executable: resolvedTarget } : {}),
                ...(npmGlobalBin ? { npmGlobalBin } : {}),
                platform: osPlatform,
              });
              npmOwnership.set(p.id, owned);
            } else {
              npmOwnership.delete(p.id);
            }
            let version = activeManaged
              ? activeManaged.version
              : pkg && npmOwnership.get(p.id) !== false
                ? (npmPackages[pkg] ?? (p.id === 'pi' ? npmPackages['@mariozechner/pi-coding-agent'] : undefined))
                : undefined;
            if (
              !version &&
              isAvailable &&
              resolvedTarget &&
              (p.kind === 'dsh' ||
                p.kind === 'claude' ||
                p.kind === 'pi' ||
                p.kind === 'codex' ||
                p.kind === 'codebuddy' ||
                p.id === 'antigravity' ||
                p.id === 'opencode' ||
                (p.kind === 'zcode' && !isZcodeScript))
            ) {
              version = await probeCommandVersion(
                resolvedTarget,
                p.kind === 'acp' ? deps.processEnv(p.env) : deps.processEnv(),
                osPlatform,
              );
            }
            if (!version && !activeManaged && pkg) {
              version = npmPackages[pkg] ?? (p.id === 'pi' ? npmPackages['@mariozechner/pi-coding-agent'] : undefined);
            }
            if (version) installedVersions.set(p.id, version);
            else installedVersions.delete(p.id);

            if (isAvailable && resolvedTarget) {
              const statMeta =
                p.kind === 'zcode' && !activeManaged
                  ? await verifyZcodeTarget(resolvedTarget, osPlatform)
                  : await verifyExecutableFile(resolvedTarget, osPlatform);
              const mergedVer = version ?? cachedExecutables.get(p.id)?.version;
              cachedExecutables.set(p.id, {
                commandSpec: cmdSpec,
                command: resolvedTarget,
                ...(mergedVer ? { version: mergedVer } : {}),
                ...(statMeta ? { mtimeMs: statMeta.mtimeMs, size: statMeta.size } : {}),
              });
            } else {
              cachedExecutables.delete(p.id);
            }
          }),
        );
        persistEnvCache();
        deps.pushBackends();
        const active = deps.getActive();
        if (
          deps.isAnyClientVisible() &&
          active?.backend.currentStatus().kind === 'notInstalled' &&
          availability.get(active.backend.profile.id) === true
        ) {
          active.backend.start();
        }
      }
    })()
      .catch((error: unknown) => log(`检查底层是否安装失败：${String(error)}`))
      .finally(() => {
        checking = undefined;
      }));
  };

  const fetchVersions = async (id: string): Promise<void> => {
    const profile = deps.getProfiles().find((p) => p.id === id);
    const pkg = profile ? npmPackageForProfile(profile) : npmPackageFor(id);
    const nativeMode = !pkg ? nativeInstallerFor(id) : undefined;
    if ((!pkg && !nativeMode) || versionsLoading.has(id)) return;

    if (nativeMode) {
      versionsLoading.add(id);
      versionsError.delete(id);
      deps.pushBackends();
      try {
        const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
        const versions =
          id === 'antigravity'
            ? await fetchAntigravityLatestVersion({ fetchImpl, platform: process.platform, arch: process.arch })
            : [];
        availableVersions.set(id, versions);
        persistEnvCache();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        versionsError.set(id, message);
        log(`读取 ${id} 官方版本信息失败：${message}`);
      } finally {
        versionsLoading.delete(id);
        deps.pushBackends();
      }
      return;
    }

    if (!pkg) return;
    if (!nodeEnv.checked) await checkAvailability();
    if (!nodeEnv.hasNpm || !npmCommand) {
      deps.pushBackends();
      return;
    }
    versionsLoading.add(id);
    versionsError.delete(id);
    deps.pushBackends();
    try {
      const versions = await fetchNpmVersions(npmCommand, pkg, deps.processEnv(), process.platform);
      availableVersions.set(id, versions);
      persistEnvCache();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      versionsError.set(id, message);
      log(`读取 ${pkg} 的版本列表失败（npm: ${npmCommand}）：${message}`);
    } finally {
      versionsLoading.delete(id);
      deps.pushBackends();
    }
  };

  const checkNpmOwned = async (id: string, pkg: string): Promise<{ readonly owned: boolean; readonly executable?: string }> => {
    if (!npmCommand) return { owned: false };
    const installed = await listNpmGlobalPackages(npmCommand, deps.processEnv(), process.platform);
    const executable = cachedExecutables.get(id)?.command;
    const owned = await checkNpmOwnership({
      packageName: pkg,
      installedPackages: installed,
      ...(executable ? { executable } : {}),
      ...(npmGlobalBin ? { npmGlobalBin } : {}),
      platform: process.platform,
    });
    return { owned, ...(executable ? { executable } : {}) };
  };

  const ensureNpmOwned = async (id: string, name: string, pkg: string): Promise<boolean> => {
    const { owned, executable } = await checkNpmOwned(id, pkg);
    if (!owned) {
      log(`拒绝用 npm 覆盖 ${id}：不是 npm 安装（${executable ?? '未找到可执行文件'}）`);
      post({ type: 'toast', payload: { level: 'error', text: t('backend.notNpmOwned', name, executable ?? pkg) } });
    }
    return owned;
  };

  const resetManagedBackendVersion = async (id: string): Promise<void> => {
    if (!platform.isWorkspaceTrusted()) {
      post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
      return;
    }
    const existing = managedVersions.get(id);
    if (!existing || backendBusy.has(id)) return;
    const profile = deps.getProfiles().find((p) => p.id === id);
    const name = profile?.name ?? id;
    backendBusy.set(id, 'restoring');
    deps.pushBackends();
    try {
      await deps.enqueueBackendTransition(async () => {
        await deps.stopAndDeleteManagedBackend(id);
      });
      managedVersions.delete(id);
      persistManagedVersions();
      await removeManagedNpmPackage(existing.installDir);
      cachedExecutables.delete(id);
      await checkAvailability();
      await deps.enqueueBackendTransition(async () => {
        if (!deps.getActive() && deps.getTargetBackendId() === id) {
          await deps.activateBackend(id);
        }
      });
      post({ type: 'toast', payload: { level: 'info', text: t('backend.restoreSystemOk', name) } });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      post({ type: 'toast', payload: { level: 'error', text: t('backend.restoreSystemFailed', name, detail) } });
    } finally {
      backendBusy.delete(id);
      deps.pushBackends();
    }
  };

  const installOrSwitchBackend = async (id: string, version?: string): Promise<void> => {
    if (!platform.isWorkspaceTrusted()) {
      post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
      return;
    }
    const profile = deps.getProfiles().find((p) => p.id === id);
    const name = profile?.name ?? id;
    const pkg = profile ? npmPackageForProfile(profile) : npmPackageFor(id);
    const nativeMode = !pkg ? nativeInstallerFor(id) : undefined;
    if (!pkg && !nativeMode) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.noNpmPackage', name) } });
      return;
    }
    if (backendBusy.has(id)) return;

    if (nativeMode) {
      const wasInstalled = availability.get(id) === true;
      const executable = cachedExecutables.get(id)?.command;
      backendBusy.set(id, wasInstalled ? 'updating' : 'installing');
      deps.pushBackends();
      try {
        await deps.enqueueBackendTransition(async () => {
          await deps.stopAndDeleteManagedBackend(id);
        });
        const res = await installOrUpdateNativeBackend(id, {
          installed: wasInstalled,
          ...(executable ? { executable } : {}),
          env: deps.processEnv(),
          platform: process.platform,
          onLog: runtimeLog,
        });
        cachedExecutables.delete(id);
        await checkAvailability();
        await deps.enqueueBackendTransition(async () => {
          if (!deps.getActive() && deps.getTargetBackendId() === id) {
            await deps.activateBackend(id);
          }
        });
        if (res.ok) {
          const nextVer = installedVersions.get(id);
          const text = wasInstalled
            ? nextVer
              ? t('backend.updateOkVersion', name, nextVer)
              : t('backend.updateOk', name)
            : t('backend.installOk', name);
          post({ type: 'toast', payload: { level: 'info', text } });
        } else {
          const text = wasInstalled
            ? t('backend.updateFailed', name, res.message ?? 'unknown error')
            : t('backend.installFailed', name, res.message ?? 'unknown error');
          post({ type: 'toast', payload: { level: 'error', text } });
        }
      } finally {
        backendBusy.delete(id);
        deps.pushBackends();
      }
      return;
    }
    if (!pkg) return;

    if (version !== undefined && !isValidNpmVersion(version)) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.invalidVersion', version) } });
      return;
    }
    if (!nodeEnv.checked || !nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) await checkAvailability();
    if (!nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.nodeRequired') } });
      deps.pushBackends();
      return;
    }

    const hasManaged = managedVersions.has(id);
    const wasInstalled = availability.get(id) === true;
    const useManagedIsolated = hasManaged || (wasInstalled && !(await checkNpmOwned(id, pkg)).owned);
    backendBusy.set(id, wasInstalled && version ? 'switching' : 'installing');
    deps.pushBackends();

    try {
      await deps.enqueueBackendTransition(async () => {
        await deps.stopAndDeleteManagedBackend(id);
      });
      if (useManagedIsolated) {
        const res = await installManagedNpmPackage({
          npmCommand,
          storageRoot: platform.storageRoot,
          backendId: id,
          pkg,
          version,
          preferredBinNames: profile ? preferredBinNamesFor(profile) : [id],
          env: deps.processEnv(),
          platform: process.platform,
          onLog: runtimeLog,
        });
        if (res.ok && res.record) {
          managedVersions.set(id, res.record);
          persistManagedVersions();
          cachedExecutables.delete(id);
          await checkAvailability();
          await deps.enqueueBackendTransition(async () => {
            if (!deps.getActive() && deps.getTargetBackendId() === id) {
              await deps.activateBackend(id);
            }
          });
          post({
            type: 'toast',
            payload: { level: 'info', text: t('backend.managedVersionOk', name, res.record.version) },
          });
        } else {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('backend.installFailed', name, res.message ?? 'unknown error') },
          });
        }
      } else {
        const res = await installNpmPackage(npmCommand, pkg, version, deps.processEnv(), process.platform, runtimeLog);
        cachedExecutables.delete(id);
        await checkAvailability();
        await deps.enqueueBackendTransition(async () => {
          if (!deps.getActive() && deps.getTargetBackendId() === id) {
            await deps.activateBackend(id);
          }
        });
        if (res.ok) {
          const text = version ? t('backend.installVersionOk', name, version) : t('backend.installOk', name);
          post({ type: 'toast', payload: { level: 'info', text } });
        } else {
          post({
            type: 'toast',
            payload: { level: 'error', text: t('backend.installFailed', name, res.message ?? 'unknown error') },
          });
        }
      }
    } finally {
      backendBusy.delete(id);
      deps.pushBackends();
    }
  };

  const uninstallBackend = async (id: string): Promise<void> => {
    if (managedVersions.has(id)) {
      await resetManagedBackendVersion(id);
      return;
    }
    if (!platform.isWorkspaceTrusted()) {
      post({ type: 'toast', payload: { level: 'error', text: t('workspace.untrusted') } });
      return;
    }
    const profile = deps.getProfiles().find((p) => p.id === id);
    const name = profile?.name ?? id;
    const pkg = profile ? npmPackageForProfile(profile) : npmPackageFor(id);
    if (!pkg) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.noNpmPackage', name) } });
      return;
    }
    if (backendBusy.has(id)) return;
    if (!nodeEnv.checked || !nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) await checkAvailability();
    if (!nodeEnv.hasNode || !nodeEnv.hasNpm || !npmCommand) {
      post({ type: 'toast', payload: { level: 'error', text: t('backend.nodeRequired') } });
      deps.pushBackends();
      return;
    }

    if (availability.get(id) === true && !(await ensureNpmOwned(id, name, pkg))) return;
    backendBusy.set(id, 'uninstalling');
    deps.pushBackends();

    try {
      await deps.enqueueBackendTransition(async () => {
        await deps.stopAndDeleteManagedBackend(id);
      });
      const res = await uninstallNpmPackage(npmCommand, pkg, deps.processEnv(), process.platform, runtimeLog);
      cachedExecutables.delete(id);
      await checkAvailability();
      await deps.enqueueBackendTransition(async () => {
        if (!deps.getActive() && deps.getTargetBackendId() === id) {
          await deps.activateBackend(id);
        }
      });
      if (res.ok) {
        post({ type: 'toast', payload: { level: 'info', text: t('backend.uninstallOk', name) } });
      } else {
        post({
          type: 'toast',
          payload: { level: 'error', text: t('backend.uninstallFailed', name, res.message ?? 'unknown error') },
        });
      }
    } finally {
      backendBusy.delete(id);
      deps.pushBackends();
    }
  };

  const buildBackendsState = (): BackendsState => {
    const builtinList = deps.getBuiltins();
    const builtinIds = new Set<string>([DSH_PROFILE.id, ...builtinList.map((b) => b.id)]);
    const rawCustom = platform.settings.get<unknown>('backends', []);
    const customParsed = parseProfiles(rawCustom, () => undefined, []);
    const overriddenIds = new Set(
      customParsed
        .map((p) => p.id)
        .filter(
          (id) =>
            id !== DSH_PROFILE.id &&
            id !== 'zcode' &&
            id !== 'claude' &&
            id !== 'pi' &&
            id !== 'codex' &&
            id !== 'codebuddy' &&
            builtinIds.has(id),
        ),
    );
    const workspacePath = deps.getWorkspacePath();
    return {
      items: deps.getProfiles().map((p) => {
        const managed = deps.getManagedBackend(p.id);
        const allEntries = deps.getAllManagedForBackend(p.id);
        const alive = allEntries.some((entry) => {
          const st = entry.backend.currentStatus();
          return st.kind !== 'idle' && st.kind !== 'notInstalled' && st.kind !== 'untrusted' && st.kind !== 'failed';
        });
        const running = deps.isLastBackendRunning(p.id) || allEntries.some((entry) => deps.isBackendRunning(entry));
        const webUrl = managed?.backend.webUrl?.();
        return {
          ...profileView(p, {
            ...(availability.has(p.id) ? { available: availability.get(p.id) } : {}),
            ...(npmOwnership.has(p.id) ? { npmOwned: npmOwnership.get(p.id) } : {}),
            ...(managedVersions.has(p.id) ? { managedVersion: true } : {}),
            ...(installedVersions.has(p.id) ? { version: installedVersions.get(p.id) } : {}),
            ...(availableVersions.has(p.id) ? { versions: availableVersions.get(p.id) } : {}),
            ...(versionsLoading.has(p.id) ? { versionsLoading: true } : {}),
            ...(versionsError.has(p.id) ? { versionsError: versionsError.get(p.id) } : {}),
            ...(backendBusy.has(p.id) ? { busy: backendBusy.get(p.id) } : {}),
            builtinIds,
            overriddenIds,
          }),
          ...(alive ? { alive: true } : {}),
          ...(running ? { running: true } : {}),
          ...(webUrl ? { webUrl } : {}),
          activeChannel: deps.channelFor(p.id),
        };
      }),
      active: deps.getActive()?.backend.profile.id ?? deps.getTargetBackendId(),
      defaultBackend: deps.getDefaultBackendId(),
      workspace:
        deps.getWorkspaceFolders().find((f) => (normalizeProjectPath(f.path) || f.path) === workspacePath)?.name ??
        basename(workspacePath),
      nodeEnv,
      registryUrl: platform.settings.get<string>('acpRegistryUrl', ''),
      ...(acpRegistry ? { registry: acpRegistry } : {}),
    };
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'fetchBackendModels') {
      void (async () => {
        const { requestId, backendId } = message.payload;
        const profile = deps.getProfiles().find((p) => p.id === backendId);
        if (!profile) {
          post({ type: 'backendModelsFetched', payload: { requestId, backendId, models: { options: [] } } });
          return;
        }
        let entry = deps.getManagedBackend(profile.id);
        const liveModels = entry?.backend.controller.modelState();
        if (liveModels && liveModels.options.length > 0) {
          const permissions = entry?.backend.controller.peekSnapshot?.().permissions;
          deps.rememberWarmCatalog?.(profile.id, {
            models: liveModels,
            ...(permissions ? { permissions } : {}),
          });
          post({
            type: 'backendModelsFetched',
            payload: {
              requestId,
              backendId,
              models: liveModels,
              ...(permissions ? { permissions } : {}),
            },
          });
          return;
        }
        const warm = deps.getWarmCatalog?.(profile.id);
        if (warm?.models && warm.models.options.length > 0) {
          post({
            type: 'backendModelsFetched',
            payload: {
              requestId,
              backendId,
              models: warm.models,
              ...(warm.permissions ? { permissions: warm.permissions } : {}),
            },
          });
          return;
        }
        if (!entry) {
          try {
            entry = deps.createManagedEntry(profile);
          } catch (error) {
            log(`获取运行时 ${profile.name} 模型列表失败：${error instanceof Error ? error.message : String(error)}`);
            post({ type: 'backendModelsFetched', payload: { requestId, backendId, models: { options: [] } } });
            return;
          }
        }
        if (entry.backend.currentStatus().kind === 'idle') {
          entry.backend.start();
        }
        const deadline = Date.now() + 8_000;
        while (entry.backend.controller.modelState().options.length === 0 && Date.now() < deadline) {
          const snap = entry.backend.controller.peekSnapshot?.();
          if (
            snap?.models.needsApiKey ||
            snap?.runtime.kind === 'notInstalled' ||
            snap?.runtime.kind === 'unsupportedVersion' ||
            snap?.runtime.kind === 'untrusted' ||
            snap?.runtime.kind === 'failed'
          ) {
            break;
          }
          await new Promise<void>((resolveWait) => setTimeout(resolveWait, 150));
        }
        const models = entry.backend.controller.modelState();
        const permissions = entry.backend.controller.peekSnapshot?.().permissions;
        if (models.options.length > 0) {
          deps.rememberWarmCatalog?.(profile.id, {
            models,
            ...(permissions ? { permissions } : {}),
          });
        }
        post({
          type: 'backendModelsFetched',
          payload: {
            requestId,
            backendId,
            models,
            ...(permissions ? { permissions } : {}),
          },
        });
      })();
      return true;
    }

    if (message.type === 'checkBackendEnv') {
      void checkAvailability();
      return true;
    }

    if (message.type === 'fetchAcpRegistry') {
      void (async () => {
        const url = message.payload.url.trim();
        const MAX_REGISTRY_BYTES = 262_144;
        try {
          const parsedUrl = new URL(url);
          if (parsedUrl.protocol !== 'https:') throw new Error('only https:// URLs are allowed');
          const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
          const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
          if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
          const contentLength = Number(response.headers.get('content-length'));
          if (Number.isFinite(contentLength) && contentLength > MAX_REGISTRY_BYTES) {
            throw new Error('registry is too large');
          }
          let raw: string;
          if (response.body) {
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value) {
                total += value.byteLength;
                if (total > MAX_REGISTRY_BYTES) {
                  await reader.cancel().catch(() => undefined);
                  throw new Error('registry is too large');
                }
                chunks.push(value);
              }
            }
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            raw = new TextDecoder().decode(merged);
          } else {
            raw = await response.text();
            if (Buffer.byteLength(raw, 'utf8') > MAX_REGISTRY_BYTES) throw new Error('registry is too large');
          }
          const entries = parseAcpRegistry(JSON.parse(raw));
          await platform.settings.update('acpRegistryUrl', url);
          acpRegistry = { entries, source: url, fetchedAt: Date.now() };
          post({ type: 'toast', payload: { level: 'info', text: t('backend.registryLoaded', entries.length) } });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          acpRegistry = { entries: [], source: url, error: detail, fetchedAt: Date.now() };
          post({ type: 'toast', payload: { level: 'error', text: t('backend.registryFailed', detail) } });
        }
        deps.pushBackends();
      })();
      return true;
    }

    if (message.type === 'fetchBackendVersions') {
      void fetchVersions(message.payload.id);
      return true;
    }

    if (message.type === 'installBackend') {
      void installOrSwitchBackend(message.payload.id, message.payload.version);
      return true;
    }

    if (message.type === 'uninstallBackend') {
      void uninstallBackend(message.payload.id);
      return true;
    }

    if (message.type === 'resetBackendManagedVersion') {
      void resetManagedBackendVersion(message.payload.id);
      return true;
    }

    if (message.type === 'upsertBackendProfile') {
      void (async () => {
        const next = upsertBackendSetting(platform.settings.get<unknown>('backends', []), message.payload);
        await deps.writeSetting(undefined, 'backends', next);
      })();
      return true;
    }

    if (message.type === 'deleteBackendProfile') {
      void (async () => {
        const next = deleteBackendSetting(platform.settings.get<unknown>('backends', []), message.payload.id);
        await deps.writeSetting(undefined, 'backends', next.length > 0 ? next : undefined);
      })();
      return true;
    }

    return false;
  };

  return {
    availability,
    installedVersions,
    cachedExecutables,
    getManagedExecutable,
    clearManagedOverride,
    isBusy: (id) => backendBusy.has(id),
    persistEnvCache,
    isCacheComplete,
    checkAvailability,
    buildBackendsState,
    handleMessage,
  };
}
