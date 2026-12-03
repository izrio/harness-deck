// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { KanbanTask, WebviewToHost, WorkbenchState } from '@harness-deck/shared';
import { TasksView } from '../src/components/workbench/TasksView.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

function makeWorkbench(tasks: readonly KanbanTask[] = []): WorkbenchState {
  return {
    overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
    schedules: [],
    agents: [],
    tasks: { items: tasks, autoRun: false },
    sessionGroups: [],
  };
}

function makePngFile(name = 'screenshot.png'): File {
  return new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], name, { type: 'image/png' });
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  act(() => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        workbench: makeWorkbench(),
      }),
    });
  });
});

describe('新增任务对话框粘贴图片与卡片图片标识', () => {
  it('在任务输入框粘贴图片后显示缩略图，可删除且提交 createTask 携带 images（支持纯图片提交）', async () => {
    const { unmount } = render(<TasksView />);

    fireEvent.click(screen.getByTestId('task-new-btn'));
    const promptInput = screen.getByTestId('task-input-prompt');
    const createBtn = screen.getByTestId('task-create-btn') as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);

    // 粘贴第一张截图（items 接口，模拟系统截图工具）
    const file1 = makePngFile('bug-1.png');
    fireEvent.paste(promptInput, {
      clipboardData: {
        types: ['Files'],
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => file1 }],
        files: [],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('task-composer-images')).toBeTruthy();
      expect(screen.getByTestId('task-composer-images').querySelectorAll('img')).toHaveLength(1);
    });
    // 仅有图片无正文时也允许提交
    expect(createBtn.disabled).toBe(false);

    // 粘贴第二张图（files 接口回退，且焦点在标题框也能直接粘贴）
    const file2 = makePngFile('bug-2.png');
    const titleInput = screen.getByTestId('task-input-title');
    fireEvent.paste(titleInput, {
      clipboardData: {
        types: ['Files'],
        items: [],
        files: [file2],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(screen.getByTestId('task-composer-images').querySelectorAll('img')).toHaveLength(2);
    });

    // 移除第一张图片
    fireEvent.click(screen.getByRole('button', { name: '移除 bug-1.png' }));
    expect(screen.getByTestId('task-composer-images').querySelectorAll('img')).toHaveLength(1);

    // 填写任务内容并点击「立即执行」
    fireEvent.change(promptInput, { target: { value: '请根据截图修复样式错位' } });
    fireEvent.click(screen.getByTestId('task-create-run-btn'));

    const created = vscode.posted.find(
      (msg): msg is Extract<WebviewToHost, { type: 'createTask' }> => msg.type === 'createTask',
    );
    expect(created).toBeTruthy();
    expect(created?.payload.prompt).toBe('请根据截图修复样式错位');
    expect(created?.payload.autoStart).toBe(true);
    expect(created?.payload.images).toHaveLength(1);
    expect(created?.payload.images?.[0]?.mediaType).toBe('image/png');
    expect(created?.payload.images?.[0]?.name).toBe('bug-2.png');
    expect(created?.payload.images?.[0]?.data.length).toBeGreaterThan(0);

    // 再次打开弹窗时图片已重置清空
    fireEvent.click(screen.getByTestId('task-new-btn'));
    expect(screen.queryByTestId('task-composer-images')).toBeNull();

    unmount();
  });

  it('任务看板卡片展示附带图片的计数标识', () => {
    const taskWithImages: KanbanTask = {
      id: 'task-img-1',
      title: '按截图排查问题',
      prompt: '',
      images: [
        { localId: 'l1', mediaType: 'image/png', name: 'a.png' },
        { localId: 'l2', mediaType: 'image/png', name: 'b.png' },
      ],
      status: 'todo',
      projectPath: '/repo/demo',
      projectName: 'demo',
      backendId: 'dsh',
      createdAt: Date.now(),
    };

    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          locale: 'zh',
          workbench: makeWorkbench([taskWithImages]),
        }),
      });
    });

    const { unmount } = render(<TasksView />);
    expect(screen.getByTestId('task-images-badge-task-img-1').textContent).toContain('2 张图片');
    unmount();
  });

  it('已添加到看板的定时任务支持点击编辑，完整回填并提交 updateTask（执行中任务不显示编辑按钮）', () => {
    const scheduledTask: KanbanTask = {
      id: 'task-sched-1',
      title: '每日巡检',
      prompt: '检查线上日志并汇总异常',
      images: [{ localId: 'img-a', mediaType: 'image/png', name: 'log.png' }],
      status: 'todo',
      projectPath: '/repo/demo',
      projectName: 'demo',
      backendId: 'dsh',
      useWorktree: true,
      worktreeBranch: 'chore/audit',
      schedule: { kind: 'daily', time: '09:30' },
      scheduledAt: Date.now() + 3600_000,
      createdAt: Date.now(),
    };
    const runningTask: KanbanTask = {
      id: 'task-running-1',
      title: '运行中任务',
      prompt: '正在执行',
      status: 'in_progress',
      projectPath: '/repo/demo',
      projectName: 'demo',
      backendId: 'dsh',
      createdAt: Date.now(),
    };

    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          locale: 'zh',
          workbench: makeWorkbench([scheduledTask, runningTask]),
        }),
      });
    });

    const { unmount } = render(<TasksView />);

    // 执行中任务不展示编辑按钮，待执行定时任务展示编辑按钮
    expect(screen.queryByTestId('task-edit-task-running-1')).toBeNull();
    fireEvent.click(screen.getByTestId('task-edit-task-sched-1'));

    // 校验弹窗处于编辑模式并完整回填标题、内容、已有图片、Worktree 与定时设置
    expect(screen.getByTestId('kanban-task-creator').textContent).toContain('编辑任务');
    expect((screen.getByTestId('task-input-title') as HTMLInputElement).value).toBe('每日巡检');
    expect((screen.getByTestId('task-input-prompt') as HTMLTextAreaElement).value).toBe('检查线上日志并汇总异常');
    expect(screen.getByTestId('task-existing-image-img-a')).toBeTruthy();
    expect(screen.getByTestId('task-worktree-toggle').getAttribute('aria-checked')).toBe('true');
    expect((screen.getByTestId('task-worktree-branch') as HTMLInputElement).value).toBe('chore/audit');
    expect(screen.getByTestId('task-schedule-toggle').getAttribute('aria-checked')).toBe('true');
    expect((screen.getByTestId('task-schedule-time') as HTMLInputElement).value).toBe('09:30');
    expect(screen.queryByTestId('task-create-btn')).toBeNull();

    // 修改定时时间为 11:15，修改提示词并保存
    fireEvent.change(screen.getByTestId('task-schedule-time'), { target: { value: '11:15' } });
    fireEvent.change(screen.getByTestId('task-input-prompt'), { target: { value: '检查线上日志与慢查询' } });
    fireEvent.click(screen.getByTestId('task-save-btn'));

    const updated = vscode.posted.find(
      (msg): msg is Extract<WebviewToHost, { type: 'updateTask' }> => msg.type === 'updateTask',
    );
    expect(updated).toBeTruthy();
    expect(updated?.payload).toMatchObject({
      id: 'task-sched-1',
      title: '每日巡检',
      prompt: '检查线上日志与慢查询',
      keepImageLocalIds: ['img-a'],
      projectPath: '/repo/demo',
      backendId: 'dsh',
      useWorktree: true,
      worktreeBranch: 'chore/audit',
      schedule: { kind: 'daily', time: '11:15' },
    });

    // 再次打开编辑并关闭定时开关 -> schedule 传 null
    vscode.reset();
    fireEvent.click(screen.getByTestId('task-edit-task-sched-1'));
    fireEvent.click(screen.getByTestId('task-schedule-toggle'));
    fireEvent.click(screen.getByTestId('task-save-btn'));
    const cleared = vscode.posted.find(
      (msg): msg is Extract<WebviewToHost, { type: 'updateTask' }> => msg.type === 'updateTask',
    );
    expect(cleared?.payload.schedule).toBeNull();

    unmount();
  });
});
