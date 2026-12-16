// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ArtifactItem, WorkbenchState } from '@harness-deck/shared';
import { App } from '../src/App.tsx';
import { ArtifactsView } from '../src/components/workbench/ArtifactsView.tsx';
import { SIDEBAR_MODULES, WorkbenchSidebar } from '../src/components/workbench/WorkbenchSidebar.tsx';
import { SidebarProvider } from '@/components/ui/sidebar';
import { parseDelimitedPreview } from '../src/components/workbench/artifacts/artifactModel.ts';
import { applyHostMessage, getState, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();
const NOW = 2_000_000_000_000;

function makeArtifact(overrides: Partial<ArtifactItem> & Pick<ArtifactItem, 'id'>): ArtifactItem {
  return {
    title: '规格说明',
    kind: 'document',
    format: 'md',
    path: `/repo/alpha/docs/${overrides.id}.md`,
    relativePath: `docs/${overrides.id}.md`,
    projectPath: '/repo/alpha',
    projectName: 'alpha',
    origin: 'workspace',
    size: 2048,
    version: 1,
    createdAt: NOW - 100_000,
    updatedAt: NOW - 60_000,
    seenAt: NOW - 50_000,
    ...overrides,
  };
}

const SAMPLE_ARTIFACTS: readonly ArtifactItem[] = [
  makeArtifact({
    id: 'a1',
    title: '架构说明',
    path: '/repo/alpha/docs/architecture.md',
    relativePath: 'docs/architecture.md',
    updatedAt: NOW - 10_000,
    seenAt: NOW - 30_000,
  }),
  makeArtifact({
    id: 'a2',
    title: '落地页原型',
    kind: 'web',
    format: 'html',
    path: '/repo/beta/docs/landing.html',
    relativePath: 'docs/landing.html',
    projectPath: '/repo/beta',
    projectName: 'beta',
    updatedAt: NOW - 40_000,
    seenAt: NOW - 40_000,
  }),
];

const SAMPLE_DELETED: readonly ArtifactItem[] = [
  makeArtifact({
    id: 'd1',
    title: '旧版草稿',
    path: '/repo/alpha/docs/old.md',
    relativePath: 'docs/old.md',
    deletedAt: NOW - 5_000,
  }),
];

function makeWorkbench(overrides: Partial<WorkbenchState> = {}): WorkbenchState {
  return {
    overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
    artifacts: SAMPLE_ARTIFACTS,
    deletedArtifacts: [],
    schedules: [],
    agents: [],
    sessionGroups: [],
    ...overrides,
  };
}

function mountArtifacts(workbench: WorkbenchState = makeWorkbench()): void {
  render(<ArtifactsView />);
  act(() => {
    applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ workbench }) });
  });
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('产物模块（ArtifactsView）', () => {
  it('挂载后刷新产物，支持类型标签、项目筛选、搜索与「有改动」过滤', async () => {
    mountArtifacts();
    expect(vscode.posted).toContainEqual({ type: 'refreshArtifacts', payload: {} });
    expect(screen.getByTestId('artifacts-view')).toBeTruthy();
    expect(screen.getByTestId('artifact-card-a1')).toBeTruthy();
    expect(screen.getByTestId('artifact-card-a2')).toBeTruthy();
    expect(screen.getByTestId('artifact-changed-a1')).toBeTruthy();
    expect(screen.queryByTestId('artifact-changed-a2')).toBeNull();

    // 类型标签筛选
    fireEvent.mouseDown(screen.getByTestId('artifacts-kind-web'));
    expect(screen.queryByTestId('artifact-card-a1')).toBeNull();
    expect(screen.getByTestId('artifact-card-a2')).toBeTruthy();
    fireEvent.mouseDown(screen.getByTestId('artifacts-kind-all'));

    // 项目筛选
    const projectTrigger = screen.getByTestId('artifacts-project-filter');
    fireEvent.pointerDown(projectTrigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(projectTrigger);
    fireEvent.keyDown(projectTrigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: 'beta' }));
    expect(screen.queryByTestId('artifact-card-a1')).toBeNull();
    expect(screen.getByTestId('artifact-card-a2')).toBeTruthy();
    fireEvent.pointerDown(projectTrigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(projectTrigger);
    fireEvent.keyDown(projectTrigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: '全部项目' }));
    expect(screen.getByTestId('artifact-card-a1')).toBeTruthy();

    // 搜索无匹配 -> 清除筛选
    fireEvent.change(screen.getByTestId('artifacts-search'), { target: { value: '不存在的产物' } });
    expect(screen.getByTestId('artifacts-no-match')).toBeTruthy();
    fireEvent.click(screen.getByTestId('artifacts-clear-filters'));
    expect(screen.getByTestId('artifact-card-a1')).toBeTruthy();

    // 只看有改动
    fireEvent.click(screen.getByTestId('artifacts-changed-toggle'));
    expect(screen.getByTestId('artifact-card-a1')).toBeTruthy();
    expect(screen.queryByTestId('artifact-card-a2')).toBeNull();
    fireEvent.click(screen.getByTestId('artifacts-changed-toggle'));
    expect(screen.getByTestId('artifact-card-a2')).toBeTruthy();
  });

  it('点击卡片打开查看器并请求预览，支持 Markdown 渲染、在编辑器中打开与返回', () => {
    mountArtifacts();
    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('artifact-card-a1').querySelector('button') as HTMLElement);
    expect(screen.getByTestId('artifacts-viewer')).toBeTruthy();
    expect(vscode.posted).toContainEqual({ type: 'markArtifactSeen', payload: { id: 'a1' } });
    const previewRequest = vscode.posted.find(
      (m): m is { type: 'readArtifactPreview'; payload: { id: string; requestId: number } } =>
        m.type === 'readArtifactPreview',
    );
    expect(previewRequest?.payload.id).toBe('a1');
    expect(screen.getByTestId('artifact-preview-loading')).toBeTruthy();

    act(() => {
      applyHostMessage({
        type: 'artifactPreview',
        payload: {
          requestId: previewRequest?.payload.requestId ?? 0,
          artifactId: 'a1',
          format: 'md',
          previewKind: 'markdown',
          content: '# 架构说明\n\n这是预览正文。',
        },
      });
    });
    expect(screen.getByTestId('artifact-preview-markdown').textContent).toContain('这是预览正文');

    fireEvent.click(screen.getByTestId('artifact-viewer-open-editor'));
    expect(vscode.posted).toContainEqual({
      type: 'openFile',
      payload: { path: '/repo/alpha/docs/architecture.md' },
    });

    fireEvent.click(screen.getByTestId('artifact-viewer-back'));
    expect(screen.getByTestId('artifacts-grid')).toBeTruthy();
  });

  it('卡片菜单支持重命名、复制路径与移入最近删除', async () => {
    mountArtifacts();
    vscode.posted.length = 0;

    const trigger = screen.getByTestId('artifact-menu-a1');
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const renameItem = await screen.findByRole('menuitem', { name: /重命名/ });
    fireEvent.click(renameItem);
    expect(screen.getByTestId('artifact-rename-dialog')).toBeTruthy();
    fireEvent.change(screen.getByTestId('artifact-rename-input'), { target: { value: '新名称' } });
    fireEvent.click(screen.getByTestId('artifact-rename-confirm'));
    expect(vscode.posted).toContainEqual({ type: 'renameArtifact', payload: { id: 'a1', title: '新名称' } });

    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    const deleteItem = await screen.findByRole('menuitem', { name: /移到最近删除/ });
    fireEvent.click(deleteItem);
    expect(screen.getByTestId('artifact-delete-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('artifact-delete-confirm'));
    expect(vscode.posted).toContainEqual({ type: 'deleteArtifact', payload: { id: 'a1' } });
  });

  it('空态显示五种让智能体做一份的入口，点击后切到会话并预填提示词；导入菜单支持文件与文件夹', async () => {
    mountArtifacts(makeWorkbench({ artifacts: [], deletedArtifacts: [] }));
    expect(screen.getByTestId('artifacts-empty-state')).toBeTruthy();
    for (const kind of ['document', 'slides', 'web', 'canvas', 'sheet']) {
      expect(screen.getByTestId(`artifact-ask-${kind}`)).toBeTruthy();
    }
    vscode.posted.length = 0;
    const importTrigger = screen.getByTestId('artifacts-import-btn');
    importTrigger.focus();
    fireEvent.keyDown(importTrigger, { key: 'Enter' });
    fireEvent.click(await screen.findByText('选择文件…'));
    expect(vscode.posted).toContainEqual({ type: 'importArtifacts', payload: { kind: 'file' } });

    importTrigger.focus();
    fireEvent.keyDown(importTrigger, { key: 'Enter' });
    fireEvent.click(await screen.findByText('选择文件夹…'));
    expect(vscode.posted).toContainEqual({ type: 'importArtifacts', payload: { kind: 'folder' } });

    fireEvent.click(screen.getByTestId('artifact-ask-web'));
    expect(getState().activeModule).toBe('sessions');
    expect(getState().prefill.text).toContain('网页产物');
    expect(vscode.posted).toContainEqual({ type: 'newSession', payload: {} });
  });

  it('最近删除抽屉支持恢复、永久删除确认与清空回收站', async () => {
    mountArtifacts(makeWorkbench({ deletedArtifacts: SAMPLE_DELETED }));
    fireEvent.click(screen.getByTestId('artifacts-trash-toggle'));
    expect(screen.getByTestId('artifact-trash-row-d1')).toBeTruthy();
    vscode.posted.length = 0;

    fireEvent.click(screen.getByTestId('artifact-restore-d1'));
    expect(vscode.posted).toContainEqual({ type: 'restoreArtifact', payload: { id: 'd1' } });

    const eraseMenuTrigger = screen.getByTestId('artifact-menu-d1');
    eraseMenuTrigger.focus();
    fireEvent.keyDown(eraseMenuTrigger, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /永久删除/ }));
    expect(screen.getByTestId('artifact-erase-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('artifact-erase-confirm'));
    expect(vscode.posted).toContainEqual({ type: 'eraseArtifact', payload: { id: 'd1' } });

    fireEvent.click(screen.getByTestId('artifacts-empty-trash-btn'));
    expect(screen.getByTestId('artifact-empty-trash-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('artifact-empty-trash-confirm'));
    expect(vscode.posted).toContainEqual({ type: 'emptyArtifactsTrash', payload: {} });
  });

  it('侧边栏「产物」菜单位于「定时任务」上面并可切换到产物模块', () => {
    expect(SIDEBAR_MODULES.indexOf('artifacts')).toBeGreaterThan(SIDEBAR_MODULES.indexOf('overview'));
    expect(SIDEBAR_MODULES.indexOf('artifacts')).toBeLessThan(SIDEBAR_MODULES.indexOf('schedules'));

    render(<App />);
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ workbench: makeWorkbench() }) });
    });
    const artifactsTab = screen.getByTestId('workbench-tab-artifacts');
    const schedulesTab = screen.getByTestId('workbench-tab-schedules');
    expect(artifactsTab.compareDocumentPosition(schedulesTab) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(artifactsTab);
    expect(screen.getByTestId('artifacts-view')).toBeTruthy();
  });

  it('CSV 预览解析支持引号转义并限制行列', () => {
    const parsed = parseDelimitedPreview('名称,备注\nA,"含,逗号"\n"多""引号",B\n');
    expect(parsed.rows).toEqual([
      ['名称', '备注'],
      ['A', '含,逗号'],
      ['多"引号', 'B'],
    ]);
  });
});

describe('WorkbenchSidebar 产物导航', () => {
  it('按键盘方向键可在模块间移动到产物模块', () => {
    render(
      <SidebarProvider>
        <WorkbenchSidebar />
      </SidebarProvider>,
    );
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          workbench: makeWorkbench(),
        }),
      });
    });
    const overviewTab = screen.getByTestId('workbench-tab-overview');
    overviewTab.focus();
    fireEvent.keyDown(overviewTab, { key: 'ArrowDown' });
    expect(getState().activeModule).toBe('artifacts');
    expect(screen.getByTestId('workbench-tab-artifacts').getAttribute('aria-selected')).toBe('true');
  });
});
