// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DiffViewerModal } from '../src/components/DiffViewerModal.tsx';
import { WorkbenchRightPanel } from '../src/components/workbench/WorkbenchRightPanel.tsx';
import {
  applyHostMessage,
  resetStoreForTests,
  setRightPanelOpen,
  setRightPanelTab,
} from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vi.useFakeTimers();
  vscode.reset();
  resetStoreForTests();
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('文件模块 Kettu 风格升级（内容搜索、内联创建、多标签与审阅批注）', () => {
  it('支持 ? 前缀自动切换内容搜索、点击命中行跳转并携带 startLine、内联新建文件与本轮改动过滤', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          items: [
            { kind: 'user', id: 'u1', text: 'update app' },
            { kind: 'activity', id: 'a1', tool: 'edit', variant: 'edit', label: 'Edit  src/App.tsx', status: 'ok' },
          ],
        }),
      });
    });

    vi.useRealTimers();
    await screen.findByTestId('right-panel-files-scope');
    vi.useFakeTimers();
    const listMsg = vscode.posted.find((m) => m.type === 'listWorkspaceFiles');
    const listReqId = listMsg && listMsg.type === 'listWorkspaceFiles' ? listMsg.payload.requestId : 1;
    act(() => {
      applyHostMessage({
        type: 'workspaceFilesListed',
        payload: {
          requestId: listReqId,
          dirPath: '',
          query: '',
          items: [
            { path: 'src', kind: 'directory' },
            { path: 'README.md', kind: 'file' },
          ],
        },
      });
    });

    // 1. 本轮改动范围切换
    expect(screen.getByTestId('right-panel-files-scope')).toBeTruthy();
    fireEvent.click(screen.getByTestId('right-panel-files-scope-turn'));
    expect(screen.getByTestId('right-panel-files-turn-list')).toBeTruthy();
    fireEvent.click(screen.getByTestId('right-panel-files-scope-all'));

    // 2. 内联新建文件
    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('right-panel-files-new-file'));
    const nameInput = screen.getByTestId('right-panel-inline-name-input');
    fireEvent.change(nameInput, { target: { value: 'hello.ts' } });
    fireEvent.keyDown(nameInput, { key: 'Enter' });
    expect(vscode.posted.some((m) => m.type === 'createLocalFile' && m.payload.name === 'hello.ts')).toBe(true);

    // 3. 输入 `?` 前缀自动切换为内容全文搜索
    vscode.posted.length = 0;
    const searchInput = screen.getByTestId('right-panel-files-search');
    fireEvent.change(searchInput, { target: { value: '?HALO_TOKEN' } });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    const contentReq = vscode.posted.find((m) => m.type === 'searchWorkspaceContent');
    expect(contentReq).toBeTruthy();
    const reqId = contentReq && contentReq.type === 'searchWorkspaceContent' ? contentReq.payload.requestId : 1;

    act(() => {
      applyHostMessage({
        type: 'workspaceContentSearched',
        payload: {
          requestId: reqId,
          query: 'HALO_TOKEN',
          matches: [{ path: 'src/App.tsx', line: 42, preview: 'const x = "HALO_TOKEN";' }],
        },
      });
    });

    expect(screen.getByTestId('right-panel-content-results')).toBeTruthy();
    vscode.posted.length = 0;
    fireEvent.click(screen.getByTestId('right-panel-content-match-src/App.tsx:42'));
    expect(vscode.posted).toContainEqual({
      type: 'previewFile',
      payload: { path: 'src/App.tsx', startLine: 42 },
    });
  });

  it('DiffViewerModal 支持多文件标签切换、图片缩放预览、冲突提示与跨文件代码审阅停靠栏', () => {
    render(<DiffViewerModal />);

    act(() => {
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'src/a.ts',
          title: 'a.ts',
          language: 'typescript',
          kind: 'file',
          after: 'export const a = 1;\nexport const b = 2;\n',
          editable: true,
          version: 'v1',
          startLine: 1,
        },
      });
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'src/b.ts',
          title: 'b.ts',
          language: 'typescript',
          kind: 'file',
          after: 'export const c = 3;\n',
          editable: true,
          version: 'v2',
          startLine: 1,
        },
      });
    });

    // 多标签栏展示两个文件
    expect(screen.getByTestId('file-viewer-tabbar')).toBeTruthy();
    expect(screen.getByTestId('file-viewer-tab-src/a.ts')).toBeTruthy();
    expect(screen.getByTestId('file-viewer-tab-src/b.ts')).toBeTruthy();

    // 添加审阅批注并在底部 Review Dock 汇总
    fireEvent.click(screen.getByTestId('diff-file-add-note'));
    const noteInput = screen.getByTestId('file-review-note-input');
    fireEvent.change(noteInput, { target: { value: '请补充类型校验' } });
    fireEvent.click(screen.getByTestId('file-review-note-confirm'));
    expect(screen.getByTestId('file-review-dock')).toBeTruthy();

    // 触发乐观并发保存冲突提示条
    act(() => {
      applyHostMessage({
        type: 'fileSaved',
        payload: { path: 'src/b.ts', ok: false, conflict: true, error: 'conflict' },
      });
    });
    expect(screen.getByTestId('diff-conflict-banner')).toBeTruthy();

    // 放入对话输入框并清空 Review Dock
    fireEvent.click(screen.getByTestId('file-review-dock-move'));
    expect(screen.queryByTestId('file-review-dock')).toBeNull();

    // 打开图片媒体文件渲染缩放预览阶段
    act(() => {
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'assets/logo.svg',
          title: 'logo.svg',
          kind: 'file',
          after: '',
          readonly: true,
          mediaDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
          mediaMimeType: 'image/svg+xml',
          fileSize: 128,
        },
      });
    });
    expect(screen.getByTestId('diff-media-preview')).toBeTruthy();
    fireEvent.click(screen.getByTestId('diff-svg-toggle'));
    expect(vscode.posted).toContainEqual({
      type: 'previewFile',
      payload: { path: 'assets/logo.svg', asText: true },
    });
  });

  it('文件模块内直接展示已打开文件（多标签、侧栏抽屉切换、审阅批注与 Material 文件夹/文件图标）', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({}),
      });
    });

    vi.useRealTimers();
    await screen.findByTestId('right-panel-files');
    const listMsg = vscode.posted.find((m) => m.type === 'listWorkspaceFiles');
    const listReqId = listMsg && listMsg.type === 'listWorkspaceFiles' ? listMsg.payload.requestId : 1;
    act(() => {
      applyHostMessage({
        type: 'workspaceFilesListed',
        payload: {
          requestId: listReqId,
          dirPath: '',
          query: '',
          items: [
            { path: 'src', kind: 'directory' },
            { path: 'package.json', kind: 'file' },
          ],
        },
      });
    });

    // Material 语义文件夹图标与文件图标渲染
    expect(screen.getByTestId('right-panel-dir-src').querySelector('[data-file-icon-kind="folder"]')).toBeTruthy();
    expect(screen.getByTestId('right-panel-file-package.json').querySelector('[data-file-icon-kind="npm"]')).toBeTruthy();

    // 在文件模块内连续打开两个文件，展示多文件标签栏与编辑器舞台
    act(() => {
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'src/a.ts',
          title: 'a.ts',
          language: 'typescript',
          kind: 'file',
          after: 'export const a = 1;\n',
          editable: true,
          version: 'v1',
          startLine: 1,
        },
      });
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'src/b.ts',
          title: 'b.ts',
          language: 'typescript',
          kind: 'file',
          after: 'export const b = 2;\n',
          editable: true,
          version: 'v2',
          startLine: 1,
        },
      });
    });

    expect(screen.getByTestId('files-workspace-stage')).toBeTruthy();
    expect(screen.getByTestId('file-viewer-tabbar')).toBeTruthy();
    expect(screen.getByTestId('file-viewer-tab-src/a.ts')).toBeTruthy();
    expect(screen.getByTestId('file-viewer-tab-src/b.ts')).toBeTruthy();

    // 窄屏下点击左侧文件树切换按钮从左侧滑出文件树抽屉
    fireEvent.click(screen.getByTestId('files-toggle-rail'));
    const drawer = screen.getByTestId('files-explorer-drawer');
    expect(drawer).toBeTruthy();
    expect(drawer.className).toContain('left-0');

    // 在文件模块内添加审阅批注与冲突提示
    fireEvent.click(screen.getByTestId('diff-file-add-note'));
    fireEvent.change(screen.getByTestId('file-review-note-input'), { target: { value: '补充单测' } });
    fireEvent.click(screen.getByTestId('file-review-note-confirm'));
    expect(screen.getByTestId('file-review-dock')).toBeTruthy();

    act(() => {
      applyHostMessage({
        type: 'fileSaved',
        payload: { path: 'src/b.ts', ok: false, conflict: true, error: 'conflict' },
      });
    });
    expect(screen.getByTestId('diff-conflict-banner')).toBeTruthy();

    // 关闭所有已打开文件后自动回到目录树
    fireEvent.click(screen.getByTestId('file-viewer-close-src/a.ts'));
    fireEvent.click(screen.getByTestId('file-viewer-close-src/b.ts'));
    expect(screen.queryByTestId('files-workspace-stage')).toBeNull();
    expect(screen.getByTestId('right-panel-dir-src')).toBeTruthy();
  });
});
