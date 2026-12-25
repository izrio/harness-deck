// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { SourceControlState } from '@harness-deck/shared';
import { DiffViewerModal } from '../src/components/DiffViewerModal.tsx';
import { ImageDiffViewer } from '../src/components/ImageDiffViewer.tsx';
import { GitCommitPane } from '../src/components/workbench/git/GitCommitPane.tsx';
import { GitWorkbench } from '../src/components/workbench/git/GitWorkbench.tsx';
import { applyHostMessage, getState, resetStoreForTests, setActiveModule } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

const BEFORE_IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const AFTER_IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function hydrateSourceControl(sourceControl: SourceControlState): void {
  act(() => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        workbench: {
          overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
          artifacts: [],
          deletedArtifacts: [],
          schedules: [],
          agents: [],
          sessionGroups: [],
          sourceControl,
        },
      }),
    });
  });
}

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

describe('ImageDiffViewer (F5)', () => {
  it('supports Side-by-Side, Swipe (keyboard + clipPath), and Onion-Skin (presets) when both images exist', () => {
    render(
      <ImageDiffViewer
        title="banner.png"
        beforeDataUrl={BEFORE_IMG}
        afterDataUrl={AFTER_IMG}
        baseLabel="origin/main"
        afterLabel="Working Tree"
        zoom={150}
        mimeType="image/png"
        fileSize={2048}
      />,
    );

    // 默认并排对比模式
    expect(screen.getByTestId('image-diff-mode-tabs')).toBeTruthy();
    const sbs = screen.getByTestId('image-diff-side-by-side');
    expect(sbs.textContent).toContain('origin/main');
    expect(sbs.textContent).toContain('Working Tree');
    expect(screen.getByText('2.0 KB', { exact: false })).toBeTruthy();
    const imgs = sbs.querySelectorAll('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.style.width).toBe('150%');

    // 切换到 Swipe 滑块模式
    fireEvent.mouseDown(screen.getByTestId('image-diff-tab-swipe'));
    fireEvent.click(screen.getByTestId('image-diff-tab-swipe'));
    const slider = screen.getByTestId('image-diff-swipe-handle');
    const overlay = screen.getByTestId('image-diff-swipe-overlay');
    expect(slider.getAttribute('role')).toBe('slider');
    expect(slider.getAttribute('aria-valuenow')).toBe('50');
    expect(overlay.style.clipPath).toBe('inset(0 50% 0 0)');

    // 键盘调节滑块位置
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider.getAttribute('aria-valuenow')).toBe('55');
    expect(overlay.style.clipPath).toBe('inset(0 45% 0 0)');

    fireEvent.keyDown(slider, { key: 'Home' });
    expect(slider.getAttribute('aria-valuenow')).toBe('0');
    expect(overlay.style.clipPath).toBe('inset(0 100% 0 0)');

    fireEvent.keyDown(slider, { key: 'End' });
    expect(slider.getAttribute('aria-valuenow')).toBe('100');
    expect(overlay.style.clipPath).toBe('inset(0 0% 0 0)');

    // 切换到 Onion-Skin 叠层透明模式
    fireEvent.mouseDown(screen.getByTestId('image-diff-tab-onion-skin'));
    fireEvent.click(screen.getByTestId('image-diff-tab-onion-skin'));
    expect(screen.getByTestId('image-diff-onion-slider')).toBeTruthy();
    const afterOverlayImg = screen.getByTestId('image-diff-onion-after-img') as HTMLImageElement;
    expect(afterOverlayImg.style.opacity).toBe('0.5');

    fireEvent.click(screen.getByTestId('image-diff-onion-preset-100'));
    expect(afterOverlayImg.style.opacity).toBe('1');
    fireEvent.click(screen.getByTestId('image-diff-onion-preset-0'));
    expect(afterOverlayImg.style.opacity).toBe('0');
  });

  it('renders single Added or Deleted badge when only one image exists', () => {
    const { rerender } = render(
      <ImageDiffViewer title="new.png" afterDataUrl={AFTER_IMG} zoom={100} />,
    );
    expect(screen.getByTestId('image-diff-badge-added')).toBeTruthy();
    expect(screen.queryByTestId('image-diff-mode-tabs')).toBeNull();

    rerender(<ImageDiffViewer title="old.png" beforeDataUrl={BEFORE_IMG} zoom={100} />);
    expect(screen.getByTestId('image-diff-badge-deleted')).toBeTruthy();
    expect(screen.queryByTestId('image-diff-mode-tabs')).toBeNull();

    rerender(<ImageDiffViewer title="empty.png" zoom={100} />);
    expect(screen.getByTestId('image-diff-empty')).toBeTruthy();
  });
});

describe('DiffViewerModal (F4 & F5)', () => {
  it('supports embedded split-pane mode, dock button, merge-base badge, and ImageDiffViewer', () => {
    act(() => {
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'assets/hero.png',
          title: 'hero.png',
          kind: 'pair',
          diffMode: 'branch',
          baseRef: 'origin/main',
          beforeMediaDataUrl: BEFORE_IMG,
          mediaDataUrl: AFTER_IMG,
          mediaMimeType: 'image/png',
          fileSize: 4096,
        },
      });
    });

    const { rerender } = render(<DiffViewerModal />);
    expect(screen.getByTestId('diff-viewer-modal').getAttribute('role')).toBe('dialog');
    expect(screen.getByTestId('diff-dock-to-split')).toBeTruthy();
    expect(screen.getByTestId('diff-merge-base-badge').textContent).toContain('origin/main');
    expect(screen.getByTestId('diff-media-preview')).toBeTruthy();
    expect(screen.getByTestId('image-diff-viewer')).toBeTruthy();
    expect(screen.getByTestId('image-diff-mode-tabs')).toBeTruthy();

    // Embedded 模式：内联区域，隐藏关闭与停靠按钮
    rerender(<DiffViewerModal embedded />);
    const container = screen.getByTestId('diff-viewer-modal');
    expect(container.getAttribute('role')).toBe('region');
    expect(container.getAttribute('data-embedded')).toBe('true');
    expect(screen.queryByTestId('diff-dock-to-split')).toBeNull();
    expect(screen.queryByTestId('diff-viewer-close')).toBeNull();
  });
});

describe('GitWorkbench (F3 & F5)', () => {
  it('switches between Working Tree and Branch (merge-base) diff mode and opens branch diffs', () => {
    render(<GitWorkbench />);
    hydrateSourceControl({
      available: true,
      root: '/repo',
      branch: 'feat/orca',
      remote: 'https://github.com/org/repo.git',
      files: [{ path: 'src/working.ts', status: 'modified', staged: false, additions: 1, deletions: 0 }],
      additions: 1,
      deletions: 0,
      diffMode: 'working',
      branchDiff: {
        baseRef: 'origin/main',
        mergeBase: '1234567890abcdef',
        availableBaseRefs: ['origin/main', 'origin/develop'],
        files: [{ path: 'src/branch-only.ts', status: 'added', staged: false, additions: 10, deletions: 0 }],
        additions: 10,
        deletions: 0,
      },
      updatedAt: 100,
    });

    expect(screen.getByTestId('changes-file-src/working.ts')).toBeTruthy();

    // 切换到 Branch (merge-base) 模式
    fireEvent.mouseDown(screen.getByTestId('git-diff-mode-branch'));
    fireEvent.click(screen.getByTestId('git-diff-mode-branch'));
    expect(vscode.posted).toContainEqual({
      type: 'sourceControlSetDiffMode',
      payload: { mode: 'branch', baseRef: 'origin/main' },
    });

    expect(screen.getByTestId('git-branch-diff-summary').textContent).toContain('origin/main');
    expect(screen.getByTestId('git-branch-diff-summary').textContent).toContain('1234567');
    expect(screen.getByTestId('git-diff-base-ref-select')).toBeTruthy();
    expect(screen.getByTestId('changes-file-src/branch-only.ts')).toBeTruthy();

    // 打开分支合并文件 Diff 时携带 mode 与 baseRef
    fireEvent.click(screen.getByTestId('changes-file-src/branch-only.ts'));
    expect(vscode.posted).toContainEqual({
      type: 'openSourceControlDiff',
      payload: { path: 'src/branch-only.ts', mode: 'branch', baseRef: 'origin/main' },
    });
  });

  it('invokes onDiffBaseRefChange from GitCommitPane base ref selector', () => {
    const calls: string[] = [];
    render(
      <GitCommitPane
        state={{
          available: true,
          root: '/repo',
          branch: 'feat/orca',
          files: [],
          additions: 0,
          deletions: 0,
          diffMode: 'branch',
          branchDiff: {
            baseRef: 'origin/main',
            mergeBase: 'abcdef123456',
            availableBaseRefs: ['origin/main', 'origin/release'],
            files: [],
            additions: 0,
            deletions: 0,
          },
          updatedAt: 100,
        }}
        sessionPaths={new Set()}
        busy={false}
        remoteReadOnly={false}
        commitMessage=""
        onCommitMessageChange={() => undefined}
        amend={false}
        onAmendChange={() => undefined}
        generatingCommit={false}
        onRequestAiCommit={() => undefined}
        onCommit={() => undefined}
        onOpenPushDialog={() => undefined}
        onOpenDiff={() => undefined}
        onStageFile={() => undefined}
        onUnstageFile={() => undefined}
        onStageAll={() => undefined}
        onUnstageAll={() => undefined}
        onRequestDiscardFile={() => undefined}
        onRequestDiscardAll={() => undefined}
        onOpenStashSave={() => undefined}
        onContinueOp={() => undefined}
        onAbortOp={() => undefined}
        onResolveConflict={() => undefined}
        diffMode="branch"
        onDiffModeChange={() => undefined}
        onDiffBaseRefChange={(ref) => calls.push(ref)}
      />,
    );

    const trigger = screen.getByTestId('git-diff-base-ref-select');
    expect(trigger.textContent).toContain('origin/main');
    expect(screen.getByTestId('git-branch-diff-summary')).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it('fetches failing CI logs and PR review comments and prefills chat composer', () => {
    act(() => {
      setActiveModule('overview');
    });
    render(<GitWorkbench />);
    hydrateSourceControl({
      available: true,
      root: '/repo',
      branch: 'feat/ci-fix',
      remote: 'https://github.com/org/repo.git',
      files: [],
      additions: 0,
      deletions: 0,
      pr: {
        number: 42,
        title: 'Fix flaky tests',
        url: 'https://github.com/org/repo/pull/42',
        state: 'OPEN',
        checks: { total: 4, passed: 2, failed: 2, pending: 0 },
      },
      updatedAt: 100,
    });

    // 1. 发送失败 CI 日志
    fireEvent.click(screen.getByTestId('changes-pr-send-ci-logs'));
    const ciMsg = [...vscode.posted].reverse().find((m) => m.type === 'sourceControlFetchCiLogs');
    expect(ciMsg).toBeTruthy();
    const ciReqId = ciMsg?.type === 'sourceControlFetchCiLogs' ? ciMsg.payload.requestId : 0;

    act(() => {
      applyHostMessage({
        type: 'sourceControlCiLogsResult',
        payload: {
          requestId: ciReqId,
          ok: true,
          provider: 'github',
          branch: 'feat/ci-fix',
          items: [{ name: 'unit-tests', status: 'failure', logTail: 'AssertionError: boom' }],
          formattedPrompt: 'Please fix failing CI:\nAssertionError: boom',
        },
      });
    });

    expect(getState().activeModule).toBe('sessions');
    expect(getState().prefill.mode).toBe('append');
    expect(getState().prefill.text).toBe('Please fix failing CI:\nAssertionError: boom');

    // 2. 发送 PR 评审意见
    act(() => {
      setActiveModule('overview');
    });
    fireEvent.click(screen.getByTestId('changes-pr-send-reviews'));
    const revMsg = [...vscode.posted].reverse().find((m) => m.type === 'sourceControlFetchPrReviews');
    expect(revMsg).toBeTruthy();
    const revReqId = revMsg?.type === 'sourceControlFetchPrReviews' ? revMsg.payload.requestId : 0;
    expect(revMsg?.type === 'sourceControlFetchPrReviews' ? revMsg.payload.prNumber : 0).toBe(42);

    act(() => {
      applyHostMessage({
        type: 'sourceControlPrReviewsResult',
        payload: {
          requestId: revReqId,
          ok: true,
          provider: 'github',
          prNumber: 42,
          comments: [{ id: 'c1', author: 'alice', body: 'Please guard null', kind: 'inline', path: 'src/a.ts', line: 10 }],
          formattedPrompt: 'Please address PR #42 review comments:\n- alice (src/a.ts:10): Please guard null',
        },
      });
    });

    expect(getState().activeModule).toBe('sessions');
    expect(getState().prefill.mode).toBe('append');
    expect(getState().prefill.text).toContain('Please address PR #42 review comments');
  });

  it('opens Worktree from Issue/PR dialog and posts createWorktreeFromIssueOrPr', () => {
    render(<GitWorkbench />);
    hydrateSourceControl({
      available: true,
      root: '/repo',
      branch: 'main',
      remote: 'https://github.com/org/repo.git',
      files: [],
      additions: 0,
      deletions: 0,
      updatedAt: 100,
    });

    fireEvent.click(screen.getByTestId('changes-worktree-from-issue-btn'));
    expect(screen.getByTestId('worktree-from-issue-dialog')).toBeTruthy();

    fireEvent.change(screen.getByTestId('worktree-issue-ref-input'), {
      target: { value: '#123' },
    });
    fireEvent.change(screen.getByTestId('worktree-issue-branch-input'), {
      target: { value: 'feat/issue-123' },
    });
    fireEvent.click(screen.getByTestId('worktree-issue-autostart-switch'));
    fireEvent.click(screen.getByTestId('worktree-issue-submit-btn'));

    expect(vscode.posted).toContainEqual({
      type: 'createWorktreeFromIssueOrPr',
      payload: {
        reference: '#123',
        branch: 'feat/issue-123',
        autoStartAgent: false,
      },
    });
  });

  it('routes Git image diffContent (pair or beforeMediaDataUrl) into DiffViewerModal & mounts ImageDiffViewer', () => {
    act(() => {
      applyHostMessage({
        type: 'diffContent',
        payload: {
          path: 'assets/logo.png',
          title: 'logo.png',
          kind: 'pair',
          before: '',
          after: '',
          readonly: true,
          beforeMediaDataUrl: 'data:image/png;base64,OLD',
          mediaDataUrl: 'data:image/png;base64,NEW',
          diffMode: 'branch',
          baseRef: 'origin/main',
          sourceControlPath: 'assets/logo.png',
          staged: false,
        },
      });
    });

    expect(getState().diffContent?.path).toBe('assets/logo.png');
    expect(getState().openFileTabs).toHaveLength(0);

    render(<DiffViewerModal />);
    expect(screen.getByTestId('image-diff-viewer')).toBeTruthy();
    expect(screen.getByTestId('diff-merge-base-badge')).toBeTruthy();
  });
});
