/**
 * Halo 独立桌面客户端主进程（P3-11，Electron 沉浸式无边框独立壳）：
 * - 通过本地 stdio JSON-RPC 2.0 直连内置 `sidecar.cjs`，完全独立运行，免端口、免配对、免防火墙拦截；
 * - 通过自定义离线协议 `halo-app://local/` 加载内置 Webview，毫秒级冷启动且无白屏闪烁；
 * - 采用 Windows 11 原生 `titleBarStyle: 'hidden'` + `titleBarOverlay` 融合沉浸式窗口（保留原生圆角、阴影与 Snap Layouts），
 *   并在主题切换时实时同步窗口底色与右上角控制按钮配色；macOS 同步适配 `hiddenInset` 交通灯；
 * - 提供系统托盘常驻、全局快捷键（默认 Cmd/Ctrl+Shift+H）、系统加密凭据、原生文件夹选择与窗口状态持久化。
 */
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  powerSaveBlocker,
  protocol,
  safeStorage,
  shell,
  Tray,
} from 'electron';
import {
  contentTypeForAsset,
  DEFAULT_DARK_BG,
  DEFAULT_LIGHT_BG,
  DESKTOP_APP_ORIGIN,
  DESKTOP_APP_SCHEME,
  renderDesktopShellHtml,
  resolveDesktopConfig,
  resolveDesktopInitialProject,
  resolveSafeWebviewAssetPath,
  sanitizeDesktopWindowState,
  sanitizeHexColor,
  type DesktopWindowState,
} from './config.js';
import { NativeBrowserController, sanitizeNativeBrowserBounds } from './nativeBrowser.js';
import { DesktopSecretStore, DesktopSidecarBridge } from './sidecarBridge.js';

const here = dirname(fileURLToPath(import.meta.url));

// 打包后 sidecar 与 Webview 静态资源随安装包放在 resources 目录；开发态沿用仓库相对路径。
if (app.isPackaged) {
  process.env.HARNESS_DECK_SIDECAR ??= join(process.resourcesPath, 'sidecar.cjs');
  process.env.HARNESS_DECK_WEBVIEW_DIST ??= join(process.resourcesPath, 'webview');
}

// 注册特权离线协议，使内置 Webview 像标准安全源一样支持 ES Module、localStorage 与 Fetch。
protocol.registerSchemesAsPrivileged([
  {
    scheme: DESKTOP_APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

const config = resolveDesktopConfig();
const windowStatePath = join(config.configRoot, 'desktop-window.json');
const secretsFilePath = join(config.configRoot, 'desktop-secrets.json');

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let sidecar: DesktopSidecarBridge | null = null;
let pendingSidecar: DesktopSidecarBridge | null = null;
let pendingWebviewMessages: unknown[] = [];
let pendingWebviewVisible: boolean | undefined;
let pendingWindowFocused: boolean | undefined;
let windowStateWriteChain: Promise<void> = Promise.resolve();
let windowStateWriteSeq = 0;
let isQuitting = false;
let shutdownStarted = false;
let keepAwakeBlockerId: number | null = null;
let windowState: DesktopWindowState = sanitizeDesktopWindowState(null);
const nativeBrowser = new NativeBrowserController(() => mainWindow);

/** 仅允许安全的外部协议，并拒绝可导致 URL 解析歧义的 ASCII 控制字符。 */
export function isSafeExternalUrl(raw: string): boolean {
  if (/[\x00-\x1f\x7f]/u.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

/** 仅接受来自内置 halo-app://local/ 主窗口自身的 IPC 调用。 */
function isTrustedIpcEvent(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  const e = event as { sender?: unknown; senderFrame?: unknown };
  const frameUrl =
    e.senderFrame && typeof e.senderFrame === 'object'
      ? (e.senderFrame as { url?: unknown }).url
      : undefined;
  return (
    Boolean(mainWindow) &&
    e.sender === mainWindow?.webContents &&
    typeof frameUrl === 'string' &&
    frameUrl.startsWith(`${DESKTOP_APP_ORIGIN}/`)
  );
}

function directoryExists(dirPath: string): boolean {
  try {
    return existsSync(dirPath) && statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

async function loadDesktopWindowState(): Promise<DesktopWindowState> {
  try {
    const raw = await readFile(windowStatePath, 'utf8');
    return sanitizeDesktopWindowState(JSON.parse(raw));
  } catch {
    return sanitizeDesktopWindowState(null);
  }
}

function persistDesktopWindowState(patch?: Partial<DesktopWindowState>): Promise<void> {
  if (patch) {
    windowState = { ...windowState, ...patch };
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    const maximized = mainWindow.isMaximized();
    windowState = {
      ...windowState,
      maximized,
      ...(!maximized ? { bounds: mainWindow.getBounds() } : {}),
    };
  }
  const serialized = `${JSON.stringify(windowState, null, 2)}\n`;
  const next = windowStateWriteChain.then(async () => {
    const tmpPath = `${windowStatePath}.${process.pid}.${++windowStateWriteSeq}.tmp`;
    try {
      await mkdir(config.configRoot, { recursive: true });
      await writeFile(tmpPath, serialized, 'utf8');
      await rename(tmpPath, windowStatePath);
    } catch {
      await rm(tmpPath, { force: true }).catch(() => undefined);
    }
  });
  windowStateWriteChain = next;
  return next;
}

/** 仅阻止系统空闲挂起（prevent-app-suspension），允许息屏；幂等启停并在退出时强制释放。 */
function setDesktopKeepAwake(active: boolean): void {
  if (active) {
    if (isQuitting || shutdownStarted) return;
    if (keepAwakeBlockerId !== null) {
      try {
        if (powerSaveBlocker.isStarted(keepAwakeBlockerId)) return;
      } catch {
        // 句柄失效时重新申请
      }
      keepAwakeBlockerId = null;
    }
    try {
      keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    } catch (error) {
      keepAwakeBlockerId = null;
      console.warn('[Halo Desktop] Failed to start powerSaveBlocker:', error);
    }
    return;
  }

  const id = keepAwakeBlockerId;
  keepAwakeBlockerId = null;
  if (id === null) return;
  try {
    if (powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
  } catch {
    // 退出阶段忽略重复停止
  }
}

function toggleMainWindow(): void {
  if (!mainWindow) return;
  if (mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}

function resolveAppIcon(): unknown {
  try {
    const iconPath = app.isPackaged
      ? join(process.resourcesPath, 'media', 'icon.png')
      : join(dirname(config.sidecarEntry), '..', 'media', 'icon.png');
    return nativeImage.createFromPath(iconPath);
  } catch {
    return nativeImage.createEmpty();
  }
}

function registerDesktopProtocol(locale: 'zh' | 'en'): void {
  protocol.handle(DESKTOP_APP_SCHEME, async (request) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    const pathname = url.pathname || '/';
    if (pathname === '/' || pathname === '/index.html') {
      const html = renderDesktopShellHtml({
        locale,
        isDark: windowState.isDark,
        backgroundColor: windowState.backgroundColor,
        platform: process.platform,
      });
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    const assetPath = resolveSafeWebviewAssetPath(config.webviewDistRoot, pathname);
    if (!assetPath) {
      return new Response('Not Found', { status: 404 });
    }

    try {
      const data = await readFile(assetPath);
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: { 'Content-Type': contentTypeForAsset(assetPath) },
      });
    } catch {
      return new Response('Not Found', { status: 404 });
    }
  });
}

async function startEmbeddedSidecar(locale: 'zh' | 'en'): Promise<DesktopSidecarBridge> {
  const initialProjectPath = resolveDesktopInitialProject({
    config,
    savedLastProjectPath: windowState.lastProjectPath,
    isPackaged: app.isPackaged,
    dirExists: directoryExists,
  });

  const secrets = new DesktopSecretStore(secretsFilePath, safeStorage);

  const bridge = new DesktopSidecarBridge({
    sidecarEntry: config.sidecarEntry,
    webviewDistRoot: config.webviewDistRoot,
    configRoot: config.configRoot,
    initialProjectPath,
    ideLanguage: locale,
    appVersion: app.getVersion() || '0.33.0',
    secrets,
    callbacks: {
      onHostMessage: (message) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('hd:host-message', message);
        }
      },
      onFocusWindow: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      },
      onOpenExternal: async (url) => {
        if (!isSafeExternalUrl(url)) return false;
        await shell.openExternal(url);
        return true;
      },
      onOpenLocalFolder: async (folderPath) => {
        if (typeof folderPath !== 'string' || folderPath.trim().length === 0) return false;
        const resolved = resolve(folderPath);
        try {
          const st = await stat(resolved);
          if (!st.isDirectory()) return false;
        } catch {
          return false;
        }
        try {
          const err = await shell.openPath(resolved);
          return err === '';
        } catch {
          return false;
        }
      },
      onWriteClipboard: (text) => {
        clipboard.writeText(text);
      },
      onPickOpenDialog: async (raw) => {
        const properties: ('openFile' | 'openDirectory' | 'multiSelections' | 'createDirectory')[] = [];
        if (raw.canSelectFiles === true) properties.push('openFile');
        if (raw.canSelectFolders === true || properties.length === 0) {
          properties.push('openDirectory', 'createDirectory');
        }
        if (raw.canSelectMany === true) properties.push('multiSelections');

        const filters: { name: string; extensions: string[] }[] = [];
        if (raw.filters && typeof raw.filters === 'object' && !Array.isArray(raw.filters)) {
          for (const [name, exts] of Object.entries(raw.filters as Record<string, unknown>)) {
            if (Array.isArray(exts)) {
              filters.push({
                name,
                extensions: exts.filter((e): e is string => typeof e === 'string'),
              });
            }
          }
        }

        const dialogOpts = {
          ...(typeof raw.title === 'string' && raw.title ? { title: raw.title } : {}),
          ...(typeof raw.defaultPath === 'string' && raw.defaultPath ? { defaultPath: raw.defaultPath } : {}),
          properties,
          ...(filters.length > 0 ? { filters } : {}),
        };
        const result =
          mainWindow && !mainWindow.isDestroyed()
            ? await dialog.showOpenDialog(mainWindow, dialogOpts)
            : await dialog.showOpenDialog(dialogOpts);
        return result.canceled ? [] : result.filePaths;
      },
      onConfirm: async (message, detail, action) => {
        const opts = {
          type: 'question' as const,
          buttons: [action, 'Cancel'],
          defaultId: 0,
          cancelId: 1,
          title: 'Halo',
          message,
          ...(detail ? { detail } : {}),
        };
        const res =
          mainWindow && !mainWindow.isDestroyed()
            ? await dialog.showMessageBox(mainWindow, opts)
            : await dialog.showMessageBox(opts);
        return res.response === 0;
      },
      onShowMessage: async (level, message, actions) => {
        if (actions.length === 0) {
          if (Notification.isSupported() && message) {
            new Notification({ title: 'Halo', body: message }).show();
          }
          return undefined;
        }
        const opts = {
          type: level,
          buttons: [...actions],
          defaultId: 0,
          title: 'Halo',
          message,
        };
        const res =
          mainWindow && !mainWindow.isDestroyed()
            ? await dialog.showMessageBox(mainWindow, opts)
            : await dialog.showMessageBox(opts);
        return actions[res.response];
      },
      onOpenProjectWindow: async (projectPath) => {
        await persistDesktopWindowState({ lastProjectPath: projectPath });
      },
      onSetKeepAwake: (active) => {
        setDesktopKeepAwake(active);
      },
    },
  });

  pendingSidecar = bridge;
  if (shutdownStarted || isQuitting) {
    pendingSidecar = null;
    void bridge.shutdown();
    return bridge;
  }
  try {
    await bridge.start();
    return bridge;
  } catch (err) {
    if (pendingSidecar === bridge) pendingSidecar = null;
    throw err;
  }
}

async function createMainWindow(): Promise<void> {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';
  const initialSymbolColor = windowState.isDark ? '#d4d8e4' : '#3f3f46';

  const win = new BrowserWindow({
    width: windowState.bounds.width,
    height: windowState.bounds.height,
    ...(windowState.bounds.x !== undefined ? { x: windowState.bounds.x } : {}),
    ...(windowState.bounds.y !== undefined ? { y: windowState.bounds.y } : {}),
    minWidth: 780,
    minHeight: 540,
    title: 'Halo',
    icon: resolveAppIcon(),
    backgroundColor: windowState.backgroundColor,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 12 } }
      : {
          titleBarOverlay: {
            color: '#00000000',
            symbolColor: initialSymbolColor,
            height: 38,
          },
        }),
    ...(isWin ? { backgroundMaterial: 'mica' as const } : {}),
    webPreferences: {
      // 沙箱化 preload 必须是 CommonJS，由 src/preload.cts 编译为 dist/preload.cjs。
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (isWin && typeof win.setBackgroundMaterial === 'function') {
    try {
      win.setBackgroundMaterial('mica');
    } catch {
      // Windows 10 等不支持 Mica 的系统静默降级为纯色背景
    }
  }

  win.once('ready-to-show', () => {
    if (windowState.maximized) {
      win.maximize();
    }
    win.show();
    win.focus();
  });

  win.on('focus', () => {
    if (sidecar) sidecar.setWindowFocused(true);
    else pendingWindowFocused = true;
  });
  win.on('blur', () => {
    if (sidecar) sidecar.setWindowFocused(false);
    else pendingWindowFocused = false;
  });
  win.on('maximize', () => {
    win.webContents.send('hd:window:maximized-changed', true);
    void persistDesktopWindowState({ maximized: true });
  });
  win.on('unmaximize', () => {
    win.webContents.send('hd:window:maximized-changed', false);
    void persistDesktopWindowState({ maximized: false });
  });

  const restrictNavigation = (event: unknown, url: unknown): void => {
    if (typeof url === 'string' && url.startsWith(`${DESKTOP_APP_ORIGIN}/`)) return;
    if (event && typeof event === 'object' && 'preventDefault' in event) {
      const prevent = (event as { preventDefault?: unknown }).preventDefault;
      if (typeof prevent === 'function') prevent.call(event);
    }
    if (typeof url === 'string' && isSafeExternalUrl(url)) {
      const protocol = new URL(url).protocol;
      if (protocol === 'http:' || protocol === 'https:') {
        void shell.openExternal(url);
      }
    }
  };
  win.webContents.on('will-navigate', (event, url) => restrictNavigation(event, url));
  win.webContents.on('will-redirect', (event, url) => restrictNavigation(event, url));

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (isSafeExternalUrl(target)) {
      void shell.openExternal(target);
    }
    return { action: 'deny' };
  });

  win.on('close', (event) => {
    void persistDesktopWindowState();
    if (!isQuitting && tray) {
      (event as { preventDefault?: () => void }).preventDefault?.();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      void nativeBrowser.destroy();
    }
  });

  mainWindow = win;
  await win.loadURL(`${DESKTOP_APP_ORIGIN}/`);
}

function setupTray(): void {
  try {
    tray = new Tray(resolveAppIcon());
    tray.setToolTip('Halo');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Show / Hide Halo', click: () => toggleMainWindow() },
        { type: 'separator' },
        {
          label: 'Quit',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ]),
    );
    tray.on('click', () => toggleMainWindow());
  } catch {
    tray = null;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // ── Webview <-> 内置 Sidecar 双向直连 IPC ──
  ipcMain.on('hd:webview-message', (event, message: unknown) => {
    if (!isTrustedIpcEvent(event)) return;
    if (message && typeof message === 'object') {
      const m = message as { type?: unknown; payload?: { path?: unknown } };
      if (m.type === 'openProject' && typeof m.payload?.path === 'string' && m.payload.path.trim()) {
        void persistDesktopWindowState({ lastProjectPath: m.payload.path.trim() });
      }
    }
    if (sidecar) {
      sidecar.sendWebviewMessage(message);
    } else if (pendingWebviewMessages.length < 256) {
      pendingWebviewMessages.push(message);
    }
  });

  ipcMain.on('hd:webview-visibility', (event, visible: unknown) => {
    if (!isTrustedIpcEvent(event)) return;
    if (sidecar) {
      sidecar.setWebviewVisible(visible === true);
    } else {
      pendingWebviewVisible = visible === true;
    }
  });

  // ── 沉浸式窗口控制与主题色同步 IPC ──
  ipcMain.handle('hd:window:is-maximized', (event) => {
    if (!isTrustedIpcEvent(event)) return false;
    return mainWindow?.isMaximized() ?? false;
  });
  ipcMain.on('hd:window:minimize', (event) => {
    if (!isTrustedIpcEvent(event)) return;
    mainWindow?.minimize();
  });
  ipcMain.on('hd:window:toggle-maximize', (event) => {
    if (!isTrustedIpcEvent(event)) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('hd:window:close', (event) => {
    if (!isTrustedIpcEvent(event)) return;
    mainWindow?.close();
  });
  ipcMain.on('hd:window:theme-overlay', (event, payload: unknown) => {
    if (!isTrustedIpcEvent(event)) return;
    if (!payload || typeof payload !== 'object') return;
    const p = payload as { isDark?: unknown; backgroundColor?: unknown; symbolColor?: unknown };
    const isDark = p.isDark === true;
    const backgroundColor = sanitizeHexColor(p.backgroundColor, isDark ? DEFAULT_DARK_BG : DEFAULT_LIGHT_BG);
    const symbolColor = sanitizeHexColor(p.symbolColor, isDark ? '#d4d8e4' : '#3f3f46');

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(backgroundColor);
      if (process.platform !== 'darwin' && typeof mainWindow.setTitleBarOverlay === 'function') {
        try {
          mainWindow.setTitleBarOverlay({
            color: '#00000000',
            symbolColor,
            height: 38,
          });
        } catch {
          // 某些平台不支持动态 titleBarOverlay 时静默忽略
        }
      }
    }
    void persistDesktopWindowState({ isDark, backgroundColor });
  });

  // ── 系统通知、外链与原生内置浏览器 IPC ──
  ipcMain.on('hd:notify', (event, payload: unknown) => {
    if (!isTrustedIpcEvent(event)) return;
    if (!Notification.isSupported() || !payload || typeof payload !== 'object') return;
    const { title, body } = payload as { title?: string; body?: string };
    new Notification({ title: title || 'Halo', body: body || '' }).show();
  });

  ipcMain.handle('hd:open-external', (event, url: unknown) => {
    if (!isTrustedIpcEvent(event)) return undefined;
    if (typeof url === 'string' && isSafeExternalUrl(url)) {
      return shell.openExternal(url);
    }
    return undefined;
  });

  ipcMain.handle('hd:browser:state', (event, tabId: unknown) => {
    if (!isTrustedIpcEvent(event)) return undefined;
    return nativeBrowser.getState(typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.handle('hd:browser:ensure', (event, rawBounds: unknown, tabId: unknown) => {
    if (!isTrustedIpcEvent(event)) return undefined;
    return nativeBrowser.ensure(sanitizeNativeBrowserBounds(rawBounds), typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.on('hd:browser:bounds', (event, rawBounds: unknown, tabId: unknown) => {
    if (!isTrustedIpcEvent(event)) return;
    const bounds = sanitizeNativeBrowserBounds(rawBounds);
    if (bounds) nativeBrowser.setBounds(bounds, typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.on('hd:browser:visible', (event, visible: unknown, tabId: unknown) => {
    if (!isTrustedIpcEvent(event)) return;
    nativeBrowser.setVisible(visible === true, typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.handle('hd:browser:still', (event, tabId: unknown) => {
    if (!isTrustedIpcEvent(event)) return undefined;
    return nativeBrowser.captureStill(typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.handle('hd:browser:destroy', (event, tabId: unknown) => {
    if (!isTrustedIpcEvent(event)) return undefined;
    return nativeBrowser.destroy(typeof tabId === 'string' ? tabId : undefined);
  });

  app.on('activate', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (sidecar && !isQuitting) {
        void createMainWindow();
      }
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  void app.whenReady().then(async () => {
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }
    windowState = await loadDesktopWindowState();
    if (shutdownStarted || isQuitting) return;
    const rawLocale = typeof app.getLocale === 'function' ? app.getLocale().toLowerCase() : 'zh';
    const locale: 'zh' | 'en' = rawLocale.startsWith('zh') ? 'zh' : 'en';

    registerDesktopProtocol(locale);
    setupTray();
    globalShortcut.register(config.globalShortcut, () => toggleMainWindow());

    const sidecarPromise = startEmbeddedSidecar(locale)
      .then((bridge) => {
        if (pendingSidecar === bridge) pendingSidecar = null;
        if (shutdownStarted || isQuitting) {
          void bridge.shutdown();
          return null;
        }
        sidecar = bridge;
        if (pendingWindowFocused !== undefined) {
          bridge.setWindowFocused(pendingWindowFocused);
          pendingWindowFocused = undefined;
        }
        if (pendingWebviewVisible !== undefined) {
          bridge.setWebviewVisible(pendingWebviewVisible);
          pendingWebviewVisible = undefined;
        }
        if (pendingWebviewMessages.length > 0) {
          const queued = pendingWebviewMessages;
          pendingWebviewMessages = [];
          for (const msg of queued) {
            bridge.sendWebviewMessage(msg);
          }
        }
        return bridge;
      })
      .catch((error) => {
        console.error('[Halo Desktop] Failed to start embedded sidecar:', error);
        return null;
      });
    await Promise.all([createMainWindow(), sidecarPromise]);
  });

  app.on('will-quit', () => {
    setDesktopKeepAwake(false);
  });

  app.on('before-quit', (event) => {
    setDesktopKeepAwake(false);
    if (shutdownStarted) return;
    shutdownStarted = true;
    isQuitting = true;
    if (event && typeof event === 'object' && 'preventDefault' in event) {
      const prevent = (event as { preventDefault?: unknown }).preventDefault;
      if (typeof prevent === 'function') prevent.call(event);
    }
    globalShortcut.unregisterAll();
    tray?.destroy();
    void (async () => {
      const timeout = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 4_000);
        timer.unref?.();
      });
      const targetSidecar = sidecar ?? pendingSidecar;
      await Promise.race([Promise.allSettled([nativeBrowser.destroy(), targetSidecar?.shutdown()]), timeout]);
      if (typeof app.exit === 'function') {
        app.exit(0);
      } else {
        app.quit();
      }
    })();
  });
}
