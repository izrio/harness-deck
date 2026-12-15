// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SplitPaneWorkspace } from '../src/components/SplitPaneWorkspace.tsx';
import {
  addFileReviewNote,
  applyHostMessage,
  getState,
  resetStoreForTests,
  setSplitLayout,
  setSplitSlotTab,
  updateFileTabDraft,
} from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('Webview 会话与工作区强隔离（对标 Kettu）', () => {
  it('按 sessionKey / backendId / tabKey 丢弃延迟到达的陈旧增量消息，绝不串会话污染', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        backends: {
          active: 'claude',
          items: [
            { id: 'claude', name: 'Claude', kind: 'claude' },
            { id: 'codex', name: 'Codex', kind: 'codex' },
          ],
        },
        tabs: {
          active: 'tab-a',
          items: [
            { key: 'tab-a', title: 'Session A', running: false, backendId: 'claude', sessionId: 'sess-a' },
            { key: 'tab-b', title: 'Session B', running: false, backendId: 'codex', sessionId: 'sess-b' },
          ],
        },
        session: { id: 'sess-a', title: 'Session A', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
      }),
    });

    // 1. 来自另一个 sessionKey 的 interactions / models / permissions / context 被严格丢弃
    applyHostMessage({
      type: 'interactions',
      sessionKey: 'sess-b',
      backendId: 'claude',
      payload: [{ kind: 'approval', id: 'apr-stale', toolName: 'Bash', reason: 'stale', previewable: false, dirtyFiles: [] }],
    });
    expect(getState().interactions).toHaveLength(0);

    // 2. 来自另一个 backendId 的 session / models / sessionCheckpoints 被严格丢弃
    applyHostMessage({
      type: 'session',
      backendId: 'codex',
      sessionKey: 'sess-b',
      payload: { id: 'sess-b', title: 'Wrong Backend', running: true, hasOlder: false, loadingOlder: false, sync: 'live' },
    });
    expect(getState().session.id).toBe('sess-a');

    applyHostMessage({
      type: 'sessionCheckpoints',
      payload: { sessionId: 'sess-a', backendId: 'codex', turns: [1, 2] },
    });
    expect(getState().session.checkpoints).toBeUndefined();

    // 3. 匹配当前 backendId + sessionKey 的消息正常生效
    applyHostMessage({
      type: 'sessionCheckpoints',
      payload: { sessionId: 'sess-a', backendId: 'claude', turns: [1, 2] },
    });
    expect(getState().session.checkpoints).toEqual([1, 2]);

    // 4. 来自非当前 tabKey 的 restoreDraft 与 attachImages 被严格丢弃
    const prevPrefillN = getState().prefill.n;
    const prevImagesN = getState().pendingImages.n;
    applyHostMessage({ type: 'restoreDraft', payload: { text: 'stale draft from tab-b', tabKey: 'tab-b' } });
    applyHostMessage({
      type: 'attachImages',
      payload: {
        tabKey: 'tab-b',
        images: [{ localId: 'img-stale', mediaType: 'image/png', data: 'AAAA' }],
      },
    });
    expect(getState().prefill.n).toBe(prevPrefillN);
    expect(getState().pendingImages.n).toBe(prevImagesN);

    // 匹配当前 tabKey 的消息正常生效
    applyHostMessage({ type: 'restoreDraft', payload: { text: 'valid draft for tab-a', tabKey: 'tab-a' } });
    expect(getState().prefill.n).toBe(prevPrefillN + 1);
    expect(getState().prefill.text).toBe('valid draft for tab-a');
  });

  it('跨项目/Worktree 切换时，打开的文件标签、未保存草稿、审阅批注、目录树与图片缓存按工作区分桶完全隔离并无损恢复', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        projects: {
          currentPath: '/repo/alpha',
          recent: [
            { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 2 },
            { path: '/repo/beta', name: 'beta', lastOpenedAt: 1 },
          ],
          configs: {},
        },
      }),
    });

    // 在 /repo/alpha 打开文件、编辑未保存草稿、添加审阅批注、加载图片缓存
    applyHostMessage({
      type: 'diffContent',
      payload: { kind: 'file', path: 'README.md', title: 'README.md', after: '# Alpha' },
    });
    const alphaKey = getState().activeFileTabKey!;
    updateFileTabDraft(alphaKey, '# Alpha (unsaved edit)');
    addFileReviewNote({ path: 'README.md', startLine: 1, endLine: 1, snippet: '# Alpha', comment: 'Fix alpha title' });
    applyHostMessage({
      type: 'markdownImageData',
      payload: { src: './arch.png', dataUrl: 'data:image/png;base64,ALPHA' },
    });

    expect(getState().openFileTabs).toHaveLength(1);
    expect(getState().fileReviews).toHaveLength(1);
    expect(getState().markdownImages['./arch.png']?.dataUrl).toBe('data:image/png;base64,ALPHA');

    // 切换到 /repo/beta：所有工作区状态立即清空隔离，绝不泄漏 /repo/alpha 的文件或批注
    applyHostMessage({
      type: 'projects',
      payload: {
        currentPath: '/repo/beta',
        recent: [
          { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 2 },
          { path: '/repo/beta', name: 'beta', lastOpenedAt: 3 },
        ],
        configs: {},
      },
    });
    expect(getState().openFileTabs).toHaveLength(0);
    expect(getState().fileReviews).toHaveLength(0);
    expect(getState().diffContent).toBeUndefined();
    expect(getState().markdownImages['./arch.png']).toBeUndefined();

    // 在 /repo/beta 打开同名文件 README.md
    applyHostMessage({
      type: 'diffContent',
      payload: { kind: 'file', path: 'README.md', title: 'README.md', after: '# Beta' },
    });
    expect(getState().openFileTabs[0]?.draft).toBe('# Beta');

    // 切回 /repo/alpha：精准恢复 /repo/alpha 的未保存草稿、审阅批注与图片缓存
    applyHostMessage({
      type: 'projects',
      payload: {
        currentPath: '/repo/alpha',
        recent: [
          { path: '/repo/alpha', name: 'alpha', lastOpenedAt: 4 },
          { path: '/repo/beta', name: 'beta', lastOpenedAt: 3 },
        ],
        configs: {},
      },
    });
    expect(getState().openFileTabs).toHaveLength(1);
    expect(getState().openFileTabs[0]?.draft).toBe('# Alpha (unsaved edit)');
    expect(getState().fileReviews).toHaveLength(1);
    expect(getState().fileReviews[0]?.comment).toBe('Fix alpha title');
    expect(getState().markdownImages['./arch.png']?.dataUrl).toBe('data:image/png;base64,ALPHA');
  });

  it('SecondaryPane 内联输入草稿按 tabKey 隔离，切换槽位标签不串发草稿', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        tabs: {
          active: 'tab-main',
          items: [
            { key: 'tab-main', title: 'Main', running: false, backendId: 'claude', sessionId: 's-main' },
            { key: 'tab-1', title: 'Worker 1', running: false, backendId: 'claude', sessionId: 's-1' },
            { key: 'tab-2', title: 'Worker 2', running: false, backendId: 'claude', sessionId: 's-2' },
          ],
        },
      }),
    });
    setSplitLayout('cols-2');
    setSplitSlotTab(0, 'tab-1');

    render(
      <SplitPaneWorkspace>
        <div data-testid="primary-pane">Primary</div>
      </SplitPaneWorkspace>,
    );

    const input1 = screen.getByTestId('split-pane-input-0') as HTMLInputElement;
    fireEvent.change(input1, { target: { value: 'Draft for Worker 1' } });
    expect(input1.value).toBe('Draft for Worker 1');

    // 切换槽位 0 到 tab-2：草稿必须隔离清空
    act(() => {
      setSplitSlotTab(0, 'tab-2');
    });
    const input2 = screen.getByTestId('split-pane-input-0') as HTMLInputElement;
    expect(input2.value).toBe('');
    fireEvent.change(input2, { target: { value: 'Draft for Worker 2' } });

    // 切回 tab-1：精准恢复 Worker 1 的草稿
    act(() => {
      setSplitSlotTab(0, 'tab-1');
    });
    expect((screen.getByTestId('split-pane-input-0') as HTMLInputElement).value).toBe('Draft for Worker 1');
  });
});
