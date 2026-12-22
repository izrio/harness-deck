// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App.tsx';
import { CodeBlock } from '../src/components/CodeBlock.tsx';
import { Composer, LARGE_PASTE_CHAR_THRESHOLD } from '../src/components/Composer.tsx';
import { UserBubble } from '../src/components/items/UserBubble.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

describe('首页居中一体化布局与动态快捷胶囊', () => {
  it('空会话采用居中聚焦态并在消息到达后无卸载平滑沉底', () => {
    render(<App />);
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
    });

    expect(screen.getByTestId('home-hero-layout')).toBeTruthy();
    const dock = screen.getByTestId('composer-dock');
    expect(dock.getAttribute('data-variant')).toBe('hero');
    expect(screen.getByTestId('suggestions')).toBeTruthy();

    const textareaBefore = screen.getByLabelText('消息') as HTMLTextAreaElement;
    fireEvent.change(textareaBefore, { target: { value: '保留中的草稿' } });

    // 消息进入后切到常规对话态，输入舱沉底且 textarea 实例不被卸载
    act(() => {
      applyHostMessage({
        type: 'items',
        payload: {
          sessionKey: 's1',
          reset: true,
          order: ['u1'],
          upsert: [{ kind: 'user', id: 'u1', text: '你好' }],
        },
      });
    });

    expect(screen.getByTestId('chat-layout')).toBeTruthy();
    expect(screen.queryByTestId('suggestions')).toBeNull();
    expect(screen.getByTestId('composer-dock').getAttribute('data-variant')).toBe('dock');
    const textareaAfter = screen.getByLabelText('消息') as HTMLTextAreaElement;
    expect(textareaAfter).toBe(textareaBefore);
    expect(textareaAfter.value).toBe('保留中的草稿');
  });

  it('根据工作区改动、当前打开文件与自定义命令动态生成最多 4 枚快捷胶囊，点击可预填输入框', () => {
    render(<App />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          context: {
            active: { key: 'file:/repo/src/Composer.tsx', kind: 'file', path: '/repo/src/Composer.tsx' },
            pinned: [],
            includeActiveByDefault: true,
          },
          preferences: {
            language: 'zh',
            includeActiveEditor: true,
            showTurnChanges: true,
            chatCommands: [{ name: 'ship', prompt: '运行验证并准备发布说明' }],
          },
          workbench: {
            overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
            artifacts: [],
            deletedArtifacts: [],
            schedules: [],
            agents: [],
            sessionGroups: [],
            sourceControl: {
              available: true,
              root: '/repo',
              branch: 'feat/ui',
              branches: ['main', 'feat/ui'],
              files: [
                { path: 'src/App.tsx', status: 'modified', staged: false, additions: 10, deletions: 2 },
                { path: 'src/Composer.tsx', status: 'modified', staged: false, additions: 5, deletions: 1 },
              ],
              additions: 15,
              deletions: 3,
              updatedAt: Date.now(),
            },
          },
        }),
      });
    });

    const suggestions = screen.getByTestId('suggestions');
    const buttons = suggestions.querySelectorAll('button');
    expect(buttons).toHaveLength(4);
    expect(screen.getByTestId('suggestion-reviewChanges').textContent).toContain('审阅 2 处改动');
    expect(screen.getByTestId('suggestion-explainFile').textContent).toContain('解释 Composer.tsx');
    expect(screen.getByTestId('suggestion-custom:ship').textContent).toContain('/ship');

    // 底栏分支触发器同步展示未提交改动计数
    expect(screen.getByTestId('composer-branch-changes').textContent).toBe('2');

    // 点击动态胶囊直接预填到输入框
    fireEvent.click(screen.getByTestId('suggestion-custom:ship'));
    const textarea = screen.getByLabelText('消息') as HTMLTextAreaElement;
    expect(textarea.value).toBe('运行验证并准备发布说明');
  });
});

describe('会话输入框交互与视觉细节', () => {
  it('ContextRing 位于右侧工具组（spacer 之后），运行中输入文本时发送按钮切换为排队发送态', () => {
    render(<Composer />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          session: {
            id: 's-run',
            title: '运行中',
            running: true,
            hasOlder: false,
            loadingOlder: false,
            sync: 'live',
            contextUsage: 0.42,
            contextTokens: { used: 42_000, window: 100_000 },
          },
          permissions: {
            options: ['workspace-write', 'read-only'],
            current: 'workspace-write',
          },
        }),
      });
    });

    const toolbar = document.querySelector('.composer__toolbar') as HTMLElement;
    const spacer = toolbar.querySelector('.composer__spacer') as HTMLElement;
    const backendBtn = screen.getByTestId('home-backend');
    const modelBtn = screen.getByTestId('model-picker');
    const ring = screen.getByTestId('context-ring');
    const perm = screen.getByTestId('permission-picker');
    expect(toolbar.contains(backendBtn)).toBe(true);
    expect(backendBtn.compareDocumentPosition(modelBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(spacer.compareDocumentPosition(ring) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ring.compareDocumentPosition(perm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const textarea = screen.getByLabelText('消息') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '下一轮继续处理' } });
    const sendBtn = screen.getByRole('button', { name: '发送' });
    expect(sendBtn.getAttribute('data-send-mode')).toBe('queue');
    expect(sendBtn.textContent).toContain('排队发送');
  });

  it('没有上下文用量（0 / 1.0M tokens）时不展示 ContextRing 图标', () => {
    render(<Composer />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          session: {
            id: 's-empty',
            title: '新对话',
            running: false,
            hasOlder: false,
            loadingOlder: false,
            sync: 'live',
            contextUsage: 0,
            contextTokens: { used: 0, window: 1_000_000 },
          },
        }),
      });
    });

    expect(screen.queryByTestId('context-ring')).toBeNull();
  });

  it('大段粘贴胶囊支持点击 Popover 预览并一键展开到输入框编辑', () => {
    render(<Composer />);
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
    });

    const huge = `${'const line = 1;\n'.repeat(Math.ceil(LARGE_PASTE_CHAR_THRESHOLD / 16))}// tail`;
    const textarea = screen.getByLabelText('消息') as HTMLTextAreaElement;
    fireEvent.paste(textarea, {
      clipboardData: {
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' ? huge : ''),
        items: [],
        files: [],
      },
    });

    expect(screen.getByTestId('pasted-text-chip')).toBeTruthy();
    fireEvent.click(screen.getByTestId('pasted-text-preview-trigger'));
    expect(screen.getByTestId('pasted-text-preview-popover')).toBeTruthy();

    fireEvent.click(screen.getByTestId('pasted-text-expand-btn'));
    expect(screen.queryByTestId('pasted-text-chip')).toBeNull();
    expect(textarea.value).toBe(huge);
  });

  it('拖拽文件进入输入舱时展示落区提示，离开后自动隐藏', () => {
    render(<Composer />);
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
    });

    const card = document.querySelector('.composer') as HTMLElement;
    fireEvent.dragEnter(card, { dataTransfer: { types: ['Files'] } });
    expect(screen.getByTestId('composer-drop-overlay')).toBeTruthy();

    fireEvent.dragLeave(card, { dataTransfer: { types: ['Files'] } });
    expect(screen.queryByTestId('composer-drop-overlay')).toBeNull();
  });
});

describe('代码块、长用户气泡与顶栏精简行为', () => {
  it('超过 28 行的代码块默认折叠并支持软换行与一键展开收起', () => {
    const code = Array.from({ length: 34 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n');
    const { container } = render(<CodeBlock code={code} lang="ts" />);

    // 默认折叠至 20 行
    expect(container.querySelectorAll('.line')).toHaveLength(20);
    const collapseBtn = screen.getByTestId('code-collapse-toggle');
    expect(collapseBtn.textContent).toContain('34');

    // 点击展开全部 34 行
    fireEvent.click(collapseBtn);
    expect(container.querySelectorAll('.line')).toHaveLength(34);

    // 切换自动换行
    const wrapBtn = screen.getByTestId('code-wrap-toggle');
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(wrapBtn);
    expect(wrapBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('超长用户消息默认折叠并支持点击展开收起', () => {
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
    });
    const longText = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行需求说明`).join('\n');
    render(<UserBubble item={{ kind: 'user', id: 'u-long', text: longText }} />);

    const toggle = screen.getByTestId('user-bubble-expand');
    expect(toggle.textContent).toContain('展开全部');
    fireEvent.click(toggle);
    expect(toggle.textContent).toContain('收起');
  });

  it('单运行时空闲时隐藏顶栏重复圆点，多运行时或运行中时展示', () => {
    render(<App />);
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          connection: 'connected',
          runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
          backends: {
            active: 'dsh',
            items: [{ id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true, alive: true }],
          },
        }),
      });
    });
    expect(screen.queryByTestId('header-started-runtimes')).toBeNull();

    act(() => {
      applyHostMessage({
        type: 'backends',
        payload: {
          active: 'dsh',
          items: [
            { id: 'dsh', name: 'DeepSeek', kind: 'dsh', available: true, alive: true },
            { id: 'claude', name: 'Claude Code', kind: 'claude', available: true, alive: true },
          ],
        },
      });
    });
    expect(screen.getByTestId('header-started-runtimes')).toBeTruthy();
  });
});
