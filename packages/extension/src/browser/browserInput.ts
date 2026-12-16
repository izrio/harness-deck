/**
 * 内置浏览器用户输入与剪贴板透传控制器：
 * - 鼠标移动/滚轮高频事件合并（防 CDP 队列堆积）；
 * - 键盘事件映射与快捷键命令透传；
 * - 选区复制/剪切、粘贴与全选。
 */
import type { CdpClient } from './CdpClient.ts';

export interface BrowserMouseInput {
  readonly action: 'move' | 'down' | 'up' | 'wheel';
  readonly x: number;
  readonly y: number;
  readonly button?: 'left' | 'middle' | 'right' | 'none';
  readonly buttons?: number;
  readonly clickCount?: number;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly modifiers?: number;
}

export interface BrowserKeyInput {
  readonly action: 'down' | 'up' | 'char';
  readonly key: string;
  readonly code?: string;
  readonly text?: string;
  readonly modifiers?: number;
}

const KEY_CODE_MAP: Readonly<Record<string, { readonly keyCode: number; readonly code: string; readonly text?: string }>> = {
  Enter: { keyCode: 13, code: 'Enter', text: '\r' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Delete: { keyCode: 46, code: 'Delete' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  Home: { keyCode: 36, code: 'Home' },
  End: { keyCode: 35, code: 'End' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  ' ': { keyCode: 32, code: 'Space', text: ' ' },
};

export interface BrowserInputHost {
  readonly getClient: () => CdpClient | undefined;
  readonly getViewport: () => { readonly width: number; readonly height: number };
  readonly captureQuickFrame: (format?: 'png' | 'jpeg') => Promise<void>;
}

export class BrowserInputController {
  private mouseMoveInFlight = false;
  private pendingMouseMove?: BrowserMouseInput;
  private mouseWheelInFlight = false;
  private pendingMouseWheel?: {
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    modifiers: number;
  };

  constructor(private readonly host: BrowserInputHost) {}

  reset(): void {
    this.mouseMoveInFlight = false;
    this.pendingMouseMove = undefined;
    this.mouseWheelInFlight = false;
    this.pendingMouseWheel = undefined;
  }

  async dispatchMouse(input: BrowserMouseInput): Promise<void> {
    const client = this.host.getClient();
    if (!client?.connected) return;
    const viewport = this.host.getViewport();
    const x = Math.max(0, Math.min(viewport.width, Math.round(input.x)));
    const y = Math.max(0, Math.min(viewport.height, Math.round(input.y)));
    const modifiers = input.modifiers ?? 0;

    if (input.action === 'wheel') {
      const deltaX = input.deltaX ?? 0;
      const deltaY = input.deltaY ?? 0;
      if (this.mouseWheelInFlight) {
        if (this.pendingMouseWheel) {
          this.pendingMouseWheel.x = x;
          this.pendingMouseWheel.y = y;
          this.pendingMouseWheel.deltaX += deltaX;
          this.pendingMouseWheel.deltaY += deltaY;
          this.pendingMouseWheel.modifiers = modifiers;
        } else {
          this.pendingMouseWheel = { x, y, deltaX, deltaY, modifiers };
        }
        return;
      }
      this.mouseWheelInFlight = true;
      let cur: { x: number; y: number; deltaX: number; deltaY: number; modifiers: number } | undefined = {
        x,
        y,
        deltaX,
        deltaY,
        modifiers,
      };
      try {
        while (cur && this.host.getClient() === client && client.connected) {
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: cur.x,
            y: cur.y,
            deltaX: cur.deltaX,
            deltaY: cur.deltaY,
            modifiers: cur.modifiers,
          });
          cur = this.pendingMouseWheel;
          this.pendingMouseWheel = undefined;
        }
      } finally {
        this.mouseWheelInFlight = false;
        this.pendingMouseWheel = undefined;
      }
      return;
    }

    if (input.action === 'move') {
      const normalizedMove: BrowserMouseInput = {
        ...input,
        x,
        y,
        modifiers,
      };
      if (this.mouseMoveInFlight) {
        this.pendingMouseMove = normalizedMove;
        return;
      }
      this.mouseMoveInFlight = true;
      let cur: BrowserMouseInput | undefined = normalizedMove;
      try {
        while (cur && this.host.getClient() === client && client.connected) {
          const inferredButton =
            cur.button ??
            (cur.buttons && (cur.buttons & 1) !== 0 ? 'left' : 'none');
          await client.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: cur.x,
            y: cur.y,
            button: inferredButton,
            ...(cur.buttons !== undefined ? { buttons: cur.buttons } : {}),
            clickCount: cur.clickCount ?? 0,
            modifiers: cur.modifiers ?? 0,
          });
          cur = this.pendingMouseMove;
          this.pendingMouseMove = undefined;
        }
      } finally {
        this.mouseMoveInFlight = false;
        this.pendingMouseMove = undefined;
      }
      return;
    }

    // 点击/释放事件自带精确坐标，丢弃尚未发出的过期 move，确保即时响应
    this.pendingMouseMove = undefined;
    const typeMap = {
      down: 'mousePressed',
      up: 'mouseReleased',
    } as const;

    const inferredButton = input.button ?? 'left';

    await client.send('Input.dispatchMouseEvent', {
      type: typeMap[input.action],
      x,
      y,
      button: inferredButton,
      ...(input.buttons !== undefined ? { buttons: input.buttons } : {}),
      clickCount: input.clickCount ?? 1,
      modifiers,
    });
  }

  async copySelection(cut = false): Promise<string> {
    const client = this.host.getClient();
    if (!client?.connected) return '';
    try {
      const res = await client.send<{ result?: { value?: string } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
              const start = typeof active.selectionStart === 'number' ? active.selectionStart : 0;
              const end = typeof active.selectionEnd === 'number' ? active.selectionEnd : 0;
              if (end > start) {
                const value = String(active.value ?? '');
                const selected = value.slice(start, end);
                if (${cut ? 'true' : 'false'} && !active.readOnly && !active.disabled) {
                  const next = value.slice(0, start) + value.slice(end);
                  const proto = active.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  if (setter) setter.call(active, next);
                  else active.value = next;
                  active.setSelectionRange(start, start);
                  active.dispatchEvent(new Event('input', { bubbles: true }));
                }
                return selected;
              }
            }
            const sel = window.getSelection();
            const text = sel ? sel.toString() : '';
            if (${cut ? 'true' : 'false'} && text) {
              try { document.execCommand('cut'); } catch {}
            }
            return text;
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      const text = typeof res.result?.value === 'string' ? res.result.value : '';
      if (cut && text) {
        await this.host.captureQuickFrame('png');
      }
      return text;
    } catch {
      return '';
    }
  }

  async pasteText(text: string): Promise<void> {
    const client = this.host.getClient();
    if (!client?.connected || !text) return;
    await client.send('Input.insertText', { text });
    await this.host.captureQuickFrame('png');
  }

  async selectAll(): Promise<void> {
    const client = this.host.getClient();
    if (!client?.connected) return;
    try {
      await client.send(
        'Runtime.evaluate',
        {
          expression: `(() => {
            let active = document.activeElement;
            while (active && active.shadowRoot && active.shadowRoot.activeElement) {
              active = active.shadowRoot.activeElement;
            }
            if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && typeof active.select === 'function') {
              active.select();
              return;
            }
            if (active && active.isContentEditable) {
              const range = document.createRange();
              range.selectNodeContents(active);
              const sel = window.getSelection();
              if (sel) {
                sel.removeAllRanges();
                sel.addRange(range);
              }
              return;
            }
            try {
              if (document.execCommand('selectAll')) return;
            } catch {}
            const sel = window.getSelection();
            if (sel && document.body) {
              sel.selectAllChildren(document.body);
            }
          })()`,
          returnByValue: true,
          awaitPromise: false,
        },
        4_000,
      );
      await this.host.captureQuickFrame('png');
    } catch {
      // ignore
    }
  }

  async dispatchKey(input: BrowserKeyInput): Promise<void> {
    const client = this.host.getClient();
    if (!client?.connected) return;
    const modifiers = input.modifiers ?? 0;

    if (input.action === 'char') {
      const text = input.text ?? input.key;
      if (text) {
        await client.send('Input.insertText', { text });
      }
      return;
    }

    const mapped = KEY_CODE_MAP[input.key];
    const hasModifier = (modifiers & (1 | 2 | 4)) !== 0; // Alt / Ctrl / Meta

    if (input.action === 'down' && !mapped && !hasModifier && input.key.length === 1) {
      await client.send('Input.insertText', { text: input.key });
      return;
    }

    const type = input.action === 'down' ? 'rawKeyDown' : 'keyUp';
    const keyCode = mapped?.keyCode ?? (input.key.length === 1 ? input.key.toUpperCase().charCodeAt(0) : 0);
    const hasAccel = (modifiers & (2 | 4)) !== 0 && (modifiers & 1) === 0;
    const hasShift = (modifiers & 8) !== 0;
    const lowerKey = input.key.toLowerCase();
    const commands =
      input.action === 'down' && hasAccel
        ? lowerKey === 'z'
          ? [hasShift ? 'redo' : 'undo']
          : lowerKey === 'y' && !hasShift
            ? ['redo']
            : undefined
        : undefined;

    await client.send('Input.dispatchKeyEvent', {
      type,
      key: input.key,
      code: input.code ?? mapped?.code ?? '',
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
      ...(commands ? { commands } : {}),
      ...(input.action === 'down' && mapped?.text && !hasModifier ? { text: mapped.text, unmodifiedText: mapped.text } : {}),
    });
  }
}
