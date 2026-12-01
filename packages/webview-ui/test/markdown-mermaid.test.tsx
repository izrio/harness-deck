// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Markdown } from '../src/components/Markdown.tsx';
import {
  clearMermaidCacheForTests,
  normalizeMermaidSvg,
  setMermaidRendererForTests,
  type MermaidTheme,
} from '../src/components/mermaidRenderer.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

const SAMPLE_FLOWCHART = [
  'flowchart LR',
  '  subgraph Mobile["移动端（公网 / 5G）"]',
  '    WeCom["私有化企业微信<br/>自建应用 WebView"]',
  '  end',
  '  WeCom -- "HTTPS + WSS<br/>https://halo.corp.com" --> WAF',
].join('\n');

beforeEach(() => {
  vi.useFakeTimers();
  vscode.reset();
  resetStoreForTests();
  clearMermaidCacheForTests();
  document.documentElement.classList.add('dark');
  act(() => applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ locale: 'zh' }) }));
});

afterEach(() => {
  setMermaidRendererForTests(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('normalizeMermaidSvg', () => {
  it('补齐命名空间、规范化 XML 实体/换行标签，并从 viewBox 写入固定像素尺寸', () => {
    const raw =
      '<svg id="m1" width="100%" style="max-width: 1200px;" viewBox="0 0 1200.4 240.2"><text>A&nbsp;B<br>C</text><use xlink:href="#x"/></svg>';
    const res = normalizeMermaidSvg(raw);
    expect(res.width).toBe(1201);
    expect(res.height).toBe(241);
    expect(res.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(res.svg).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
    expect(res.svg).toContain('width="1201" height="241"');
    expect(res.svg).not.toContain('width="100%"');
    expect(res.svg).not.toContain('max-width');
    expect(res.svg).not.toContain('&nbsp;');
    expect(res.svg).toContain('&#160;');
    expect(res.svg).toContain('<br/>');
    expect(res.dataUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
  });
});

describe('Markdown Mermaid 图表渲染', () => {
  it('将 ```mermaid 代码块渲染为离线 SVG 图表，且不误伤行内代码与普通代码块', async () => {
    const spy = vi.fn(async (_code: string, theme: MermaidTheme) =>
      normalizeMermaidSvg(
        `<svg viewBox="0 0 1600 220" data-theme="${theme}"><rect width="1600" height="220"/></svg>`,
      ),
    );
    setMermaidRendererForTests(spy);

    const md = [
      '说明：`mermaid` 语法如下：',
      '',
      '```mermaid',
      SAMPLE_FLOWCHART,
      '```',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const { container, unmount } = render(<Markdown text={md} />);

    // 行内 `mermaid` 仍保持 inline-code，普通 ts 仍走 CodeBlock
    expect(container.querySelector('code.inline-code')?.textContent).toBe('mermaid');
    expect(screen.getAllByTestId('mermaid-block')).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(SAMPLE_FLOWCHART, 'dark');

    const img = screen.getByTestId('mermaid-diagram-img') as HTMLImageElement;
    expect(img.getAttribute('src')?.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(img.getAttribute('width')).toBe('1600');
    expect(img.getAttribute('height')).toBe('220');
    // 超宽横向图保留最小可读宽度
    expect(img.style.width).toBe('1280px');

    unmount();
  });

  it('支持图表/源码切换、复制代码与放大弹窗缩放', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    setMermaidRendererForTests(async () =>
      normalizeMermaidSvg('<svg viewBox="0 0 600 300"><rect width="600" height="300"/></svg>'),
    );

    const { container, unmount } = render(<Markdown text={`\`\`\`Mermaid\n${SAMPLE_FLOWCHART}\n\`\`\``} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });

    expect(screen.getByTestId('mermaid-diagram-img')).toBeTruthy();

    // 切换到源码视图
    fireEvent.click(screen.getByTestId('mermaid-tab-source'));
    expect(screen.queryByTestId('mermaid-diagram-img')).toBeNull();
    expect(container.textContent).toContain('flowchart LR');
    expect(container.textContent).toContain('私有化企业微信');

    // 切回图表视图
    fireEvent.click(screen.getByTestId('mermaid-tab-diagram'));
    expect(screen.getByTestId('mermaid-diagram-img')).toBeTruthy();

    // 复制源码
    await act(async () => {
      fireEvent.click(screen.getByTestId('mermaid-copy'));
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(SAMPLE_FLOWCHART);
    expect(screen.getByTestId('mermaid-copy').textContent).toContain('已复制');

    // 打开放大弹窗并测试缩放控制
    fireEvent.click(screen.getByTestId('mermaid-expand'));
    expect(screen.getByTestId('mermaid-preview-dialog')).toBeTruthy();
    expect(screen.getByTestId('mermaid-zoom-reset').textContent).toBe('100%');

    fireEvent.click(screen.getByTestId('mermaid-zoom-in'));
    expect(screen.getByTestId('mermaid-zoom-reset').textContent).toBe('125%');
    expect((screen.getByTestId('mermaid-dialog-img') as HTMLImageElement).style.width).toBe('750px');

    fireEvent.click(screen.getByTestId('mermaid-zoom-out'));
    expect(screen.getByTestId('mermaid-zoom-reset').textContent).toBe('100%');

    unmount();
  });

  it('语法解析失败时优雅回退展示源码，且不会触发重复死循环渲染', async () => {
    const spy = vi.fn(async () => {
      throw new Error('Parse error on line 2:\nExpecting NODE');
    });
    setMermaidRendererForTests(spy);

    const broken = 'flowchart LR\n  A --> [broken';
    const { container, unmount } = render(<Markdown text={`\`\`\`mermaid\n${broken}\n\`\`\``} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    // 严格只调用一次，不死循环
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('mermaid-error').textContent).toContain('图表渲染失败，已回退显示源码');
    expect(screen.getByTestId('mermaid-error').textContent).toContain('Parse error on line 2:');
    // 下方直接展示源码
    expect(container.textContent).toContain('A --> [broken');

    unmount();
  });

  it('响应 html.dark 主题切换重新渲染，并在同主题重挂载时直接命中缓存', async () => {
    const spy = vi.fn(async (_code: string, theme: MermaidTheme) =>
      normalizeMermaidSvg(`<svg viewBox="0 0 400 200"><text>${theme}</text></svg>`),
    );
    setMermaidRendererForTests(spy);

    const md = '```mermaid\nflowchart LR\n  A --> B\n```';
    const first = render(<Markdown text={md} />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith('flowchart LR\n  A --> B', 'dark');

    // 切到浅色主题触发重新渲染
    await act(async () => {
      document.documentElement.classList.remove('dark');
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith('flowchart LR\n  A --> B', 'light');

    first.unmount();

    // 同主题重新挂载直接同步命中缓存，不再调用渲染器
    const second = render(<Markdown text={md} />);
    expect(screen.getByTestId('mermaid-diagram-img')).toBeTruthy();
    expect(spy).toHaveBeenCalledTimes(2);
    second.unmount();
  });
});
