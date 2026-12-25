/**
 * 读取当前文档的 CSP `nonce`（优先读 `script[nonce]` / `style[nonce]` 的 IDL 属性与特性，
 * 兜底解析 `<meta http-equiv="Content-Security-Policy">` 中的 `'nonce-...'`）。
 *
 * 供 CodeMirror 6（`EditorView.cspNonce`）与 `@xterm/xterm` 等运行期动态注入 `<style>` 的库使用，
 * 确保在 VS Code Webview 严格 CSP（`style-src 'nonce-...'`，无 `'unsafe-inline'`）下样式正常生效。
 */
export function readDocumentCspNonce(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): string {
  if (!doc) return '';
  for (const el of doc.querySelectorAll<HTMLScriptElement | HTMLStyleElement>('script[nonce], style[nonce]')) {
    const candidate = el.nonce || el.getAttribute('nonce') || '';
    if (candidate) return candidate;
  }
  for (const meta of doc.querySelectorAll<HTMLMetaElement>('meta[http-equiv]')) {
    if (meta.getAttribute('http-equiv')?.toLowerCase() !== 'content-security-policy') continue;
    const csp = meta.getAttribute('content') ?? '';
    const styleSrcMatch = /style-src[^;]*'nonce-([^']+)'/iu.exec(csp);
    if (styleSrcMatch?.[1]) return styleSrcMatch[1];
    const anyNonceMatch = /'nonce-([^']+)'/iu.exec(csp);
    if (anyNonceMatch?.[1]) return anyNonceMatch[1];
  }
  return '';
}
