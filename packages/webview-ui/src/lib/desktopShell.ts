/**
 * 独立桌面端（Electron 沉浸式外壳）前端能力检测与主题联动工具：
 * - 统一读取 `window.harnessDeckDesktop` 暴露的本地宿主直连桥与原生窗口控制接口；
 * - 仅在独立桌面端激活方案二沉浸式窗口（通顶侧栏 + 圆角悬浮主画布 + Win11 titleBarOverlay 同步），
 *   对 VS Code / JetBrains 插件面板与手机网页零侵入。
 */

export interface DesktopHostBridge {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  setVisible(visible: boolean): void;
}

export interface DesktopWindowApi {
  isMaximized(): Promise<boolean>;
  minimize(): void;
  toggleMaximize(): void;
  close(): void;
  onMaximizedChange(listener: (maximized: boolean) => void): () => void;
  setThemeOverlay(payload: {
    readonly isDark: boolean;
    readonly backgroundColor: string;
    readonly symbolColor: string;
  }): void;
}

export interface DesktopShellApi {
  readonly platform?: string;
  readonly hostBridge?: DesktopHostBridge;
  readonly window?: DesktopWindowApi;
  readonly notify?: (title: string, body: string) => void;
  readonly openExternal?: (url: string) => Promise<void>;
}

export function getDesktopShell(): DesktopShellApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { harnessDeckDesktop?: DesktopShellApi }).harnessDeckDesktop;
}

export function getDesktopHostBridge(): DesktopHostBridge | undefined {
  return getDesktopShell()?.hostBridge;
}

export function getDesktopWindowApi(): DesktopWindowApi | undefined {
  return getDesktopShell()?.window;
}

/** 是否运行在 Halo 独立桌面端沉浸式窗口外壳中。 */
export function isDesktopImmersiveWindow(): boolean {
  return Boolean(getDesktopWindowApi());
}

export function getDesktopPlatform(): string | undefined {
  return getDesktopShell()?.platform;
}

/** 将 CSS 颜色值（rgb/hex）转换为 `#rrggbb`，供 Electron titleBarOverlay 与窗口背景色使用。 */
function toHexColor(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/iu.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/iu.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/iu.exec(trimmed);
  if (rgbMatch) {
    const hex = [rgbMatch[1], rgbMatch[2], rgbMatch[3]]
      .map((n) => Math.max(0, Math.min(255, Number.parseInt(n!, 10))).toString(16).padStart(2, '0'))
      .join('');
    return `#${hex}`;
  }
  return fallback;
}

function readComputedColor(varName: string, fallback: string): string {
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return fallback;
  }
  try {
    const probe = document.createElement('span');
    probe.style.color = `var(${varName})`;
    probe.style.display = 'none';
    document.body.appendChild(probe);
    const resolved = window.getComputedStyle(probe).color;
    probe.remove();
    return toHexColor(resolved, fallback);
  } catch {
    return fallback;
  }
}

/** 同步当前浅/深主题及预设底色到 Electron 原生窗口与 Windows 11 titleBarOverlay 控制按钮。 */
export function syncDesktopWindowThemeOverlay(isDark: boolean): void {
  const winApi = getDesktopWindowApi();
  if (!winApi) return;
  const fallbackBg = isDark ? '#1c1e26' : '#f5f5f7';
  const fallbackSymbol = isDark ? '#d4d8e4' : '#3f3f46';
  const backgroundColor = readComputedColor(isDark ? '--page' : '--inset', fallbackBg);
  const symbolColor = readComputedColor('--ink-2', fallbackSymbol);
  winApi.setThemeOverlay({ isDark, backgroundColor, symbolColor });
}
