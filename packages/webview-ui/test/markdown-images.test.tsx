// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Markdown } from '../src/components/Markdown.tsx';
import { parseMarkdownLink, transformMarkdownUrl } from '../src/lib/markdownLinks.ts';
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
});
