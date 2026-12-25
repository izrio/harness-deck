/**
 * Halo 独立桌面客户端主进程（P3-11，Electron 沉浸式无边框独立壳）：
 * - 通过本地 stdio JSON-RPC 2.0 直连内置 `sidecar.cjs`，完全独立运行，免端口、免配对、免防火墙拦截；
 * - 通过自定义离线协议 `halo-app://local/` 加载内置 Webview，毫秒级冷启动且无白屏闪烁；
 * - 采用 Windows 11 原生 `titleBarStyle: 'hidden'` + `titleBarOverlay` 融合沉浸式窗口（保留原生圆角、阴影与 Snap Layouts），
 *   并在主题切换时实时同步窗口底色与右上角控制按钮配色；macOS 同步适配 `hiddenInset` 交通灯；
 * - 提供系统托盘常驻、全局快捷键（默认 Cmd/Ctrl+Shift+H）、系统加密凭据、原生文件夹选择与窗口状态持久化。
 */
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
let quitting = false;
let windowState: DesktopWindowState = sanitizeDesktopWindowState(null);
const nativeBrowser = new NativeBrowserController(() => mainWindow);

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

async function persistDesktopWindowState(patch?: Partial<DesktopWindowState>): Promise<void> {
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
  try {
    await mkdir(config.configRoot, { recursive: true });
    await writeFile(windowStatePath, `${JSON.stringify(windowState, null, 2)}\n`, 'utf8');
  } catch {
    // 忽略窗口状态持久化失败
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
        if (!url.startsWith('https://') && !url.startsWith('http://')) return false;
        await shell.openExternal(url);
        return true;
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
    },
  });

  await bridge.start();
  return bridge;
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
    sidecar?.setWindowFocused(true);
  });
  win.on('blur', () => {
    sidecar?.setWindowFocused(false);
  });
  win.on('maximize', () => {
    win.webContents.send('hd:window:maximized-changed', true);
    void persistDesktopWindowState({ maximized: true });
  });
  win.on('unmaximize', () => {
    win.webContents.send('hd:window:maximized-changed', false);
    void persistDesktopWindowState({ maximized: false });
  });

  win.webContents.setWindowOpenHandler(({ url: target }) => {
    if (target.startsWith('https://') || target.startsWith('http://')) {
      void shell.openExternal(target);
    }
    return { action: 'deny' };
  });

  win.on('close', (event) => {
    void persistDesktopWindowState();
    if (!quitting && tray) {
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
            quitting = true;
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
  ipcMain.on('hd:webview-message', (_event, message: unknown) => {
    if (message && typeof message === 'object') {
      const m = message as { type?: unknown; payload?: { path?: unknown } };
      if (m.type === 'openProject' && typeof m.payload?.path === 'string' && m.payload.path.trim()) {
        void persistDesktopWindowState({ lastProjectPath: m.payload.path.trim() });
      }
    }
    sidecar?.sendWebviewMessage(message);
  });

  ipcMain.on('hd:webview-visibility', (_event, visible: unknown) => {
    sidecar?.setWebviewVisible(visible === true);
  });

  // ── 沉浸式窗口控制与主题色同步 IPC ──
  ipcMain.handle('hd:window:is-maximized', () => mainWindow?.isMaximized() ?? false);
  ipcMain.on('hd:window:minimize', () => mainWindow?.minimize());
  ipcMain.on('hd:window:toggle-maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('hd:window:close', () => mainWindow?.close());
  ipcMain.on('hd:window:theme-overlay', (_event, payload: unknown) => {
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
  ipcMain.on('hd:notify', (_event, payload: unknown) => {
    if (!Notification.isSupported() || !payload || typeof payload !== 'object') return;
    const { title, body } = payload as { title?: string; body?: string };
    new Notification({ title: title || 'Halo', body: body || '' }).show();
  });

  ipcMain.handle('hd:open-external', (_event, url: unknown) => {
    if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
      return shell.openExternal(url);
    }
    return undefined;
  });

  ipcMain.handle('hd:browser:state', (_event, tabId: unknown) =>
    nativeBrowser.getState(typeof tabId === 'string' ? tabId : undefined),
  );
  ipcMain.handle('hd:browser:ensure', (_event, rawBounds: unknown, tabId: unknown) =>
    nativeBrowser.ensure(sanitizeNativeBrowserBounds(rawBounds), typeof tabId === 'string' ? tabId : undefined),
  );
  ipcMain.on('hd:browser:bounds', (_event, rawBounds: unknown, tabId: unknown) => {
    const bounds = sanitizeNativeBrowserBounds(rawBounds);
    if (bounds) nativeBrowser.setBounds(bounds, typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.on('hd:browser:visible', (_event, visible: unknown, tabId: unknown) => {
    nativeBrowser.setVisible(visible === true, typeof tabId === 'string' ? tabId : undefined);
  });
  ipcMain.handle('hd:browser:still', (_event, tabId: unknown) =>
    nativeBrowser.captureStill(typeof tabId === 'string' ? tabId : undefined),
  );
  ipcMain.handle('hd:browser:destroy', (_event, tabId: unknown) =>
    nativeBrowser.destroy(typeof tabId === 'string' ? tabId : undefined),
  );

  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    windowState = await loadDesktopWindowState();
    const rawLocale = typeof app.getLocale === 'function' ? app.getLocale().toLowerCase() : 'zh';
    const locale: 'zh' | 'en' = rawLocale.startsWith('zh') ? 'zh' : 'en';

    registerDesktopProtocol(locale);
    setupTray();
    globalShortcut.register(config.globalShortcut, () => toggleMainWindow());

    sidecar = await startEmbeddedSidecar(locale);
    await createMainWindow();
  });

  app.on('before-quit', () => {
    quitting = true;
    globalShortcut.unregisterAll();
    tray?.destroy();
    void nativeBrowser.destroy();
    void sidecar?.shutdown();
  });
}
