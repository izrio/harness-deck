// @vitest-environment jsdom
/**
 * 输入框：发送失败时还原文字、运行中的停止和发送、Esc 停止；以及输入框上方合并后的状态栏。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import type { HostSnapshot, HostToWebview } from '@harness-deck/shared';
import { activeAtToken, collectSkillNames, extractFileTrigger, splitMentions } from '../src/mentions.ts';
import type { PersistedState } from '../src/vscode.ts';

const posted: { type: string; payload: unknown }[] = [];
/** Webview 保存的状态（草稿等）；每个用例之后清掉。 */
let state: unknown;
let Composer: typeof import('../src/components/Composer.tsx').Composer;
let resolveCompositionRange: typeof import('../src/components/Composer.tsx').resolveCompositionRange;
let UserText: typeof import('../src/components/items/UserBubble.tsx').UserText;
let store: typeof import('../src/store.ts');

beforeAll(async () => {
  (globalThis as unknown as { acquireVsCodeApi: () => unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: { type: string; payload: unknown }) => posted.push(message),
    getState: () => state,
    setState: (next: unknown) => void (state = next),
  });
  // jsdom 没有 requestAnimationFrame 的布局语义，同步执行即可
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => (callback(0), 0)) as typeof requestAnimationFrame;
  store = await import('../src/store.ts');
  ({ Composer, resolveCompositionRange } = await import('../src/components/Composer.tsx'));
  ({ UserText } = await import('../src/components/items/UserBubble.tsx'));
});

afterEach(() => {
  cleanup();
  posted.length = 0;
  state = undefined;
  store.resetStoreForTests();
});

function snapshot(overrides: Partial<HostSnapshot> = {}): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '1', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: 't1', title: '新对话', running: false }], active: 't1' },
    session: { title: '新对话', running: false, hasOlder: false, loadingOlder: false, sync: 'idle' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: { items: [], active: 'dsh' },
    ...overrides,
  };
}

const host = (message: HostToWebview) => act(() => store.applyHostMessage(message));
const input = () => screen.getByRole('textbox', { name: '消息' }) as HTMLTextAreaElement;
const running = { title: '任务', id: 's1', running: true, hasOlder: false, loadingOlder: false, sync: 'live' as const };

describe('输入框', () => {
  it('消息没发出去时把文字放回来；这期间新写的内容接在后面', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });
    fireEvent.change(input(), { target: { value: '帮我修一下这个 bug' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(posted.at(-1)).toMatchObject({ type: 'sendMessage', payload: { text: '帮我修一下这个 bug' } });
    expect(input().value).toBe('');

    host({ type: 'restoreDraft', payload: { text: '帮我修一下这个 bug' } });
    expect(input().value).toBe('帮我修一下这个 bug');

    // 还原之前用户已经开始写下一条：两段都保留
    fireEvent.change(input(), { target: { value: '另外' } });
    host({ type: 'restoreDraft', payload: { text: '第一条' } });
    expect(input().value).toBe('第一条\n另外');
  });

  it('运行中：没写内容时只有停止；写了内容时发送和停止都在', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot({ session: running }) });
    expect(screen.getByRole('button', { name: '停止生成' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '发送' })).toBeNull();

    fireEvent.change(input(), { target: { value: '顺便把测试也补上' } });
    expect(screen.getByRole('button', { name: '发送' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '停止生成' }));
    expect(posted.at(-1)).toMatchObject({ type: 'interrupt' });
    // 停止不清掉已经写的内容
    expect(input().value).toBe('顺便把测试也补上');
  });

  it('按 Esc 不中断正在运行的会话（停止需点击停止按钮）', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(posted.some((m) => m.type === 'interrupt')).toBe(false);

    host({ type: 'session', payload: running });
    fireEvent.keyDown(input(), { key: 'Escape', isComposing: true });
    expect(posted.some((m) => m.type === 'interrupt')).toBe(false);
    fireEvent.keyDown(input(), { key: 'Escape' });
    expect(posted.some((m) => m.type === 'interrupt')).toBe(false);
  });

  it('点击附件按钮展示文件与文件夹菜单，分别发送对应 kind 的 pickFiles，并支持通过 Host 回传或隐藏 input 添加图片', async () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });

    // 选择文件 -> 发送 pickFiles({ kind: 'files' })
    fireEvent.click(screen.getByTestId('composer-attach-btn'));
    expect(screen.getByTestId('composer-attach-menu')).toBeTruthy();
    expect(screen.getAllByRole('menuitem')).toHaveLength(4);
    expect(screen.getByRole('menuitem', { name: '委派子智能体' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: '编排流程' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: '选择文件' }));
    expect(posted.at(-1)).toEqual({ type: 'pickFiles', payload: { kind: 'files' } });
    expect(screen.queryByTestId('composer-attach-menu')).toBeNull();

    // 选择文件夹 -> 发送 pickFiles({ kind: 'folders' })
    fireEvent.click(screen.getByTestId('composer-attach-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: '选择文件夹' }));
    expect(posted.at(-1)).toEqual({ type: 'pickFiles', payload: { kind: 'folders' } });

    // Host 通过 attachImages 传入选中的图片 -> 展示缩略图并随消息发出
    host({
      type: 'attachImages',
      payload: {
        images: [{ localId: 'picked-1', mediaType: 'image/png', data: 'aGVsbG8=', name: 'demo.png' }],
      },
    });
    expect(screen.getByTestId('composer-images')).toBeTruthy();

    // 直接通过隐藏 file input 也能添加图片
    const file = new File(['png-bytes'], 'extra.png', { type: 'image/png' });
    const fileInput = screen.getByTestId('composer-image-input') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [file] } });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByTestId('composer-images').querySelectorAll('img').length).toBeGreaterThanOrEqual(1);
  });

  it('斜杠命令补全不额外添加 / 图标，且剥除命令自带的前导 /', () => {
    render(createElement(Composer));
    host({
      type: 'snapshot',
      payload: snapshot({
        commands: [
          { name: 'explain', description: '解释代码', source: 'plugin' },
          { name: '/custom', description: '自定义命令', source: 'agent' },
        ],
      }),
    });

    const box = input();
    fireEvent.change(box, { target: { value: '/', selectionStart: 1 } });
    fireEvent.click(box);

    const completion = screen.getByTestId('completion');
    const labels = [...completion.querySelectorAll('.completion__label')].map((el) => el.textContent);
    expect(labels.slice(0, 2)).toEqual(['/explain', '/custom']);
    expect(labels).toContain('/plan-code-review');
    expect(labels).toContain('/flow');
    expect(completion.querySelectorAll('.completion__icon')).toHaveLength(0);
  });

  it('权限选择器位于发送按钮左侧，下拉项以两行完整展示说明并区分图标', () => {
    render(createElement(Composer));
    host({
      type: 'snapshot',
      payload: snapshot({
        permissions: {
          options: ['default', 'acceptEdits', 'auto', 'plan'],
          current: 'default',
          labels: {
            default: { name: 'Default', description: 'Ask before edits and commands, per your permission rules.' },
            acceptEdits: { name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
            auto: { name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
            plan: { name: 'Plan', description: 'Plan carefully before executing a task.' },
          },
        },
      }),
    });

    const toolbar = document.querySelector('.composer__toolbar') as HTMLElement;
    const spacer = toolbar.querySelector('.composer__spacer') as HTMLElement;
    const permissionBtn = screen.getByTestId('permission-picker');
    const sendBtn = screen.getByRole('button', { name: '发送' });
    expect(spacer.compareDocumentPosition(permissionBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(permissionBtn.compareDocumentPosition(sendBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(permissionBtn);
    const menu = document.querySelector('.permission-menu') as HTMLElement;
    expect(menu).toBeTruthy();
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    expect(items).toHaveLength(4);

    const iconKinds = items.map((item) => item.querySelector('[data-permission-icon]')?.getAttribute('data-permission-icon'));
    expect(iconKinds).toEqual(['default', 'edit', 'auto', 'plan']);

    for (const item of items) {
      const hint = item.querySelector('.menu-item__hint');
      expect(hint?.className).toContain('whitespace-normal');
      expect(hint?.className).not.toContain('truncate');
    }
    expect(items[0]?.textContent).toContain('Ask before edits and commands, per your permission rules.');
  });

  it('输入文字重新测量高度期间锁定输入卡片最小高度，避免临时收缩挤压上方对话流滚动条', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });

    const box = input();
    const card = document.querySelector('.composer') as HTMLDivElement;
    expect(card).toBeTruthy();

    Object.defineProperty(card, 'offsetHeight', { configurable: true, get: () => 168 });
    const observedMinHeightsDuringAuto: string[] = [];
    Object.defineProperty(box, 'scrollHeight', {
      configurable: true,
      get: () => {
        if (box.style.height === 'auto') {
          observedMinHeightsDuringAuto.push(card.style.minHeight);
        }
        return 44;
      },
    });

    fireEvent.change(box, { target: { value: '全项目里的' } });

    expect(observedMinHeightsDuringAuto).toEqual(['168px']);
    expect(card.style.minHeight).toBe('');
    expect(box.style.height).toBe('44px');
  });

  it('粘贴超长文本时折叠为轻量附件胶囊，不撑爆 textarea 或 vscode.setState，发送时完整拼接内容', () => {
    render(createElement(Composer));
    host({
      type: 'snapshot',
      payload: snapshot({
        tabs: {
          items: [
            { key: 't1', title: '会话一', running: false },
            { key: 't2', title: '会话二', running: false },
          ],
          active: 't1',
        },
      }),
    });

    const box = input();
    const hugeLog = Array.from({ length: 260 }, (_, idx) => `2026-11-30 line-${idx} ${'x'.repeat(60)}`).join('\n');
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { items: unknown[]; types: string[]; getData: (type: string) => string };
    };
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [],
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' ? hugeLog : ''),
      },
    });

    fireEvent(box, pasteEvent);
    expect(pasteEvent.defaultPrevented).toBe(true);
    expect(box.value).toBe('');
    const chip = screen.getByTestId('pasted-text-chip');
    expect(chip.textContent).toContain('260');

    // 切标签后不串页，切回后自动恢复大文本胶囊
    host({
      type: 'tabs',
      payload: {
        items: [
          { key: 't1', title: '会话一', running: false },
          { key: 't2', title: '会话二', running: false },
        ],
        active: 't2',
      },
    });
    expect(screen.queryByTestId('pasted-text-chip')).toBeNull();
    host({
      type: 'tabs',
      payload: {
        items: [
          { key: 't1', title: '会话一', running: false },
          { key: 't2', title: '会话二', running: false },
        ],
        active: 't1',
      },
    });
    expect(screen.getByTestId('pasted-text-chip')).toBeTruthy();

    // 附带一句说明并发送，完整发送粘贴正文 + 说明并清空胶囊
    fireEvent.change(box, { target: { value: '请分析这份日志' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(posted.at(-1)).toMatchObject({
      type: 'sendMessage',
      payload: { text: `${hugeLog}\n\n请分析这份日志` },
    });
    expect(screen.queryByTestId('pasted-text-chip')).toBeNull();
    expect(box.value).toBe('');
  });

  it('超大草稿直接进入 textarea 时跳过 height:auto 全量重排、关闭拼写检查且不写入 vscode.setState', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });

    const box = input();
    let scrollHeightReads = 0;
    Object.defineProperty(box, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1;
        return 9999;
      },
    });

    const hugeDraft = 'A'.repeat(100_000);
    fireEvent.change(box, { target: { value: hugeDraft, selectionStart: hugeDraft.length } });

    expect(scrollHeightReads).toBe(0);
    expect(box.style.height).toBe('200px');
    expect(box.getAttribute('spellcheck')).toBe('false');
    expect((state as PersistedState | undefined)?.draft).toBeUndefined();
  });

  it('mentions 工具在超大单行文本下保持有界扫描与正确匹配', () => {
    const hugeLine = `${'a'.repeat(300_000)} @src/app.ts`;
    expect(activeAtToken(hugeLine)).toEqual({ prefix: '@src/app.ts', query: 'src/app.ts', quoted: false });
    expect(extractFileTrigger(hugeLine, hugeLine.length)).toEqual({
      token: { prefix: '@src/app.ts', query: 'src/app.ts', quoted: false },
      start: hugeLine.length - '@src/app.ts'.length,
    });

    const hugeQuoted = `${'b'.repeat(100_000)} @"my folder/file.ts`;
    expect(activeAtToken(hugeQuoted)).toEqual({
      prefix: '@"my folder/file.ts',
      query: 'my folder/file.ts',
      quoted: true,
    });

    // 邮箱地址里的 @ 不应误触发文件引用
    expect(activeAtToken('contact user@example.com')).toBeUndefined();
    // 超过 50,000 字符的大文本直接透传，避免对话气泡全量正则切分卡顿
    const hugeMessage = `${'@foo.ts '.repeat(10_000)}`;
    expect(splitMentions(hugeMessage)).toEqual([{ kind: 'text', text: hugeMessage }]);
  });

  it('防抖期间卸载组件会冲刷草稿，且空白大粘贴、图文混合大粘贴与 restoreDraft 大文本均安全处理', () => {
    const view = render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });

    const box = input();
    // 1. 250ms 防抖未到前卸载组件，草稿仍会被冲刷持久化
    fireEvent.change(box, { target: { value: '未落盘草稿', selectionStart: 5 } });
    view.unmount();
    expect((state as PersistedState | undefined)?.draft).toBe('未落盘草稿');

    // 重新挂载测试粘贴与还原边界
    state = undefined;
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });
    const box2 = input();

    // 2. 纯空白 250 行粘贴：阻止撑爆 textarea，且不生成无意义附件胶囊、不激活发送按钮
    const blankPaste = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { items: unknown[]; types: string[]; getData: (type: string) => string };
    };
    Object.defineProperty(blankPaste, 'clipboardData', {
      value: {
        items: [],
        types: ['text/plain'],
        getData: (type: string) => (type === 'text/plain' ? '\n'.repeat(250) : ''),
      },
    });
    fireEvent(box2, blankPaste);
    expect(blankPaste.defaultPrevented).toBe(true);
    expect(box2.value).toBe('');
    expect(screen.queryByTestId('pasted-text-chip')).toBeNull();
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);

    // 3. 图文混合大粘贴（带图片项 + 超长文本）：同样折叠超长文本，避免绕过折叠撑爆 textarea
    const hugeMixed = `mixed-content-${'z'.repeat(15_000)}`;
    const fakeImgFile = new File([new Uint8Array([1, 2, 3])], 'clip.png', { type: 'image/png' });
    const mixedPaste = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
      clipboardData: { items: unknown[]; types: string[]; getData: (type: string) => string };
    };
    Object.defineProperty(mixedPaste, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => fakeImgFile }],
        types: ['Files', 'text/plain'],
        getData: (type: string) => (type === 'text/plain' ? hugeMixed : ''),
      },
    });
    fireEvent(box2, mixedPaste);
    expect(mixedPaste.defaultPrevented).toBe(true);
    expect(box2.value).toBe('');
    expect(screen.getAllByTestId('pasted-text-chip')).toHaveLength(1);

    // 移除现有胶囊后测试 restoreDraft 大文本：还原为胶囊且保留用户新输入的短文字
    fireEvent.click(screen.getByRole('button', { name: '移除粘贴文本' }));
    expect(screen.queryByTestId('pasted-text-chip')).toBeNull();
    fireEvent.change(box2, { target: { value: '补充说明' } });

    const failedHugeText = `failed-huge-${'m'.repeat(14_000)}`;
    host({ type: 'restoreDraft', payload: { text: failedHugeText } });
    expect(box2.value).toBe('补充说明');
    expect(screen.getAllByTestId('pasted-text-chip')).toHaveLength(1);
    fireEvent.keyDown(box2, { key: 'Enter' });
    expect(posted.at(-1)).toMatchObject({
      type: 'sendMessage',
      payload: { text: `${failedHugeText}\n\n补充说明` },
    });

    // 4. 编辑重发（replace 模式）带超大文本时同样折叠进胶囊而不灌入 textarea
    const resendHuge = `resend-huge-${'k'.repeat(14_000)}`;
    act(() => store.requestPrefill(resendHuge, 'replace'));
    expect(box2.value).toBe('');
    expect(screen.getAllByTestId('pasted-text-chip')).toHaveLength(1);
  });

  it('输入框与用户消息气泡为 /skill 和 @文件 添加背景标识，普通文本与输入法组合态安全降级', () => {
    // 1. 纯分词与逐字符无损拼接校验
    const skillNames = collectSkillNames(
      [
        { name: 'gencom', source: 'skill' },
        { name: 'plan', source: 'plugin' },
      ],
      [{ name: '/frontend-design' }],
    );
    const sample = '/gencom 请参考 @src/index.vue、@"my dir/a.ts" 和 /frontend-design，忽略 /plan 与 user@example.com';
    const parts = splitMentions(sample, skillNames);
    expect(parts.map((p) => p.text).join('')).toBe(sample);
    expect(parts.filter((p) => p.kind === 'skill').map((p) => p.text)).toEqual(['/gencom', '/frontend-design']);
    expect(parts.filter((p) => p.kind === 'mention').map((p) => p.text)).toEqual(['@src/index.vue', '@"my dir/a.ts"']);

    // 2. Composer 输入框高亮层
    render(createElement(Composer));
    host({
      type: 'snapshot',
      payload: snapshot({
        commands: [
          { name: 'gencom', description: '生成提交信息并推送', source: 'skill' },
          { name: 'plan', description: '计划模式', source: 'plugin' },
        ],
      }),
    });

    const box = input();
    // 纯文本不挂载高亮镜像层
    fireEvent.change(box, { target: { value: '普通问题 /plan user@example.com' } });
    expect(screen.queryByTestId('composer-highlight-backdrop')).toBeNull();
    expect(box.className).toContain('text-ink');

    // 包含 skill 和 @文件 时渲染背景标识
    fireEvent.change(box, { target: { value: '/gencom @src/index.vue 提交并推送' } });
    const backdrop = screen.getByTestId('composer-highlight-backdrop');
    expect(backdrop.querySelectorAll('[data-token="skill"]')).toHaveLength(1);
    expect(backdrop.querySelector('[data-token="skill"]')?.textContent).toBe('/gencom');
    expect(backdrop.querySelectorAll('[data-token="mention"]')).toHaveLength(1);
    expect(backdrop.querySelector('[data-token="mention"]')?.textContent).toBe('@src/index.vue');
    expect(box.className).toContain('text-transparent');

    // 输入法组合态时保持背景镜像层可见与 token 高亮配色不变，并在组合文本下渲染虚线下划线
    fireEvent.change(box, { target: { value: '/gencom ', selectionStart: 8 } });
    fireEvent.compositionStart(box, { data: '' });
    fireEvent.change(box, { target: { value: '/gencom ti', selectionStart: 10 } });
    fireEvent.compositionUpdate(box, { data: 'ti' });
    const skillTokenDuringIme = backdrop.querySelector('[data-token="skill"]');
    expect(skillTokenDuringIme?.textContent).toBe('/gencom');
    expect(skillTokenDuringIme?.className).toContain('composer__token--skill');
    expect(backdrop.className).toContain('text-ink');
    expect(backdrop.className).not.toContain('text-transparent');
    expect(box.className).toContain('text-transparent');
    const composingNode = backdrop.querySelector('[data-composing="true"]');
    expect(composingNode?.textContent).toBe('ti');
    expect(composingNode?.className).toContain('composer__composing');

    fireEvent.change(box, { target: { value: '/gencom 提', selectionStart: 9 } });
    fireEvent.compositionEnd(box, { data: '提' });
    expect(backdrop.querySelector('[data-composing="true"]')).toBeNull();
    expect(box.className).toContain('text-transparent');

    // 3. 已发送的用户消息气泡同样标识 /skill 与 @文件
    cleanup();
    render(createElement(UserText, { text: '/gencom @src/index.vue 提交并推送' }));
    const bubbleSkill = document.querySelector('[data-token="skill"]');
    const bubbleMention = document.querySelector('[data-token="mention"]');
    expect(bubbleSkill?.textContent).toBe('/gencom');
    expect(bubbleMention?.textContent).toBe('@src/index.vue');
  });

  it('resolveCompositionRange 准确计算正常输入、光标回退与部分上屏时的 IME 组合区间', () => {
    expect(resolveCompositionRange('/gencom ti', 10, { start: 8, data: 'ti' })).toEqual({ start: 8, end: 10 });
    expect(resolveCompositionRange('/gencom ti', 9, { start: 8, data: 'ti' })).toEqual({ start: 8, end: 10 });
    expect(resolveCompositionRange('/gencom 你好shijie', 16, { start: 8, data: 'shijie' })).toEqual({
      start: 10,
      end: 16,
    });
    expect(resolveCompositionRange('/gencom ', 8, undefined)).toBeUndefined();
    expect(resolveCompositionRange('/gencom ', 8, { start: 8, data: '' })).toBeUndefined();
  });
});

describe('输入框上方的状态栏', () => {
  const todos = [
    { content: '读代码', status: 'completed' as const },
    { content: '改实现', status: 'in_progress' as const },
    { content: '补测试', status: 'pending' as const },
  ];
  const changes = {
    additions: 4,
    deletions: 1,
    files: [{ path: 'src/a.ts', ref: { kind: 'session' as const, path: '/w/src/a.ts' }, additions: 4, deletions: 1 }],
  };

  it('没有内容时不出现', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot() });
    expect(screen.queryByTestId('dock')).toBeNull();
  });

  it('待办、改动、未保存合在一栏；同时只展开一个列表', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot({ session: { ...running, todos, changes }, workspace: { dirtyFiles: 2 } }) });
    const dock = screen.getByTestId('dock');
    expect(dock.className).toContain('w-full');
    expect(screen.getByTestId('status-strip').textContent).toContain('改实现');
    expect(screen.getByTestId('status-strip').textContent).toContain('1/3');
    expect(screen.getByTestId('session-changes').textContent).toContain('1 个文件');
    expect(screen.getByTestId('dirty-strip').textContent).toContain('2 个未保存');
    expect(dock.querySelectorAll('.todo')).toHaveLength(0);

    fireEvent.click(screen.getByTestId('status-strip'));
    expect(dock.querySelectorAll('.todo')).toHaveLength(3);
    const todoPanel = dock.querySelector('#dock-panel');
    expect(todoPanel?.className).toContain('absolute');
    expect(dock.querySelector('.dock__card')?.contains(todoPanel!)).toBe(false);

    fireEvent.click(dock.querySelector('.session-changes__toggle')!);
    expect(dock.querySelectorAll('.todo')).toHaveLength(0);
    expect(dock.querySelectorAll('.session-changes__file')).toHaveLength(1);
    const changesPanel = dock.querySelector('#dock-panel');
    expect(changesPanel?.className).toContain('absolute');
    expect(dock.querySelector('.dock__card')?.contains(changesPanel!)).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '全部保存' }));
    expect(posted.at(-1)).toMatchObject({ type: 'saveAll' });
    expect(dock.querySelector('#dock-panel')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dock.querySelector('#dock-panel')).toBeNull();

    fireEvent.click(screen.getByTestId('status-strip'));
    expect(dock.querySelectorAll('.todo')).toHaveLength(3);
    fireEvent.pointerDown(document.body);
    expect(dock.querySelector('#dock-panel')).toBeNull();
  });

  it('隐藏改动后不再显示，有新的改动时重新出现', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot({ session: { ...running, changes } }) });
    fireEvent.click(screen.getByRole('button', { name: /隐藏/u }));
    expect(screen.queryByTestId('dock')).toBeNull();
    host({ type: 'session', payload: { ...running, changes: { ...changes, additions: 9 } } });
    expect(screen.getByTestId('session-changes')).toBeTruthy();
  });

  it('待办全部完成后自动关闭横栏并收起已展开浮层，新增未完成待办时重新出现', () => {
    render(createElement(Composer));
    host({ type: 'snapshot', payload: snapshot({ session: { ...running, todos, changes } }) });

    // 先展开待办浮层
    fireEvent.click(screen.getByTestId('status-strip'));
    expect(screen.getByTestId('dock').querySelectorAll('.todo')).toHaveLength(3);

    // 全部标记为 completed 后：待办横栏与浮层均自动关闭，保留文件改动行
    const allCompleted = todos.map((todo) => ({ ...todo, status: 'completed' as const }));
    host({ type: 'session', payload: { ...running, running: false, todos: allCompleted, changes } });
    expect(screen.queryByTestId('status-strip')).toBeNull();
    expect(screen.getByTestId('dock').querySelector('#dock-panel')).toBeNull();
    expect(screen.getByTestId('session-changes')).toBeTruthy();

    // 只有已完成的待办且无其他状态项时，整个 dock 隐藏
    host({ type: 'session', payload: { ...running, running: false, todos: allCompleted } });
    expect(screen.queryByTestId('dock')).toBeNull();

    // 后续出现新的未完成待办时重新显示，且保持收起状态不意外弹出浮层
    host({
      type: 'session',
      payload: {
        ...running,
        todos: [...allCompleted, { content: '补充回归验证', status: 'in_progress' as const }],
      },
    });
    expect(screen.getByTestId('status-strip').textContent).toContain('3/4');
    expect(screen.getByTestId('status-strip').textContent).toContain('补充回归验证');
    expect(screen.getByTestId('dock').querySelector('#dock-panel')).toBeNull();
  });

  it('输入框下方左侧提供项目与分支切换，右侧展示双圆环用量标识', () => {
    render(createElement(Composer));
    host({
      type: 'snapshot',
      payload: snapshot({
        backends: { items: [{ id: 'antigravity', name: 'Antigravity', kind: 'acp' }], active: 'antigravity' },
        projects: {
          currentPath: '/repo/harness-deck',
          recent: [
            { path: '/repo/harness-deck', name: 'harness-deck', lastOpenedAt: 2 },
            { path: '/repo/other-app', name: 'other-app', lastOpenedAt: 1 },
          ],
          configs: {},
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
            root: '/repo/harness-deck',
            branch: 'main',
            branches: ['main', 'feat/composer-footer'],
            remote: 'origin',
            files: [],
            additions: 0,
            deletions: 0,
            updatedAt: Date.now(),
          },
        },
      }),
    });

    const footer = screen.getByTestId('composer-footer');
    expect(footer).toBeTruthy();

    // 1. 切换项目（就地切换 inPlace: true），触发按钮与下拉面板均宽度自适应且不省略
    const projectBtn = screen.getByTestId('composer-project-trigger');
    expect(projectBtn.textContent).toContain('harness-deck');
    expect(projectBtn.className).not.toContain('max-w-[');
    expect(projectBtn.querySelector('.truncate')).toBeNull();
    fireEvent.click(projectBtn);
    const projectPopover = screen.getByTestId('composer-project-popover');
    expect(projectPopover.className).toContain('w-max');
    expect(projectPopover.querySelector('.truncate')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-project-item-other-app'));
    expect(posted.at(-1)).toEqual({
      type: 'openProject',
      payload: { path: '/repo/other-app', inPlace: true },
    });

    // 2. 切换分支与新建分支，触发按钮与下拉面板均宽度自适应且不省略
    const branchBtn = screen.getByTestId('composer-branch-trigger');
    expect(branchBtn.textContent).toContain('main');
    expect(branchBtn.className).not.toContain('max-w-[');
    expect(branchBtn.querySelector('.truncate')).toBeNull();
    fireEvent.click(branchBtn);
    const branchPopover = screen.getByTestId('composer-branch-popover');
    expect(branchPopover.className).toContain('w-max');
    expect(branchPopover.querySelector('.truncate')).toBeNull();
    fireEvent.click(screen.getByTestId('composer-branch-item-feat/composer-footer'));
    expect(posted.at(-1)).toEqual({
      type: 'sourceControlCheckoutBranch',
      payload: { branch: 'feat/composer-footer' },
    });

    // 模拟 checkout 完成后再新建分支
    host({
      type: 'workbench',
      payload: {
        overview: { waiting: [], todos: [], running: [], upcoming: [], unread: [] },
        artifacts: [],
        deletedArtifacts: [],
        schedules: [],
        agents: [],
        sessionGroups: [],
        sourceControl: {
          available: true,
          root: '/repo/harness-deck',
          branch: 'feat/composer-footer',
          branches: ['main', 'feat/composer-footer'],
          remote: 'origin',
          files: [],
          additions: 0,
          deletions: 0,
          lastAction: { kind: 'checkout', ok: true, at: Date.now() },
          updatedAt: Date.now(),
        },
      },
    });
    fireEvent.click(screen.getByTestId('composer-branch-trigger'));
    fireEvent.change(screen.getByTestId('composer-new-branch-input'), { target: { value: 'feat/new-ui' } });
    fireEvent.click(screen.getByTestId('composer-create-branch-btn'));
    expect(posted.at(-1)).toEqual({
      type: 'sourceControlCreateBranch',
      payload: { branch: 'feat/new-ui' },
    });

    // 3. 右侧双圆环用量标识位于 composer-footer 内，不在 .composer__toolbar 内
    const fetchReq = [...posted].reverse().find((m) => m.type === 'fetchQuota');
    const requestId = (fetchReq?.payload as { requestId: number } | undefined)?.requestId ?? -1;
    host({
      type: 'quotaFetched',
      payload: {
        requestId,
        quota: {
          windows: [
            { kind: 'weekly', label: 'gemini', usedPercent: 20, remainingPercent: 80 },
            { kind: 'session', label: 'gemini', usedPercent: 35, remainingPercent: 65 },
          ],
          queriedAt: Date.now(),
        },
      },
    });
    const badge = screen.getByTestId('usage-badge');
    expect(footer.contains(badge)).toBe(true);
    expect(document.querySelector('.composer__toolbar')?.contains(badge)).toBe(false);
    expect(screen.getByTestId('usage-ring-outer').getAttribute('data-percent')).toBe('80');
    expect(screen.getByTestId('usage-ring-inner').getAttribute('data-percent')).toBe('65');
  });
});
