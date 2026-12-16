import type { TerminalSessionView } from '@harness-deck/shared';

export function resolveCssColorForXterm(raw: string, fallback: string): string {
  const value = raw.trim();
  if (!value) return fallback;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.test(value) || /^rgba?\(/iu.test(value)) {
    return value;
  }
  if (typeof document === 'undefined') return fallback;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    if (!ctx) return fallback;
    ctx.clearRect(0, 0, 1, 1);
    // 先将 fillStyle 置为透明：Canvas 2D 默认是 #000000，若 value 无效或不被引擎支持，赋值会被静默忽略
    ctx.fillStyle = 'rgba(0, 0, 0, 0)';
    ctx.fillStyle = value;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    if (!a) return fallback;
    if (a === 255) {
      return `#${[r, g, b].map((n) => (n ?? 0).toString(16).padStart(2, '0')).join('')}`;
    }
    return `rgba(${r ?? 0}, ${g ?? 0}, ${b ?? 0}, ${Math.round((a / 255) * 1_000) / 1_000})`;
  } catch {
    return fallback;
  }
}

/**
 * 为 `@xterm/xterm` DOM 渲染器动态创建的 `<style>` 标签自动注入页面 CSP `nonce`，
 * 使其在 VS Code Webview 严格 CSP（无 `'unsafe-inline'`）下正常生效（闪烁竖线光标、256 色 ANSI 与选区高亮）。
 */
export function createNonceDocumentOverride(): Document | undefined {
  if (typeof document === 'undefined') return undefined;
  let nonce = '';
  for (const script of document.querySelectorAll<HTMLScriptElement>('script[nonce]')) {
    const candidate = script.nonce || script.getAttribute('nonce') || '';
    if (candidate) {
      nonce = candidate;
      break;
    }
  }
  if (!nonce) return undefined;
  return new Proxy(document, {
    get(target, prop) {
      if (prop === 'createElement') {
        return (tagName: string, options?: ElementCreationOptions) => {
          const el = target.createElement(tagName, options);
          if (tagName.toLowerCase() === 'style') {
            el.setAttribute('nonce', nonce);
          }
          return el;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

export function readXtermTheme(): Record<string, string> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { background: '#1b1d24', foreground: '#eef1f7', cursor: '#346bf1' };
  }
  const dark = document.documentElement.classList.contains('dark');
  const style = getComputedStyle(document.documentElement);
  const get = (name: string, fallback: string) =>
    resolveCssColorForXterm(style.getPropertyValue(name), fallback);
  return {
    background: get('--canvas', dark ? '#1b1d24' : '#fcfcfc'),
    foreground: get('--ink', dark ? '#eef1f7' : '#27272a'),
    cursor: get('--accent', dark ? '#346bf1' : '#1b4ed8'),
    cursorAccent: get('--canvas', dark ? '#1b1d24' : '#fcfcfc'),
    selectionBackground: get('--accent-tint', dark ? 'rgba(52,107,241,0.22)' : 'rgba(27,78,216,0.14)'),
    black: get('--ansi-black', dark ? '#27272a' : '#18181b'),
    red: get('--ansi-red', dark ? '#ef4444' : '#dc2626'),
    green: get('--ansi-green', dark ? '#22c55e' : '#15803d'),
    yellow: get('--ansi-yellow', dark ? '#eab308' : '#a16207'),
    blue: get('--ansi-blue', dark ? '#3b82f6' : '#1d4ed8'),
    magenta: get('--ansi-magenta', dark ? '#a855f7' : '#9333ea'),
    cyan: get('--ansi-cyan', dark ? '#06b6d4' : '#0e7490'),
    white: get('--ansi-white', dark ? '#e4e4e7' : '#52525b'),
  };
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/iu.test(navigator.platform || navigator.userAgent || '');
}

export function buildTerminalTooltip(
  session: TerminalSessionView,
  unread: boolean,
  labels: {
    readonly busy: string;
    readonly unread: string;
    readonly idle: string;
    readonly exited: (code: number) => string;
  },
): string {
  const parts: string[] = [session.title];
  if (session.customTitle && session.autoTitle && session.autoTitle !== session.customTitle) {
    parts.push(session.autoTitle);
  }
  const statusText = !session.running
    ? labels.exited(session.exitCode ?? 0)
    : session.busy
      ? labels.busy
      : unread
        ? labels.unread
        : labels.idle;
  parts.push(statusText);
  if (session.cwd) parts.push(session.cwd);
  return parts.join(' · ');
}
