// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, render, renderHook } from '@testing-library/react';
import type { Item } from '@harness-deck/shared';
import { useT } from '../src/i18n.ts';
import { estimateItemHeight } from '../src/hooks/virtualThreadMath.ts';
import { Markdown, splitMarkdownBlocks } from '../src/components/Markdown.tsx';
import { applyHostMessage, getState, resetStoreForTests } from '../src/store.ts';
import { computeWorkspaceBucketSwap } from '../src/store/core.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

mockVsCodeApi();

describe('webview-ui 性能优化单测', () => {
  it('useT() 在相同 locale 与 agent 下返回引用稳定的函数，切换后更新引用', () => {
    act(() => applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ locale: 'zh' }) }));
    const { result, rerender } = renderHook(() => useT());
    const first = result.current;

    rerender();
    expect(result.current).toBe(first);

    act(() => applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ locale: 'en' }) }));
    expect(result.current).not.toBe(first);
    const second = result.current;
    rerender();
    expect(result.current).toBe(second);
  });

  it('estimateItemHeight 通过 WeakMap 缓存同一 Item 引用，不重复解析', () => {
    const assistant: Item = {
      kind: 'assistant',
      id: 'a-cache-1',
      markdown: '第一行\n第二行\n```ts\nconst a = 1;\n```',
      streaming: false,
    };
    const first = estimateItemHeight(assistant);
    expect(first).toBeGreaterThan(0);

    // 若未命中缓存，读取 getter 将抛出错误或改变结果
    let readCount = 0;
    const tracked = {
      kind: 'assistant',
      id: 'a-cache-2',
      streaming: false,
      get markdown() {
        readCount += 1;
        return 'hello\nworld\n```js\nx();\n```';
      },
    } as Item;

    const h1 = estimateItemHeight(tracked);
    expect(readCount).toBe(1);
    const h2 = estimateItemHeight(tracked);
    expect(h2).toBe(h1);
    expect(readCount).toBe(1);
  });

  it('splitMarkdownBlocks 按围栏外空行切分且保持代码块、列表与表格完整，流式追加仅影响末尾块', () => {
    const part1 = '# 标题\n\n第一段内容';
    const part2 = '```ts\nconst a = 1;\n\nconst b = 2;\n```';
    const part3 = '- item 1\n\n- item 2';
    const part4 = '| a | b |\n| - | - |\n| 1 | 2 |';

    const base = `${part1}\n\n${part2}\n\n${part3}\n\n${part4}`;
    const blocks1 = splitMarkdownBlocks(base);
    expect(blocks1).toEqual(['# 标题', '第一段内容', part2, part3, part4]);

    const blocks2 = splitMarkdownBlocks(`${base}\n\n正在流式生成`);
    expect(blocks2.slice(0, blocks1.length)).toEqual(blocks1);
    expect(blocks2.at(-1)).toBe('正在流式生成');

    // 含脚注或引用式链接定义时保持单块渲染
    const withFootnote = '正文引用[^1]\n\n[^1]: 脚注说明';
    expect(splitMarkdownBlocks(withFootnote)).toEqual([withFootnote]);
  });

  it('state.images 超过 64 条上限时执行 LRU 驱逐并保留当前会话引用图片', () => {
    resetStoreForTests();
    const pinnedItem: Item = {
      kind: 'user',
      id: 'u-img',
      text: '看这张图',
      images: [{ attachmentId: 'img-0', mediaType: 'image/png' }],
    };
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          items: [pinnedItem],
        }),
      });
    });

    act(() => {
      for (let i = 0; i < 80; i += 1) {
        applyHostMessage({
          type: 'imageData',
          payload: { attachmentId: `img-${i}`, dataUrl: `data:image/png;base64,AAA${i}` },
        });
      }
    });

    const images = getState().images;
    expect(Object.keys(images).length).toBeLessThanOrEqual(64);
    expect(images['img-0']).toBe('data:image/png;base64,AAA0');
    expect(images['img-79']).toBe('data:image/png;base64,AAA79');
    expect(images['img-1']).toBeUndefined();
  });

  it('workspaceBuckets 超过 12 个工作区上限时执行 LRU 驱逐', () => {
    resetStoreForTests();
    // 打开工作区 0 并写入文件标签，随后切过 13 个其他工作区，验证工作区 0 被驱逐
    act(() => {
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          projects: { currentPath: '/ws/0', recent: [], configs: {} },
          tabs: { items: [{ key: 't0', title: 't0', running: false, projectPath: '/ws/0' }], active: 't0' },
        }),
      });
      applyHostMessage({
        type: 'diffContent',
        payload: { kind: 'file', path: 'a.ts', title: 'a.ts', after: 'hello' },
      });
    });

    expect(getState().openFileTabs.length).toBe(1);

    for (let i = 1; i <= 13; i += 1) {
      const ws = `/ws/${i}`;
      computeWorkspaceBucketSwap(
        { currentPath: ws, recent: [], configs: {} },
        { items: [{ key: `t${i}`, title: `t${i}`, running: false, projectPath: ws }], active: `t${i}` },
        undefined,
      );
    }

    const restored = computeWorkspaceBucketSwap(
      { currentPath: '/ws/0', recent: [], configs: {} },
      { items: [{ key: 't0', title: 't0', running: false, projectPath: '/ws/0' }], active: 't0' },
      undefined,
    );
    expect(restored?.openFileTabs).toEqual([]);
  });

  it('splitMarkdownBlocks 在跨块存在本地图片链接与第二个本地图片引用时回退单块以保证去重', () => {
    const embedAndLink = '![截图](./pic.png)\n\n查看 [pic.png](./pic.png)';
    expect(splitMarkdownBlocks(embedAndLink)).toEqual([embedAndLink]);

    const twoLinks = '先看 [a](file:///tmp/a.png)\n\n再看 [b](file:///tmp/a.png)';
    expect(splitMarkdownBlocks(twoLinks)).toEqual([twoLinks]);

    const encodedAndAngle = '[a](<./my dir/a.png>)\n\n[b](file:///my%20dir/a.png)';
    expect(splitMarkdownBlocks(encodedAndAngle)).toEqual([encodedAndAngle]);

    // 仅外部图片链接或纯文字仍正常拆块
    const externalOnly = '![外图](https://example.com/a.png)\n\n[外图](https://example.com/a.png)';
    expect(splitMarkdownBlocks(externalOnly)).toEqual([
      '![外图](https://example.com/a.png)',
      '[外图](https://example.com/a.png)',
    ]);

    // 端到端渲染：显式图片 + 跨段落同路径链接仅渲染 1 张卡片
    resetStoreForTests();
    act(() => {
      applyHostMessage({
        type: 'markdownImageData',
        payload: { src: './pic.png', dataUrl: 'data:image/png;base64,AAAA', resolvedPath: '/ws/pic.png' },
      });
    });
    const { container } = render(<Markdown text={embedAndLink} streaming />);
    expect(container.querySelectorAll('.md-image-card')).toHaveLength(1);
  });

  it('splitMarkdownBlocks 保留多段有序列表编号与列表内缩进围栏代码块，未缩进围栏仍独立切分', () => {
    const multiParaOrdered = '1. First\n\n   Continuation paragraph\n\n1. Second';
    expect(splitMarkdownBlocks(multiParaOrdered)).toEqual([multiParaOrdered]);

    const { container } = render(<Markdown text={multiParaOrdered} streaming />);
    expect(container.querySelectorAll('ol')).toHaveLength(1);
    expect(container.querySelectorAll('ol > li')).toHaveLength(2);

    const listWithIndentedFence = '- item\n  continuation\n\n  ```ts\n  const x = 1;\n  ```\n\n- item 2';
    expect(splitMarkdownBlocks(listWithIndentedFence)).toEqual([listWithIndentedFence]);

    const listThenTopLevelFence = '- item\n\n```ts\nconst x = 1;\n```';
    expect(splitMarkdownBlocks(listThenTopLevelFence)).toEqual(['- item', '```ts\nconst x = 1;\n```']);
  });

  it('Markdown 在 <= 1500 字符流式转完成以及单块增长为多块时均不卸载重挂载既有块', () => {
    const text = '第一段内容\n\n第二段内容';
    const { container, rerender } = render(<Markdown text={text} streaming />);
    const firstP = container.querySelector('p');
    expect(firstP).not.toBeNull();

    // streaming true -> false：节点引用保持不变
    rerender(<Markdown text={text} streaming={false} />);
    expect(container.querySelector('p')).toBe(firstP);

    // 单块流式消息增长为两块：首块 DOM 节点同样不被重挂载
    const { container: c2, rerender: r2 } = render(<Markdown text="开头" streaming />);
    const initialP = c2.querySelector('p');
    expect(initialP).not.toBeNull();
    r2(<Markdown text={'开头\n\n追加段落'} streaming />);
    expect(c2.querySelector('p')).toBe(initialP);
    r2(<Markdown text={'开头\n\n追加段落'} streaming={false} />);
    expect(c2.querySelector('p')).toBe(initialP);
  });

  it('splitMarkdownBlocks 遵循 CommonMark §4.5 不把行首行内三反引号误判为代码围栏起点', () => {
    const inlineTriple = '```inline``` text\n\nSecond paragraph';
    expect(splitMarkdownBlocks(inlineTriple)).toEqual(['```inline``` text', 'Second paragraph']);

    const indentedInlineTriple = '   ```a + b``` is inline\n\nNext block';
    expect(splitMarkdownBlocks(indentedInlineTriple)).toEqual(['   ```a + b``` is inline', 'Next block']);

    const realFence = '```ts\nline1\n\nline2\n```\n\nAfter';
    expect(splitMarkdownBlocks(realFence)).toEqual(['```ts\nline1\n\nline2\n```', 'After']);
  });
});
