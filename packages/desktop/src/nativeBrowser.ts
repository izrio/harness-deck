/**
 * 桌面端原生内置浏览器控制器（基于 Electron `WebContentsView`，支持多浏览器标签完全隔离）：
 * - 每个右侧栏浏览器标签（`tabId`，默认 `'browser'`）持有独立的 `WebContentsView` 与 `CdpBridgeServer`，
 *   切换标签仅切换对应视图的显隐与位置，互不串页、保留各自状态与登录态；
 * - 通过 `CdpBridgeServer` 把各视图的 `webContents.debugger` 暴露为独立本地随机令牌 CDP WebSocket，
 *   让 sidecar 中每个标签对应的 `EmbeddedBrowserManager` 与 `halo-browser` MCP 工具零改动共享同一实例；
 * - 支持弹出层遮挡/拾取标注时抓取无损静态图并临时隐藏原生视图，避免压盖前端 Popover/Dialog。
 */
import { WebContentsView, type BrowserWindow, type Rectangle } from 'electron';
import { CdpBridgeServer } from './cdpBridgeServer.js';

const BROWSER_PARTITION = 'persist:halo-browser';
const DEFAULT_TAB_ID = 'browser';

export interface NativeBrowserBoundsInput {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly zoomFactor?: number;
}

export interface NativeBrowserState {
  readonly active: boolean;
  readonly visible: boolean;
  readonly cdpUrl?: string;
}

interface NativeBrowserTabRecord {
  readonly tabId: string;
  view: WebContentsView;
  bridge: CdpBridgeServer;
  attachedWindow: BrowserWindow;
  visible: boolean;
  lastBounds: Rectangle;
  lastZoomFactor: number;
}

function normalizeTabId(raw?: unknown): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_TAB_ID;
}

export function sanitizeNativeBrowserBounds(raw: unknown): NativeBrowserBoundsInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? Math.max(0, Math.round(obj.x)) : 0;
  const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? Math.max(0, Math.round(obj.y)) : 0;
  const width = typeof obj.width === 'number' && Number.isFinite(obj.width) ? Math.max(0, Math.round(obj.width)) : 0;
  const height =
    typeof obj.height === 'number' && Number.isFinite(obj.height) ? Math.max(0, Math.round(obj.height)) : 0;
  const zoomFactor =
    typeof obj.zoomFactor === 'number' && Number.isFinite(obj.zoomFactor)
      ? Math.max(0.25, Math.min(3, Math.round(obj.zoomFactor * 1000) / 1000))
      : 1;
  return { x, y, width, height, zoomFactor };
}

export class NativeBrowserController {
  private readonly tabs = new Map<string, NativeBrowserTabRecord>();
  private readonly ensuring = new Map<string, Promise<NativeBrowserState>>();

  constructor(private readonly getMainWindow: () => BrowserWindow | null) {}

  getState(rawTabId?: string): NativeBrowserState {
    const tabId = normalizeTabId(rawTabId);
    const rec = this.tabs.get(tabId);
    const active = Boolean(rec && !rec.view.webContents.isDestroyed() && rec.bridge.wsUrl);
    return {
      active,
      visible: active && Boolean(rec?.visible),
      ...(active && rec?.bridge.wsUrl ? { cdpUrl: rec.bridge.wsUrl } : {}),
    };
  }

  async ensure(initialBounds?: NativeBrowserBoundsInput, rawTabId?: string): Promise<NativeBrowserState> {
    const tabId = normalizeTabId(rawTabId);
    const existing = this.getState(tabId);
    if (existing.active) {
      if (initialBounds) this.setBounds(initialBounds, tabId);
      return this.getState(tabId);
    }
    const inflight = this.ensuring.get(tabId);
    if (inflight) return inflight;
    const promise = this.doEnsure(tabId, initialBounds).finally(() => {
      this.ensuring.delete(tabId);
    });
    this.ensuring.set(tabId, promise);
    return promise;
  }

  private async doEnsure(tabId: string, initialBounds?: NativeBrowserBoundsInput): Promise<NativeBrowserState> {
    const win = this.getMainWindow();
    if (!win || win.isDestroyed()) {
      throw new Error('Desktop main window is not ready');
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: BROWSER_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        focusOnNavigation: false,
      },
    });
    view.setBackgroundColor('#ffffff');
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (url.startsWith('http://') || url.startsWith('https://')) {
        void view.webContents.loadURL(url).catch(() => undefined);
      }
      return { action: 'deny' };
    });

    // 隐藏其他已打开的浏览器标签视图，避免原生视图叠加遮挡
    for (const [otherId, other] of this.tabs) {
      if (otherId !== tabId && other.visible && !other.view.webContents.isDestroyed()) {
        other.visible = false;
        other.view.setVisible(false);
      }
    }

    const bounds = initialBounds ?? { x: 0, y: 0, width: 1024, height: 720, zoomFactor: 1 };
    const rect: Rectangle = { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height };
    const zoomFactor = bounds.zoomFactor ?? 1;
    const visible = rect.width > 0 && rect.height > 0;

    win.contentView.addChildView(view);
    view.setBounds(rect);
    view.webContents.setZoomFactor(zoomFactor);
    view.setVisible(visible);

    // Electron 新建 WebContentsView 在首次导航前尚未拉起渲染进程，直接 attach 并调用
    // debugger.sendCommand('Page.enable') 会永久挂起直至 20s CDP 超时；
    // 必须先完成 about:blank 初始导航，再附着 debugger 并暴露本地 CDP 桥接。
    const bridge = new CdpBridgeServer(view.webContents.debugger);
    try {
      await view.webContents.loadURL('about:blank');
      if (win.isDestroyed() || view.webContents.isDestroyed()) {
        throw new Error('Desktop main window was destroyed');
      }
      await bridge.start();
    } catch (error) {
      await bridge.close().catch(() => undefined);
      if (!win.isDestroyed()) {
        try {
          win.contentView.removeChildView(view);
        } catch {
          // ignore
        }
      }
      if (!view.webContents.isDestroyed()) {
        try {
          view.webContents.close();
        } catch {
          // ignore
        }
      }
      throw error;
    }

    const record: NativeBrowserTabRecord = {
      tabId,
      view,
      bridge,
      attachedWindow: win,
      visible,
      lastBounds: rect,
      lastZoomFactor: zoomFactor,
    };
    this.tabs.set(tabId, record);

    view.webContents.on('destroyed', () => {
      if (this.tabs.get(tabId) === record) {
        this.tabs.delete(tabId);
        void bridge.close().catch(() => undefined);
      }
    });

    return this.getState(tabId);
  }

  setBounds(raw: NativeBrowserBoundsInput, rawTabId?: string): void {
    const tabId = normalizeTabId(rawTabId);
    const rec = this.tabs.get(tabId);
    if (!rec || rec.view.webContents.isDestroyed()) return;
    const nextRect: Rectangle = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
    const nextZoom = raw.zoomFactor ?? 1;
    const rectChanged =
      nextRect.x !== rec.lastBounds.x ||
      nextRect.y !== rec.lastBounds.y ||
      nextRect.width !== rec.lastBounds.width ||
      nextRect.height !== rec.lastBounds.height;
    if (rectChanged) {
      rec.lastBounds = nextRect;
      rec.view.setBounds(nextRect);
      if (nextRect.width <= 0 || nextRect.height <= 0) {
        if (rec.visible) {
          rec.visible = false;
          rec.view.setVisible(false);
        }
      }
    }
    if (nextZoom !== rec.lastZoomFactor) {
      rec.lastZoomFactor = nextZoom;
      rec.view.webContents.setZoomFactor(nextZoom);
    }
  }

  setVisible(visible: boolean, rawTabId?: string): void {
    const tabId = normalizeTabId(rawTabId);
    const rec = this.tabs.get(tabId);
    if (!rec || rec.view.webContents.isDestroyed()) return;
    const nextVisible = Boolean(visible) && rec.lastBounds.width > 0 && rec.lastBounds.height > 0;
    if (nextVisible) {
      for (const [otherId, other] of this.tabs) {
        if (otherId !== tabId && other.visible && !other.view.webContents.isDestroyed()) {
          other.visible = false;
          other.view.setVisible(false);
        }
      }
    }
    if (rec.visible === nextVisible) return;
    rec.visible = nextVisible;
    rec.view.setVisible(nextVisible);
  }

  async captureStill(rawTabId?: string): Promise<string | undefined> {
    const tabId = normalizeTabId(rawTabId);
    const rec = this.tabs.get(tabId);
    if (!rec || rec.view.webContents.isDestroyed()) return undefined;
    try {
      const img = await rec.view.webContents.capturePage();
      if (img.isEmpty()) return undefined;
      const jpeg = img.toJPEG(82);
      if (jpeg.length === 0) return undefined;
      return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
    } catch {
      return undefined;
    }
  }

  async destroy(rawTabId?: string): Promise<void> {
    if (rawTabId === undefined) {
      const allIds = [...this.tabs.keys()];
      await Promise.all(allIds.map((id) => this.destroy(id)));
      return;
    }
    const tabId = normalizeTabId(rawTabId);
    const rec = this.tabs.get(tabId);
    if (!rec) return;
    this.tabs.delete(tabId);

    await rec.bridge.close().catch(() => undefined);
    if (!rec.attachedWindow.isDestroyed()) {
      try {
        rec.attachedWindow.contentView.removeChildView(rec.view);
      } catch {
        // ignore
      }
    }
    if (!rec.view.webContents.isDestroyed()) {
      try {
        rec.view.webContents.close();
      } catch {
        // ignore
      }
    }
  }
}
