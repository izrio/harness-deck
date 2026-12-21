// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { HostSnapshot, QuotaView } from '@harness-deck/shared';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();
let UsageBadge: typeof import('../src/components/UsageBadge.tsx').UsageBadge;
let store: typeof import('../src/store.ts');

const quota: QuotaView = {
  windows: [
    { kind: 'session', label: '', usedPercent: 42, remainingPercent: 58 },
    {
      kind: 'weekly',
      label: '',
      usedPercent: 76,
      remainingPercent: 24,
      resetsAt: Date.now() + 4 * 86_400_000 + 18 * 3_600_000 + 60_000,
    },
    { kind: 'weeklyModel', label: 'Fable', usedPercent: 91, remainingPercent: 9 },
  ],
  extraUsage: { usedPercent: 18, remainingPercent: 82 },
  queriedAt: Date.now(),
};

const poolQuota: QuotaView = {
  windows: [
    { kind: 'cycle', label: '', usedPercent: 63, remainingPercent: 37 },
    { kind: 'cycle', label: 'Pro', usedPercent: 20, remainingPercent: 80 },
    {
      kind: 'weekly',
      label: 'gemini',
      models: ['Gemini 4 Neon', 'Gemini 3.8 Flash'],
      usedPercent: 4,
      remainingPercent: 96,
    },
    {
      kind: 'session',
      label: 'gemini',
      models: ['Gemini 4 Neon', 'Gemini 3.8 Flash'],
      usedPercent: 12,
      remainingPercent: 88,
    },
    {
      kind: 'weekly',
      label: '3p',
      models: ['Claude Opus 5.5', 'GPT-OSS 120B'],
      usedPercent: 92,
      remainingPercent: 8,
    },
    { kind: 'weekly', label: 'Gemini 4 Argon', usedPercent: 0, remainingPercent: 100 },
    { kind: 'weeklyModel', label: 'Fable', usedPercent: 91, remainingPercent: 9 },
  ],
  queriedAt: Date.now(),
};

const claudeSnapshot = (): HostSnapshot =>
  makeSnapshot({ backends: { items: [{ id: 'claude', name: 'Claude Code', kind: 'claude' }], active: 'claude' } });

beforeAll(async () => {
  store = await import('../src/store.ts');
  ({ UsageBadge } = await import('../src/components/UsageBadge.tsx'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vscode.reset();
  store.resetStoreForTests();
});

function mount() {
  act(() => store.applyHostMessage({ type: 'snapshot', payload: claudeSnapshot() }));
  render(createElement(UsageBadge));
  const probe = vscode.posted.find((m) => m.type === 'fetchQuota');
  expect(probe).toBeTruthy();
  const requestId = probe && probe.type === 'fetchQuota' ? probe.payload.requestId : -1;
  return requestId;
}

describe('订阅用量标识', () => {
  it('挂载时探测一次，查不到额度时完全不渲染标识', () => {
    const requestId = mount();
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(1);
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();
  });

  it('过期请求的结果被忽略', () => {
    const requestId = mount();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: requestId - 1, quota } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();
  });

  it('拿到额度后徽标优先展示 5 小时窗口剩余百分比，悬浮展开展示全部窗口且不展示已用', async () => {
    vi.useFakeTimers();
    const requestId = mount();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId, quota } }));

    const badge = screen.getByTestId('usage-badge');
    expect(screen.getByTestId('usage-badge-5h').textContent).toBe('5h58%');
    expect(screen.getByTestId('usage-badge-7d').textContent).toBe('7d24%');
    // 独立迷你圆环：7d（24%）与 5h（58%）各自配对展示
    expect(screen.getByTestId('usage-dual-ring')).toBeTruthy();
    expect(screen.getByTestId('usage-ring-outer').getAttribute('data-percent')).toBe('24');
    expect(screen.getByTestId('usage-ring-inner').getAttribute('data-percent')).toBe('58');
    expect(screen.queryByTestId('usage-popover')).toBeNull();

    fireEvent.pointerEnter(badge);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const body = screen.getByTestId('usage-popover');
    expect(body.textContent).toContain('用量');
    expect(body.textContent).toContain('5 小时限额');
    expect(body.textContent).toContain('每周限额');
    expect(body.textContent).toContain('4 天 18 小时后重置');
    expect(body.textContent).toContain('Fable');
    expect(body.textContent).not.toContain('已用');
    expect(body.textContent).toContain('58% 剩余');
    expect(body.textContent).toContain('24% 剩余');
    expect(body.textContent).toContain('9% 剩余');
    expect(body.textContent).toContain('额外用量');
    expect(body.textContent).toContain('82% 剩余');

    const rings = screen.getAllByTestId('usage-window-ring').map((el) => el.getAttribute('data-percent'));
    expect(rings).toEqual(['58', '24', '9', '82']);

    fireEvent.pointerLeave(badge);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(screen.queryByTestId('usage-popover')).toBeNull();
  });

  it('计费周期与多模型额度池按分组和语言包展示', async () => {
    vi.useFakeTimers();
    const requestId = mount();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId, quota: poolQuota } }));

    // 徽标只展示 5 小时（gemini）剩余 88%，外环周用量取非 3p 池最低值 96%，内环 5 小时 88%
    expect(screen.getByTestId('usage-badge').textContent).toContain('88%');
    expect(screen.getByTestId('usage-ring-outer').getAttribute('data-percent')).toBe('96');
    expect(screen.getByTestId('usage-ring-inner').getAttribute('data-percent')).toBe('88');

    fireEvent.pointerEnter(screen.getByTestId('usage-badge'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const body = screen.getByTestId('usage-popover').textContent ?? '';
    expect(body).toContain('本计费周期');
    expect(body).toContain('本计费周期 · Pro');
    expect(body).toContain('Gemini 模型');
    expect(body).not.toContain('Gemini 4 Neon · Gemini 3.8 Flash');
    expect(body).toContain('96% 剩余');
    expect(body).toContain('88% 剩余');
    expect(body).toContain('Claude 与 GPT 模型');
    expect(body).not.toContain('Claude Opus 5.5 · GPT-OSS 120B');
    expect(body).toContain('8% 剩余');
    expect(body).toContain('Gemini 4 Argon');
    expect(body).toContain('100% 剩余');
    expect(body).toContain('每周限额 · Fable');
    expect(body).not.toContain('已用');
  });

  it('切换到底层后隐藏标识', () => {
    const requestId = mount();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId, quota } }));
    expect(screen.getByTestId('usage-badge')).toBeTruthy();

    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({ backends: { items: [{ id: 'dsh', name: 'DeepSeek', kind: 'dsh' }], active: 'dsh' } }),
      }),
    );
    expect(screen.queryByTestId('usage-badge')).toBeNull();
  });

  it('同一底层切换官方账号后立即清空旧额度并重新请求新账号额度', () => {
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
              { id: 'agy-2', backendId: 'antigravity', label: 'second@gmail.com', isSystemDefault: false, status: 'authenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
          },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const firstReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const firstId = firstReq && firstReq.type === 'fetchQuota' ? firstReq.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: firstId,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 100, remainingPercent: 0 }], queriedAt: Date.now() },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').textContent).toContain('0%');

    // 切换到第二个账号
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
            { id: 'agy-2', backendId: 'antigravity', label: 'second@gmail.com', isSystemDefault: false, status: 'authenticated' },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'agy-2' } },
        },
      }),
    );

    // 切换瞬间隐藏旧 0% 额度，并显式指定目标账号重新请求额度（复用宿主按账号隔离的热缓存，不强制清空其他账号缓存）
    expect(screen.queryByTestId('usage-badge')).toBeNull();
    const secondReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(secondReq).toBeTruthy();
    expect(secondReq && secondReq.type === 'fetchQuota' ? secondReq.payload.backendId : undefined).toBe('antigravity');
    expect(secondReq && secondReq.type === 'fetchQuota' ? secondReq.payload.accountId : undefined).toBe('agy-2');
    const secondId = secondReq && secondReq.type === 'fetchQuota' ? secondReq.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: secondId,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 12, remainingPercent: 88 }], queriedAt: Date.now() },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').textContent).toContain('88%');
  });

  it('切换账号时首次探测因旧 token 过期返回 unavailable，底层重连与模型加载后自动补查并恢复展示', () => {
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          models: { options: [{ provider: 'antigravity', model: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Gemini', efforts: [] }] },
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
              { id: 'agy-2', backendId: 'antigravity', label: 'second@gmail.com', isSystemDefault: false, status: 'authenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'agy-2' } },
          },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const initReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const initId = initReq && initReq.type === 'fetchQuota' ? initReq.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: initId,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 10, remainingPercent: 90 }], queriedAt: Date.now() },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').textContent).toContain('90%');

    // 切回本机默认账号，首次探测时该账号存储的 access_token 已过期，宿主返回 unavailable
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
            { id: 'agy-2', backendId: 'antigravity', label: 'second@gmail.com', isSystemDefault: false, status: 'authenticated' },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
        },
      }),
    );
    const switchReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const switchId = switchReq && switchReq.type === 'fetchQuota' ? switchReq.payload.requestId : -1;
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: switchId, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    // 底层重启：先断开、清空模型列表
    vscode.reset();
    act(() => {
      store.applyHostMessage({ type: 'connection', payload: 'idle' });
      store.applyHostMessage({ type: 'models', payload: { options: [] } });
    });
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);

    // 底层重新连接后自动补查；若此时 CLI 还未刷新完 token（仍 unavailable），拉回模型列表后再补查一次并成功展示
    act(() => store.applyHostMessage({ type: 'connection', payload: 'connected' }));
    const reconnectReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(reconnectReq).toBeTruthy();
    const reconnectId = reconnectReq && reconnectReq.type === 'fetchQuota' ? reconnectReq.payload.requestId : -1;
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: reconnectId, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'models',
        payload: {
          options: [{ provider: 'antigravity', model: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Gemini', efforts: [] }],
        },
      }),
    );
    const modelsReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(modelsReq).toBeTruthy();
    const modelsId = modelsReq && modelsReq.type === 'fetchQuota' ? modelsReq.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: modelsId,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 25, remainingPercent: 75 }], queriedAt: Date.now() },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').textContent).toContain('75%');
  });

  it('组件卸载重挂（如从设置页切完账号返回对话）时请求号持续递增，不会被 store 中的旧结果撞车吞掉', () => {
    act(() => store.applyHostMessage({ type: 'snapshot', payload: claudeSnapshot() }));
    const firstRender = render(createElement(UsageBadge));
    const firstReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const firstId = firstReq && firstReq.type === 'fetchQuota' ? firstReq.payload.requestId : -1;
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: firstId, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    // 模拟切换到设置页卸载 UsageBadge，再返回对话重新挂载
    firstRender.unmount();
    vscode.reset();
    render(createElement(UsageBadge));
    const secondReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const secondId = secondReq && secondReq.type === 'fetchQuota' ? secondReq.payload.requestId : -1;
    expect(secondId).toBeGreaterThan(firstId);

    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: secondId, quota } }));
    expect(screen.getByTestId('usage-badge').textContent).toContain('58%');
  });

  it('同批次乱序到达的旧 requestId 回包不会覆盖新请求的额度结果', () => {
    const firstId = mount();
    vscode.reset();
    // 切换账号触发 secondId
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            { id: 'system:claude', backendId: 'claude', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
            { id: 'claude-2', backendId: 'claude', label: 'b@example.com', isSystemDefault: false, status: 'authenticated' },
          ],
          channels: { claude: { mode: 'official', accountId: 'claude-2' } },
        },
      }),
    );
    const secondReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const secondId = secondReq && secondReq.type === 'fetchQuota' ? secondReq.payload.requestId : -1;
    expect(secondId).toBeGreaterThan(firstId);

    // 模拟 secondId 先返回成功，紧接着旧的 firstId 乱序返回 unavailable（同一 React 批次内）
    act(() => {
      store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: secondId, quota } });
      store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: firstId, error: 'unavailable' } });
    });
    expect(screen.getByTestId('usage-badge').textContent).toContain('58%');
  });

  it('账号列表同步到当前激活账号的新额度时自动展示，且连接态遇临时 unavailable 会在 3 秒后补查一次', async () => {
    vi.useFakeTimers();
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'agy-1', backendId: 'antigravity', label: 'user@gmail.com', isSystemDefault: false, status: 'authenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'agy-1' } },
          },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const req1 = vscode.posted.find((m) => m.type === 'fetchQuota');
    const id1 = req1 && req1.type === 'fetchQuota' ? req1.payload.requestId : -1;

    // 首次探测返回 unavailable 后，3 秒自动补查一次
    vscode.reset();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: id1, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    const retryReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(retryReq).toBeTruthy();
    const retryId = retryReq && retryReq.type === 'fetchQuota' ? retryReq.payload.requestId : -1;
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: retryId, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    // 之后宿主通过 accounts 广播当前账号的新额度，徽标立即可见
    const freshQuota: QuotaView = {
      windows: [
        { kind: 'weekly', label: 'gemini', usedPercent: 27, remainingPercent: 73 },
        { kind: 'session', label: 'gemini', usedPercent: 4, remainingPercent: 96 },
      ],
      queriedAt: Date.now() + 10_000,
    };
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            {
              id: 'agy-1',
              backendId: 'antigravity',
              label: 'user@gmail.com',
              isSystemDefault: false,
              status: 'authenticated',
              quota: freshQuota,
            },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'agy-1' } },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').textContent).toContain('96%');
    expect(screen.getByTestId('usage-ring-outer').getAttribute('data-percent')).toBe('73');
    expect(screen.getByTestId('usage-ring-inner').getAttribute('data-percent')).toBe('96');
  });

  it('每轮对话结束后强制刷新额度，并平滑过渡进度条与数字变化', async () => {
    vi.useFakeTimers();
    const requestId = mount();
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId,
          quota: {
            windows: [
              { kind: 'weekly', label: 'gemini', usedPercent: 50, remainingPercent: 50 },
              { kind: 'session', label: 'gemini', usedPercent: 20, remainingPercent: 80 },
            ],
            queriedAt: Date.now(),
          },
        },
      }),
    );

    const badge = screen.getByTestId('usage-badge');
    expect(badge.textContent).toContain('80%');

    // 打开浮层以便观察圆环进度与数字动画
    fireEvent.pointerEnter(badge);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const ringsBefore = screen.getAllByTestId('usage-window-ring');
    expect(ringsBefore[0]!.getAttribute('class')).toContain('transition-[stroke-dashoffset,color]');
    expect(ringsBefore[0]!.getAttribute('data-percent')).toBe('50');
    expect(ringsBefore[1]!.getAttribute('data-percent')).toBe('80');

    // 开始一轮对话（running: false -> true），不触发额度刷新
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: { ...claudeSnapshot().session, running: true },
      }),
    );
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);

    // 对话回合结束（running: true -> false）：立即带 force: true 刷新额度
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: { ...claudeSnapshot().session, running: false },
      }),
    );
    const refreshReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(refreshReq).toBeTruthy();
    expect(refreshReq && refreshReq.type === 'fetchQuota' ? refreshReq.payload.force : undefined).toBe(true);

    // 宿主返回更新后的额度：圆环目标百分比立即更新，数字经动画过渡到目标值
    const refreshId = refreshReq && refreshReq.type === 'fetchQuota' ? refreshReq.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: refreshId,
          quota: {
            windows: [
              { kind: 'weekly', label: 'gemini', usedPercent: 53, remainingPercent: 47 },
              { kind: 'session', label: 'gemini', usedPercent: 29, remainingPercent: 71 },
            ],
            queriedAt: Date.now() + 1_000,
          },
        },
      }),
    );

    const ringsAfter = screen.getAllByTestId('usage-window-ring').map((el) => el.getAttribute('data-percent'));
    expect(ringsAfter).toEqual(['47', '71']);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.getByTestId('usage-badge').textContent).toContain('71%');
    expect(screen.getByTestId('usage-popover').textContent).toContain('47% 剩余');
    expect(screen.getByTestId('usage-popover').textContent).toContain('71% 剩余');
  });

  it('积分模式（如 CodeBuddy）展示积分胶囊与 5 格能量条，悬浮展示主积分卡与资源包明细并支持数值动画', async () => {
    vi.useFakeTimers();
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          backends: { items: [{ id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy' }], active: 'codebuddy' },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const probe = vscode.posted.find((m) => m.type === 'fetchQuota');
    const requestId = probe && probe.type === 'fetchQuota' ? probe.payload.requestId : -1;

    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId,
          quota: {
            mode: 'credits',
            windows: [
              {
                kind: 'cycle',
                label: '',
                usedPercent: 63,
                remainingPercent: 37,
                remainingAmount: 1850,
                totalAmount: 5000,
                usedAmount: 3150,
                resetsAt: Date.now() + 5 * 86_400_000,
              },
              {
                kind: 'cycle',
                label: 'Pro',
                usedPercent: 20,
                remainingPercent: 80,
                remainingAmount: 800,
                totalAmount: 1000,
                usedAmount: 200,
              },
            ],
            queriedAt: Date.now(),
          },
        },
      }),
    );

    const badge = screen.getByTestId('usage-badge');
    expect(badge.getAttribute('data-quota-mode')).toBe('credits');
    expect(badge.textContent).toContain('1,850 积分');
    expect(screen.queryByTestId('usage-dual-ring')).toBeNull();
    expect(screen.getByTestId('usage-credit-gauge').getAttribute('data-percent')).toBe('37');

    // 悬浮展开积分余额浮层
    fireEvent.pointerEnter(badge);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    const popover = screen.getByTestId('usage-popover');
    expect(popover.getAttribute('data-quota-mode')).toBe('credits');
    expect(screen.getByTestId('usage-credits-hero').textContent).toContain('1,850');
    expect(screen.getByTestId('usage-credits-hero').textContent).toContain('/ 5,000 积分');
    expect(screen.getByTestId('usage-credits-hero').textContent).toContain('已用 3,150');
    expect(screen.getByTestId('usage-credit-pack-Pro').textContent).toContain('800');
    expect(screen.getByTestId('usage-credit-pack-Pro').textContent).toContain('/ 1,000 积分');

    const fills = screen.getAllByTestId('usage-bar-fill').map((el) => (el as HTMLElement).style.width);
    expect(fills).toEqual(['37%', '80%']);

    // 回合结束后余额减少，触发积分数字与进度条平滑动画
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: { ...claudeSnapshot().session, running: true },
      }),
    );
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: { ...claudeSnapshot().session, running: false },
      }),
    );
    const refreshReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    const refreshId = refreshReq && refreshReq.type === 'fetchQuota' ? refreshReq.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: refreshId,
          quota: {
            mode: 'credits',
            windows: [
              {
                kind: 'cycle',
                label: '',
                usedPercent: 65,
                remainingPercent: 35,
                remainingAmount: 1750,
                totalAmount: 5000,
                usedAmount: 3250,
              },
            ],
            queriedAt: Date.now() + 1_000,
          },
        },
      }),
    );

    expect(screen.getByTestId('usage-credit-gauge').getAttribute('data-percent')).toBe('35');
    expect((screen.getAllByTestId('usage-bar-fill')[0] as HTMLElement).style.width).toBe('35%');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(screen.getByTestId('usage-badge').textContent).toContain('1,750 积分');
    expect(screen.getByTestId('usage-credits-hero').textContent).toContain('1,750');
  });

  it('冷启动在途慢请求期间收到 connected/models 与首次 pushAccounts(unknown->authenticated) 时，不作废请求也不清空额度', () => {
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connecting',
          models: { options: [] },
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'unknown' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
          },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const initialReqs = vscode.posted.filter((m) => m.type === 'fetchQuota');
    expect(initialReqs).toHaveLength(1);
    const reqId = initialReqs[0]!.type === 'fetchQuota' ? initialReqs[0]!.payload.requestId : -1;

    // 冷启动在途慢请求尚未回包前，底层连上并拉回模型列表，不应覆盖掉在途 requestId
    vscode.reset();
    act(() => {
      store.applyHostMessage({ type: 'connection', payload: 'connected' });
      store.applyHostMessage({
        type: 'models',
        payload: {
          options: [{ provider: 'antigravity', model: 'gemini-4-neon', name: 'Gemini 4 Neon', group: 'Gemini', efforts: [] }],
        },
      });
    });
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);

    // 首次请求回包，紧接着宿主广播 accounts 将 status 从 unknown 更新为 authenticated
    const coldQuota: QuotaView = {
      windows: [
        { kind: 'weekly', label: 'gemini', usedPercent: 1, remainingPercent: 99 },
        { kind: 'session', label: 'gemini', usedPercent: 4, remainingPercent: 96 },
      ],
      queriedAt: Date.now(),
    };
    act(() => {
      store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: reqId, quota: coldQuota } });
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            {
              id: 'system:antigravity',
              backendId: 'antigravity',
              label: '本机默认账号',
              isSystemDefault: true,
              status: 'authenticated',
              quota: coldQuota,
            },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
        },
      });
    });

    // 徽标保持展示 96%，且没有因为 unknown -> authenticated 自我清空或重复发 fetchQuota
    expect(screen.getByTestId('usage-badge').textContent).toContain('96%');
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);
  });

  it('账号状态在 unauthenticated 与 authenticated 间切换时正确隐藏标识与重查额度', () => {
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'unauthenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
          },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const req1 = vscode.posted.find((m) => m.type === 'fetchQuota');
    const id1 = req1 && req1.type === 'fetchQuota' ? req1.payload.requestId : -1;
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: id1, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    // 登录成功后 status 变为 authenticated：自动触发 force fetchQuota 并展示额度
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
        },
      }),
    );
    const req2 = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(req2).toBeTruthy();
    expect(req2 && req2.type === 'fetchQuota' ? req2.payload.force : undefined).toBe(true);
    const id2 = req2 && req2.type === 'fetchQuota' ? req2.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: id2,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 10, remainingPercent: 90 }], queriedAt: Date.now() },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').textContent).toContain('90%');

    // 退出登录后 status 变为 unauthenticated：立即隐藏标识
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'unauthenticated' },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
        },
      }),
    );
    expect(screen.queryByTestId('usage-badge')).toBeNull();
  });

  it('初始状态为 unauthenticated 但 fetchQuota 成功查回额度并随后将状态升为 authenticated 时，保持展示且不重复强制请求', () => {
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'unauthenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
          },
        }),
      }),
    );
    render(createElement(UsageBadge));
    const req = vscode.posted.find((m) => m.type === 'fetchQuota');
    const reqId = req && req.type === 'fetchQuota' ? req.payload.requestId : -1;
    expect(reqId).toBeGreaterThan(0);

    vscode.reset();
    const liveQuota: QuotaView = {
      windows: [
        { kind: 'weekly', label: 'gemini', usedPercent: 25, remainingPercent: 75 },
        { kind: 'session', label: 'gemini', usedPercent: 99, remainingPercent: 1 },
      ],
      queriedAt: Date.now(),
    };
    act(() => {
      store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: reqId, quota: liveQuota } });
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            {
              id: 'system:antigravity',
              backendId: 'antigravity',
              label: '本机默认账号',
              isSystemDefault: true,
              status: 'authenticated',
              quota: liveQuota,
            },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
        },
      });
    });

    expect(screen.getByTestId('usage-badge').textContent).toContain('1%');
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);
  });

  it('设置关闭「获取订阅用量」时不发起任何探测并隐藏徽标；重新开启后立即探测展示', () => {
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          preferences: { language: 'zh', includeActiveEditor: true, showTurnChanges: false, fetchQuota: false },
          accounts: {
            items: [
              {
                id: 'system:antigravity',
                backendId: 'antigravity',
                label: '本机默认账号',
                isSystemDefault: true,
                status: 'authenticated',
                quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 20, remainingPercent: 80 }], queriedAt: Date.now() },
              },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
          },
        }),
      }),
    );

    render(createElement(UsageBadge));
    expect(screen.queryByTestId('usage-badge')).toBeNull();
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);

    // 重新打开开关：立即触发一次 fetchQuota 并展示额度
    act(() =>
      store.applyHostMessage({
        type: 'preferences',
        payload: { language: 'zh', includeActiveEditor: true, showTurnChanges: false, fetchQuota: true },
      }),
    );
    const reqs = vscode.posted.filter((m) => m.type === 'fetchQuota');
    expect(reqs).toHaveLength(1);
    const reqId = reqs[0]!.type === 'fetchQuota' ? reqs[0]!.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: reqId,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 15, remainingPercent: 85 }], queriedAt: Date.now() },
        },
      }),
    );
    const badge = screen.getByTestId('usage-badge');
    expect(badge.querySelector('[data-animated-number]')?.getAttribute('data-target')).toBe('85');
    expect(badge.getAttribute('aria-label')).toContain('85%');

    // 再次关闭开关：立刻隐藏徽标且不再发起任何请求
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'preferences',
        payload: { language: 'zh', includeActiveEditor: true, showTurnChanges: false, fetchQuota: false },
      }),
    );
    expect(screen.queryByTestId('usage-badge')).toBeNull();
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);
  });

  it('在已缓存额度的两个 Antigravity 账号标签之间切换时，秒切目标账号剩余用量且不闪烁消失', () => {
    const now = Date.now();
    const quotaA: QuotaView = {
      windows: [{ kind: 'session', label: 'gemini', usedPercent: 30, remainingPercent: 70 }],
      queriedAt: now,
    };
    const quotaB: QuotaView = {
      windows: [{ kind: 'session', label: 'gemini', usedPercent: 10, remainingPercent: 90 }],
      queriedAt: now,
    };

    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          session: {
            title: 'Tab A',
            running: false,
            hasOlder: false,
            loadingOlder: false,
            sync: 'live',
            channel: { mode: 'official', accountId: 'agy-a' },
          },
          accounts: {
            items: [
              { id: 'agy-a', backendId: 'antigravity', label: 'a@gmail.com', isSystemDefault: false, status: 'authenticated', quota: quotaA },
              { id: 'agy-b', backendId: 'antigravity', label: 'b@gmail.com', isSystemDefault: false, status: 'authenticated', quota: quotaB },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
          },
        }),
      }),
    );

    render(createElement(UsageBadge));
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('70%');

    // 切到使用账号 B 的标签：立即展示 B 的 90%，不闪烁消失，也不必重复发 fetchQuota
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: {
          title: 'Tab B',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          channel: { mode: 'official', accountId: 'agy-b' },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('90%');
    expect(vscode.posted.filter((m) => m.type === 'fetchQuota')).toHaveLength(0);

    // 再切回账号 A 的标签：立即恢复 A 的 70%
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: {
          title: 'Tab A',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          channel: { mode: 'official', accountId: 'agy-a' },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('70%');
  });

  it('切到新账号标签后若宿主稍晚广播了早于切换时间戳但仍在缓存期内的该账号额度，立即展示不留空', () => {
    const now = Date.now();
    const quotaA: QuotaView = {
      windows: [{ kind: 'session', label: 'gemini', usedPercent: 30, remainingPercent: 70 }],
      queriedAt: now - 10_000,
    };
    const quotaB: QuotaView = {
      windows: [{ kind: 'session', label: 'gemini', usedPercent: 15, remainingPercent: 85 }],
      queriedAt: now - 5_000,
    };

    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          session: {
            title: 'Tab A',
            running: false,
            hasOlder: false,
            loadingOlder: false,
            sync: 'live',
            channel: { mode: 'official', accountId: 'agy-a' },
          },
          accounts: {
            items: [
              { id: 'agy-a', backendId: 'antigravity', label: 'a@gmail.com', isSystemDefault: false, status: 'authenticated', quota: quotaA },
              { id: 'agy-b', backendId: 'antigravity', label: 'b@gmail.com', isSystemDefault: false, status: 'authenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
          },
        }),
      }),
    );

    render(createElement(UsageBadge));
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('70%');

    // 先切到标签 B（此时 accounts 里尚未同步到 B 的额度）
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: {
          title: 'Tab B',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          channel: { mode: 'official', accountId: 'agy-b' },
        },
      }),
    );
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    // 宿主稍后广播 accounts，带回 B 的新鲜缓存额度（queriedAt 略早于切换瞬间）
    act(() =>
      store.applyHostMessage({
        type: 'accounts',
        payload: {
          items: [
            { id: 'agy-a', backendId: 'antigravity', label: 'a@gmail.com', isSystemDefault: false, status: 'authenticated', quota: quotaA },
            { id: 'agy-b', backendId: 'antigravity', label: 'b@gmail.com', isSystemDefault: false, status: 'authenticated', quota: quotaB },
          ],
          channels: { antigravity: { mode: 'official', accountId: 'agy-b' } },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('85%');
  });

  it('切到缓存已过 5 分钟的目标账号时先展示旧额度并后台静默刷新；刷新或悬浮偶发失败绝不隐藏徽标', async () => {
    const staleAt = Date.now() - 400_000;
    const staleQuotaB: QuotaView = {
      windows: [{ kind: 'session', label: 'gemini', usedPercent: 18, remainingPercent: 82 }],
      queriedAt: staleAt,
    };

    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          session: {
            title: 'Tab A',
            running: false,
            hasOlder: false,
            loadingOlder: false,
            sync: 'live',
            channel: { mode: 'official', accountId: 'agy-a' },
          },
          accounts: {
            items: [
              { id: 'agy-a', backendId: 'antigravity', label: 'a@gmail.com', isSystemDefault: false, status: 'authenticated', quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 30, remainingPercent: 70 }], queriedAt: Date.now() } },
              { id: 'agy-b', backendId: 'antigravity', label: 'b@gmail.com', isSystemDefault: false, status: 'authenticated', quota: staleQuotaB },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'agy-a' } },
          },
        }),
      }),
    );

    render(createElement(UsageBadge));
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('70%');

    // 切到账号 B（缓存已超过 5 分钟）：立即展示 B 的 82% 不闪烁空白，同时后台发起静默刷新
    vscode.reset();
    act(() =>
      store.applyHostMessage({
        type: 'session',
        payload: {
          title: 'Tab B',
          running: false,
          hasOlder: false,
          loadingOlder: false,
          sync: 'live',
          channel: { mode: 'official', accountId: 'agy-b' },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('82%');
    const bgReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(bgReq).toBeTruthy();
    const bgId = bgReq && bgReq.type === 'fetchQuota' ? bgReq.payload.requestId : -1;

    // 后台刷新遇临时失败时，仍保留 B 的 82% 而不闪烁消失
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: bgId, error: 'unavailable' } }));
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('82%');

    // 悬浮触发的过期刷新若也遇临时失败，同样保留 82% 而不从鼠标下消失
    vscode.reset();
    fireEvent.pointerEnter(screen.getByTestId('usage-badge'));
    const hoverReq = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(hoverReq).toBeTruthy();
    const hoverId = hoverReq && hoverReq.type === 'fetchQuota' ? hoverReq.payload.requestId : -1;
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: hoverId, error: 'unavailable' } }));
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('82%');
  });

  it('冷启动尚未 connected 时首次查额度遇临时失败，仍按退避自动重试并在成功后展示', async () => {
    vi.useFakeTimers();
    act(() =>
      store.applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connecting',
          backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
          accounts: {
            items: [
              { id: 'system:antigravity', backendId: 'antigravity', label: '本机默认账号', isSystemDefault: true, status: 'authenticated' },
            ],
            channels: { antigravity: { mode: 'official', accountId: 'system:antigravity' } },
          },
        }),
      }),
    );

    render(createElement(UsageBadge));
    const req1 = vscode.posted.find((m) => m.type === 'fetchQuota');
    const id1 = req1 && req1.type === 'fetchQuota' ? req1.payload.requestId : -1;

    // 连接尚未就绪时首次失败：应安排 3s 后第一次自动重试
    vscode.reset();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: id1, error: 'unavailable' } }));
    expect(screen.queryByTestId('usage-badge')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_100);
    });
    const req2 = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(req2).toBeTruthy();
    const id2 = req2 && req2.type === 'fetchQuota' ? req2.payload.requestId : -1;

    // 第一次重试再失败：10s 后第二次自动重试并成功展示
    vscode.reset();
    act(() => store.applyHostMessage({ type: 'quotaFetched', payload: { requestId: id2, error: 'unavailable' } }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_100);
    });
    const req3 = vscode.posted.find((m) => m.type === 'fetchQuota');
    expect(req3).toBeTruthy();
    const id3 = req3 && req3.type === 'fetchQuota' ? req3.payload.requestId : -1;
    act(() =>
      store.applyHostMessage({
        type: 'quotaFetched',
        payload: {
          requestId: id3,
          quota: { windows: [{ kind: 'session', label: 'gemini', usedPercent: 12, remainingPercent: 88 }], queriedAt: Date.now() },
        },
      }),
    );
    expect(screen.getByTestId('usage-badge').getAttribute('aria-label')).toContain('88%');
  });
});
