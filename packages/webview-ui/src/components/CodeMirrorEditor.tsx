/**
 * 懒加载 CodeMirror 6 内置代码查看与轻编辑组件（P0-1）：
 * - 按需动态分包，不影响首屏加载；
 * - 完整支持语法高亮、代码折叠、文件内搜索（Ctrl/Cmd+F）、主题同步（Light/Dark/OKLCH 预设）与 Ctrl/Cmd+S 保存；
 * - 移动端虚拟键盘与触摸滚动原生友好，零外网请求（严格适配 Webview CSP）。
 */
import { useEffect, useRef } from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { java } from '@codemirror/lang-java';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { rust } from '@codemirror/lang-rust';
import { xml } from '@codemirror/lang-xml';
import { yaml } from '@codemirror/lang-yaml';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
import { Annotation, Compartment, EditorState, type Extension } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { readDocumentCspNonce } from '../lib/cspNonce.ts';

const externalSyncAnnotation = Annotation.define<boolean>();

function detectLineEnding(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function normalizeToLf(text: string): string {
  return text.replace(/\r\n?/gu, '\n');
}

export interface CodeMirrorSelection {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

export interface CodeMirrorEditorProps {
  readonly value: string;
  readonly language?: string;
  readonly readOnly?: boolean;
  readonly startLine?: number;
  readonly onChange?: (next: string) => void;
  readonly onSave?: (value: string) => void;
  readonly onSelectionChange?: (selection: CodeMirrorSelection | null) => void;
  readonly onQuoteSelection?: () => void;
  readonly searchSignal?: number;
}

function languageExtension(lang?: string): Extension {
  switch (lang?.toLowerCase()) {
    case 'ts':
    case 'mts':
    case 'cts':
    case 'typescript':
      return javascript({ typescript: true });
    case 'tsx':
      return javascript({ typescript: true, jsx: true });
    case 'js':
    case 'mjs':
    case 'cjs':
    case 'javascript':
      return javascript();
    case 'jsx':
      return javascript({ jsx: true });
    case 'json':
    case 'jsonc':
      return json();
    case 'css':
    case 'scss':
    case 'less':
      return css();
    case 'html':
    case 'htm':
    case 'vue':
    case 'svelte':
    case 'astro':
      return html();
    case 'md':
    case 'mdx':
    case 'markdown':
      return markdown();
    case 'py':
    case 'python':
      return python();
    case 'rs':
    case 'rust':
      return rust();
    case 'java':
    case 'kt':
    case 'kotlin':
      return java();
    case 'xml':
    case 'svg':
      return xml();
    case 'yml':
    case 'yaml':
      return yaml();
    default:
      return [];
  }
}

/** 语法高亮全部走主题 `--syntax-*` 变量，浅/深色与 OKLCH 预设、高对比度自动同步。 */
const THEME_HIGHLIGHT = HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword], color: 'var(--syntax-keyword)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syntax-string)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syntax-number)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--syntax-comment)', fontStyle: 'italic' },
  { tag: [tags.function(tags.variableName), tags.labelName], color: 'var(--syntax-function)' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--syntax-type)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--syntax-property)' },
  { tag: [tags.tagName], color: 'var(--syntax-tag)' },
  { tag: [tags.operator, tags.punctuation], color: 'var(--syntax-operator)' },
]);

const BASE_THEME = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'var(--canvas)',
    color: 'var(--ink)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--terminal-font-size, 12.5px)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.6',
    overflow: 'auto',
  },
  '.cm-content': {
    padding: '8px 0',
    caretColor: 'var(--accent)',
  },
  '.cm-gutters': {
    backgroundColor: 'var(--canvas)',
    color: 'var(--ink-4)',
    borderRight: '1px solid var(--line-soft)',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 10px 0 12px',
    minWidth: '3.2ch',
  },
  '.cm-activeLine': {
    backgroundColor: 'color-mix(in srgb, var(--hover) 55%, transparent)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'color-mix(in srgb, var(--hover) 55%, transparent)',
    color: 'var(--ink-2)',
  },
  '.cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--accent-tint) !important',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
  },
  '.cm-panels': {
    backgroundColor: 'var(--surface)',
    color: 'var(--ink)',
    borderColor: 'var(--line)',
  },
  '.cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--line)',
  },
  '.cm-searchMatch': {
    backgroundColor: 'var(--orange-tint)',
    outline: '1px solid var(--orange)',
  },
  '.cm-textfield': {
    backgroundColor: 'var(--field)',
    color: 'var(--ink)',
    border: '1px solid var(--line-strong)',
    borderRadius: '6px',
    padding: '2px 8px',
    fontSize: '12px',
  },
  '.cm-button': {
    backgroundImage: 'none',
    backgroundColor: 'var(--field)',
    color: 'var(--ink)',
    border: '1px solid var(--line-strong)',
    borderRadius: '6px',
    padding: '2px 8px',
    fontSize: '12px',
    cursor: 'pointer',
  },
});

export default function CodeMirrorEditor({
  value,
  language,
  readOnly = false,
  startLine,
  onChange,
  onSave,
  onSelectionChange,
  onQuoteSelection,
  searchSignal,
}: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onSaveRef = useRef(onSave);
  const onSelectionChangeRef = useRef(onSelectionChange);
  const onQuoteSelectionRef = useRef(onQuoteSelection);
  const readOnlyComp = useRef(new Compartment());
  const langComp = useRef(new Compartment());
  const eolRef = useRef<'\r\n' | '\n'>(detectLineEnding(value));

  onChangeRef.current = onChange;
  onSaveRef.current = onSave;
  onSelectionChangeRef.current = onSelectionChange;
  onQuoteSelectionRef.current = onQuoteSelection;

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    eolRef.current = detectLineEnding(value);
    const cspNonce = readDocumentCspNonce(container.ownerDocument);

    const customKeymap = keymap.of([
      {
        key: 'Mod-s',
        run: (view) => {
          onSaveRef.current?.(view.state.doc.sliceString(0, undefined, eolRef.current));
          return true;
        },
      },
      {
        key: 'Mod-l',
        run: () => {
          if (onQuoteSelectionRef.current) {
            onQuoteSelectionRef.current();
            return true;
          }
          return false;
        },
      },
    ]);

    const state = EditorState.create({
      doc: value,
      extensions: [
        ...(cspNonce ? [EditorView.cspNonce.of(cspNonce)] : []),
        lineNumbers(),
        foldGutter(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        BASE_THEME,
        // 颜色走 CSS 变量，主题切换无需重建编辑器或 MutationObserver 重配
        syntaxHighlighting(THEME_HIGHLIGHT, { fallback: true }),
        langComp.current.of(languageExtension(language)),
        readOnlyComp.current.of(EditorState.readOnly.of(readOnly)),
        customKeymap,
        keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, ...searchKeymap, indentWithTab]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const isExternalSync = update.transactions.every((tr) => tr.annotation(externalSyncAnnotation));
            if (!isExternalSync) {
              onChangeRef.current?.(update.state.doc.sliceString(0, undefined, eolRef.current));
            }
          }
          if (update.selectionSet || update.docChanged) {
            const main = update.state.selection.main;
            if (main.empty) {
              onSelectionChangeRef.current?.(null);
            } else {
              const fromLine = update.state.doc.lineAt(main.from).number;
              const toPos = main.to > main.from ? main.to - 1 : main.to;
              const toLine = update.state.doc.lineAt(toPos).number;
              const text = update.state.sliceDoc(main.from, main.to);
              onSelectionChangeRef.current?.({
                startLine: fromLine,
                endLine: Math.max(fromLine, toLine),
                text,
              });
            }
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
      onSelectionChangeRef.current?.(null);
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const normalized = normalizeToLf(value);
    if (view.state.doc.toString() !== normalized) {
      eolRef.current = detectLineEnding(value);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: normalized },
        annotations: externalSyncAnnotation.of(true),
      });
    }
  }, [value]);

  useEffect(() => {
    if (!startLine || startLine < 1) return;
    const view = viewRef.current;
    if (!view) return;
    const clampedLine = Math.min(startLine, view.state.doc.lines);
    const lineInfo = view.state.doc.line(clampedLine);
    view.dispatch({
      selection: { anchor: lineInfo.from, head: lineInfo.to },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    });
  }, [startLine]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        readOnlyComp.current.reconfigure(EditorState.readOnly.of(readOnly)),
        langComp.current.reconfigure(languageExtension(language)),
      ],
    });
  }, [readOnly, language]);

  useEffect(() => {
    if (!searchSignal) return;
    const view = viewRef.current;
    if (view) openSearchPanel(view);
  }, [searchSignal]);

  return <div ref={hostRef} className="h-full min-h-0 w-full" data-testid="codemirror-editor" />;
}
