// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { backendCapabilities, type HostSnapshot } from '@harness-deck/shared';
import { applyHostMessage, getState, resetStoreForTests } from '../src/store.ts';
import { AccountSettings } from '../src/components/settings/AccountSettings.tsx';
import { ModelPicker } from '../src/components/ModelPicker.tsx';
import { mockVsCodeApi } from './setup.ts';

const vscodeMock = mockVsCodeApi();

function openActionsMenu(testId: string) {
  const trigger = screen.getByTestId(testId);
  fireEvent.keyDown(trigger, { key: 'Enter' });
  return trigger;
}

function makeSnapshot(): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: 't1', title: 'New', running: false }], active: 't1' },
    session: { title: 'New', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: {
      options: [
        { provider: 'anthropic', model: 'claude-sonnet', name: 'Claude Sonnet', group: 'Anthropic', efforts: [] },
      ],
      current: { provider: 'anthropic', model: 'claude-sonnet' },
    },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: {
      active: 'claude',
      items: [
        {
          id: 'claude',
          name: 'Claude Code',
          kind: 'claude',
          capabilities: backendCapabilities({ id: 'claude', kind: 'claude' }),
          activeChannel: { mode: 'official', accountId: 'system:claude' },
        },
        {
          id: 'antigravity',
          name: 'Antigravity',
          kind: 'acp',
          capabilities: backendCapabilities({ id: 'antigravity', kind: 'acp', command: 'agy' }),
          activeChannel: { mode: 'official', accountId: 'system:antigravity' },
        },
      ],
    },
    providers: {
      items: [
        {
          id: 'volc',
          name: '火山方舟',
          anthropicUrl: 'https://ark.cn-beijing.volces.com/api/coding',
          models: [{ id: 'ark-code-latest', name: 'Ark Code Latest' }],
          boundBackendIds: [],
          hasApiKey: true,
        },
      ],
    },
    accounts: {
      items: [
        {
          id: 'system:claude',
          backendId: 'claude',
          label: '本机默认账号',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'me@example.com',
          plan: 'Max',
        },
        {
          id: 'claude-work',
          backendId: 'claude',
          label: '公司号',
          status: 'authenticated',
          identity: 'work@corp.com',
          plan: 'Pro',
        },
        {
          id: 'system:antigravity',
          backendId: 'antigravity',
          label: '本机默认账号',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'dev@gmail.com',
        },
      ],
      channels: {
        claude: { mode: 'official', accountId: 'system:claude' },
        antigravity: { mode: 'official', accountId: 'system:antigravity' },
      },
    },
  };
}

describe('AccountSettings & ModelPicker channel switching', () => {
  beforeEach(() => {
    resetStoreForTests();
    vscodeMock.reset();
    globalThis.localStorage?.clear();
    applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
  });

  it('renders unified grouped agent pools, switches between official accounts and providers, and disables providers for account-only agents', () => {
    render(<AccountSettings />);

    // 挂载时触发一次状态与额度刷新；每个智能体为统一分组池 Card（含头部路由与子账号列表）
    expect(vscodeMock.posted.some((m) => m.type === 'refreshAccounts')).toBe(true);
    expect(screen.getByTestId('accounts-summary-strip')).toBeTruthy();
    expect(screen.getByTestId('accounts-pool-list')).toBeTruthy();
    expect(screen.getByTestId('account-backend-card-claude').getAttribute('data-slot')).toBe('card');
    expect(screen.getByTestId('account-backend-card-antigravity').getAttribute('data-slot')).toBe('card');
    expect(screen.getByTestId('account-row-system:claude')).toBeTruthy();
    expect(screen.getByTestId('account-row-claude-work')).toBeTruthy();

    // 选中账号行带活跃标记与绿色圆点，未选中账号显示灰色圆点
    const activeRow = screen.getByTestId('account-row-system:claude');
    const inactiveRow = screen.getByTestId('account-row-claude-work');
    expect(activeRow.getAttribute('data-active')).toBe('true');
    expect(inactiveRow.getAttribute('data-active')).toBe('false');
    const activeDot = screen.getByTestId('account-active-system:claude');
    expect(activeDot.className).toContain('bg-green');
    expect(activeRow.textContent).not.toContain('当前');
    const inactiveDot = screen.getByTestId('account-dot-claude-work');
    expect(inactiveDot.className).toContain('bg-ink-4');

    // 官方/第三方分段切换具备与 Halo 系统一致的选中态（aria-pressed 与柔和品牌浅底高亮）
    const claudeOfficialBtn = screen.getByTestId('channel-official-claude');
    const claudeProviderBtn = screen.getByTestId('channel-provider-claude');
    expect(claudeOfficialBtn.getAttribute('aria-pressed')).toBe('true');
    expect(claudeOfficialBtn.className).toContain('bg-accent-tint');
    expect(claudeOfficialBtn.className).toContain('text-accent-ink');
    expect(claudeProviderBtn.getAttribute('aria-pressed')).toBe('false');
    expect(claudeProviderBtn.className).not.toContain('bg-accent-tint');

    // Antigravity 为 account-only，服务商按钮置灰且显示「仅官方」标识
    const agyProviderBtn = screen.getByTestId('channel-provider-antigravity') as HTMLButtonElement;
    expect(agyProviderBtn.disabled).toBe(true);
    expect(screen.getByTestId('account-backend-card-antigravity').textContent).toContain('仅官方');

    // 切换 Claude Code 到另一个官方账号
    openActionsMenu('account-actions-claude-work');
    fireEvent.click(screen.getByTestId('account-use-claude-work'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setBackendChannel',
      payload: { backendId: 'claude', mode: 'official', accountId: 'claude-work' },
    });

    // 切换 Claude Code 到第三方服务商
    fireEvent.click(screen.getByTestId('channel-provider-claude'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setBackendChannel',
      payload: { backendId: 'claude', mode: 'provider', providerId: 'volc' },
    });
  });

  it('adds a new account via Magpie subscription grid picker and confirms before deleting', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    fireEvent.click(screen.getByTestId('add-account-claude'));
    const backendSummary = screen.getByTestId('account-form-backend');
    expect(backendSummary.querySelector('[data-logo="claude"]')).toBeTruthy();
    expect(screen.getByTestId('account-picker-card-claude').getAttribute('aria-checked')).toBe('true');

    // 支持在网格卡片间切换目标智能体
    fireEvent.click(screen.getByTestId('account-picker-card-antigravity'));
    expect(screen.getByTestId('account-picker-card-antigravity').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByTestId('account-picker-card-claude'));

    const labelInput = screen.getByTestId('account-form-label');
    fireEvent.change(labelInput, { target: { value: '备用号' } });
    fireEvent.click(screen.getByTestId('account-form-save-login'));

    expect(vscodeMock.posted).toContainEqual({
      type: 'upsertAccount',
      payload: {
        backendId: 'claude',
        label: '备用号',
        isolateSessions: false,
        setActive: true,
      },
    });

    // 删除独立账号弹出二次确认
    openActionsMenu('account-actions-claude-work');
    fireEvent.click(screen.getByTestId('account-delete-claude-work'));
    expect(screen.getByTestId('account-delete-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-delete-confirm'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'deleteAccount',
      payload: { id: 'claude-work' },
    });
  });

  it('supports quick official/provider channel switching inside ModelPicker', () => {
    render(<ModelPicker disabled={false} />);
    vscodeMock.reset();

    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('model-channel-toggle'));
    expect(screen.queryByText('管理账号')).toBeNull();
    expect(screen.queryByText('管理服务商')).toBeNull();

    // 默认灰色圆点、选中项绿色圆点，且不显示后面的 plan 文本或勾选图标
    const activeOfficialBtn = screen.getByTestId('quick-channel-official-system:claude');
    const inactiveOfficialBtn = screen.getByTestId('quick-channel-official-claude-work');
    expect(screen.getByTestId('quick-channel-official-dot-system:claude').className).toContain('bg-green');
    expect(screen.getByTestId('quick-channel-official-dot-claude-work').className).toContain('bg-ink-3/45');
    expect(screen.getByTestId('quick-channel-provider-dot-volc').className).toContain('bg-ink-3/45');
    expect(activeOfficialBtn.textContent).not.toContain('Max');
    expect(inactiveOfficialBtn.textContent).not.toContain('Pro');
    expect(activeOfficialBtn.querySelector('svg')).toBeNull();
    expect(screen.getByTestId('quick-channel-provider-volc').querySelector('svg')).toBeNull();

    const manageOfficial = screen.getByTestId('quick-channel-official-manage-system:claude');
    expect(manageOfficial.parentElement?.className).toContain('group-hover/channel:opacity-100');
    fireEvent.click(manageOfficial);
    expect(getState().settingsOpen).toBe(true);
    expect(getState().settingsTab).toBe('accounts');

    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('model-channel-toggle'));
    const manageProvider = screen.getByTestId('quick-channel-provider-manage-volc');
    expect(manageProvider.parentElement?.className).toContain('group-hover/channel:opacity-100');
    fireEvent.click(manageProvider);
    expect(getState().settingsOpen).toBe(true);
    expect(getState().settingsTab).toBe('providers');

    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('model-channel-toggle'));
    fireEvent.click(screen.getByTestId('quick-channel-provider-volc'));

    expect(vscodeMock.posted).toContainEqual({
      type: 'setBackendChannel',
      payload: { backendId: 'claude', mode: 'provider', providerId: 'volc', scope: 'session', tabKey: 't1' },
    });
  });

  it('displays session-specific channel override in ModelPicker and posts sessionId on switch', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...makeSnapshot(),
        session: {
          ...makeSnapshot().session,
          id: 'sess-iso-1',
          channel: { mode: 'official', accountId: 'claude-work' },
        },
        tabs: {
          items: [{ key: 'utab-1', sessionId: 'sess-iso-1', backendId: 'claude', title: 'Isolated', running: false }],
          active: 'utab-1',
        },
      },
    });
    render(<ModelPicker disabled={false} />);
    vscodeMock.reset();

    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('model-channel-toggle'));
    // 全局默认是 system:claude，但当前会话绑定了 claude-work，因此绿点必须落在 claude-work 上
    expect(screen.getByTestId('quick-channel-official-dot-claude-work').className).toContain('bg-green');
    expect(screen.getByTestId('quick-channel-official-dot-system:claude').className).toContain('bg-ink-3/45');

    fireEvent.click(screen.getByTestId('quick-channel-provider-volc'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setBackendChannel',
      payload: {
        backendId: 'claude',
        mode: 'provider',
        providerId: 'volc',
        scope: 'session',
        sessionId: 'sess-iso-1',
        tabKey: 'utab-1',
      },
    });
  });

  it('hides Antigravity 3p quota chips in AccountSettings while keeping gemini windows', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...makeSnapshot(),
        backends: {
          items: [
            {
              id: 'antigravity',
              name: 'Antigravity',
              kind: 'acp',
              available: true,
              capabilities: backendCapabilities({ id: 'antigravity', kind: 'acp', name: 'Antigravity' }),
            },
          ],
          active: 'antigravity',
        },
        accounts: {
          items: [
            {
              id: 'agy-1',
              backendId: 'antigravity',
              label: 'user@gmail.com',
              status: 'authenticated',
              plan: 'Google OAuth',
              quota: {
                windows: [
                  { kind: 'weekly', label: 'gemini', usedPercent: 30, remainingPercent: 70 },
                  { kind: 'session', label: 'gemini', usedPercent: 5, remainingPercent: 95 },
                  { kind: 'weekly', label: '3p', usedPercent: 100, remainingPercent: 0 },
                ],
                queriedAt: Date.now(),
              },
            },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'agy-1' } },
        },
      },
    });

    render(<AccountSettings />);
    const row = screen.getByTestId('account-row-agy-1');
    expect(row.textContent).toContain('每周·gemini');
    expect(row.textContent).toContain('5小时·gemini');
    expect(row.textContent).not.toContain('3p');
  });

  it('supports editing system default account name and adding a new account without typing a label', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    // 1. 本机默认账号支持编辑自定义名称
    openActionsMenu('account-actions-system:claude');
    fireEvent.click(screen.getByTestId('account-edit-system:claude'));
    const labelInput = screen.getByTestId('account-form-label');
    fireEvent.change(labelInput, { target: { value: '主账号' } });
    fireEvent.click(screen.getByTestId('account-form-save'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'upsertAccount',
      payload: {
        id: 'system:claude',
        backendId: 'claude',
        label: '主账号',
        isolateSessions: false,
      },
    });

    // 2. 新增账号时不输入标题也能直接保存并触发登录（由宿主自动命名并在登录后读取邮箱回填）
    vscodeMock.reset();
    fireEvent.click(screen.getByTestId('add-account-claude'));
    fireEvent.click(screen.getByTestId('account-form-save-login'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'upsertAccount',
      payload: {
        backendId: 'claude',
        label: '',
        isolateSessions: false,
        setActive: true,
      },
    });
  });

  it('supports deleting system default accounts with confirmation and restoring when empty', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    openActionsMenu('account-actions-system:antigravity');
    fireEvent.click(screen.getByTestId('account-delete-system:antigravity'));
    expect(screen.getByTestId('account-delete-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-delete-confirm'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'deleteAccount',
      payload: { id: 'system:antigravity' },
    });

    // When backend has 0 accounts after deleting system default, restore button brings it back
    act(() => {
      applyHostMessage({
        type: 'accounts',
        payload: {
          items: makeSnapshot().accounts!.items.filter((a) => a.backendId !== 'antigravity'),
          channels: makeSnapshot().accounts!.channels,
        },
      });
    });
    vscodeMock.reset();
    fireEvent.click(screen.getByTestId('restore-system-account-antigravity'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setBackendChannel',
      payload: {
        backendId: 'antigravity',
        mode: 'official',
        accountId: 'system:antigravity',
      },
    });
  });
});
