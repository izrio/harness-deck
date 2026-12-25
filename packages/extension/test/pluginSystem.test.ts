import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PLUGIN_MANIFEST_FILENAME,
  PLUGIN_TEMPLATES,
  parsePluginManifest,
  resolveSecretTemplates,
  scanPluginsDirectory,
} from '../src/extensions/pluginManifest.ts';
import {
  OfficialPluginRegistry,
  PluginRegistry,
  pluginSecretStorageKey,
} from '../src/extensions/pluginRegistry.ts';
import type { KeyValueStore, SecretStore } from '../src/host/HostPlatform.ts';

function memoryKeyValueStore(): KeyValueStore {
  const map = new Map<string, unknown>();
  return {
    get: <T>(key: string) => (map.has(key) ? (map.get(key) as T) : undefined),
    update: async (key: string, value: unknown) => {
      if (value === undefined) {
        map.delete(key);
      } else {
        map.set(key, value);
      }
    },
  };
}

function memorySecretStore(): SecretStore & { readonly raw: Map<string, string> } {
  const raw = new Map<string, string>();
  const listeners = new Set<(key: string) => void>();
  return {
    raw,
    get: async (key: string) => raw.get(key),
    store: async (key: string, value: string) => {
      raw.set(key, value);
      for (const listener of listeners) listener(key);
    },
    delete: async (key: string) => {
      raw.delete(key);
      for (const listener of listeners) listener(key);
    },
    onDidChange: (listener: (key: string) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writePluginDir(root: string, folderName: string, manifest: unknown): Promise<string> {
  const dir = join(root, folderName);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2), 'utf8');
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('pluginManifest validation', () => {
  it('accepts a complete valid declarative manifest and deduplicates permissions', () => {
    const res = parsePluginManifest({
      id: 'acme.tracker',
      name: 'Acme Tracker',
      version: '1.2.0',
      description: 'Track Acme issues inside Halo.',
      category: 'workflow',
      author: 'Acme Corp',
      homepage: 'https://acme.example.com',
      permissions: ['network', 'mcp', 'secrets', 'commands', 'sidebar', 'mcp'],
      secrets: [{ key: 'ACME_TOKEN', label: 'Acme API Token', required: true }],
      mcpServers: [
        {
          name: 'acme',
          transport: 'http',
          url: 'https://mcp.acme.example.com/sse',
          headers: { Authorization: 'Bearer ${secret:ACME_TOKEN}' },
        },
      ],
      commands: [
        {
          name: 'acme-list',
          description: 'List Acme tickets',
          prompt: 'List open Acme tickets.',
        },
      ],
      panel: {
        title: 'Acme',
        mode: 'iframe',
        iframeUrl: 'https://acme.example.com/embed',
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.manifest.id).toBe('acme.tracker');
      expect(res.manifest.permissions).toEqual(['network', 'mcp', 'secrets', 'commands', 'sidebar']);
    }
  });

  it('rejects invalid plugin IDs including traversal and path separators', () => {
    const invalidIds = ['../evil', 'foo..bar', 'a/b', 'a\\b', 'Uppercase', 'x', '.hidden', '-dash'];
    for (const id of invalidIds) {
      const res = parsePluginManifest({
        id,
        name: 'Bad',
        version: '1.0.0',
        description: 'Invalid id test',
        category: 'devtools',
        permissions: [],
      });
      expect(res.ok, `Expected id "${id}" to fail`).toBe(false);
    }
  });

  it('rejects unsafe iframe protocols and missing network permission', () => {
    for (const iframeUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<h1>x</h1>']) {
      const res = parsePluginManifest({
        id: 'bad.iframe',
        name: 'Bad Iframe',
        version: '1.0.0',
        description: 'Unsafe protocol',
        category: 'devtools',
        permissions: ['sidebar', 'network'],
        panel: { title: 'Bad', mode: 'iframe', iframeUrl },
      });
      expect(res.ok, `Expected iframeUrl "${iframeUrl}" to fail`).toBe(false);
    }

    const noNetwork = parsePluginManifest({
      id: 'no.network',
      name: 'No Network',
      version: '1.0.0',
      description: 'Missing network permission',
      category: 'devtools',
      permissions: ['sidebar'],
      panel: { title: 'Panel', mode: 'iframe', iframeUrl: 'https://example.com' },
    });
    expect(noNetwork.ok).toBe(false);
    if (!noNetwork.ok) {
      expect(noNetwork.error).toContain('network');
    }
  });

  it('enforces matching permissions for mcpServers, secrets, commands, and panel', () => {
    const missingMcp = parsePluginManifest({
      id: 'miss.mcp',
      name: 'Missing MCP',
      version: '1.0.0',
      description: 'desc',
      category: 'devtools',
      permissions: [],
      mcpServers: [{ name: 'srv', transport: 'stdio', command: 'echo' }],
    });
    expect(missingMcp.ok).toBe(false);
    if (!missingMcp.ok) expect(missingMcp.error).toContain('mcp');

    const missingSecrets = parsePluginManifest({
      id: 'miss.secrets',
      name: 'Missing Secrets',
      version: '1.0.0',
      description: 'desc',
      category: 'devtools',
      permissions: [],
      secrets: [{ key: 'API_KEY', label: 'API Key' }],
    });
    expect(missingSecrets.ok).toBe(false);
    if (!missingSecrets.ok) expect(missingSecrets.error).toContain('secrets');

    const missingCommands = parsePluginManifest({
      id: 'miss.commands',
      name: 'Missing Commands',
      version: '1.0.0',
      description: 'desc',
      category: 'devtools',
      permissions: [],
      commands: [{ name: 'hi', description: 'Say hi', prompt: 'Hello' }],
    });
    expect(missingCommands.ok).toBe(false);
    if (!missingCommands.ok) expect(missingCommands.error).toContain('commands');

    const missingSidebar = parsePluginManifest({
      id: 'miss.sidebar',
      name: 'Missing Sidebar',
      version: '1.0.0',
      description: 'desc',
      category: 'devtools',
      permissions: [],
      panel: { title: 'Panel', mode: 'cards', cards: [] },
    });
    expect(missingSidebar.ok).toBe(false);
    if (!missingSidebar.ok) expect(missingSidebar.error).toContain('sidebar');
  });

  it('rejects duplicate secret keys and unsafe openUrl actions', () => {
    const dupSecrets = parsePluginManifest({
      id: 'dup.secrets',
      name: 'Dup',
      version: '1.0.0',
      description: 'desc',
      category: 'devtools',
      permissions: ['secrets'],
      secrets: [
        { key: 'TOKEN', label: 'Token 1' },
        { key: 'TOKEN', label: 'Token 2' },
      ],
    });
    expect(dupSecrets.ok).toBe(false);

    const badAction = parsePluginManifest({
      id: 'bad.action',
      name: 'Bad Action',
      version: '1.0.0',
      description: 'desc',
      category: 'devtools',
      permissions: ['sidebar'],
      panel: {
        title: 'Bad',
        mode: 'cards',
        cards: [
          {
            id: 'c1',
            title: 'Card',
            actions: [{ id: 'a1', label: 'Go', kind: 'openUrl', value: 'javascript:alert(1)' }],
          },
        ],
      },
    });
    expect(badAction.ok).toBe(false);
  });

  it('validates built-in Linear and GitHub Issues templates cleanly', () => {
    for (const templateId of ['linear', 'github-issues'] as const) {
      const parsed = parsePluginManifest(PLUGIN_TEMPLATES[templateId]);
      expect(parsed.ok, `Template "${templateId}" failed validation`).toBe(true);
    }
  });

  it('resolves ${secret:KEY} templates without prototype lookup', () => {
    expect(resolveSecretTemplates(undefined, { API_KEY: 'abc' })).toBeUndefined();
    expect(
      resolveSecretTemplates(
        {
          Authorization: 'Bearer ${secret:API_KEY}',
          Missing: 'x-${secret:UNKNOWN}-y',
          Proto: '${secret:toString}',
        },
        { API_KEY: 'super-secret' },
      ),
    ).toEqual({
      Authorization: 'Bearer super-secret',
      Missing: 'x-${secret:UNKNOWN}-y',
      Proto: '${secret:toString}',
    });
  });
});

describe('scanPluginsDirectory', () => {
  it('returns empty array for nonexistent directory', async () => {
    const entries = await scanPluginsDirectory(join(tmpdir(), 'halo-does-not-exist-987654'), 'user');
    expect(entries).toEqual([]);
  });

  it('loads valid plugins, isolates malformed ones, and rejects escaping symlinks', async () => {
    const pluginsRoot = await makeTempDir('halo-plugins-scan-');
    const outsideDir = await makeTempDir('halo-plugins-outside-');

    await writePluginDir(pluginsRoot, 'good-plugin', {
      id: 'good.plugin',
      name: 'Good Plugin',
      version: '1.0.0',
      description: 'Valid plugin',
      category: 'workflow',
      permissions: [],
    });

    const badDir = join(pluginsRoot, 'bad-json');
    await mkdir(badDir, { recursive: true });
    await writeFile(join(badDir, PLUGIN_MANIFEST_FILENAME), '{not-valid-json', 'utf8');

    const emptyDir = join(pluginsRoot, 'not-a-plugin');
    await mkdir(emptyDir, { recursive: true });

    const outsidePlugin = await writePluginDir(outsideDir, 'escaped', {
      id: 'escaped.plugin',
      name: 'Escaped',
      version: '1.0.0',
      description: 'Should be rejected',
      category: 'devtools',
      permissions: [],
    });
    await symlink(outsidePlugin, join(pluginsRoot, 'symlink-escape'));

    const entries = await scanPluginsDirectory(pluginsRoot, 'user');
    expect(entries.length).toBe(3);

    const good = entries.find((e) => e.id === 'good.plugin');
    expect(good?.manifest?.name).toBe('Good Plugin');
    expect(good?.error).toBeUndefined();

    const bad = entries.find((e) => e.id === 'bad-json');
    expect(bad?.manifest).toBeUndefined();
    expect(bad?.error).toContain('Invalid JSON');

    const escaped = entries.find((e) => e.id === 'symlink-escape');
    expect(escaped?.manifest).toBeUndefined();
    expect(escaped?.error).toContain('outside');
  });
});

describe('PluginRegistry', () => {
  it('stays backward-compatible with OfficialPluginRegistry alias', async () => {
    const store = memoryKeyValueStore();
    const reg = new OfficialPluginRegistry(store);
    expect(reg).toBeInstanceOf(PluginRegistry);
    expect(reg.isEnabled('halo.circle')).toBe(false);
    expect(await reg.setEnabled('halo.circle', true)).toBe(true);
    expect(reg.isEnabled('halo.circle')).toBe(true);

    const reloaded = new OfficialPluginRegistry(store);
    expect(reloaded.isEnabled('halo.circle')).toBe(true);
  });

  it('prefers workspace plugin over user plugin on same ID and protects official IDs', async () => {
    const userDir = await makeTempDir('halo-user-plugins-');
    const wsDir = await makeTempDir('halo-ws-plugins-');

    await writePluginDir(userDir, 'shared', {
      id: 'shared.plugin',
      name: 'User Version',
      version: '1.0.0',
      description: 'From user dir',
      category: 'workflow',
      permissions: [],
    });
    await writePluginDir(wsDir, 'shared', {
      id: 'shared.plugin',
      name: 'Workspace Version',
      version: '2.0.0',
      description: 'From workspace dir',
      category: 'workflow',
      permissions: [],
    });
    await writePluginDir(wsDir, 'shadow-circle', {
      id: 'halo.circle',
      name: 'Fake Circle',
      version: '9.9.9',
      description: 'Should never shadow official plugin',
      category: 'collab',
      permissions: [],
    });

    const reg = new PluginRegistry(memoryKeyValueStore(), {
      userPluginsDir: userDir,
      workspacePluginsDir: wsDir,
    });
    await reg.reload();

    const shared = reg.getPlugin('shared.plugin');
    expect(shared?.name).toBe('Workspace Version');
    expect(shared?.version).toBe('2.0.0');
    expect(shared?.source).toBe('workspace');

    const circle = reg.getPlugin('halo.circle');
    expect(circle?.official).toBe(true);
    expect(circle?.name).toBe('Halo Circle');
    expect(circle?.version).toBe('1.0.0');
    expect(reg.getState().items.filter((i) => i.id === 'halo.circle')).toHaveLength(1);
  });

  it('masks secrets in view model and resolves ${secret:KEY} for enabled MCP servers only', async () => {
    const userDir = await makeTempDir('halo-user-secrets-');
    const store = memoryKeyValueStore();
    const secrets = memorySecretStore();

    await writePluginDir(userDir, 'demo-mcp', {
      id: 'demo.mcp',
      name: 'Demo MCP',
      version: '1.0.0',
      description: 'Test MCP secrets resolution',
      category: 'devtools',
      permissions: ['mcp', 'secrets', 'commands'],
      secrets: [{ key: 'DEMO_TOKEN', label: 'Demo Token', required: true }],
      mcpServers: [
        {
          name: 'demo-http',
          transport: 'http',
          url: 'https://demo.example.com/mcp',
          headers: { Authorization: 'Bearer ${secret:DEMO_TOKEN}' },
        },
        {
          name: 'demo-stdio',
          transport: 'stdio',
          command: 'node',
          args: ['server.js'],
          env: { API_TOKEN: '${secret:DEMO_TOKEN}' },
        },
      ],
      commands: [{ name: 'demo-run', description: 'Run demo', prompt: 'Run the demo task.' }],
    });

    const reg = new PluginRegistry(store, { userPluginsDir: userDir, secrets });
    await reg.reload();

    expect(reg.getPlugin('demo.mcp')?.configuredSecrets).toEqual([]);
    expect(await reg.resolveEnabledMcpServers()).toEqual([]);
    expect(reg.getEnabledCommands()).toEqual([]);

    const secretValue = 'sk-ultra-secret-value-12345';
    await reg.saveSecret('demo.mcp', 'DEMO_TOKEN', secretValue);
    expect(secrets.raw.get(pluginSecretStorageKey('demo.mcp', 'DEMO_TOKEN'))).toBe(secretValue);

    const state = reg.getState();
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain(secretValue);
    expect(reg.getPlugin('demo.mcp')?.configuredSecrets).toEqual(['DEMO_TOKEN']);

    // Still disabled -> no MCP servers or commands exposed.
    expect(await reg.resolveEnabledMcpServers()).toEqual([]);
    expect(reg.getEnabledCommands()).toEqual([]);

    // Enable plugin -> MCP servers and commands resolved.
    await reg.setEnabled('demo.mcp', true);
    const mcpServers = await reg.resolveEnabledMcpServers();
    expect(mcpServers).toEqual([
      {
        pluginId: 'demo.mcp',
        name: 'demo-http',
        transport: 'http',
        url: 'https://demo.example.com/mcp',
        headers: { Authorization: `Bearer ${secretValue}` },
      },
      {
        pluginId: 'demo.mcp',
        name: 'demo-stdio',
        transport: 'stdio',
        command: 'node',
        args: ['server.js'],
        env: { API_TOKEN: secretValue },
      },
    ]);
    expect(reg.getEnabledCommands()).toEqual([
      { pluginId: 'demo.mcp', name: 'demo-run', description: 'Run demo', prompt: 'Run the demo task.' },
    ]);

    await reg.deleteSecret('demo.mcp', 'DEMO_TOKEN');
    expect(reg.getPlugin('demo.mcp')?.configuredSecrets).toEqual([]);
    const stateAfterDelete = await reg.getStateWithSecrets();
    expect(stateAfterDelete.items.find((i) => i.id === 'demo.mcp')?.configuredSecrets).toEqual([]);
  });

  it('installs from directory, manifest JSON, and templates, and uninstalls cleanly', async () => {
    const userDir = await makeTempDir('halo-install-user-');
    const srcDir = await makeTempDir('halo-install-src-');
    const store = memoryKeyValueStore();
    const secrets = memorySecretStore();

    const pluginSrc = await writePluginDir(srcDir, 'local-tool', {
      id: 'local.tool',
      name: 'Local Tool',
      version: '0.1.0',
      description: 'Installed from directory',
      category: 'quality',
      permissions: ['commands', 'secrets'],
      secrets: [{ key: 'LOCAL_KEY', label: 'Local Key' }],
      commands: [{ name: 'local-check', description: 'Check locally', prompt: 'Run check' }],
    });
    await writeFile(join(pluginSrc, 'README.md'), '# Local Tool\n', 'utf8');

    const reg = new PluginRegistry(store, { userPluginsDir: userDir, secrets });
    const installedFromDir = await reg.installFromDirectory(pluginSrc);
    expect(installedFromDir.id).toBe('local.tool');
    expect(installedFromDir.enabled).toBe(true);
    expect(installedFromDir.source).toBe('local');
    await expect(stat(join(userDir, 'local.tool', 'README.md'))).resolves.toBeTruthy();

    await reg.saveSecret('local.tool', 'LOCAL_KEY', 'secret-local');
    expect(reg.getPlugin('local.tool')?.configuredSecrets).toEqual(['LOCAL_KEY']);

    // Install from manifest JSON
    const jsonInstalled = await reg.installFromManifestJson(
      JSON.stringify({
        id: 'json.plugin',
        name: 'JSON Plugin',
        version: '1.0.0',
        description: 'Installed from JSON',
        category: 'devtools',
        permissions: [],
      }),
    );
    expect(jsonInstalled.id).toBe('json.plugin');
    expect(jsonInstalled.enabled).toBe(true);

    // Install built-in templates
    const linear = await reg.installTemplate('linear');
    expect(linear.id).toBe('connector.linear');
    expect(linear.enabled).toBe(true);

    const gh = await reg.installTemplate('github-issues');
    expect(gh.id).toBe('connector.github-issues');
    expect(gh.enabled).toBe(true);

    // Official plugins cannot be uninstalled
    await expect(reg.uninstallPlugin('halo.circle')).rejects.toThrow(/official/i);

    // Uninstall removes files, secrets, and enabled state
    expect(await reg.uninstallPlugin('local.tool')).toBe(true);
    expect(reg.getPlugin('local.tool')).toBeUndefined();
    expect(reg.isEnabled('local.tool')).toBe(false);
    expect(secrets.raw.has(pluginSecretStorageKey('local.tool', 'LOCAL_KEY'))).toBe(false);
    await expect(stat(join(userDir, 'local.tool'))).rejects.toThrow();

    // Uninstalling unknown plugin returns false
    expect(await reg.uninstallPlugin('nonexistent.plugin')).toBe(false);
  });

  it('prevents enabling malformed plugins and rejects installing reserved official ID', async () => {
    const userDir = await makeTempDir('halo-broken-user-');
    const brokenDir = join(userDir, 'broken');
    await mkdir(brokenDir, { recursive: true });
    await writeFile(
      join(brokenDir, PLUGIN_MANIFEST_FILENAME),
      JSON.stringify({ id: 'broken.plugin', name: 'Broken' }),
      'utf8',
    );

    const reg = new PluginRegistry(memoryKeyValueStore(), { userPluginsDir: userDir });
    await reg.reload();
    expect(reg.getPlugin('broken.plugin')?.error).toBeTruthy();
    expect(await reg.setEnabled('broken.plugin', true)).toBe(false);
    expect(reg.isEnabled('broken.plugin')).toBe(false);

    await expect(
      reg.installFromManifestJson(
        JSON.stringify({
          id: 'halo.circle',
          name: 'Spoof',
          version: '1.0.0',
          description: 'Attempt to shadow official plugin',
          category: 'collab',
          permissions: [],
        }),
      ),
    ).rejects.toThrow(/official/i);
  });
});
