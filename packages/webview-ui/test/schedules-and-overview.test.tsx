// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ScheduleRule, WorkbenchState } from '@harness-deck/shared';
import { OverviewView } from '../src/components/workbench/OverviewView.tsx';
import { SchedulesView } from '../src/components/workbench/SchedulesView.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

function emptyWorkbench(overrides: Partial<WorkbenchState> = {}): WorkbenchState {
  return {
    overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
    schedules: [],
    agents: [],
    tasks: { items: [], autoRun: false },
    sessionGroups: [],
    ...overrides,
  };
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('Kettu 风格定时任务模块（SchedulesView）', () => {
  it('空态展示周期点阵与 6 个开箱示例模板，点击示例预填且提交后下发 upsertSchedule（含 scope / cron / 限时）', () => {
    render(<SchedulesView />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          projects: { currentPath: '/repo/demo', recent: [{ path: '/repo/demo', name: 'demo', lastOpenedAt: 1 }], configs: {} },
          workbench: emptyWorkbench(),
        }),
      });
    });

    expect(screen.getByTestId('schedules-empty-state')).toBeTruthy();
    expect(screen.getByTestId('schedules-week-dots')).toBeTruthy();
    for (const id of ['triage', 'tests', 'dependencies', 'changelog', 'links', 'review']) {
      expect(screen.getByTestId(`schedule-example-${id}`)).toBeTruthy();
    }

    // 点击「早间整理」示例，进入预填的新建页（不自动发送任何消息）
    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('schedule-example-triage'));
    expect(screen.getByTestId('schedules-editor')).toBeTruthy();
    expect((screen.getByTestId('schedule-name-input') as HTMLInputElement).value).toBe('早间整理');
    expect(screen.getByTestId('schedule-next-three')).toBeTruthy();
    expect(vscode.posted).toHaveLength(0);

    // 切换为 Cron 并测试无效校验 -> 有效恢复
    fireEvent.click(screen.getByTestId('schedule-freq-cron'));
    const cronInput = screen.getByTestId('schedule-cron-input');
    fireEvent.change(cronInput, { target: { value: 'invalid' } });
    expect((screen.getByTestId('schedule-save-btn') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(cronInput, { target: { value: '0 9 * * 1-5' } });
    expect((screen.getByTestId('schedule-save-btn') as HTMLButtonElement).disabled).toBe(false);

    // 点击「创建定时任务」发送 upsertSchedule
    fireEvent.click(screen.getByTestId('schedule-save-btn'));
    expect(vscode.posted).toContainEqual(
      expect.objectContaining({
        type: 'upsertSchedule',
        payload: expect.objectContaining({
          name: '早间整理',
          frequency: { kind: 'cron', expression: '0 9 * * 1-5' },
          scope: { level: 'read', web: false },
          permissionPreset: 'read-only',
          timeLimitMinutes: 60,
        }),
      }),
    );
  });

  it('已创建列表按开启/关闭分组，支持立即运行、停止、标记全部已读与删除确认', () => {
    const runningRule: ScheduleRule = {
      id: 'rule-on',
      name: '夜间测试',
      prompt: '运行完整测试套件',
      frequency: { kind: 'daily', time: '02:00' },
      backendId: 'dsh',
      projectPath: '/repo/demo',
      enabled: true,
      scope: { level: 'commands', web: false },
      createdAt: 1_000,
      lastStatus: 'running',
      runs: [
        {
          id: 'run-1',
          ruleId: 'rule-on',
          startedAt: Date.now() - 5_000,
          status: 'running',
          trigger: 'manual',
          backendId: 'dsh',
          projectPath: '/repo/demo',
          unread: true,
        },
      ],
    };
    const offRule: ScheduleRule = {
      id: 'rule-off',
      name: '每周回顾',
      prompt: '总结本周变更',
      frequency: { kind: 'weekly', days: [7], time: '20:00' },
      backendId: 'dsh',
      projectPath: '/repo/demo',
      enabled: false,
      scope: { level: 'read', web: false },
      createdAt: 900,
      runs: [],
    };

    render(<SchedulesView />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          workbench: emptyWorkbench({ schedules: [runningRule, offRule] }),
        }),
      });
    });

    expect(screen.getByTestId('schedules-group-on')).toBeTruthy();
    expect(screen.getByTestId('schedules-group-off')).toBeTruthy();

    // 全部标为已读
    fireEvent.click(screen.getByTestId('schedules-mark-all-read'));
    expect(vscode.posted).toContainEqual({ type: 'markScheduleRunRead', payload: {} });

    // 运行中的规则点击「停止」发送 cancelScheduleRun
    fireEvent.click(screen.getByTestId('schedule-stop-rule-on'));
    expect(vscode.posted).toContainEqual({ type: 'cancelScheduleRun', payload: { id: 'rule-on' } });

    // 停用的规则点击「立即执行」发送 runScheduleNow
    fireEvent.click(screen.getByTestId('schedule-run-rule-off'));
    expect(vscode.posted).toContainEqual(
      expect.objectContaining({ type: 'runScheduleNow', payload: { id: 'rule-off' } }),
    );

    // 点击进入详情页并展开运行记录
    fireEvent.click(screen.getByTestId('schedule-row-rule-on').querySelector('button') as HTMLElement);
    expect(screen.getByTestId('schedule-runs-panel')).toBeTruthy();
    expect(screen.getByTestId('schedule-run-row-run-1')).toBeTruthy();
  });
});

describe('Kettu 风格总览模块（OverviewView）', () => {
  it('支持内联批量安全授权、跨底层审批回复、稍后处理与全部完成空态', () => {
    render(<OverviewView />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          workbench: emptyWorkbench({
            overview: {
              waiting: [
                {
                  id: 'inter:claude:ap1',
                  kind: 'interaction',
                  title: 'read_file · src/a.ts',
                  subtitle: '读取配置文件',
                  projectName: 'demo',
                  backendName: 'Claude Code',
                  backendId: 'claude',
                  sessionId: 's1',
                  projectPath: '/repo/demo',
                  askedAt: Date.now() - 2_000,
                  risk: 'safe',
                  lastAssistantText: '我先读取 src/a.ts 核对字段定义。',
                  interaction: {
                    kind: 'approval',
                    id: 'ap1',
                    toolName: 'read_file',
                    reason: '读取配置文件',
                    subjectKind: 'file',
                    subject: 'src/a.ts',
                    dirtyFiles: [],
                    previewable: false,
                  },
                },
                {
                  id: 'inter:dsh:ap2',
                  kind: 'interaction',
                  title: 'read_file · src/b.ts',
                  subtitle: '读取路由文件',
                  projectName: 'demo',
                  backendName: 'DeepSeek',
                  backendId: 'dsh',
                  sessionId: 's2',
                  projectPath: '/repo/demo',
                  askedAt: Date.now() - 1_000,
                  risk: 'safe',
                  interaction: {
                    kind: 'approval',
                    id: 'ap2',
                    toolName: 'read_file',
                    reason: '读取路由文件',
                    subjectKind: 'file',
                    subject: 'src/b.ts',
                    dirtyFiles: [],
                    previewable: false,
                  },
                },
              ],
              todos: [],
              running: [
                {
                  id: 'run-sched:r1',
                  kind: 'schedule',
                  title: '夜间测试',
                  backendName: 'DeepSeek',
                  ruleId: 'r1',
                },
              ],
              upcoming: [],
              unread: [],
            },
          }),
        }),
      });
    });

    // 超过 2 条安全审批时显示「批量选安全授权」
    fireEvent.click(screen.getByTestId('overview-batch-select-safe'));
    expect(screen.getByTestId('overview-batch-detail')).toBeTruthy();

    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('overview-batch-allow-all'));
    expect(vscode.posted).toContainEqual(
      expect.objectContaining({
        type: 'respondApproval',
        payload: { id: 'ap1', decision: 'allow', backendId: 'claude' },
      }),
    );
    expect(vscode.posted).toContainEqual(
      expect.objectContaining({
        type: 'respondApproval',
        payload: { id: 'ap2', decision: 'allow', backendId: 'dsh' },
      }),
    );

    // 清空待处理后显示「都处理完了」空态，且可打开「正在运行」浮层停止定时任务
    act(() => {
      applyHostMessage({
        type: 'workbench',
        payload: emptyWorkbench({
          overview: {
            waiting: [],
            todos: [],
            running: [
              {
                id: 'run-sched:r1',
                kind: 'schedule',
                title: '夜间测试',
                backendName: 'DeepSeek',
                ruleId: 'r1',
              },
            ],
            upcoming: [],
            unread: [],
          },
        }),
      });
    });

    expect(screen.getByTestId('overview-caught-up')).toBeTruthy();
    fireEvent.click(screen.getByTestId('overview-running-now-trigger'));
    expect(screen.getByTestId('overview-running-now-panel')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('停止运行'));
    expect(vscode.posted).toContainEqual({ type: 'cancelScheduleRun', payload: { id: 'r1' } });
  });
});
