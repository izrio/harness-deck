/**
 * 终端键盘与粘贴协调器（对齐 Kettu `src/shared/terminal-keys.ts`）：
 * - 完整放行 Backspace / Delete / Enter / Tab / 方向键 / Ctrl+W / Ctrl+U / Ctrl+K / Ctrl+J 等全部终端按键；
 * - Win/Linux：支持 Ctrl+Shift+C/V、Ctrl+Shift+F 查找、选区智能 Ctrl+C（有选区复制，无选区发 SIGINT）与 Ctrl+L 问智能体；
 * - macOS：支持 Cmd+F 查找、Cmd+C 复制、Cmd+V 粘贴、Cmd+L 问智能体、Cmd+Backspace 删除整行（`\x15`）、Cmd+Left/Right 行首行尾（`\x01`/`\x05`）；
 * - 100ms 捕获阶段重复粘贴防抖，彻底避免快捷粘贴后原生 DOM paste 再触发一次双倍粘贴。
 */

export interface TerminalKeyEventLike {
  readonly type: string;
  readonly key: string;
  readonly code?: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly repeat?: boolean;
  preventDefault(): void;
}

export interface TerminalPasteEventLike {
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

export interface TerminalKeyActions {
  readonly isMac: boolean;
  readonly readOnly: () => boolean;
  readonly hasSelection: () => boolean;
  readonly getSelection: () => string;
  readonly clearSelection: () => void;
  readonly copy: () => void;
  readonly paste: () => void;
  readonly sendInput: (data: string) => void;
  readonly askSelection: () => void;
  readonly openSearch: () => void;
  readonly now?: () => number;
}

export interface TerminalKeyController {
  handleKey(event: TerminalKeyEventLike): boolean;
  handlePaste(event: TerminalPasteEventLike): boolean;
}

const PASTE_SUPPRESS_MS = 100;

export function matchesTerminalKey(
  event: Pick<TerminalKeyEventLike, 'code' | 'key'>,
  code: string,
  key: string,
): boolean {
  return event.code === code || (!event.code && (event.key ?? '').toLowerCase() === key.toLowerCase());
}

export function createTerminalKeyController(actions: TerminalKeyActions): TerminalKeyController {
  const now = actions.now ?? (() => Date.now());
  let ctrlCCopied = false;
  let suppressPasteUntil = 0;

  const suppressNextPaste = (): void => {
    suppressPasteUntil = now() + PASTE_SUPPRESS_MS;
  };

  return {
    handleKey(event: TerminalKeyEventLike): boolean {
      if (event.type !== 'keydown') {
        if (event.type === 'keyup' && (matchesTerminalKey(event, 'KeyC', 'c') || event.key === 'Control')) {
          ctrlCCopied = false;
        }
        return true;
      }

      if (!matchesTerminalKey(event, 'KeyC', 'c')) {
        ctrlCCopied = false;
      }

      const mod = actions.isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

      // 查找：macOS Cmd+F，Win/Linux Ctrl+Shift+F（保留 Ctrl+F 给 shell 行编辑）
      if (
        matchesTerminalKey(event, 'KeyF', 'f') &&
        !event.altKey &&
        (actions.isMac
          ? event.metaKey && !event.ctrlKey && !event.shiftKey
          : event.ctrlKey && event.shiftKey && !event.metaKey)
      ) {
        event.preventDefault();
        actions.openSearch();
        return false;
      }

      // Mod+L（有选区时）：将选中终端输出发送给智能体；无选区时放行给 shell（清屏 Ctrl+L）
      if (matchesTerminalKey(event, 'KeyL', 'l') && mod && !event.shiftKey && !event.altKey && actions.hasSelection()) {
        const sel = actions.getSelection().trim();
        if (sel) {
          event.preventDefault();
          actions.askSelection();
          actions.clearSelection();
          return false;
        }
      }

      if (actions.isMac) {
        if (event.metaKey && !event.ctrlKey && !event.altKey) {
          if (!event.shiftKey && matchesTerminalKey(event, 'KeyC', 'c') && actions.hasSelection()) {
            event.preventDefault();
            actions.copy();
            return false;
          }
          if (!event.shiftKey && matchesTerminalKey(event, 'KeyV', 'v')) {
            if (!actions.readOnly()) {
              event.preventDefault();
              suppressNextPaste();
              actions.paste();
            }
            return false;
          }
          if (!event.shiftKey && !actions.readOnly() && event.key === 'Backspace') {
            event.preventDefault();
            actions.sendInput('\x15');
            return false;
          }
          if (!event.shiftKey && !actions.readOnly() && event.key === 'ArrowLeft') {
            event.preventDefault();
            actions.sendInput('\x01');
            return false;
          }
          if (!event.shiftKey && !actions.readOnly() && event.key === 'ArrowRight') {
            event.preventDefault();
            actions.sendInput('\x05');
            return false;
          }
          // 其他 Cmd 快捷键交由宿主/浏览器处理，不送入 shell
          return false;
        }
        return true;
      }

      // Windows / Linux：Ctrl+Shift+C / Ctrl+Shift+V 复制粘贴
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) {
        if (matchesTerminalKey(event, 'KeyC', 'c')) {
          event.preventDefault();
          actions.copy();
          return false;
        }
        if (matchesTerminalKey(event, 'KeyV', 'v')) {
          if (!actions.readOnly()) {
            event.preventDefault();
            suppressNextPaste();
            actions.paste();
          }
          return false;
        }
      }

      // Windows / Linux：有选区时 Ctrl+C 复制并清除选区，无选区时放行给终端发送 SIGINT (\x03)
      if (event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey && matchesTerminalKey(event, 'KeyC', 'c')) {
        if (!event.repeat) ctrlCCopied = false;
        if (ctrlCCopied) {
          event.preventDefault();
          return false;
        }
        if (actions.hasSelection() && actions.getSelection().length > 0) {
          event.preventDefault();
          ctrlCCopied = true;
          actions.copy();
          actions.clearSelection();
          return false;
        }
        return true;
      }

      return true;
    },

    handlePaste(event: TerminalPasteEventLike): boolean {
      if (actions.readOnly()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return true;
      }
      if (suppressPasteUntil > 0 && now() <= suppressPasteUntil) {
        suppressPasteUntil = 0;
        event.preventDefault();
        event.stopImmediatePropagation();
        return true;
      }
      suppressPasteUntil = 0;
      return false;
    },
  };
}
