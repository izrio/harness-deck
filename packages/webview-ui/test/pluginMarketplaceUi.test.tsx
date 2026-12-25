// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { HostSnapshot, HostToWebview, InstalledPluginView } from '@harness-deck/shared';
import { MarketplaceView } from '../src/components/workbench/MarketplaceView.tsx';
import { PluginPanelView } from '../src/components/workbench/PluginPanelView.tsx';
import { PluginDetailDialog } from '../src/components/workbench/marketplace/PluginDetailDialog.tsx';
import * as store from '../src/store.ts';

const posted: unknown[] = [];

function officialCirclePlugin(enabled = false): InstalledPluginView {
  return {
    id: 'halo.circle',
    name: 'Halo Circle',
    nameZh: 'Halo 协作圈',
    nameEn: 'Halo Circle',
    taglineZh: '团队双环协作',
    taglineEn: 'Dual-loop team collaboration',
    descriptionZh: '自托管 AI 协作空间',
    descriptionEn: 'Self-hosted AI collaboration space',
    version: '1.0.0',
    category: 'collab',
    official: true,
    source: 'official',
    enabled,
    workbenchModule: 'circle',
    contributedMcpName: 'halo-circle',
    highlightsZh: ['跨仓协作'],
    highlightsEn: ['Cross-repo collaboration'],
  };
}

function localLinearPlugin(overrides: Partial<InstalledPluginView> = {}): InstalledPluginView {
  return {
    id: 'connector.linear',
    name: 'Linear',
    nameZh: 'Linear',
    nameEn: 'Linear',
    taglineZh: 'Linear 议题连接器',
    taglineEn: 'Linear issue connector',
    descriptionZh: '接入 Linear 议题与周期工作流',
    descriptionEn: 'Connect Linear issues and cycles into Halo.',
    version: '1.0.0',
    category: 'workflow',
    official: false,
    source: 'local',
    enabled: true,
    author: 'Acme Corp',
    homepage: 'https://linear.app',
    installPath: '/home/user/.halo/plugins/connector.linear',
    permissions: ['network', 'mcp', 'secrets', 'commands', 'sidebar'],
    secrets: [
      {
        key: 'LINEAR_API_KEY',
        label: 'Linear API Key',
        description: 'Personal API key from Linear settings.',
        required: true,
      },
      {
        key: 'LINEAR_TEAM_KEY',
        label: 'Team Key',
      },
    ],
    configuredSecrets: ['LINEAR_API_KEY'],
    mcpServers: [
      {
        name: 'linear',
        transport: 'http',
        url: 'https://mcp.linear.app/sse',
      },
    ],
    commands: [
      {
        name: 'linear-triage',
        description: 'Triage my assigned Linear issues',
        prompt: 'List open Linear issues.',
        hint: 'optional filter',
      },
    ],
    panel: {
      title: 'Linear',
      mode: 'cards',
      description: 'Quick actions for Linear issues and cycles.',
      cards: [
        {
          id: 'my-issues',
          title: 'Assigned Issues',
          subtitle: 'Summarize open issues assigned to you.',
          badge: 'MCP',
          actions: [
            {
              id: 'triage-prompt',
              label: 'Triage Issues',
              kind: 'prompt',
              value: 'List my open Linear issues grouped by priority.',
            },
            {
              id: 'open-linear',
              label: 'Open Linear',
              kind: 'openUrl',
              value: 'https://linear.app/my-issues',
            },
          ],
        },
      ],
    },
    highlightsZh: [],
    highlightsEn: [],
    ...overrides,
  };
}

function baseSnapshot(plugins: readonly InstalledPluginView[] = []): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '0.32.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [], active: '' },
    session: { title: 'New Chat', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { pinned: [], includeActiveByDefault: true },
    commands: [],
    backends: {
      active: 'dsh',
      items: [{ id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true, builtin: true, running: true }],
    },
    extensions: {
      skills: { items: [] },
      mcp: { servers: [] },
      plugins: { items: plugins },
    },
    appearance: { theme: 'system', preset: 'default' },
    locale: 'en',
  };
}

const host = (message: HostToWebview) => act(() => store.applyHostMessage(message));

function openDialogTab(testId: string): void {
  const trigger = screen.getByTestId(testId);
  fireEvent.mouseDown(trigger, { button: 0 });
  fireEvent.click(trigger);
}

beforeAll(() => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => posted.push(message),
    getState: () => undefined,
    setState: () => undefined,
  });
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  Element.prototype.scrollIntoView ??= () => undefined;
});

afterEach(() => {
  cleanup();
  store.resetStoreForTests();
  posted.length = 0;
});

describe('PluginPanelView (F9)', () => {
  it('renders declarative cards, source badge, and dispatches invokePluginAction', () => {
    const onClose = vi.fn();
    host({ type: 'snapshot', payload: baseSnapshot([localLinearPlugin({ source: 'workspace' })]) });

    render(createElement(PluginPanelView, { pluginId: 'connector.linear', onClose }));

    expect(screen.getByTestId('plugin-panel-view-connector.linear')).toBeTruthy();
    expect(screen.getByTestId('plugin-panel-source-badge').textContent).toBe('Workspace');
    expect(screen.getByTestId('plugin-panel-card-my-issues')).toBeTruthy();
    expect(screen.getByText('Assigned Issues')).toBeTruthy();

    fireEvent.click(screen.getByTestId('plugin-panel-action-my-issues-triage-prompt'));
    expect(posted).toContainEqual({
      type: 'invokePluginAction',
      payload: {
        pluginId: 'connector.linear',
        actionId: 'triage-prompt',
        kind: 'prompt',
        value: 'List my open Linear issues grouped by priority.',
      },
    });

    fireEvent.click(screen.getByTestId('plugin-panel-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders strictly sandboxed iframe when http(s) URL and network permission are declared', () => {
    host({
      type: 'snapshot',
      payload: baseSnapshot([
        localLinearPlugin({
          id: 'iframe.ok',
          permissions: ['sidebar', 'network'],
          panel: {
            title: 'Status Board',
            mode: 'iframe',
            iframeUrl: 'https://status.example.com/embed',
          },
        }),
      ]),
    });

    render(createElement(PluginPanelView, { pluginId: 'iframe.ok' }));
    const iframe = screen.getByTestId('plugin-panel-iframe') as HTMLIFrameElement;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.getAttribute('src')).toBe('https://status.example.com/embed');
  });

  it('blocks iframe and shows warning when network permission is missing', () => {
    host({
      type: 'snapshot',
      payload: baseSnapshot([
        localLinearPlugin({
          id: 'iframe.nonet',
          permissions: ['sidebar'],
          panel: {
            title: 'Blocked Board',
            mode: 'iframe',
            iframeUrl: 'https://status.example.com/embed',
          },
        }),
      ]),
    });

    render(createElement(PluginPanelView, { pluginId: 'iframe.nonet' }));
    expect(screen.queryByTestId('plugin-panel-iframe')).toBeNull();
    expect(screen.getByTestId('plugin-panel-iframe-blocked').textContent).toContain('network');
  });

  it('blocks iframe and shows warning for non-http(s) URL protocols', () => {
    host({
      type: 'snapshot',
      payload: baseSnapshot([
        localLinearPlugin({
          id: 'iframe.badproto',
          permissions: ['sidebar', 'network'],
          panel: {
            title: 'Unsafe Board',
            mode: 'iframe',
            iframeUrl: 'javascript:alert(1)',
          },
        }),
      ]),
    });

    render(createElement(PluginPanelView, { pluginId: 'iframe.badproto' }));
    expect(screen.queryByTestId('plugin-panel-iframe')).toBeNull();
    expect(screen.getByTestId('plugin-panel-iframe-blocked').textContent).toContain('http://');
  });
});

describe('PluginDetailDialog (F9)', () => {
  it('shows source, author, error banner, permissions, MCP, commands, manages secrets, opens panel, and uninstalls', () => {
    const onClose = vi.fn();
    const onToggleEnabled = vi.fn();
    const onOpenPanel = vi.fn();
    const onUninstall = vi.fn();
    const plugin = localLinearPlugin({ error: 'Sample warning from manifest scan' });

    host({ type: 'snapshot', payload: baseSnapshot([plugin]) });
    render(
      createElement(PluginDetailDialog, {
        plugin,
        locale: 'en',
        onClose,
        onToggleEnabled,
        onOpenPanel,
        onUninstall,
      }),
    );

    expect(screen.getByTestId('plugin-detail-source-badge').textContent).toBe('Local');
    expect(screen.getByTestId('plugin-detail-author').textContent).toContain('Acme Corp');
    expect(screen.getByTestId('plugin-detail-error').textContent).toContain('Sample warning from manifest scan');

    // Permissions
    expect(screen.getByTestId('plugin-perm-network')).toBeTruthy();
    expect(screen.getByTestId('plugin-perm-mcp')).toBeTruthy();
    expect(screen.getByTestId('plugin-perm-secrets')).toBeTruthy();
    expect(screen.getByTestId('plugin-perm-commands')).toBeTruthy();
    expect(screen.getByTestId('plugin-perm-sidebar')).toBeTruthy();

    // MCP & commands summary
    expect(screen.getByTestId('plugin-detail-mcp-servers').textContent).toContain('linear');
    expect(screen.getByTestId('plugin-detail-commands').textContent).toContain('/linear-triage');

    // Secrets: Configured badge shown, never plaintext value; Save & Delete dispatch messages
    expect(screen.getByTestId('plugin-secret-status-LINEAR_API_KEY').textContent).toContain('Configured');
    expect(screen.getByTestId('plugin-secret-status-LINEAR_TEAM_KEY').textContent).toContain('Not configured');

    const input = screen.getByTestId('plugin-secret-input-LINEAR_TEAM_KEY') as HTMLInputElement;
    expect(input.type).toBe('password');
    fireEvent.change(input, { target: { value: 'ENG-SECRET' } });
    fireEvent.click(screen.getByTestId('plugin-secret-save-LINEAR_TEAM_KEY'));
    expect(posted).toContainEqual({
      type: 'savePluginSecret',
      payload: { pluginId: 'connector.linear', key: 'LINEAR_TEAM_KEY', value: 'ENG-SECRET' },
    });
    expect(input.value).toBe('');

    fireEvent.click(screen.getByTestId('plugin-secret-delete-LINEAR_API_KEY'));
    expect(posted).toContainEqual({
      type: 'deletePluginSecret',
      payload: { pluginId: 'connector.linear', key: 'LINEAR_API_KEY' },
    });

    // Homepage opens external link safely
    fireEvent.click(screen.getByTestId('plugin-detail-homepage'));
    expect(posted).toContainEqual({ type: 'openExternal', payload: { url: 'https://linear.app' } });

    // Open Panel
    fireEvent.click(screen.getByTestId('plugin-detail-open-panel-connector.linear'));
    expect(onOpenPanel).toHaveBeenCalledWith(plugin);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Uninstall
    fireEvent.click(screen.getByTestId('plugin-detail-uninstall-connector.linear'));
    expect(onUninstall).toHaveBeenCalledWith(plugin);
  });
});

describe('MarketplaceView plugin install & management (F9)', () => {
  it('installs Linear template, picks local dir, validates/installs manifest JSON, and refreshes plugins', () => {
    host({
      type: 'snapshot',
      payload: baseSnapshot([officialCirclePlugin(false), localLinearPlugin({ enabled: false })]),
    });

    render(createElement(MarketplaceView));

    // Switch to Plugins filter & refresh
    fireEvent.click(screen.getByTestId('market-kind-chip-plugins'));
    fireEvent.click(screen.getByTestId('plugins-refresh-btn'));
    expect(posted).toContainEqual({ type: 'refreshPlugins', payload: {} });

    // Open Install Plugin dialog
    fireEvent.click(screen.getByTestId('discover-install-plugin-btn'));
    expect(screen.getByTestId('install-plugin-dialog')).toBeTruthy();

    // 1. Connector template install (Linear)
    fireEvent.click(screen.getByTestId('install-template-btn-linear'));
    expect(posted).toContainEqual({
      type: 'installLocalPlugin',
      payload: { templateId: 'linear' },
    });

    // 2. Local directory pick & install
    openDialogTab('install-plugin-tab-local');
    fireEvent.click(screen.getByTestId('install-plugin-pick-dir'));
    expect(posted).toContainEqual({ type: 'pickPluginDir', payload: {} });

    host({ type: 'pluginDirPicked', payload: { dirPath: '/tmp/my-halo-plugin' } });
    const dirInput = screen.getByTestId('install-plugin-dir-input') as HTMLInputElement;
    expect(dirInput.value).toBe('/tmp/my-halo-plugin');

    fireEvent.click(screen.getByTestId('install-plugin-dir-submit'));
    expect(posted).toContainEqual({
      type: 'installLocalPlugin',
      payload: { dirPath: '/tmp/my-halo-plugin' },
    });

    // 3. Manifest JSON validation + install
    openDialogTab('install-plugin-tab-json');
    const jsonInput = screen.getByTestId('install-plugin-json-input') as HTMLTextAreaElement;
    fireEvent.change(jsonInput, { target: { value: '{invalid json' } });
    fireEvent.click(screen.getByTestId('install-plugin-json-submit'));
    expect(screen.getByTestId('install-plugin-error').textContent).toContain('Invalid JSON');

    const validJson = JSON.stringify({
      id: 'demo.plugin',
      name: 'Demo Plugin',
      version: '1.0.0',
      description: 'Demo manifest',
      category: 'workflow',
      permissions: ['sidebar'],
    });
    fireEvent.change(jsonInput, { target: { value: validJson } });
    fireEvent.click(screen.getByTestId('install-plugin-json-submit'));
    expect(posted).toContainEqual({
      type: 'installLocalPlugin',
      payload: { manifestJson: validJson },
    });

    // Host reports success -> closes dialog
    host({ type: 'pluginActionResult', payload: { pluginId: 'demo.plugin', action: 'install', ok: true } });
    expect(screen.queryByTestId('install-plugin-dialog')).toBeNull();

    // Installed view includes disabled non-official local plugin, hides disabled official plugin
    fireEvent.click(screen.getByTestId('market-space-installed'));
    expect(screen.getByTestId('installed-plugin-row-connector.linear')).toBeTruthy();
    expect(screen.queryByTestId('installed-plugin-row-halo.circle')).toBeNull();

    // Uninstall from installed row
    fireEvent.click(screen.getByTestId('installed-plugin-uninstall-connector.linear'));
    expect(posted).toContainEqual({
      type: 'uninstallPlugin',
      payload: { id: 'connector.linear' },
    });
  });
});
