// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import CodeMirrorEditor from '../src/components/CodeMirrorEditor.tsx';
import { FileStageView } from '../src/components/workbench/FileStageView.tsx';
import { readDocumentCspNonce } from '../src/lib/cspNonce.ts';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

afterEach(() => {
  cleanup();
  resetStoreForTests();
  document.querySelectorAll('script[nonce], style[nonce], meta[http-equiv]').forEach((el) => el.remove());
});

describe('CodeMirrorEditor 严格 CSP 与行尾兼容', () => {
  it('将页面 CSP nonce 透传给 EditorView.cspNonce，使 style-mod 注入的 <style> 带有效 nonce', () => {
    const script = document.createElement('script');
    script.setAttribute('nonce', 'cm-csp-nonce-abc');
    document.head.appendChild(script);

    render(<CodeMirrorEditor value={'<template>\n  <div>hello</div>\n</template>\n'} language="vue" />);

    const styles = Array.from(document.head.querySelectorAll('style'));
    const cmStyle = styles.find((s) => (s.textContent ?? '').includes('.cm-scroller'));
    expect(cmStyle).toBeDefined();
    expect(cmStyle?.getAttribute('nonce')).toBe('cm-csp-nonce-abc');
    expect(cmStyle?.textContent).toContain('display: flex !important');
  });

  it('无 script[nonce] 时可从 CSP meta 的 style-src 兜底提取 nonce', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('http-equiv', 'Content-Security-Policy');
    meta.setAttribute('content', "default-src 'none'; style-src 'nonce-meta-nonce-xyz' vscode-webview:");
    document.head.appendChild(meta);

    expect(readDocumentCspNonce(document)).toBe('meta-nonce-xyz');
  });

  it('打开 CRLF（\\r\\n）文件时不会误触发 onChange，编辑后仍保留 \\r\\n 行尾', () => {
    const onChange = vi.fn();
    const initial = '<template>\r\n  <div>line 1</div>\r\n</template>\r\n';
    const { container, rerender } = render(
      <CodeMirrorEditor value={initial} language="vue" onChange={onChange} />,
    );

    expect(onChange).not.toHaveBeenCalled();

    // 外部重新加载内容也不应误触发 onChange
    const reloaded = '<template>\r\n  <div>reloaded</div>\r\n</template>\r\n';
    rerender(<CodeMirrorEditor value={reloaded} language="vue" onChange={onChange} />);
    expect(onChange).not.toHaveBeenCalled();

    // 用户实际编辑时应触发 onChange 并保留 \r\n
    const cmRoot = container.querySelector('.cm-editor');
    expect(cmRoot).not.toBeNull();
    const view = EditorView.findFromDOM(cmRoot as HTMLElement);
    expect(view).not.toBeNull();
    act(() => {
      view!.dispatch({ changes: { from: 0, to: 0, insert: '<!-- edited -->\n' } });
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('<!-- edited -->\r\n<template>\r\n  <div>reloaded</div>\r\n</template>\r\n');
  });

  it('FileStageView 打开 CRLF Vue 文件时不会错误标记为未保存', async () => {
    mockVsCodeApi();
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
    });

    const crlfVue = '<template>\r\n  <div class="page">OK</div>\r\n</template>\r\n';
    render(
      <FileStageView
        tab={{
          key: 'file:src/index.vue',
          pinned: false,
          saved: crlfVue,
          draft: crlfVue,
          data: {
            kind: 'file',
            path: 'src/index.vue',
            title: 'index.vue',
            language: 'vue',
            after: crlfVue,
            editable: true,
          },
        }}
      />,
    );

    await screen.findByTestId('codemirror-editor');
    expect(screen.queryByText('未保存')).toBeNull();
    const saveBtn = screen.getByTestId('diff-file-save') as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });
});
