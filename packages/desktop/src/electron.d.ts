/**
 * 轻量 Electron 类型声明（无需在 CI 里下载 150MB 二进制即可完整完成严格类型检查）。
 */
declare namespace NodeJS {
  interface Process {
    /** Electron 打包后指向安装包 resources 目录（@types/node 未声明）。 */
    resourcesPath: string;
  }
}

declare module 'electron' {
  export interface Rectangle {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  export interface NativeImage {
    toDataURL(): string;
    toJPEG(quality: number): Buffer;
    isEmpty(): boolean;
  }

  export interface Debugger {
    attach(protocolVersion?: string): void;
    detach(): void;
    isAttached(): boolean;
    sendCommand(method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
    on(event: 'message', listener: (event: unknown, method: string, params: Record<string, unknown>) => void): this;
    on(event: 'detach', listener: (event: unknown, reason: string) => void): this;
    removeListener(event: string, listener: (...args: unknown[]) => void): this;
  }

  export interface WebContents {
    readonly debugger: Debugger;
    loadURL(url: string): Promise<void>;
    getURL(): string;
    isDestroyed(): boolean;
    close(opts?: { waitForBeforeUnload?: boolean }): void;
    setZoomFactor(factor: number): void;
    getZoomFactor(): number;
    capturePage(rect?: Rectangle): Promise<NativeImage>;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void;
    send(channel: string, ...args: unknown[]): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }

  export class View {
    addChildView(view: View, index?: number): void;
    removeChildView(view: View): void;
    setBounds(bounds: Rectangle): void;
    getBounds(): Rectangle;
    setVisible(visible: boolean): void;
    getVisible(): boolean;
    setBackgroundColor(color: string): void;
  }

  export interface WebContentsViewConstructorOptions {
    webPreferences?: {
      partition?: string;
      preload?: string;
      contextIsolation?: boolean;
      nodeIntegration?: boolean;
      sandbox?: boolean;
      webSecurity?: boolean;
      focusOnNavigation?: boolean;
    };
  }

  export class WebContentsView extends View {
    constructor(options?: WebContentsViewConstructorOptions);
    readonly webContents: WebContents;
  }

  export interface TitleBarOverlayOptions {
    color?: string;
    symbolColor?: string;
    height?: number;
  }

  export interface BrowserWindowOptions {
    width?: number;
    height?: number;
    x?: number;
    y?: number;
    minWidth?: number;
    minHeight?: number;
    title?: string;
    icon?: unknown;
    backgroundColor?: string;
    show?: boolean;
    autoHideMenuBar?: boolean;
    titleBarStyle?: 'default' | 'hidden' | 'hiddenInset' | 'customButtonsOnHover';
    titleBarOverlay?: boolean | TitleBarOverlayOptions;
    trafficLightPosition?: { x: number; y: number };
    backgroundMaterial?: 'auto' | 'none' | 'mica' | 'acrylic' | 'tabbed';
    webPreferences?: {
      preload?: string;
      contextIsolation?: boolean;
      nodeIntegration?: boolean;
      sandbox?: boolean;
    };
  }

  export class BrowserWindow {
    constructor(options?: BrowserWindowOptions);
    readonly contentView: View;
    readonly webContents: WebContents;
    loadURL(url: string): Promise<void>;
    show(): void;
    hide(): void;
    focus(): void;
    minimize(): void;
    maximize(): void;
    unmaximize(): void;
    close(): void;
    isVisible(): boolean;
    isMinimized(): boolean;
    isMaximized(): boolean;
    isDestroyed(): boolean;
    isFocused(): boolean;
    restore(): void;
    getBounds(): Rectangle;
    setBackgroundColor(color: string): void;
    setTitleBarOverlay?(options: TitleBarOverlayOptions): void;
    setBackgroundMaterial?(material: 'auto' | 'none' | 'mica' | 'acrylic' | 'tabbed'): void;
    on(event: string, listener: (...args: unknown[]) => void): this;
    once(event: string, listener: (...args: unknown[]) => void): this;
  }

  export class Tray {
    constructor(icon: unknown);
    setToolTip(tip: string): void;
    setContextMenu(menu: unknown): void;
    on(event: string, listener: () => void): this;
    destroy(): void;
  }

  export class Notification {
    constructor(options: { title: string; body: string });
    static isSupported(): boolean;
    show(): void;
  }

  export const Menu: {
    buildFromTemplate(template: readonly Record<string, unknown>[]): unknown;
    setApplicationMenu(menu: unknown): void;
  };

  export const nativeImage: {
    createEmpty(): NativeImage;
    createFromPath(path: string): NativeImage;
    createFromDataURL(url: string): NativeImage;
  };

  export interface OpenDialogOptions {
    title?: string;
    defaultPath?: string;
    properties?: readonly (
      | 'openFile'
      | 'openDirectory'
      | 'multiSelections'
      | 'showHiddenFiles'
      | 'createDirectory'
      | 'promptToCreate'
    )[];
    filters?: readonly { name: string; extensions: string[] }[];
  }

  export interface OpenDialogReturnValue {
    canceled: boolean;
    filePaths: string[];
  }

  export interface MessageBoxOptions {
    type?: 'none' | 'info' | 'error' | 'question' | 'warning';
    buttons?: string[];
    defaultId?: number;
    cancelId?: number;
    title?: string;
    message: string;
    detail?: string;
  }

  export interface MessageBoxReturnValue {
    response: number;
    checkboxChecked?: boolean;
  }

  export const dialog: {
    showOpenDialog(win: BrowserWindow, options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
    showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
    showMessageBox(win: BrowserWindow, options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
    showMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
  };

  export const clipboard: {
    writeText(text: string): void;
    readText(): string;
  };

  export const safeStorage: {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
  };

  export interface CustomScheme {
    scheme: string;
    privileges?: {
      standard?: boolean;
      secure?: boolean;
      bypassCSP?: boolean;
      allowServiceWorkers?: boolean;
      supportFetchAPI?: boolean;
      corsEnabled?: boolean;
      stream?: boolean;
    };
  }

  export const protocol: {
    registerSchemesAsPrivileged(customSchemes: CustomScheme[]): void;
    handle(scheme: string, handler: (request: Request) => Response | Promise<Response>): void;
  };

  export const app: {
    isPackaged: boolean;
    whenReady(): Promise<void>;
    quit(): void;
    exit?(code?: number): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    getPath(name: string): string;
    getLocale(): string;
    getVersion(): string;
    requestSingleInstanceLock(): boolean;
  };

  export const globalShortcut: {
    register(accelerator: string, callback: () => void): boolean;
    unregisterAll(): void;
  };

  export const ipcMain: {
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
  };

  export const shell: {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<string>;
  };

  export const powerSaveBlocker: {
    start(type: 'prevent-app-suspension' | 'prevent-display-sleep'): number;
    stop(id: number): void;
    isStarted(id: number): boolean;
  };

  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: Record<string, unknown>): void;
  };

  export const ipcRenderer: {
    send(channel: string, ...args: unknown[]): void;
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
    removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  };
}
