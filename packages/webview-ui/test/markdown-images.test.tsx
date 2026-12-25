// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Markdown } from '../src/components/Markdown.tsx';
import { normalizeLocalImagePath, parseMarkdownLink, transformMarkdownUrl } from '../src/lib/markdownLinks.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();
const SAMPLE_DATA_URL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

describe('Markdown 链接解析与安全协议过滤', () => {
  it('保留 file://、https://、本地路径和 img data:image/*，拦截危险协议', () => {
    expect(transformMarkdownUrl('file:///home/izrio/demo.jpg', 'href')).toBe('file:///home/izrio/demo.jpg');
    expect(transformMarkdownUrl('file:///C:/Users/a/b.ts#L10-L20', 'href')).toBe('file:///C:/Users/a/b.ts#L10-L20');
    expect(transformMarkdownUrl('https://example.com/a?x=1', 'href')).toBe('https://example.com/a?x=1');
    expect(transformMarkdownUrl('C:\\Users\\a\\demo.png', 'src')).toBe('C:\\Users\\a\\demo.png');
    expect(transformMarkdownUrl(SAMPLE_DATA_URL, 'src')).toBe(SAMPLE_DATA_URL);
    expect(transformMarkdownUrl(SAMPLE_DATA_URL, 'href')).toBe('');
    expect(transformMarkdownUrl('javascript:alert(1)', 'href')).toBe('');
    expect(transformMarkdownUrl('data:text/html,<script>alert(1)</script>', 'src')).toBe('');
  });

  it('正确解析 file:// URI、行号片段与本地文件路径', () => {
    expect(parseMarkdownLink('file:///home/izrio/nano_banana_3_showcase.jpg')).toEqual({
      kind: 'file',
      path: '/home/izrio/nano_banana_3_showcase.jpg',
    });
    expect(parseMarkdownLink('file:///home/izrio/src/App.tsx#L10-L20')).toEqual({
      kind: 'file',
      path: '/home/izrio/src/App.tsx',
      startLine: 10,
      endLine: 20,
    });
    expect(parseMarkdownLink('file:///C:/Users/me/demo%20file.ts:42')).toEqual({
      kind: 'file',
      path: 'C:/Users/me/demo file.ts',
      startLine: 42,
    });
    expect(parseMarkdownLink('./docs/arch.png')).toEqual({
      kind: 'file',
      path: './docs/arch.png',
    });
    expect(parseMarkdownLink('https://example.com')).toEqual({
      kind: 'external',
      url: 'https://example.com',
    });
    expect(parseMarkdownLink('#section-1')).toEqual({
      kind: 'anchor',
      hash: '#section-1',
    });
  });
});

describe('Markdown 链接打开与会话内图片直接展示', () => {
  it('点击 file:// 链接时向宿主发送 openFile，并在会话窗口自动显示该本地图片与灯箱', () => {
    const fileUrl = 'file:///home/izrio/brain/nano_banana_3_showcase.jpg';
    const md = `已通过 \`image-generator\` 生成展示图并保存到：[nano_banana_3_showcase.jpg](${fileUrl})`;

    const { container } = render(<Markdown text={md} />);

    // 链接点击触发 openFile
    const link = screen.getByRole('link', { name: 'nano_banana_3_showcase.jpg' });
    expect(link.getAttribute('href')).toBe(fileUrl);
    fireEvent.click(link);
    expect(vscode.posted).toContainEqual({
      type: 'openFile',
      payload: { path: '/home/izrio/brain/nano_banana_3_showcase.jpg' },
    });

    // 自动向宿主请求加载该本地图片
    expect(vscode.posted).toContainEqual({
      type: 'loadMarkdownImage',
      payload: { src: fileUrl },
    });

    // 加载态使用 beautifului LoadingState
    expect(container.querySelector('[data-testid="md-image-loading"] [data-loading-state="Dots"]')).toBeTruthy();

    // 收到宿主返回的 data URL 后直接在会话中通过 shadcn Card 渲染图片
    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: fileUrl,
          dataUrl: SAMPLE_DATA_URL,
          resolvedPath: '/home/izrio/brain/nano_banana_3_showcase.jpg',
        },
      });
    });

    const img = container.querySelector('[data-slot="card"].md-image-card img') as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute('src')).toBe(SAMPLE_DATA_URL);

    // 点击图片打开全屏灯箱
    fireEvent.click(img.closest('button')!);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('带行号的 file:// 代码链接点击时携带 startLine 与 endLine 发送 openFile', () => {
    const md = '查看 [Markdown.tsx](file:///project/src/Markdown.tsx#L12-L34) 与 [文档](https://example.com/docs)';
    render(<Markdown text={md} />);

    fireEvent.click(screen.getByRole('link', { name: 'Markdown.tsx' }));
    expect(vscode.posted).toContainEqual({
      type: 'openFile',
      payload: { path: '/project/src/Markdown.tsx', startLine: 12, endLine: 34 },
    });

    fireEvent.click(screen.getByRole('link', { name: '文档' }));
    expect(vscode.posted).toContainEqual({
      type: 'openExternal',
      payload: { url: 'https://example.com/docs' },
    });
  });

  it('指向不存在文件的本地图片链接在加载失败后静默隐藏预览卡片，仅保留链接', () => {
    const fileUrl = 'file:///tmp/not-exists.png';
    const { container } = render(<Markdown text={`参考 [not-exists.png](${fileUrl})`} />);

    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: fileUrl, error: 'ENOENT' },
      });
    });

    expect(screen.getByRole('link', { name: 'not-exists.png' })).toBeTruthy();
    expect(container.querySelector('[data-slot="card"].md-image-card')).toBeNull();
    expect(container.querySelector('[data-testid="md-image-loading"]')).toBeNull();
  });

  it('支持显式 Markdown 图片 syntax、内联 data:image 渲染以及链接包裹图片去重', () => {
    const fileUrl = 'file:///tmp/showcase.png';
    const md = [
      `![内联图](${SAMPLE_DATA_URL})`,
      '',
      `[![展示图](${fileUrl})](${fileUrl})`,
    ].join('\n');

    const { container } = render(<Markdown text={md} />);

    // 内联 data:image 不需要向宿主发请求
    expect(vscode.posted.filter((m) => (m as { type?: string }).type === 'loadMarkdownImage')).toEqual([
      { type: 'loadMarkdownImage', payload: { src: fileUrl } },
    ]);

    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: fileUrl, dataUrl: SAMPLE_DATA_URL, resolvedPath: '/tmp/showcase.png' },
      });
    });

    // 内联图 + 去重后的 showcase.png 共 2 张，不会重复渲染 3 张
    expect(container.querySelectorAll('[data-slot="card"].md-image-card')).toHaveLength(2);
  });

  it('跨段落/列表项同时存在显式图片与同一文件链接时仅展示一张图片（保留可点击链接）', () => {
    const rawPath = '/home/izrio/brain/agent_canvas_fullscreen_detail_1798096731308.jpg';
    const fileUrl = `file://${rawPath}`;
    const md = [
      '「全屏沉浸画布特写图」已经生成出来了：',
      '',
      `![Halo 智能体调用画布 (全屏特写)](${rawPath})`,
      '',
      `文件位置：[agent_canvas_fullscreen_detail_1798096731308.jpg](${fileUrl})`,
      '',
      `- 再次引用：[打开原图](${fileUrl})`,
    ].join('\n');

    const { container } = render(<Markdown text={md} />);

    // 仅请求一次显式图片，不为重复链接发起额外加载
    expect(vscode.posted.filter((m) => (m as { type?: string }).type === 'loadMarkdownImage')).toEqual([
      { type: 'loadMarkdownImage', payload: { src: rawPath } },
    ]);

    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: rawPath, dataUrl: SAMPLE_DATA_URL, resolvedPath: rawPath },
      });
    });

    expect(container.querySelectorAll('[data-slot="card"].md-image-card')).toHaveLength(1);
    expect(container.querySelector('.md-linked-images')).toBeNull();

    // 文本链接仍然保留且可点击打开文件
    const link = screen.getByRole('link', { name: 'agent_canvas_fullscreen_detail_1798096731308.jpg' });
    fireEvent.click(link);
    expect(vscode.posted).toContainEqual({
      type: 'openFile',
      payload: { path: rawPath },
    });
  });

  it('先出现本地图片链接、后出现显式图片，或跨段落多次链接同一图片时均不重复展示', () => {
    const fileUrlA = 'file:///tmp/first.png';
    const fileUrlB = 'file:///tmp/second.png';
    const md = [
      `先给链接：[first.png](${fileUrlA})`,
      '',
      `![首图](${fileUrlA})`,
      '',
      `第二张图：[second.png](${fileUrlB})`,
      '',
      `再次提到第二张图：[再看一次](${fileUrlB})`,
    ].join('\n');

    const { container } = render(<Markdown text={md} />);

    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: fileUrlA, dataUrl: SAMPLE_DATA_URL, resolvedPath: '/tmp/first.png' },
      });
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: fileUrlB, dataUrl: SAMPLE_DATA_URL, resolvedPath: '/tmp/second.png' },
      });
    });

    // first.png 仅由显式图片展示 1 张，second.png 仅在首次链接处展示 1 张，共 2 张
    expect(container.querySelectorAll('[data-slot="card"].md-image-card')).toHaveLength(2);
    expect(container.querySelectorAll('.md-linked-images')).toHaveLength(1);
  });

  it('相对路径显式图片与绝对 file:// 链接指向同一文件时按 resolvedPath 去重', () => {
    const relSrc = './out/detail.jpg';
    const absUrl = 'file:///workspace/out/detail.jpg';
    const md = [`![特写图](${relSrc})`, '', `文件位置：[detail.jpg](${absUrl})`].join('\n');

    const { container } = render(<Markdown text={md} />);

    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: relSrc, dataUrl: SAMPLE_DATA_URL, resolvedPath: '/workspace/out/detail.jpg' },
      });
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: absUrl, dataUrl: SAMPLE_DATA_URL, resolvedPath: '/workspace/out/detail.jpg' },
      });
    });

    expect(container.querySelectorAll('[data-slot="card"].md-image-card')).toHaveLength(1);
    expect(container.querySelector('.md-linked-images')).toBeNull();
  });

  it('normalizeLocalImagePath 规范化相对路径与 Windows 盘符路径', () => {
    expect(normalizeLocalImagePath('./assets/demo.png')).toBe('assets/demo.png');
    expect(normalizeLocalImagePath('C:\\Users\\me\\demo.png')).toBe('c:/Users/me/demo.png');
    expect(normalizeLocalImagePath('C:/Users/me/demo.png')).toBe('c:/Users/me/demo.png');
    expect(normalizeLocalImagePath('//server/share//pic.jpg')).toBe('//server/share/pic.jpg');
  });

  it('同名本地图片在新消息再次引用时静默带 ifVersion 重验，覆盖更新后无闪烁刷新且同步同文件不同路径', () => {
    const UPDATED_DATA_URL = 'data:image/png;base64,UPDATED_ICON_PAYLOAD';
    const fileUrl = 'file:///workspace/assets/halo-circle-icon.png';
    const relSrc = './assets/halo-circle-icon.png';

    // 第一轮消息：加载旧版图片并同时缓存相对路径别名
    const first = render(<Markdown text={`首轮：[halo-circle-icon.png](${fileUrl})`} />);
    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: fileUrl,
          dataUrl: SAMPLE_DATA_URL,
          resolvedPath: '/workspace/assets/halo-circle-icon.png',
          version: '100:100:24000',
        },
      });
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: relSrc,
          dataUrl: SAMPLE_DATA_URL,
          resolvedPath: '/workspace/assets/halo-circle-icon.png',
          version: '100:100:24000',
        },
      });
    });

    expect((first.container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(SAMPLE_DATA_URL);
    vscode.posted.length = 0;

    // 第二轮新消息再次引用同名文件：立即发起带 ifVersion 的条件重验，且期间保持现有图片不闪烁
    const second = render(<Markdown text={`次轮：[halo-circle-icon.png](${fileUrl})`} />);
    expect(vscode.posted).toContainEqual({
      type: 'loadMarkdownImage',
      payload: { src: fileUrl, ifVersion: '100:100:24000' },
    });
    expect(second.container.querySelector('[data-testid="md-image-loading"]')).toBeNull();
    expect((second.container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(SAMPLE_DATA_URL);

    // 磁盘文件已更新：Host 返回新 dataUrl 后，两处预览与相对路径缓存同步更新为新图
    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: fileUrl,
          dataUrl: UPDATED_DATA_URL,
          resolvedPath: '/workspace/assets/halo-circle-icon.png',
          version: '200:200:25000',
        },
      });
    });

    expect((first.container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(UPDATED_DATA_URL);
    expect((second.container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(UPDATED_DATA_URL);

    // 再次挂载且文件未变化时，unchanged: true 保留最新图片不丢失
    vscode.posted.length = 0;
    const third = render(<Markdown text={`三轮：[halo-circle-icon.png](${fileUrl})`} />);
    expect(vscode.posted).toContainEqual({
      type: 'loadMarkdownImage',
      payload: { src: fileUrl, ifVersion: '200:200:25000' },
    });
    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: fileUrl,
          resolvedPath: '/workspace/assets/halo-circle-icon.png',
          version: '200:200:25000',
          unchanged: true,
        },
      });
    });
    expect((third.container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(UPDATED_DATA_URL);
  });

  it('收到 workspaceFilesChanged 通知时自动重验受影响目录下的已缓存本地图片', () => {
    const UPDATED_DATA_URL = 'data:image/png;base64,LIVE_WATCHER_REFRESH';
    const fileUrl = 'file:///repo/packages/webview-ui/src/assets/halo-circle-icon.png';

    act(() => {
      applyHostMessage({
        type: 'projects',
        payload: {
          currentPath: '/repo',
          recent: [{ path: '/repo', name: 'repo', lastOpenedAt: 1 }],
          configs: {},
        },
      });
    });

    const { container } = render(<Markdown text={`图标：[halo-circle-icon.png](${fileUrl})`} />);
    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: fileUrl,
          dataUrl: SAMPLE_DATA_URL,
          resolvedPath: '/repo/packages/webview-ui/src/assets/halo-circle-icon.png',
          version: '100:100:24000',
        },
      });
    });

    vscode.posted.length = 0;

    // 模拟无关目录变动：不触发重验
    act(() => {
      applyHostMessage({
        type: 'workspaceFilesChanged',
        payload: { dirs: ['packages/extension/src'], timestamp: 1 },
      });
    });
    expect(vscode.posted.filter((m) => (m as { type?: string }).type === 'loadMarkdownImage')).toHaveLength(0);

    // 模拟图片所在目录变动：自动发起条件重验并无闪烁更新
    act(() => {
      applyHostMessage({
        type: 'workspaceFilesChanged',
        payload: { dirs: ['packages/webview-ui/src/assets'], timestamp: 2 },
      });
    });
    expect(vscode.posted).toContainEqual({
      type: 'loadMarkdownImage',
      payload: { src: fileUrl, ifVersion: '100:100:24000' },
    });

    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: {
          src: fileUrl,
          dataUrl: UPDATED_DATA_URL,
          resolvedPath: '/repo/packages/webview-ui/src/assets/halo-circle-icon.png',
          version: '200:200:25000',
        },
      });
    });
    expect((container.querySelector('img') as HTMLImageElement).getAttribute('src')).toBe(UPDATED_DATA_URL);
  });
});
