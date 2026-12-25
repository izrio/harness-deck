/**
 * Electron Preload 桥接（contextIsolation: true）：
 * - 为 Webview 提供本地宿主直连通道（`hostBridge`），免配对、免端口、直接与内置 sidecar 通信；
 * - 暴露沉浸式桌面窗口控制与主题色同步（`window`），实时匹配 Windows 11 原生 titleBarOverlay 与 macOS 交通灯；
 * - 保留原生系统通知、外链打开与原生 WebContentsView 内置浏览器能力，绝不暴露 Node API。
 */
import { contextBridge, ipcRenderer } from 'electron';

export interface DesktopNativeBrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly zoomFactor?: number;
}

export interface DesktopThemeOverlayPayload {
  readonly isDark: boolean;
  readonly backgroundColor: string;
  readonly symbolColor: string;
}

contextBridge.exposeInMainWorld('harnessDeckDesktop', {
  platform: process.platform,
  hostBridge: {
    postMessage: (message: unknown) => {
      ipcRenderer.send('hd:webview-message', message);
    },
    onMessage: (listener: (message: unknown) => void) => {
      const handler = (_event: unknown, message: unknown) => listener(message);
      ipcRenderer.on('hd:host-message', handler);
      return () => {
        ipcRenderer.removeListener('hd:host-message', handler);
      };
    },
    setVisible: (visible: boolean) => {
      ipcRenderer.send('hd:webview-visibility', visible);
    },
  },
  window: {
    isMaximized: () => ipcRenderer.invoke('hd:window:is-maximized'),
    minimize: () => ipcRenderer.send('hd:window:minimize'),
    toggleMaximize: () => ipcRenderer.send('hd:window:toggle-maximize'),
    close: () => ipcRenderer.send('hd:window:close'),
    onMaximizedChange: (listener: (maximized: boolean) => void) => {
      const handler = (_event: unknown, maximized: unknown) => listener(maximized === true);
      ipcRenderer.on('hd:window:maximized-changed', handler);
      return () => {
        ipcRenderer.removeListener('hd:window:maximized-changed', handler);
      };
    },
    setThemeOverlay: (payload: DesktopThemeOverlayPayload) => {
      ipcRenderer.send('hd:window:theme-overlay', payload);
    },
  },
  notify: (title: string, body: string) => {
    ipcRenderer.send('hd:notify', { title, body });
  },
  openExternal: (url: string) => ipcRenderer.invoke('hd:open-external', url),
  browser: {
    getState: (tabId?: string) => ipcRenderer.invoke('hd:browser:state', tabId),
    ensure: (bounds?: DesktopNativeBrowserBounds, tabId?: string) =>
      ipcRenderer.invoke('hd:browser:ensure', bounds, tabId),
    setBounds: (bounds: DesktopNativeBrowserBounds, tabId?: string) => {
      ipcRenderer.send('hd:browser:bounds', bounds, tabId);
    },
    setVisible: (visible: boolean, tabId?: string) => {
      ipcRenderer.send('hd:browser:visible', visible, tabId);
    },
    captureStill: (tabId?: string) => ipcRenderer.invoke('hd:browser:still', tabId),
    destroy: (tabId?: string) => ipcRenderer.invoke('hd:browser:destroy', tabId),
  },
});
