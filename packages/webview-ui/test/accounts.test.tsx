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

    // 删除独立账号弹出二次确认（快速双击只发送一次 deleteAccount）
    openActionsMenu('account-actions-claude-work');
    fireEvent.click(screen.getByTestId('account-delete-claude-work'));
    expect(screen.getByTestId('account-delete-dialog')).toBeTruthy();
    const confirmDeleteBtn = screen.getByTestId('account-delete-confirm');
    fireEvent.click(confirmDeleteBtn);
    fireEvent.click(confirmDeleteBtn);
    expect(vscodeMock.posted.filter((m) => m.type === 'deleteAccount')).toEqual([
      { type: 'deleteAccount', payload: { id: 'claude-work' } },
    ]);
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

  it('sends checkAccountLogin on Check Now click and shows inline feedback when not yet detected', () => {
    render(<AccountSettings />);
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'codebuddy-3',
          backendId: 'codebuddy',
          phase: 'waiting-terminal',
          command: 'CODEBUDDY_CONFIG_DIR=/tmp/cb codebuddy',
        },
      });
    });

    vscodeMock.reset();
    const checkBtn = screen.getByTestId('account-login-check-now') as HTMLButtonElement;
    expect(checkBtn.disabled).toBe(false);
    fireEvent.click(checkBtn);

    expect(vscodeMock.posted).toContainEqual({
      type: 'checkAccountLogin',
      payload: { id: 'codebuddy-3' },
    });
    expect(checkBtn.disabled).toBe(true);

    // 宿主返回未检测到新凭据时，恢复按钮并在弹窗内展示提示
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'codebuddy-3',
          backendId: 'codebuddy',
          phase: 'waiting-terminal',
          command: 'CODEBUDDY_CONFIG_DIR=/tmp/cb codebuddy',
          notDetectedCount: 1,
        },
      });
    });

    expect((screen.getByTestId('account-login-check-now') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('account-login-not-detected').textContent).toContain('暂未检测到新的登录凭据');
  });

  it('requires confirmation dialog before logout with warnings for system default and active accounts', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    // 系统默认且当前激活账号：弹出确认框并显示系统凭据警示与激活警告；取消不发消息
    openActionsMenu('account-actions-system:claude');
    fireEvent.click(screen.getByTestId('account-logout-system:claude'));
    const dialog = screen.getByTestId('account-logout-dialog');
    expect(dialog.textContent).toContain('系统 CLI');
    expect(screen.getByTestId('account-logout-active-warning')).toBeTruthy();
    expect(vscodeMock.posted.some((m) => m.type === 'logoutAccount')).toBe(false);

    fireEvent.click(screen.getByTestId('account-logout-cancel'));
    expect(screen.queryByTestId('account-logout-dialog')).toBeNull();
    expect(vscodeMock.posted.some((m) => m.type === 'logoutAccount')).toBe(false);

    // 确认后仅发送一次 logoutAccount
    openActionsMenu('account-actions-system:claude');
    fireEvent.click(screen.getByTestId('account-logout-system:claude'));
    const confirmBtn = screen.getByTestId('account-logout-confirm');
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(vscodeMock.posted.filter((m) => m.type === 'logoutAccount')).toEqual([
      { type: 'logoutAccount', payload: { id: 'system:claude' } },
    ]);
  });

  it('shows active and logging-in warnings in delete confirmation and skips delete on cancel', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...makeSnapshot(),
        accounts: {
          items: [
            ...makeSnapshot().accounts!.items,
            {
              id: 'claude-login',
              backendId: 'claude',
              label: '登录中号',
              status: 'logging-in',
            },
          ],
          channels: makeSnapshot().accounts!.channels,
        },
      },
    });
    render(<AccountSettings />);
    vscodeMock.reset();

    // 删除当前激活账号显示警告，取消不发消息
    openActionsMenu('account-actions-system:claude');
    fireEvent.click(screen.getByTestId('account-delete-system:claude'));
    expect(screen.getByTestId('account-delete-active-warning')).toBeTruthy();
    fireEvent.click(screen.getByText('取消'));
    expect(vscodeMock.posted.some((m) => m.type === 'deleteAccount')).toBe(false);

    // 删除 logging-in 账号显示中止登录警告
    openActionsMenu('account-actions-claude-login');
    fireEvent.click(screen.getByTestId('account-delete-claude-login'));
    expect(screen.getByTestId('account-delete-logging-in-warning')).toBeTruthy();
    fireEvent.click(screen.getByText('取消'));
    expect(vscodeMock.posted.some((m) => m.type === 'deleteAccount')).toBe(false);
  });

  it('keeps login dialog stable across new object refs, preserves authCode until verifying, and handles copy/failed copy', async () => {
    render(<AccountSettings />);

    // 1. 失败且 message 为空时不显示悬空冒号
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-fail',
          backendId: 'claude',
          phase: 'failed',
        },
      });
    });
    expect(screen.getByTestId('account-login-dialog').textContent).toContain('登录失败，请重试。');
    expect(screen.getByTestId('account-login-dialog').textContent).not.toContain('登录失败：');

    // 关闭弹窗后，推送新引用但签名相同的 progress 不应重新弹开
    fireEvent.click(screen.getByText('关闭'));
    expect(screen.queryByTestId('account-login-dialog')).toBeNull();
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-fail',
          backendId: 'claude',
          phase: 'failed',
        },
      });
    });
    expect(screen.queryByTestId('account-login-dialog')).toBeNull();

    // 2. waiting-terminal 时无关新引用不清除 checkingLogin loading 态
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-term',
          backendId: 'codebuddy',
          phase: 'waiting-terminal',
          command: 'cb',
        },
      });
    });
    fireEvent.click(screen.getByTestId('account-login-check-now'));
    expect((screen.getByTestId('account-login-check-now') as HTMLButtonElement).disabled).toBe(true);
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-term',
          backendId: 'codebuddy',
          phase: 'waiting-terminal',
          command: 'cb',
        },
      });
    });
    expect((screen.getByTestId('account-login-check-now') as HTMLButtonElement).disabled).toBe(true);

    // 3. 设备码复制文案独立，授权码提交时保留输入，切换账号清空 authCode
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-oauth-1',
          backendId: 'antigravity',
          phase: 'waiting-browser',
          needsAuthCode: true,
          deviceCode: 'ABCD-1234',
        },
      });
    });
    expect(screen.getByTestId('account-login-copy-code').textContent).toContain('复制设备码');
    const codeInput = screen.getByTestId('account-login-code-input') as HTMLInputElement;
    fireEvent.change(codeInput, { target: { value: 'code-123' } });
    fireEvent.submit(screen.getByTestId('account-login-code-form'));
    expect(codeInput.value).toBe('code-123');
    expect((screen.getByTestId('account-login-code-submit') as HTMLButtonElement).disabled).toBe(true);

    // 宿主拒绝授权码（codeRejectedCount 递增）后立即解锁提交按钮，同时保留已输入授权码便于修正
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-oauth-1',
          backendId: 'antigravity',
          phase: 'waiting-browser',
          needsAuthCode: true,
          deviceCode: 'ABCD-1234',
          codeRejectedCount: 1,
        },
      });
    });
    expect((screen.getByTestId('account-login-code-submit') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('account-login-code-input') as HTMLInputElement).value).toBe('code-123');

    // 切换 accountId 无条件清空 authCode
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-oauth-2',
          backendId: 'antigravity',
          phase: 'waiting-browser',
          needsAuthCode: true,
        },
      });
    });
    expect((screen.getByTestId('account-login-code-input') as HTMLInputElement).value).toBe('');

    // 进入 verifying 后清空 authCode（再回到 waiting-browser 依然为空）
    fireEvent.change(screen.getByTestId('account-login-code-input'), { target: { value: 'code-456' } });
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-oauth-2',
          backendId: 'antigravity',
          phase: 'verifying',
        },
      });
    });
    act(() => {
      applyHostMessage({
        type: 'accountLoginProgress',
        payload: {
          accountId: 'acc-oauth-2',
          backendId: 'antigravity',
          phase: 'waiting-browser',
          needsAuthCode: true,
        },
      });
    });
    expect((screen.getByTestId('account-login-code-input') as HTMLInputElement).value).toBe('');
  });

  it('clears backend-specific fields when switching agent in AccountEditorDialog, validates tags/lengths, hides empty sectionApiKey, and supports clearing secrets', () => {
    const snap = makeSnapshot();
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...snap,
        backends: {
          active: 'claude',
          items: [
            ...snap.backends!.items,
            {
              id: 'codebuddy',
              name: 'CodeBuddy',
              kind: 'codebuddy',
              capabilities: backendCapabilities({ id: 'codebuddy', kind: 'codebuddy' }),
              activeChannel: { mode: 'official', accountId: 'cb-1' },
            },
          ],
        },
        accounts: {
          items: [
            ...snap.accounts!.items,
            {
              id: 'cb-1',
              backendId: 'codebuddy',
              label: 'CB 工作号',
              status: 'authenticated',
              hasSecret: true,
              hasUsageCookie: true,
              region: 'cn',
            },
          ],
          channels: {
            ...snap.accounts!.channels,
            codebuddy: { mode: 'official', accountId: 'cb-1' },
          },
        },
      },
    });
    render(<AccountSettings />);
    vscodeMock.reset();

    // 搜索无 API Key 底层时隐藏 sectionApiKey 分组标题
    fireEvent.click(screen.getByTestId('add-account-codebuddy'));
    fireEvent.change(screen.getByTestId('account-picker-search'), { target: { value: 'claude' } });
    expect(screen.queryByTestId('account-picker-section-apikey')).toBeNull();
    // 点 Cancel 关闭后重开，pickerQuery 必须被清空
    fireEvent.click(screen.getByText('取消'));
    fireEvent.click(screen.getByTestId('add-account-codebuddy'));
    expect((screen.getByTestId('account-picker-search') as HTMLInputElement).value).toBe('');
    expect(screen.getByTestId('account-picker-section-apikey')).toBeTruthy();

    // 在支持 region/apiKey 的 codebuddy 填写密钥后切到 claude，清空 apiKey 并恢复「保存并去官方登录」按钮
    fireEvent.change(screen.getByTestId('account-form-apikey'), { target: { value: 'sk-secret' } });
    expect(screen.queryByTestId('account-form-save-login')).toBeNull();
    fireEvent.click(screen.getByTestId('account-picker-card-claude'));
    expect(screen.getByTestId('account-form-save-login')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-picker-card-codebuddy'));
    expect((screen.getByTestId('account-form-apikey') as HTMLInputElement).value).toBe('');

    // 标签总数 > 12 与单标签 > 40 前端校验报错并保持弹窗打开
    fireEvent.change(screen.getByTestId('account-form-tags'), {
      target: { value: Array.from({ length: 13 }, (_, i) => `t${i}`).join(',') },
    });
    fireEvent.click(screen.getByTestId('account-form-save-login'));
    expect(screen.getByTestId('account-form-error').textContent).toContain('12');
    expect(screen.getByTestId('account-editor-dialog')).toBeTruthy();
    expect(vscodeMock.posted.some((m) => m.type === 'upsertAccount')).toBe(false);

    fireEvent.change(screen.getByTestId('account-form-tags'), { target: { value: 'a'.repeat(41) } });
    fireEvent.click(screen.getByTestId('account-form-save-login'));
    expect(screen.getByTestId('account-form-error').textContent).toContain('40');
    expect(screen.getByTestId('account-editor-dialog')).toBeTruthy();

    fireEvent.click(screen.getByText('取消'));

    // 编辑模式清除已存 API Key 与 Cookie，并将 region 重置回「默认（自动）」（提交空串）
    openActionsMenu('account-actions-cb-1');
    fireEvent.click(screen.getByTestId('account-edit-cb-1'));
    fireEvent.keyDown(screen.getByTestId('account-form-region'), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: '默认（自动）' }));
    fireEvent.click(screen.getByTestId('account-form-clear-apikey'));
    fireEvent.click(screen.getByTestId('account-form-clear-cookie'));
    fireEvent.click(screen.getByTestId('account-form-save'));
    expect(vscodeMock.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertAccount',
        payload: expect.objectContaining({
          id: 'cb-1',
          region: '',
          apiKey: '',
          usageCookie: '',
        }),
      }),
    );
  });

  it('disables disabled accounts and shows expired/unauthenticated badges in ModelPicker channel switcher', () => {
    const snap = makeSnapshot();
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...snap,
        accounts: {
          items: [
            { id: 'system:claude', backendId: 'claude', label: '主号', isSystemDefault: true, status: 'authenticated' },
            { id: 'claude-dis', backendId: 'claude', label: '禁用号', status: 'authenticated', disabled: true },
            { id: 'claude-exp', backendId: 'claude', label: '过期号', status: 'expired' },
            { id: 'claude-un', backendId: 'claude', label: '未登录号', status: 'unauthenticated' },
          ],
          channels: { claude: { mode: 'official', accountId: 'system:claude' } },
        },
      },
    });
    render(<ModelPicker disabled={false} />);
    vscodeMock.reset();

    fireEvent.click(screen.getByTestId('model-picker'));
    fireEvent.click(screen.getByTestId('model-channel-toggle'));

    const disabledBtn = screen.getByTestId('quick-channel-official-claude-dis') as HTMLButtonElement;
    expect(disabledBtn.disabled).toBe(true);
    expect(screen.getByTestId('quick-channel-official-status-claude-dis').textContent).toContain('已禁用');
    fireEvent.click(disabledBtn);
    expect(vscodeMock.posted.some((m) => m.type === 'setBackendChannel')).toBe(false);

    expect(screen.getByTestId('quick-channel-official-status-claude-exp').textContent).toContain('已过期');
    expect(screen.getByTestId('quick-channel-official-status-claude-un').textContent).toContain('未登录');
  });
});
