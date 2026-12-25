// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { backendCapabilities, type HostSnapshot } from '@harness-deck/shared';
import { AccountSettings } from '../src/components/settings/AccountSettings.tsx';
import {
  estimateWindowElapsedPercent,
  maskAccountIdentity,
} from '../src/components/settings/accounts/accountUtils.ts';
import { translator } from '../src/i18n.ts';
import { applyHostMessage, getState, resetStoreForTests } from '../src/store.ts';
import { mockVsCodeApi } from './setup.ts';

const vscodeMock = mockVsCodeApi();

function makeSnapshot(): HostSnapshot {
  const resetsAt = Date.now() + 2 * 60 * 60_000 + 15 * 60_000;
  return {
    runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: 't1', title: 'New', running: false }], active: 't1' },
    session: { title: 'New', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: {
      active: 'antigravity',
      items: [
        {
          id: 'antigravity',
          name: 'Antigravity',
          kind: 'acp',
          capabilities: backendCapabilities({ id: 'antigravity', kind: 'acp', command: 'agy' }),
          activeChannel: { mode: 'official', accountId: 'system:antigravity' },
        },
      ],
    },
    providers: { items: [] },
    accounts: {
      items: [
        {
          id: 'system:antigravity',
          backendId: 'antigravity',
          label: '主力号',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'main@gmail.com',
          quota: {
            queriedAt: Date.now(),
            windows: [
              { kind: 'session', label: 'gemini', usedPercent: 92, remainingPercent: 8, resetsAt },
              { kind: 'session', label: '3p', usedPercent: 0, remainingPercent: 100 },
            ],
          },
        },
        {
          id: 'agy-backup',
          backendId: 'antigravity',
          label: '备用号',
          status: 'authenticated',
          identity: 'backup@gmail.com',
          tags: ['备用', 'Pro'],
          notes: '自动切号候选',
          quota: {
            queriedAt: Date.now(),
            windows: [{ kind: 'session', label: 'gemini', usedPercent: 10, remainingPercent: 90, resetsAt }],
          },
        },
      ],
      channels: {
        antigravity: { mode: 'official', accountId: 'system:antigravity' },
      },
      automation: {
        autoSwitchEnabled: false,
        autoSwitchThresholdPercent: 5,
        autoSwitchStrategy: 'highest-quota',
        autoRefreshIntervalMin: 0,
      },
    },
  };
}

beforeEach(() => {
  resetStoreForTests();
  vscodeMock.reset();
  globalThis.localStorage?.clear();
  applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
});

describe('AccountSettings Magpie-inspired redesign', () => {
  it('renders horizontal quota bars with elapsed ticks, aggregate pool strip, one-click switch, single refresh, and tag filtering', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    // 多账号池顶部渲染 Magpie 风格合并余量条（(8% + 90%) / 2 = 49%）
    const aggregate = screen.getByTestId('account-pool-aggregate-antigravity');
    expect(aggregate.textContent).toContain('合并余量');
    expect(aggregate.textContent).toContain('49%');

    // 渲染水平配额进度条、时间流逝刻度线与重置倒计时，同时继续隐藏 3p 窗口
    const quotaBars = screen.getByTestId('account-quota-bars-system:antigravity');
    const quotaBar = screen.getByTestId('account-quota-bar-system:antigravity-0');
    expect(quotaBar.querySelector('[data-slot="quota-track"]')).toBeTruthy();
    expect(quotaBar.querySelector('[data-slot="quota-fill"]')).toBeTruthy();
    expect(quotaBar.querySelector('[data-slot="quota-elapsed-tick"]')).toBeTruthy();
    expect(quotaBar.textContent).toContain('8%');
    expect(quotaBars.textContent).toContain('剩余 8%');
    expect(quotaBars.textContent).toContain('后重置');
    expect(quotaBars.textContent).not.toContain('3p');

    // 标签与备注展示 + 标签过滤
    expect(screen.getByTestId('account-row-agy-backup').textContent).toContain('#备用');
    expect(screen.getByTestId('account-row-agy-backup').textContent).toContain('自动切号候选');
    fireEvent.click(screen.getByTestId('accounts-tag-filter-备用'));
    expect(screen.queryByTestId('account-row-system:antigravity')).toBeNull();
    expect(screen.getByTestId('account-row-agy-backup')).toBeTruthy();
    fireEvent.click(screen.getByTestId('accounts-tag-filter-备用'));

    // 更多菜单内切号与单号刷新按钮（不外置切换按钮，不展示「当前」tag）
    expect(screen.queryByTestId('account-quick-use-agy-backup')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('account-actions-agy-backup'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('account-use-agy-backup'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setBackendChannel',
      payload: { backendId: 'antigravity', mode: 'official', accountId: 'agy-backup' },
    });

    fireEvent.click(screen.getByTestId('account-refresh-agy-backup'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'refreshAccount',
      payload: { id: 'agy-backup', backendId: 'antigravity', includeQuota: true },
    });
  });

  it('supports Magpie privacy masking with per-row reveal and grouped/table view switching', () => {
    render(<AccountSettings />);

    // 默认明文显示邮箱，点击「打码」后全量脱敏，且支持单行点按眼睛临时还原
    expect(screen.getByTestId('account-identity-system:antigravity').textContent).toBe('main@gmail.com');
    fireEvent.click(screen.getByTestId('accounts-mask-btn'));
    expect(screen.getByTestId('account-identity-system:antigravity').textContent).toBe('ma***@gmail.com');
    expect(screen.getByTestId('account-identity-agy-backup').textContent).toBe('ba***@gmail.com');

    fireEvent.click(screen.getByTestId('account-reveal-system:antigravity'));
    expect(screen.getByTestId('account-identity-system:antigravity').textContent).toBe('main@gmail.com');
    expect(screen.getByTestId('account-identity-agy-backup').textContent).toBe('ba***@gmail.com');

    // 切换至 Magpie 紧凑配额表格视图，验证分组折叠、健康筛选与排序
    fireEvent.click(screen.getByTestId('accounts-view-table'));
    expect(screen.getByTestId('accounts-quota-table')).toBeTruthy();
    expect(screen.getByTestId('account-table-group-antigravity')).toBeTruthy();
    expect(screen.getByTestId('account-row-system:antigravity')).toBeTruthy();

    // 低配额健康筛选仅保留剩余 8% 的主力号
    fireEvent.click(screen.getByTestId('accounts-health-filter-low'));
    expect(screen.getByTestId('account-row-system:antigravity')).toBeTruthy();
    expect(screen.queryByTestId('account-row-agy-backup')).toBeNull();
    fireEvent.click(screen.getByTestId('accounts-health-filter-all'));

    // 折叠与展开智能体分组行
    fireEvent.click(screen.getByTestId('account-table-fold-antigravity'));
    expect(screen.queryByTestId('account-row-system:antigravity')).toBeNull();
    fireEvent.click(screen.getByTestId('account-table-fold-antigravity'));
    expect(screen.getByTestId('account-row-system:antigravity')).toBeTruthy();
  });

  it('configures auto-switch automation and imports accounts JSON via dialogs', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    // 可通过摘要条「策略」入口或顶部「自动切号」按钮打开策略弹窗
    fireEvent.click(screen.getByTestId('accounts-summary-policy'));
    expect(screen.getByTestId('account-automation-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('account-auto-switch-toggle'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setAccountAutomation',
      payload: { autoSwitchEnabled: true },
    });

    // 打开导入/导出弹窗并提交 cockpit-tools 格式 JSON
    fireEvent.click(screen.getByTestId('accounts-portability-btn'));
    expect(screen.getByTestId('account-portability-dialog')).toBeTruthy();
    const sample = JSON.stringify([{ email: 'new@gmail.com', refresh_token: 'rt_123' }]);
    fireEvent.change(screen.getByTestId('account-import-textarea'), { target: { value: sample } });
    fireEvent.click(screen.getByTestId('account-import-submit'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'importAccounts',
      payload: { rawJson: sample, defaultBackendId: 'antigravity' },
    });
  });

  it('masks account identifiers and estimates window elapsed ticks accurately', () => {
    expect(maskAccountIdentity('alex.chen@work.io')).toBe('al***@work.io');
    expect(maskAccountIdentity('a@b.io')).toBe('a***@b.io');
    expect(maskAccountIdentity('sk-1234567890')).toBe('sk-***90');

    const now = 1_700_000_000_000;
    const halfElapsed5h = estimateWindowElapsedPercent(
      {
        kind: 'session',
        label: '',
        usedPercent: 40,
        remainingPercent: 60,
        resetsAt: now + 2.5 * 60 * 60 * 1000,
      },
      now,
    );
    expect(halfElapsed5h).toBe(50);

    expect(
      estimateWindowElapsedPercent(
        { kind: 'session', label: '', usedPercent: 0, remainingPercent: 100 },
        now,
      ),
    ).toBeUndefined();
  });

  it('clears exported secrets on close, guards stale export responses, and preserves invalid JSON on import error', () => {
    render(<AccountSettings />);
    vscodeMock.reset();

    // 打开导入/导出弹窗并提交非法 JSON：应保留输入、报错且不关闭弹窗
    fireEvent.click(screen.getByTestId('accounts-portability-btn'));
    const badJson = '{broken json';
    fireEvent.change(screen.getByTestId('account-import-textarea'), { target: { value: badJson } });
    fireEvent.click(screen.getByTestId('account-import-submit'));
    expect(screen.getByTestId('account-import-error')).toBeTruthy();
    expect((screen.getByTestId('account-import-textarea') as HTMLTextAreaElement).value).toBe(badJson);
    expect(screen.getByTestId('account-portability-dialog')).toBeTruthy();
    expect(vscodeMock.posted.some((m) => m.type === 'importAccounts')).toBe(false);

    // 切换到导出标签，生成导出 JSON
    fireEvent.keyDown(screen.getByTestId('account-portability-tab-export'), { key: 'Enter' });
    const generateAndReceive = (json: string, includesSecrets: boolean): number => {
      vscodeMock.reset();
      fireEvent.click(screen.getByTestId('account-export-generate'));
      const exportMsg = vscodeMock.posted.find((m) => m.type === 'exportAccounts');
      expect(exportMsg).toBeTruthy();
      const nextReqId = exportMsg && exportMsg.type === 'exportAccounts' ? exportMsg.payload.requestId : 0;
      act(() => {
        applyHostMessage({
          type: 'accountsExported',
          payload: {
            requestId: nextReqId,
            json,
            count: 1,
            includesSecrets,
          },
        });
      });
      expect(screen.getByTestId('account-export-output')).toBeTruthy();
      return nextReqId;
    };

    // 切换 includeSecrets（开 -> 关）立即清空旧导出结果
    generateAndReceive('{"secret":"none"}', false);
    fireEvent.click(screen.getByTestId('account-export-secrets'));
    expect(screen.queryByTestId('account-export-output')).toBeNull();
    expect(getState().accountsExportResult).toBeUndefined();

    const secretsReqId = generateAndReceive('{"secret":"sk-plaintext"}', true);
    fireEvent.click(screen.getByTestId('account-export-secrets'));
    expect(screen.queryByTestId('account-export-output')).toBeNull();
    expect(getState().accountsExportResult).toBeUndefined();
    act(() => {
      applyHostMessage({
        type: 'accountsExported',
        payload: {
          requestId: secretsReqId,
          json: '{"secret":"sk-stale-toggle"}',
          count: 1,
          includesSecrets: true,
        },
      });
    });
    expect(getState().accountsExportResult).toBeUndefined();

    // 切换导出范围 exportBackendId 立即清空旧导出结果并忽略迟到回包
    const scopeReqId = generateAndReceive('{"secret":"all"}', false);
    fireEvent.keyDown(screen.getByTestId('account-export-scope'), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Antigravity' }));
    expect(screen.queryByTestId('account-export-output')).toBeNull();
    expect(getState().accountsExportResult).toBeUndefined();
    act(() => {
      applyHostMessage({
        type: 'accountsExported',
        payload: {
          requestId: scopeReqId,
          json: '{"secret":"stale-scope"}',
          count: 1,
          includesSecrets: false,
        },
      });
    });
    expect(getState().accountsExportResult).toBeUndefined();

    const reqId = generateAndReceive('{"secret":"sk-live"}', true);

    // 关闭弹窗后必须清空 store 中的明文导出结果，并忽略该请求的迟到回包
    fireEvent.keyDown(screen.getByTestId('account-portability-dialog'), { key: 'Escape' });
    expect(getState().accountsExportResult).toBeUndefined();
    act(() => {
      applyHostMessage({
        type: 'accountsExported',
        payload: {
          requestId: reqId,
          json: '{"secret":"sk-stale"}',
          count: 1,
          includesSecrets: true,
        },
      });
    });
    expect(getState().accountsExportResult).toBeUndefined();
  });

  it('keeps restore system default reachable with custom accounts, renders account.error, and keeps toolbar visible when filtered', () => {
    const snap = makeSnapshot();
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...snap,
        accounts: {
          items: [
            {
              id: 'agy-custom-1',
              backendId: 'antigravity',
              label: '自定义号',
              status: 'authenticated',
              error: 'Quota endpoint HTTP 429',
              quota: {
                queriedAt: Date.now(),
                windows: [{ kind: 'weekly', label: 'gemini', usedPercent: 20, remainingPercent: 80 }],
              },
            },
            {
              id: 'agy-custom-2',
              backendId: 'antigravity',
              label: '自定义号2',
              status: 'logging-in',
              quota: {
                queriedAt: Date.now(),
                windows: [{ kind: 'weekly', label: 'gemini', usedPercent: 40, remainingPercent: 60 }],
              },
            },
          ],
          channels: {
            antigravity: { mode: 'official', accountId: 'agy-custom-1' },
          },
        },
      },
    });
    render(<AccountSettings />);

    // 已有自定义号但缺少 system:antigravity 时，分组头部依然显示恢复按钮
    expect(screen.getByTestId('restore-system-account-antigravity')).toBeTruthy();
    // 渲染 account.error 徽标
    expect(screen.getByTestId('account-error-agy-custom-1')).toBeTruthy();

    // 切换到表格视图：依然可达恢复按钮、渲染错误与 logging-in 状态徽标、且汇总行不将周窗口放进 5h 列
    fireEvent.click(screen.getByTestId('accounts-view-table'));
    expect(screen.getByTestId('account-table-restore-system-antigravity')).toBeTruthy();
    expect(screen.getByTestId('account-error-agy-custom-1')).toBeTruthy();
    expect(screen.getByTestId('account-row-agy-custom-2').textContent).toContain('登录中');

    fireEvent.click(screen.getByTestId('account-table-fold-antigravity'));
    const groupRow = screen.getByTestId('account-table-group-antigravity');
    const cells = groupRow.querySelectorAll('td');
    expect(cells[2]?.textContent).toBe('—');
    expect(cells[3]?.textContent).toContain('70%');

    // 当搜索词存在且账号被删到只剩 1 个时，工具栏仍须显示以便清空搜索
    fireEvent.click(screen.getByTestId('accounts-view-grouped'));
    fireEvent.change(screen.getByTestId('accounts-search-input'), { target: { value: '自定义号' } });
    act(() => {
      applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            {
              id: 'agy-custom-1',
              backendId: 'antigravity',
              label: '自定义号',
              status: 'authenticated',
            },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'agy-custom-1' } },
        },
      });
    });
    expect(screen.getByTestId('accounts-toolbar')).toBeTruthy();
    expect((screen.getByTestId('accounts-search-input') as HTMLInputElement).value).toBe('自定义号');
  });

  it('requires confirmation before deleting scene profiles, marks removed providers, and pluralizes English account counts', () => {
    const tEn = translator('en');
    expect(tEn('settings.accounts.accountCount', 1)).toBe('1 account');
    expect(tEn('settings.accounts.accountCount', 2)).toBe('2 accounts');

    const snap = makeSnapshot();
    applyHostMessage({
      type: 'snapshot',
      payload: {
        ...snap,
        accounts: {
          ...snap.accounts!,
          profiles: {
            activeProfileId: 'p-missing',
            items: [
              {
                id: 'p-missing',
                name: '旧服务商方案',
                icon: 'bolt',
                entries: [
                  {
                    backendId: 'antigravity',
                    channel: { mode: 'provider', providerId: 'deleted-provider-id' },
                  },
                ],
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          },
        },
      },
    });
    render(<AccountSettings />);
    vscodeMock.reset();

    // 展开抽屉并校验缺失服务商提示而非裸 ID
    fireEvent.click(screen.getByTestId('scene-profile-pill-p-missing'));
    const missingPill = screen.getByTestId('scene-profile-drawer-missing-provider-antigravity');
    expect(missingPill.textContent).toContain('服务商已删除');
    expect(missingPill.textContent).not.toContain('deleted-provider-id');

    // 删除场景方案必须先弹出二次确认弹窗；取消不发消息，确认才发 deleteSceneProfile
    fireEvent.click(screen.getByTestId('scene-profile-delete-p-missing'));
    expect(screen.getByTestId('scene-profile-delete-dialog')).toBeTruthy();
    expect(vscodeMock.posted.some((m) => m.type === 'deleteSceneProfile')).toBe(false);
    fireEvent.click(screen.getByTestId('scene-profile-delete-cancel'));
    expect(screen.queryByTestId('scene-profile-delete-dialog')).toBeNull();
    expect(vscodeMock.posted.some((m) => m.type === 'deleteSceneProfile')).toBe(false);

    fireEvent.click(screen.getByTestId('scene-profile-delete-p-missing'));
    fireEvent.click(screen.getByTestId('scene-profile-delete-confirm'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'deleteSceneProfile',
      payload: { id: 'p-missing' },
    });
  });
});
