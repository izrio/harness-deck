/**
 * 统一插件注册表（F9 开放声明式第三方插件系统 + 官方预置插件）：
 * - 统一管理官方内置插件（`halo.circle`）、用户目录插件（`~/.halo/plugins/<id>/halo-plugin.json`）
 *   与工作区插件（`<workspace>/.halo/plugins/<id>/halo-plugin.json`）；
 * - 工作区插件覆盖同 ID 的用户插件；官方插件 ID 受保护，不能被外部插件覆盖或卸载；
 * - 插件密钥仅保存在宿主 `SecretStore`（`halo.plugin.secret.<pluginId>.<key>`），
 *   向 Webview 投影的视图模型只暴露 `configuredSecrets` 键名列表，永不泄漏明文值；
 * - 启用状态保存在宿主 `globalState`，在 VS Code / Remote-WSL / JetBrains / Desktop 全端保持一致。
 */
import { cp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  HaloPluginCommandSpec,
  HaloPluginId,
  HaloPluginManifest,
  HaloPluginTemplateId,
  InstalledPluginView,
  PluginsState,
} from '@harness-deck/shared';
import type { KeyValueStore, SecretStore } from '../host/HostPlatform.ts';
import {
  isRealPathInside,
  isValidPluginId,
  isValidSecretKey,
  parsePluginManifest,
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_TEMPLATES,
  readAndParseManifestFile,
  resolveSecretTemplates,
  scanPluginsDirectory,
  type LoadedPluginEntry,
} from './pluginManifest.ts';

const ENABLED_PLUGINS_STORAGE_KEY = 'harnessDeck.plugins.enabled';
const PLUGIN_SECRET_PREFIX = 'halo.plugin.secret.';

interface OfficialPluginDefinition {
  readonly id: HaloPluginId;
  readonly name: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly taglineZh: string;
  readonly taglineEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
  readonly version: string;
  readonly category: 'collab' | 'workflow' | 'quality' | 'devtools';
  readonly workbenchModule?: 'circle';
  readonly contributedMcpName?: string;
  readonly defaultEnabled: boolean;
  readonly highlightsZh: readonly string[];
  readonly highlightsEn: readonly string[];
}

export const OFFICIAL_PLUGINS: readonly OfficialPluginDefinition[] = [
  {
    id: 'halo.circle',
    name: 'Halo Circle',
    nameZh: 'Halo 团队协作圈',
    nameEn: 'Halo Circle',
    taglineZh: '面向研发项目组的双环自进化 AI 协作空间',
    taglineEn: 'Dual-loop self-evolving AI collaboration circle for dev teams',
    descriptionZh:
      '支持自托管部署（公网服务器或内网皆可）与多仓库 GitLab 协作：前后端成员与各自的本地 AI、Docker 云端定时/Webhook Bot 同处一个协作圈，支持 @队友 AI 跨仓联调、机主自控 L0~L4 激进 Worktree 预修复、确定性反假绿验证证明包，以及「夜间复盘官 Bot + 错题本不同日期三振晋升 + 每周约束 GC」自进化闭环。',
    descriptionEn:
      'Self-hostable on public cloud or intranet servers with multi-repo GitLab support: collaborate with teammates, local AIs, and Docker cloud bots in one circle. Features @peer-AI multi-repo collaboration, owner-controlled L0-L4 Worktree pre-fixes with deterministic Red-to-Green verification proofs, plus nightly retrospective bots with 3-strike lesson promotion and weekly constraint GC.',
    version: '1.0.0',
    category: 'collab',
    workbenchModule: 'circle',
    contributedMcpName: 'halo-circle',
    defaultEnabled: false,
    highlightsZh: [
      '自托管 Docker Hub 数据库优先（公网 / 内网皆可），一服支持多圈子',
      '@队友 AI 跨仓协同 & 内置 halo-circle MCP 支持 AI 互 @',
      '机主自选 L0~L4 接待等级 + 宿主确定性反假绿证明包',
      '云端定时巡检 Bot + GitLab MR 跨仓影响雷达与联动 MR 组',
      '夜间复盘官 Bot 自动沉淀错题本，不同日期三振晋升业务仓硬门禁',
    ],
    highlightsEn: [
      'Self-hosted Docker Hub SQLite WAL (public cloud or intranet), multi-circle ready',
      '@peer-AI multi-repo collaboration & built-in halo-circle MCP for AI-to-AI handoffs',
      'Owner-controlled L0-L4 trust tiers with deterministic Red-to-Green verification proofs',
      'Cloud cron scanner bots + GitLab MR cross-repo impact radar & linked MR pairs',
      'Nightly retrospective bot with distinct-day 3-strike promotion to CI guardrails & weekly GC',
    ],
  },
];

export interface PluginRegistryOptions {
  readonly secrets?: SecretStore;
  readonly userPluginsDir?: string;
  readonly workspacePluginsDir?: string;
}

export interface ResolvedPluginMcpServer {
  readonly pluginId: string;
  readonly name: string;
  readonly transport: 'stdio' | 'http' | 'sse';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Record<string, string>;
  readonly url?: string;
  readonly headers?: Record<string, string>;
}

export function pluginSecretStorageKey(pluginId: string, key: string): string {
  return `${PLUGIN_SECRET_PREFIX}${pluginId}.${key}`;
}

export class PluginRegistry {
  private readonly store: KeyValueStore;
  private readonly secrets?: SecretStore;
  private readonly userPluginsDir?: string;
  private workspacePluginsDir?: string;
  private readonly officialIds: ReadonlySet<string>;
  private enabledMap: Record<string, boolean>;
  private userEntries = new Map<string, LoadedPluginEntry>();
  private workspaceEntries = new Map<string, LoadedPluginEntry>();
  private configuredSecretsMap = new Map<string, readonly string[]>();

  constructor(store: KeyValueStore, options?: PluginRegistryOptions) {
    this.store = store;
    this.secrets = options?.secrets;
    this.userPluginsDir = options?.userPluginsDir;
    this.workspacePluginsDir = options?.workspacePluginsDir;
    this.officialIds = new Set(OFFICIAL_PLUGINS.map((def) => def.id));

    const saved = store.get<Record<string, boolean>>(ENABLED_PLUGINS_STORAGE_KEY);
    this.enabledMap = {};
    if (saved && typeof saved === 'object') {
      for (const [key, value] of Object.entries(saved)) {
        if (typeof value === 'boolean') {
          this.enabledMap[key] = value;
        }
      }
    }
    for (const def of OFFICIAL_PLUGINS) {
      this.enabledMap[def.id] = typeof saved?.[def.id] === 'boolean' ? saved[def.id]! : def.defaultEnabled;
    }
  }

  private getEffectiveExternalEntries(): LoadedPluginEntry[] {
    const merged = new Map<string, LoadedPluginEntry>();
    for (const [id, entry] of this.userEntries.entries()) {
      if (this.officialIds.has(id)) continue;
      merged.set(id, entry);
    }
    for (const [id, entry] of this.workspaceEntries.entries()) {
      if (this.officialIds.has(id)) continue;
      merged.set(id, entry);
    }
    return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private findEffectiveExternalEntry(id: string): LoadedPluginEntry | undefined {
    if (this.officialIds.has(id)) return undefined;
    return this.workspaceEntries.get(id) ?? this.userEntries.get(id);
  }

  private async refreshConfiguredSecretsFor(pluginId: string, manifest?: HaloPluginManifest): Promise<void> {
    if (!this.secrets || !manifest?.secrets?.length) {
      this.configuredSecretsMap.delete(pluginId);
      return;
    }
    const configured: string[] = [];
    for (const spec of manifest.secrets) {
      const value = await this.secrets.get(pluginSecretStorageKey(pluginId, spec.key));
      if (typeof value === 'string' && value.length > 0) {
        configured.push(spec.key);
      }
    }
    if (configured.length > 0) {
      this.configuredSecretsMap.set(pluginId, configured);
    } else {
      this.configuredSecretsMap.delete(pluginId);
    }
  }

  private async refreshAllConfiguredSecrets(): Promise<void> {
    const next = new Map<string, readonly string[]>();
    if (!this.secrets) {
      this.configuredSecretsMap = next;
      return;
    }
    for (const entry of this.getEffectiveExternalEntries()) {
      const secretsSpec = entry.manifest?.secrets;
      if (!secretsSpec?.length) continue;
      const configured: string[] = [];
      for (const spec of secretsSpec) {
        const value = await this.secrets.get(pluginSecretStorageKey(entry.id, spec.key));
        if (typeof value === 'string' && value.length > 0) {
          configured.push(spec.key);
        }
      }
      if (configured.length > 0) {
        next.set(entry.id, configured);
      }
    }
    this.configuredSecretsMap = next;
  }

  async reload(workspacePluginsDir?: string): Promise<void> {
    if (workspacePluginsDir !== undefined) {
      this.workspacePluginsDir = workspacePluginsDir;
    }

    const nextUser = new Map<string, LoadedPluginEntry>();
    if (this.userPluginsDir) {
      const scanned = await scanPluginsDirectory(this.userPluginsDir, 'user');
      for (const entry of scanned) {
        if (this.officialIds.has(entry.id)) continue;
        nextUser.set(entry.id, entry);
      }
    }

    const nextWorkspace = new Map<string, LoadedPluginEntry>();
    if (this.workspacePluginsDir) {
      const scanned = await scanPluginsDirectory(this.workspacePluginsDir, 'workspace');
      for (const entry of scanned) {
        if (this.officialIds.has(entry.id)) continue;
        nextWorkspace.set(entry.id, entry);
      }
    }

    this.userEntries = nextUser;
    this.workspaceEntries = nextWorkspace;
    await this.refreshAllConfiguredSecrets();
  }

  isEnabled(id: string): boolean {
    if (!this.officialIds.has(id)) {
      const entry = this.findEffectiveExternalEntry(id);
      if (entry?.error) return false;
    }
    return Boolean(this.enabledMap[id]);
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    if (enabled && !this.officialIds.has(id)) {
      const entry = this.findEffectiveExternalEntry(id);
      if (entry?.error) return false;
    }
    const prev = Boolean(this.enabledMap[id]);
    if (prev === enabled) return false;
    this.enabledMap = { ...this.enabledMap, [id]: enabled };
    await this.store.update(ENABLED_PLUGINS_STORAGE_KEY, this.enabledMap);
    return true;
  }

  getState(): PluginsState {
    const officialItems: InstalledPluginView[] = OFFICIAL_PLUGINS.map((def) => ({
      id: def.id,
      name: def.name,
      nameZh: def.nameZh,
      nameEn: def.nameEn,
      taglineZh: def.taglineZh,
      taglineEn: def.taglineEn,
      descriptionZh: def.descriptionZh,
      descriptionEn: def.descriptionEn,
      version: def.version,
      category: def.category,
      official: true,
      enabled: this.isEnabled(def.id),
      source: 'official',
      ...(def.workbenchModule ? { workbenchModule: def.workbenchModule } : {}),
      ...(def.contributedMcpName ? { contributedMcpName: def.contributedMcpName } : {}),
      highlightsZh: def.highlightsZh,
      highlightsEn: def.highlightsEn,
    }));

    const externalItems: InstalledPluginView[] = this.getEffectiveExternalEntries().map((entry) => {
      const source = entry.source === 'user' ? 'local' : 'workspace';
      if (!entry.manifest) {
        const errorText = entry.error ?? 'Invalid plugin manifest';
        return {
          id: entry.id,
          name: entry.id,
          nameZh: entry.id,
          nameEn: entry.id,
          taglineZh: errorText,
          taglineEn: errorText,
          descriptionZh: errorText,
          descriptionEn: errorText,
          version: '0.0.0',
          category: 'devtools',
          official: false,
          enabled: false,
          source,
          installPath: entry.dirPath,
          error: errorText,
          highlightsZh: [],
          highlightsEn: [],
        };
      }

      const m = entry.manifest;
      const configuredSecrets = this.configuredSecretsMap.get(m.id);
      return {
        id: m.id,
        name: m.name,
        nameZh: m.name,
        nameEn: m.name,
        taglineZh: m.description,
        taglineEn: m.description,
        descriptionZh: m.description,
        descriptionEn: m.description,
        version: m.version,
        category: m.category,
        official: false,
        enabled: this.isEnabled(m.id),
        source,
        ...(m.author ? { author: m.author } : {}),
        ...(m.homepage ? { homepage: m.homepage } : {}),
        permissions: [...m.permissions],
        ...(m.secrets ? { secrets: m.secrets } : {}),
        configuredSecrets: configuredSecrets ? [...configuredSecrets] : [],
        ...(m.mcpServers ? { mcpServers: m.mcpServers } : {}),
        ...(m.commands ? { commands: m.commands } : {}),
        ...(m.panel ? { panel: m.panel } : {}),
        installPath: entry.dirPath,
        ...(entry.error ? { error: entry.error } : {}),
        highlightsZh: [],
        highlightsEn: [],
      };
    });

    return { items: [...officialItems, ...externalItems] };
  }

  async getStateWithSecrets(): Promise<PluginsState> {
    await this.refreshAllConfiguredSecrets();
    return this.getState();
  }

  getPlugin(id: string): InstalledPluginView | undefined {
    return this.getState().items.find((item) => item.id === id);
  }

  private requireUserPluginsDir(): string {
    if (!this.userPluginsDir) {
      throw new Error('userPluginsDir is not configured');
    }
    return this.userPluginsDir;
  }

  private async persistEnabled(id: string, enabled: boolean): Promise<void> {
    this.enabledMap = { ...this.enabledMap, [id]: enabled };
    await this.store.update(ENABLED_PLUGINS_STORAGE_KEY, this.enabledMap);
  }

  async installFromDirectory(srcDir: string): Promise<InstalledPluginView> {
    const userPluginsDir = this.requireUserPluginsDir();
    const srcReal = await realpath(srcDir);
    const candidateManifestPath = join(srcReal, PLUGIN_MANIFEST_FILENAME);
    const manifestReal = await realpath(candidateManifestPath);
    if (!isRealPathInside(srcReal, manifestReal)) {
      throw new Error(`Manifest "${PLUGIN_MANIFEST_FILENAME}" resolves outside plugin source directory`);
    }

    const parsed = await readAndParseManifestFile(manifestReal);
    if (!parsed.ok) {
      throw new Error(`Invalid plugin manifest: ${parsed.error}`);
    }
    const manifest = parsed.manifest;
    if (this.officialIds.has(manifest.id)) {
      throw new Error(`Cannot install plugin with reserved official id "${manifest.id}"`);
    }

    await mkdir(userPluginsDir, { recursive: true });
    const userRootReal = await realpath(userPluginsDir);
    const targetDir = join(userRootReal, manifest.id);
    if (!isRealPathInside(userRootReal, targetDir)) {
      throw new Error(`Invalid plugin target directory for "${manifest.id}"`);
    }

    let isSameDir = false;
    try {
      const targetReal = await realpath(targetDir);
      isSameDir = targetReal === srcReal;
    } catch {
      isSameDir = false;
    }

    if (!isSameDir) {
      await rm(targetDir, { recursive: true, force: true });
      await cp(srcReal, targetDir, { recursive: true });
    }

    await this.persistEnabled(manifest.id, true);
    await this.reload();
    const installed = this.getPlugin(manifest.id);
    if (!installed) {
      throw new Error(`Plugin "${manifest.id}" failed to load after installation`);
    }
    return installed;
  }

  async installFromManifestJson(rawJson: string): Promise<InstalledPluginView> {
    const userPluginsDir = this.requireUserPluginsDir();
    let raw: unknown;
    try {
      raw = JSON.parse(rawJson);
    } catch (err) {
      throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }

    const parsed = parsePluginManifest(raw);
    if (!parsed.ok) {
      throw new Error(`Invalid plugin manifest: ${parsed.error}`);
    }
    const manifest = parsed.manifest;
    if (this.officialIds.has(manifest.id)) {
      throw new Error(`Cannot install plugin with reserved official id "${manifest.id}"`);
    }

    await mkdir(userPluginsDir, { recursive: true });
    const userRootReal = await realpath(userPluginsDir);
    const targetDir = join(userRootReal, manifest.id);
    if (!isRealPathInside(userRootReal, targetDir)) {
      throw new Error(`Invalid plugin target directory for "${manifest.id}"`);
    }

    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, PLUGIN_MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    await this.persistEnabled(manifest.id, true);
    await this.reload();
    const installed = this.getPlugin(manifest.id);
    if (!installed) {
      throw new Error(`Plugin "${manifest.id}" failed to load after installation`);
    }
    return installed;
  }

  async installTemplate(templateId: HaloPluginTemplateId): Promise<InstalledPluginView> {
    const template = PLUGIN_TEMPLATES[templateId];
    if (!template) {
      throw new Error(`Unknown plugin template "${String(templateId)}"`);
    }
    return this.installFromManifestJson(JSON.stringify(template, null, 2));
  }

  async uninstallPlugin(id: string): Promise<boolean> {
    if (this.officialIds.has(id)) {
      throw new Error(`Cannot uninstall official plugin "${id}"`);
    }
    if (!isValidPluginId(id)) {
      throw new Error(`Invalid plugin id "${id}"`);
    }

    const userEntry = this.userEntries.get(id);
    const workspaceEntry = this.workspaceEntries.get(id);
    const knownManifest = userEntry?.manifest ?? workspaceEntry?.manifest;
    let removed = false;

    if (this.userPluginsDir) {
      try {
        const userRootReal = await realpath(this.userPluginsDir);
        const targetDir = join(userRootReal, id);
        if (isRealPathInside(userRootReal, targetDir) && userEntry) {
          await rm(targetDir, { recursive: true, force: true });
          removed = true;
        } else if (isRealPathInside(userRootReal, targetDir)) {
          const targetReal = await realpath(targetDir).catch(() => undefined);
          if (targetReal && isRealPathInside(userRootReal, targetReal)) {
            await rm(targetReal, { recursive: true, force: true });
            removed = true;
          }
        }
      } catch {
        // userPluginsDir does not exist yet; nothing to delete on disk.
      }
    }

    if (this.secrets) {
      const secretKeys = new Set<string>();
      for (const spec of knownManifest?.secrets ?? []) {
        secretKeys.add(spec.key);
      }
      for (const key of this.configuredSecretsMap.get(id) ?? []) {
        secretKeys.add(key);
      }
      for (const key of secretKeys) {
        await this.secrets.delete(pluginSecretStorageKey(id, key));
      }
    }
    this.configuredSecretsMap.delete(id);

    if (Object.prototype.hasOwnProperty.call(this.enabledMap, id)) {
      const next = { ...this.enabledMap };
      delete next[id];
      this.enabledMap = next;
      await this.store.update(ENABLED_PLUGINS_STORAGE_KEY, this.enabledMap);
      removed = true;
    }

    await this.reload();
    return removed;
  }

  async saveSecret(pluginId: string, key: string, value: string): Promise<void> {
    if (!this.secrets) {
      throw new Error('SecretStore is not configured');
    }
    if (!isValidPluginId(pluginId)) {
      throw new Error(`Invalid plugin id "${pluginId}"`);
    }
    if (!isValidSecretKey(key)) {
      throw new Error(`Invalid secret key "${key}"`);
    }

    if (value.trim().length === 0) {
      await this.deleteSecret(pluginId, key);
      return;
    }

    await this.secrets.store(pluginSecretStorageKey(pluginId, key), value);
    const entry = this.findEffectiveExternalEntry(pluginId);
    if (entry?.manifest) {
      await this.refreshConfiguredSecretsFor(pluginId, entry.manifest);
    } else {
      const existing = new Set(this.configuredSecretsMap.get(pluginId) ?? []);
      existing.add(key);
      this.configuredSecretsMap.set(pluginId, [...existing]);
    }
  }

  async deleteSecret(pluginId: string, key: string): Promise<void> {
    if (!this.secrets) {
      throw new Error('SecretStore is not configured');
    }
    if (!isValidPluginId(pluginId)) {
      throw new Error(`Invalid plugin id "${pluginId}"`);
    }
    if (!isValidSecretKey(key)) {
      throw new Error(`Invalid secret key "${key}"`);
    }

    await this.secrets.delete(pluginSecretStorageKey(pluginId, key));
    const current = this.configuredSecretsMap.get(pluginId);
    if (current) {
      const filtered = current.filter((item) => item !== key);
      if (filtered.length > 0) {
        this.configuredSecretsMap.set(pluginId, filtered);
      } else {
        this.configuredSecretsMap.delete(pluginId);
      }
    }
  }

  async resolveEnabledMcpServers(): Promise<readonly ResolvedPluginMcpServer[]> {
    const resolved: ResolvedPluginMcpServer[] = [];

    for (const entry of this.getEffectiveExternalEntries()) {
      const manifest = entry.manifest;
      if (!manifest || entry.error) continue;
      if (!this.isEnabled(manifest.id)) continue;
      if (!manifest.permissions.includes('mcp')) continue;
      if (!manifest.mcpServers?.length) continue;

      const secretValues: Record<string, string> = {};
      if (this.secrets && manifest.permissions.includes('secrets') && manifest.secrets?.length) {
        for (const spec of manifest.secrets) {
          const val = await this.secrets.get(pluginSecretStorageKey(manifest.id, spec.key));
          if (typeof val === 'string' && val.length > 0) {
            secretValues[spec.key] = val;
          }
        }
      }

      for (const spec of manifest.mcpServers) {
        const env = resolveSecretTemplates(spec.env, secretValues);
        const headers = resolveSecretTemplates(spec.headers, secretValues);
        resolved.push({
          pluginId: manifest.id,
          name: spec.name,
          transport: spec.transport,
          ...(spec.command !== undefined ? { command: spec.command } : {}),
          ...(spec.args !== undefined ? { args: spec.args } : {}),
          ...(env !== undefined ? { env } : {}),
          ...(spec.url !== undefined ? { url: spec.url } : {}),
          ...(headers !== undefined ? { headers } : {}),
        });
      }
    }

    return resolved;
  }

  getEnabledCommands(): readonly (HaloPluginCommandSpec & { readonly pluginId: string })[] {
    const commands: (HaloPluginCommandSpec & { readonly pluginId: string })[] = [];

    for (const entry of this.getEffectiveExternalEntries()) {
      const manifest = entry.manifest;
      if (!manifest || entry.error) continue;
      if (!this.isEnabled(manifest.id)) continue;
      if (!manifest.permissions.includes('commands')) continue;
      if (!manifest.commands?.length) continue;

      for (const command of manifest.commands) {
        commands.push({
          ...command,
          pluginId: manifest.id,
        });
      }
    }

    return commands;
  }
}

/** 兼容别名：供现有宿主代码平滑迁移至统一 `PluginRegistry`。 */
export { PluginRegistry as OfficialPluginRegistry };
