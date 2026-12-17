/**
 * 跨环境安全剪贴板复制工具：
 * - 在 VS Code / JetBrains IDE Webview 中同步通过 `copyToClipboard` 消息委托宿主写入系统剪贴板
 *   （`vscode.env.clipboard.writeText` / JetBrains `CopyPasteManager`），彻底规避嵌套 Webview iframe
 *   剪贴板权限拒绝、焦点丢失或 Remote-WSL 剪贴板未同步到宿主机的问题；
 * - 优先使用 `navigator.clipboard.writeText`（HTTPS / localhost / IDE Webview）；
 * - 在移动端局域网非 HTTPS（`http://192.168.x.x`）等 `window.isSecureContext === false` 场景下，
 *   `navigator.clipboard` 为 `undefined` 或被浏览器拒绝，自动无缝回退到 `textarea + document.execCommand('copy')`
 *   （兼容 Android Chrome 与 iOS Safari，且通过 `fontSize: 16px` 防止 iOS 自动缩放页面，复制后恢复滚动与焦点）。
 */
import { getState } from '../store/core.ts';
import { isIdeWebviewEnvironment } from '../transport.ts';
import { postToHost } from '../vscode.ts';

export const CLIPBOARD_HELPER_ATTR = 'data-hd-clipboard-helper';

/** 仅在桌面 IDE Webview（排除 mobile-web 远程客户端）中将文本转发给宿主写入系统剪贴板。 */
export function writeHostClipboardIfIde(text: string): boolean {
  if (!text) return false;
  if (!isIdeWebviewEnvironment()) return false;
  if (getState().clientSurface === 'mobile-web') return false;
  try {
    postToHost({ type: 'copyToClipboard', payload: { text } });
    return true;
  } catch {
    return false;
  }
}

function fallbackExecCommandCopy(text: string, doc: Document): boolean {
  if (!doc.body || typeof doc.execCommand !== 'function') return false;
  const activeEl = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const scrollX = typeof window !== 'undefined' ? window.scrollX : 0;
  const scrollY = typeof window !== 'undefined' ? window.scrollY : 0;

  const textarea = doc.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.setAttribute(CLIPBOARD_HELPER_ATTR, 'true');
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '-9999px';
  textarea.style.width = '2em';
  textarea.style.height = '2em';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.outline = 'none';
  textarea.style.opacity = '0';
  // iOS Safari 对 <16px 输入框聚焦时会触发页面自动放大，固定 16px 可彻底规避
  textarea.style.fontSize = '16px';
  doc.body.appendChild(textarea);

  let copied = false;
  try {
    const selection = doc.getSelection?.();
    const savedRanges: Range[] = [];
    if (selection) {
      for (let i = 0; i < selection.rangeCount; i += 1) {
        savedRanges.push(selection.getRangeAt(i).cloneRange());
      }
    }

    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    // 兼容部分 iOS Safari 版本：当 readonly textarea 无法直接 select 时使用 contentEditable + Range
    if (selection && selection.toString() !== text) {
      textarea.contentEditable = 'true';
      textarea.readOnly = false;
      const range = doc.createRange();
      range.selectNodeContents(textarea);
      selection.removeAllRanges();
      selection.addRange(range);
      textarea.setSelectionRange(0, text.length);
    }

    copied = doc.execCommand('copy');

    if (selection) {
      selection.removeAllRanges();
      for (const range of savedRanges) {
        try {
          selection.addRange(range);
        } catch {
          // 原选区节点可能已被卸载，安全忽略
        }
      }
    }
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    if (activeEl && activeEl.isConnected) {
      try {
        activeEl.focus({ preventScroll: true });
      } catch {
        // ignore
      }
    }
    if (typeof window !== 'undefined' && (window.scrollX !== scrollX || window.scrollY !== scrollY)) {
      window.scrollTo(scrollX, scrollY);
    }
  }
  return copied;
}

/** 将文本复制到系统剪贴板，自动兼容 VS Code/JetBrains IDE Webview、HTTPS 与移动端局域网 HTTP。 */
export async function copyTextToClipboard(text: string, doc: Document = document): Promise<boolean> {
  if (!text) return false;

  const bridgedToHost = writeHostClipboardIfIde(text);

  const canUseAsyncClipboard =
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.writeText === 'function' &&
    (typeof window === 'undefined' || window.isSecureContext !== false);

  if (canUseAsyncClipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 权限拒绝或非安全上下文时自动降级到 execCommand
    }
  }

  return fallbackExecCommandCopy(text, doc) || bridgedToHost;
}
