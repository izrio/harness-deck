/**
 * 终端 xterm.js 实例注册表（对齐 Kettu `src/renderer/src/features/terminal/xterm-registry.ts`）：
 * - 切标签页或切换右侧栏模块（终端 / 浏览器 / 文件 / Git）时保留活体 `Terminal` 与缓冲状态，
 *   直接挂载/卸载其 DOM 包装容器，避免每次切回重建实例、重复重放与丢失滚动位置；
 * - 离屏隐藏实例超过 `MAX_HIDDEN_INSTANCES` 时按 LRU 自动销毁释放内存；
 * - 严格使用 `convertEol: false`（由真 PTY 驱动与管道兜底负责行尾转换），避免破坏 zsh/PowerShell/TUI 光标定位；
 * - 字体、字号、行高、主题与只读态变更全部就地热更新，不销毁重建终端。
 */
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { getTerminalBuffer, subscribeTerminalOutput } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { createTerminalKeyController } from './terminalKeys.ts';
import { createNonceDocumentOverride, isMacPlatform, readXtermTheme } from './xtermTheme.ts';

export const MAX_HIDDEN_INSTANCES = 6;

export interface XtermMountHooks {
  readonly remoteReadOnly: boolean;
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly fontFamily: string;
  readonly focused: boolean;
  readonly onRequestSearch: () => void;
  readonly onAskSelection: (selection: string) => void;
  readonly onSelectionChange: (selection: string) => void;
}

export interface ManagedXtermInstance {
  readonly id: string;
  readonly term: Terminal;
  readonly fit: FitAddon;
  readonly element: HTMLDivElement;
  container: HTMLElement | null;
  visible: boolean;
  opened: boolean;
  savedScroll: { readonly atBottom: boolean; readonly viewportY: number } | null;
  hooks: XtermMountHooks;
  readonly cleanup: () => void;
}

const instances = new Map<string, ManagedXtermInstance>();
const hiddenPool: string[] = [];
let themeObserver: MutationObserver | null = null;

function ensureThemeObserver(): void {
  if (themeObserver || typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
  themeObserver = new MutationObserver(() => {
    const nextTheme = readXtermTheme();
    for (const inst of instances.values()) {
      inst.term.options.theme = nextTheme;
    }
  });
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-theme-preset', 'data-high-contrast'],
  });
}

function removeFromHiddenPool(id: string): void {
  const idx = hiddenPool.indexOf(id);
  if (idx !== -1) hiddenPool.splice(idx, 1);
}

function touchHiddenPool(id: string): void {
  removeFromHiddenPool(id);
  hiddenPool.push(id);
}

function evictHiddenIfFull(): void {
  let index = 0;
  while (hiddenPool.length > MAX_HIDDEN_INSTANCES && index < hiddenPool.length) {
    const candidateId = hiddenPool[index]!;
    const inst = instances.get(candidateId);
    if (!inst || inst.visible) {
      hiddenPool.splice(index, 1);
      continue;
    }
    disposeXtermInstance(candidateId);
  }
}

function captureScroll(term: Terminal): { readonly atBottom: boolean; readonly viewportY: number } | null {
  const active = (term as unknown as { buffer?: { active?: { viewportY: number; baseY: number } } }).buffer?.active;
  if (!active) return null;
  return { atBottom: active.viewportY >= active.baseY, viewportY: active.viewportY };
}

function restoreScroll(
  term: Terminal,
  scroll: { readonly atBottom: boolean; readonly viewportY: number } | null,
): void {
  if (!scroll) return;
  if (scroll.atBottom) {
    if (typeof term.scrollToBottom === 'function') term.scrollToBottom();
  } else if (typeof term.scrollToLine === 'function') {
    term.scrollToLine(scroll.viewportY);
  }
}

export function pasteTextToXterm(inst: ManagedXtermInstance, text: string): void {
  if (!text || inst.hooks.remoteReadOnly) return;
  if (typeof inst.term.paste === 'function') {
    inst.term.paste(text);
    return;
  }
  postToHost({ type: 'terminalInput', payload: { id: inst.id, data: text } });
}

export function copyXtermSelection(inst: ManagedXtermInstance): void {
  const sel = typeof inst.term.getSelection === 'function' ? inst.term.getSelection() : '';
  if (sel) {
    void copyTextToClipboard(sel);
  }
}

export function pasteClipboardToXterm(inst: ManagedXtermInstance): void {
  if (inst.hooks.remoteReadOnly) return;
  void navigator.clipboard
    ?.readText()
    .then((text) => {
      if (text) pasteTextToXterm(inst, text);
    })
    .catch(() => undefined);
}

export function fitXtermInstance(inst: ManagedXtermInstance): void {
  try {
    inst.fit.fit();
    if (!inst.hooks.remoteReadOnly && inst.term.cols >= 20 && inst.term.rows >= 5) {
      postToHost({
        type: 'terminalResize',
        payload: { id: inst.id, cols: inst.term.cols, rows: inst.term.rows },
      });
    }
  } catch {
    // 容器隐藏或尺寸为 0 时忽略
  }
}

function applyAppearanceOptions(inst: ManagedXtermInstance, hooks: XtermMountHooks): void {
  let layoutChanged = false;
  if (inst.term.options.fontSize !== hooks.fontSize) {
    inst.term.options.fontSize = hooks.fontSize;
    layoutChanged = true;
  }
  if (inst.term.options.lineHeight !== hooks.lineHeight) {
    inst.term.options.lineHeight = hooks.lineHeight;
    layoutChanged = true;
  }
  if (inst.term.options.fontFamily !== hooks.fontFamily) {
    inst.term.options.fontFamily = hooks.fontFamily;
    layoutChanged = true;
  }
  if (inst.term.options.disableStdin !== hooks.remoteReadOnly) {
    inst.term.options.disableStdin = hooks.remoteReadOnly;
  }
  if (layoutChanged && inst.visible && inst.opened) {
    fitXtermInstance(inst);
  }
}

function createInstance(id: string, initialHooks: XtermMountHooks): ManagedXtermInstance {
  ensureThemeObserver();
  const docOverride = createNonceDocumentOverride();
  const term = new Terminal({
    cursorBlink: true,
    cursorStyle: 'bar',
    cursorWidth: 2,
    cursorInactiveStyle: 'bar',
    fontSize: initialHooks.fontSize,
    lineHeight: initialHooks.lineHeight,
    fontFamily: initialHooks.fontFamily,
    scrollback: 10_000,
    convertEol: false,
    macOptionIsMeta: false,
    rightClickSelectsWord: false,
    theme: readXtermTheme(),
    disableStdin: initialHooks.remoteReadOnly,
    ...(docOverride ? { documentOverride: docOverride } : {}),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);

  const element = document.createElement('div');
  element.className = 'size-full';
  element.dataset.terminalInstance = id;

  let inst!: ManagedXtermInstance;

  const keys = createTerminalKeyController({
    isMac: isMacPlatform(),
    readOnly: () => inst.hooks.remoteReadOnly,
    hasSelection: () =>
      typeof term.hasSelection === 'function'
        ? term.hasSelection()
        : Boolean(typeof term.getSelection === 'function' && term.getSelection().length > 0),
    getSelection: () => (typeof term.getSelection === 'function' ? term.getSelection() : ''),
    clearSelection: () => {
      if (typeof term.clearSelection === 'function') term.clearSelection();
    },
    copy: () => copyXtermSelection(inst),
    paste: () => pasteClipboardToXterm(inst),
    sendInput: (data) => {
      if (!inst.hooks.remoteReadOnly) {
        postToHost({ type: 'terminalInput', payload: { id, data } });
      }
    },
    askSelection: () => {
      const sel = typeof term.getSelection === 'function' ? term.getSelection().trim() : '';
      if (sel) inst.hooks.onAskSelection(sel);
    },
    openSearch: () => inst.hooks.onRequestSearch(),
  });

  if (typeof term.attachCustomKeyEventHandler === 'function') {
    term.attachCustomKeyEventHandler((ev: KeyboardEvent) => keys.handleKey(ev));
  }

  const onCapturePaste = (ev: ClipboardEvent) => {
    keys.handlePaste(ev);
  };
  element.addEventListener('paste', onCapturePaste, true);

  const inputDisp = term.onData((data) => {
    if (inst.hooks.remoteReadOnly) return;
    postToHost({ type: 'terminalInput', payload: { id, data } });
  });

  const selectionDisp =
    typeof term.onSelectionChange === 'function'
      ? term.onSelectionChange(() => {
          const nextSel = typeof term.getSelection === 'function' ? term.getSelection().trim() : '';
          inst.hooks.onSelectionChange(nextSel);
        })
      : undefined;

  const unsubOutput = subscribeTerminalOutput((event) => {
    if (event.id !== id) return;
    if (event.reset) {
      term.reset();
    }
    if (event.data) {
      term.write(event.data);
    }
  });

  inst = {
    id,
    term,
    fit,
    element,
    container: null,
    visible: false,
    opened: false,
    savedScroll: null,
    hooks: initialHooks,
    cleanup: () => {
      element.removeEventListener('paste', onCapturePaste, true);
      unsubOutput();
      selectionDisp?.dispose();
      inputDisp.dispose();
      element.remove();
      term.dispose();
    },
  };

  instances.set(id, inst);
  return inst;
}

export function mountXtermInstance(
  id: string,
  container: HTMLElement,
  hooks: XtermMountHooks,
): ManagedXtermInstance {
  let inst = instances.get(id);
  const createdNow = !inst;
  if (!inst) {
    inst = createInstance(id, hooks);
  } else {
    inst.hooks = hooks;
    applyAppearanceOptions(inst, hooks);
  }

  const prevScroll = inst.savedScroll;
  inst.savedScroll = null;
  inst.container = container;
  container.appendChild(inst.element);

  if (!inst.opened) {
    inst.term.open(inst.element);
    inst.opened = true;
    const existing = getTerminalBuffer(id);
    if (existing) {
      inst.term.write(existing);
    } else {
      postToHost({ type: 'terminalSelect', payload: { id } });
    }
  } else if (!createdNow) {
    inst.term.options.theme = readXtermTheme();
  }

  inst.visible = true;
  removeFromHiddenPool(id);

  requestAnimationFrame(() => {
    if (!inst.visible || inst.container !== container) return;
    fitXtermInstance(inst);
    restoreScroll(inst.term, prevScroll);
    if (typeof inst.term.refresh === 'function' && inst.term.rows > 0) {
      inst.term.refresh(0, inst.term.rows - 1);
    }
    if (!inst.hooks.remoteReadOnly && inst.hooks.focused) {
      inst.term.focus();
    }
  });

  return inst;
}

export function updateXtermInstanceHooks(id: string, hooks: XtermMountHooks): void {
  const inst = instances.get(id);
  if (!inst) return;
  inst.hooks = hooks;
  applyAppearanceOptions(inst, hooks);
}

export function unmountXtermInstance(id: string, container?: HTMLElement | null): void {
  const inst = instances.get(id);
  if (!inst) return;
  if (container && inst.container !== container) return;
  inst.savedScroll = captureScroll(inst.term);
  inst.visible = false;
  inst.container = null;
  inst.element.remove();
  touchHiddenPool(id);
  evictHiddenIfFull();
}

export function disposeXtermInstance(id: string): void {
  removeFromHiddenPool(id);
  const inst = instances.get(id);
  if (!inst) return;
  instances.delete(id);
  inst.cleanup();
}

/** 根据当前存活会话集合清理已关闭终端的 xterm 实例。 */
export function syncActiveTerminalSessions(validSessionIds: ReadonlySet<string>): void {
  for (const id of [...instances.keys()]) {
    if (!validSessionIds.has(id)) {
      disposeXtermInstance(id);
    }
  }
}

export function resetXtermRegistryForTests(): void {
  for (const id of [...instances.keys()]) {
    disposeXtermInstance(id);
  }
  hiddenPool.length = 0;
  themeObserver?.disconnect();
  themeObserver = null;
}
