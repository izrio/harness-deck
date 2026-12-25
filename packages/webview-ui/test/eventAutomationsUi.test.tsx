// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ScheduleRule, WorkbenchState } from '@harness-deck/shared';
import { SchedulesView } from '../src/components/workbench/SchedulesView.tsx';
import {
  formatNotifyPolicy,
  formatTriggerSummary,
  normalizeNotifyPolicy,
  normalizeTrigger,
  toMutableTrigger,
} from '../src/components/workbench/schedules/scheduleHelpers.ts';
import { translator } from '../src/i18n.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

function emptyWorkbench(overrides: Partial<WorkbenchState> = {}): WorkbenchState {
  return {
    overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
    artifacts: [],
    deletedArtifacts: [],
    schedules: [],
    agents: [],
    sessionGroups: [],
    ...overrides,
  };
}

function selectRadixOption(triggerTestId: string, optionText: string | RegExp) {
  const trigger = screen.getByTestId(triggerTestId);
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
  fireEvent.click(trigger);
  const option = screen.getByRole('option', { name: optionText });
  fireEvent.click(option);
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  window.localStorage.clear();
  if (typeof HTMLElement !== 'undefined') {
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.releasePointerCapture) {
      HTMLElement.prototype.releasePointerCapture = () => {};
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }
  }
});

afterEach(() => {
  cleanup();
});

describe('scheduleHelpers event & notifyPolicy formatting', () => {
  it('formats event and schedule trigger summaries in zh and en', () => {
    const tZh = translator('zh');
    const tEn = translator('en');

    expect(
      formatTriggerSummary(
        {
          frequency: { kind: 'daily', time: '09:00' },
          trigger: { kind: 'event', source: 'git-hook', hookEvent: 'post-commit', branchFilter: 'main' },
        },
        tZh,
      ),
    ).toBe('Git 钩子 · post-commit · main');

    expect(
      formatTriggerSummary(
        {
          frequency: { kind: 'daily', time: '09:00' },
          trigger: { kind: 'event', source: 'ci-failure', pollIntervalMinutes: 10, branchFilter: 'release/*' },
        },
        tEn,
      ),
    ).toBe('CI failure · 10 min · release/*');

    expect(
      formatTriggerSummary(
        {
          frequency: { kind: 'daily', time: '09:00' },
          trigger: { kind: 'event', source: 'webhook' },
        },
        tEn,
      ),
    ).toBe('Webhook');

    expect(
      formatTriggerSummary(
        {
          frequency: { kind: 'daily', time: '09:00' },
        },
        tEn,
        'en',
      ),
    ).toBe('Daily 9:00');
  });

  it('formats and normalizes notify policies and triggers', () => {
    const tZh = translator('zh');
    const tEn = translator('en');

    expect(formatNotifyPolicy('always', tEn)).toBe('Always notify');
    expect(formatNotifyPolicy('on-findings', tEn)).toBe('Only on findings');
    expect(formatNotifyPolicy('silent', tZh)).toBe('静默后台');

    expect(normalizeTrigger(undefined)).toEqual({ kind: 'schedule' });
    expect(normalizeNotifyPolicy(undefined)).toBe('always');
    expect(
      toMutableTrigger({
        kind: 'event',
        source: 'git-hook',
        branchFilter: '  main  ',
      }),
    ).toEqual({
      kind: 'event',
      source: 'git-hook',
      hookEvent: 'post-commit',
      branchFilter: 'main',
    });
    expect(
      toMutableTrigger({
        kind: 'event',
        source: 'github-pr-comment',
        pollIntervalMinutes: 0,
        branchFilter: '   ',
      }),
    ).toEqual({
      kind: 'event',
      source: 'github-pr-comment',
      pollIntervalMinutes: 1,
    });
  });
});

describe('Event-Driven Automations UI (SchedulesView & ScheduleEditorPage)', () => {
  it('switches Time vs Event trigger, configures all event sources, sets notify policy, and saves upsertSchedule', () => {
    render(<SchedulesView />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          projects: {
            currentPath: '/repo/demo',
            recent: [{ path: '/repo/demo', name: 'demo', lastOpenedAt: 1 }],
            configs: {},
          },
          workbench: emptyWorkbench(),
        }),
      });
    });

    fireEvent.click(screen.getByTestId('schedules-empty-new-btn'));
    expect(screen.getByTestId('schedules-editor')).toBeTruthy();

    fireEvent.change(screen.getByTestId('schedule-name-input'), {
      target: { value: 'CI 失败自动排查' },
    });
    fireEvent.change(screen.getByTestId('schedule-prompt-input'), {
      target: { value: '排查失败日志并给出修复建议' },
    });

    // 切换到事件驱动触发模式（默认 webhook，未保存前提示保存后生成）
    const eventTab = screen.getByTestId('schedule-trigger-event');
    fireEvent.mouseDown(eventTab, { button: 0 });
    fireEvent.click(eventTab);
    expect(screen.getByTestId('schedule-event-section')).toBeTruthy();
    expect(screen.getByTestId('schedule-webhook-pending')).toBeTruthy();
    // 新建态不显示 Test Event 按钮
    expect(screen.queryByTestId('schedule-test-event-btn')).toBeNull();

    // 切换事件源 -> Git 钩子
    selectRadixOption('schedule-event-source-select', /Git 钩子/);
    expect(screen.getByTestId('schedule-hook-event-select')).toBeTruthy();
    selectRadixOption('schedule-hook-event-select', /pre-push/);
    fireEvent.change(screen.getByTestId('schedule-branch-filter-input'), {
      target: { value: 'main' },
    });

    // 切换事件源 -> GitHub PR 评论
    selectRadixOption('schedule-event-source-select', /GitHub PR 评论/);
    expect(screen.getByTestId('schedule-poll-interval-input')).toBeTruthy();

    // 切换事件源 -> CI 失败，设置轮询间隔
    selectRadixOption('schedule-event-source-select', /CI 失败/);
    fireEvent.change(screen.getByTestId('schedule-poll-interval-input'), {
      target: { value: '15' },
    });

    // 设置通知策略 -> 仅在有发现时
    selectRadixOption('schedule-notify-policy-select', /仅在有发现时/);

    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('schedule-save-btn'));

    expect(vscode.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertSchedule',
        payload: expect.objectContaining({
          name: 'CI 失败自动排查',
          prompt: '排查失败日志并给出修复建议',
          trigger: {
            kind: 'event',
            source: 'ci-failure',
            pollIntervalMinutes: 15,
            branchFilter: 'main',
          },
          notifyPolicy: 'on-findings',
        }),
      }),
    );
  });

  it('supports silent notify policy on scheduled rules', () => {
    render(<SchedulesView />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          projects: {
            currentPath: '/repo/demo',
            recent: [{ path: '/repo/demo', name: 'demo', lastOpenedAt: 1 }],
            configs: {},
          },
          workbench: emptyWorkbench(),
        }),
      });
    });

    fireEvent.click(screen.getByTestId('schedules-empty-new-btn'));
    fireEvent.change(screen.getByTestId('schedule-name-input'), {
      target: { value: '静默巡检' },
    });
    fireEvent.change(screen.getByTestId('schedule-prompt-input'), {
      target: { value: '检查仓库状态' },
    });

    selectRadixOption('schedule-notify-policy-select', /静默后台/);

    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('schedule-save-btn'));

    expect(vscode.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertSchedule',
        payload: expect.objectContaining({
          name: '静默巡检',
          trigger: { kind: 'schedule' },
          notifyPolicy: 'silent',
        }),
      }),
    );
  });

  it('renders event/notify badges in list, webhook copy + Test Event dispatch, and findings badges in runs', () => {
    const eventRule: ScheduleRule = {
      id: 'evt-webhook-1',
      name: 'PR Webhook 审查',
      prompt: '审查变更并输出风险点',
      frequency: { kind: 'daily', time: '09:00' },
      backendId: 'dsh',
      projectPath: '/repo/demo',
      enabled: true,
      trigger: {
        kind: 'event',
        source: 'webhook',
        webhookPath: '/api/webhooks/evt-webhook-1',
      },
      webhookUrl: 'http://127.0.0.1:4127/api/webhooks/evt-webhook-1',
      notifyPolicy: 'on-findings',
      createdAt: 1_000,
      runs: [
        {
          id: 'run-evt-1',
          ruleId: 'evt-webhook-1',
          startedAt: Date.now() - 20_000,
          endedAt: Date.now() - 10_000,
          status: 'succeeded',
          trigger: 'event',
          eventSummary: 'PR #42 commented by alice',
          hasFindings: true,
          backendId: 'dsh',
          projectPath: '/repo/demo',
          output: '发现 2 个潜在空指针风险',
        },
        {
          id: 'run-evt-2',
          ruleId: 'evt-webhook-1',
          startedAt: Date.now() - 60_000,
          endedAt: Date.now() - 55_000,
          status: 'succeeded',
          trigger: 'event',
          eventSummary: 'PR #41 commented by bob',
          hasFindings: false,
          backendId: 'dsh',
          projectPath: '/repo/demo',
          output: 'NO_FINDINGS',
        },
      ],
    };

    render(<SchedulesView />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          workbench: emptyWorkbench({ schedules: [eventRule] }),
        }),
      });
    });

    // 列表行显示事件徽标与仅在有发现时徽标
    expect(screen.getByTestId('schedule-trigger-badge-evt-webhook-1').textContent).toContain('事件');
    expect(screen.getByTestId('schedule-notify-badge-evt-webhook-1').textContent).toContain('仅在有发现时');

    // 进入编辑详情页
    fireEvent.click(screen.getByTestId('schedule-row-evt-webhook-1').querySelector('button') as HTMLElement);
    expect(screen.getByTestId('schedule-event-section')).toBeTruthy();
    expect((screen.getByTestId('schedule-webhook-url') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:4127/api/webhooks/evt-webhook-1',
    );

    // 运行历史显示 eventSummary 与 Findings / No findings 徽标
    expect(screen.getByText('PR #42 commented by alice')).toBeTruthy();
    expect(screen.getByTestId('schedule-run-findings-run-evt-1')).toBeTruthy();
    expect(screen.getByTestId('schedule-run-no-findings-run-evt-2')).toBeTruthy();

    // 点击 Test Event 发送 testAutomationEvent
    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('schedule-test-event-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'testAutomationEvent',
      payload: { id: 'evt-webhook-1' },
    });

    // 点击复制按钮
    fireEvent.click(screen.getByTestId('schedule-copy-webhook-btn'));
    expect(vscode.posted).toContainEqual({
      type: 'copyToClipboard',
      payload: { text: 'http://127.0.0.1:4127/api/webhooks/evt-webhook-1' },
    });
  });
});
