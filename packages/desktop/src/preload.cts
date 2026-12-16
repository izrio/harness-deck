/**
 * Electron Preload 桥接（contextIsolation: true）：
 * 仅向 Webview 暴露受限的桌面壳能力（原生系统通知、外链打开与原生 WebContentsView 内置浏览器），绝不暴露 Node API。
 */
import { contextBridge, ipcRenderer } from 'electron';

export interface DesktopNativeBrowserBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly zoomFactor?: number;
}

contextBridge.exposeInMainWorld('harnessDeckDesktop', {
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
