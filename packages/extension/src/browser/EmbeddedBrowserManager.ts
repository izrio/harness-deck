/**
 * 宿主内置浏览器管理器（EmbeddedBrowserManager）：
 * - 基于真实 Chromium / Chrome / Edge + Chrome DevTools Protocol (CDP)，无 X-Frame-Options / 跨域限制；
 * - 向 Webview 实时推送 `Page.startScreencast` JPEG 画面，并把用户的鼠标/滚轮/键盘事件原样透传给浏览器；
 * - 向内置 MCP Server 暴露高可靠 AI 自动化原语（navigate / snapshot / click / type / press_key / scroll / screenshot / evaluate / console / wait），
 *   让用户与 AI 共享同一个实时可见、可交互的浏览器会话。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import type {
  BrowserAiActionView,
  BrowserConsoleEntry,
  BrowserConsoleProperty,
  BrowserDomElement,
  BrowserDomTreeNode,
  BrowserState,
  BrowserStatus,
  BrowserViewportPreset,
} from '@harness-deck/shared';
import { CdpClient } from './CdpClient.ts';
import { resolveWslWindowsSpawnSpec } from '../runtime/wsl.ts';
import {
  buildChromiumLaunchArgs,
  discoverBrowserExecutable,
  discoverBrowserExecutableAsync,
  formatChromiumEarlyExitError,
  isChromiumProfileInUseExit,
  normalizeBrowserUrl,
  resolveChromiumUserDataDir,
  selectDebuggablePageTarget,
  type CdpTargetDescriptor,
} from './browserDiscovery.ts';
import {
  Utf8LineChunkDecoder,
  WslCdpBridgeSocket,
  findWslPowerShell,
} from './wslCdpBridge.ts';
import {
  ScreencastPipeline,
  type BrowserFramePayload,
} from './screencastPipeline.ts';
import {
  BrowserInputController,
  type BrowserKeyInput,
  type BrowserMouseInput,
} from './browserInput.ts';
import {
  BrowserDomInspector,
  type BrowserSelectedElementSummary,
} from './browserDomInspector.ts';
import { BrowserDevtools } from './browserDevtools.ts';
import {
  BrowserAiActions,
  type BrowserPageSnapshot,
  type BrowserSnapshotElement,
} from './browserAiActions.ts';

export {
  buildChromiumLaunchArgs,
  discoverBrowserExecutable,
  discoverBrowserExecutableAsync,
  formatChromiumEarlyExitError,
  isChromiumProfileInUseExit,
  normalizeBrowserUrl,
  resolveChromiumUserDataDir,
  selectDebuggablePageTarget,
  Utf8LineChunkDecoder,
  WslCdpBridgeSocket,
};
export type {
  BrowserFramePayload,
  BrowserKeyInput,
  BrowserMouseInput,
  BrowserPageSnapshot,
  BrowserSelectedElementSummary,
  BrowserSnapshotElement,
};

const DEFAULT_WIDTH = 1024;
const DEFAULT_HEIGHT = 720;
const DEFAULT_DEVICE_SCALE_FACTOR = 2;

export interface EmbeddedBrowserManagerOptions {
  readonly tabId?: string;
  readonly storageRoot: string;
  readonly onStateChange: (state: BrowserState) => void;
  readonly onFrame: (frame: BrowserFramePayload) => void;
  readonly onAiActivity?: (action: BrowserAiActionView) => void;
  readonly onAiEnabledChange?: (enabled: boolean) => void;
  readonly configuredExecutablePath?: () => string | undefined;
  readonly initialAiEnabled?: boolean;
  readonly log?: (line: string) => void;
}

export class EmbeddedBrowserManager {
  private status: BrowserStatus = 'stopped';
  private url = 'about:blank';
  private title = '';
  private loading = false;
  private canGoBack = false;
  private canGoForward = false;
  private viewportWidth = DEFAULT_WIDTH;
  private viewportHeight = DEFAULT_HEIGHT;
  private deviceScaleFactor = DEFAULT_DEVICE_SCALE_FACTOR;
  private viewportPreset: BrowserViewportPreset = 'responsive';
  private aiEnabled: boolean;
  private mcpUrl?: string;
  private cdpUrl?: string;
  private ownerSession?: string;
  private executablePath?: string;
  private detectedExecutable?: string;
  private executableProbed = false;
  private executableProbeGen = 0;
  private executableProbePromise?: Promise<string | undefined>;
  private lastAiAction?: BrowserAiActionView;
  private lastCommittedFrameUrl = 'about:blank';
  private error?: string;

  private child?: ChildProcess;
  private client?: CdpClient;
  private usingWslBridge = false;
  private screencastDisabled = false;
  private navigationSeq = 0;
  private pageGeneration = 0;
  private launching?: Promise<BrowserState>;
  private disposed = false;

  private readonly screencast: ScreencastPipeline;
  private readonly input: BrowserInputController;
  private readonly domInspector: BrowserDomInspector;
  private readonly devtools: BrowserDevtools;
  private readonly aiActions: BrowserAiActions;

  constructor(private readonly options: EmbeddedBrowserManagerOptions) {
    this.aiEnabled = options.initialAiEnabled ?? true;
    // Lazy async browser discovery avoids synchronous `which`/fs probing during extension activation.

    this.screencast = new ScreencastPipeline({
      getClient: () => this.client,
      isRunning: () => this.status === 'running',
      isDisposed: () => this.disposed,
      isDisabled: () => this.screencastDisabled,
      isUsingWslBridge: () => this.usingWslBridge,
      getViewport: () => ({
        width: this.viewportWidth,
        height: this.viewportHeight,
        deviceScaleFactor: this.deviceScaleFactor,
      }),
      applyViewportMetrics: (client) => this.applyViewportMetrics(client),
      onFrame: (frame) => this.options.onFrame(frame),
    });

    this.input = new BrowserInputController({
      getClient: () => this.client,
      getViewport: () => ({ width: this.viewportWidth, height: this.viewportHeight }),
      captureQuickFrame: (format) => this.screencast.captureQuickFrame(format),
    });

    this.domInspector = new BrowserDomInspector({
      getClient: () => this.client,
      getUrl: () => this.url,
      getViewport: () => ({ width: this.viewportWidth, height: this.viewportHeight }),
      captureQuickFrame: (format) => this.screencast.captureQuickFrame(format),
    });

    this.devtools = new BrowserDevtools({
      getClient: () => this.client,
      isDisposed: () => this.disposed,
      emitState: () => this.emitState(),
      scheduleCrispFrame: (delayMs) => this.screencast.scheduleCrispFrame(delayMs),
      domInspector: this.domInspector,
    });

    this.aiActions = new BrowserAiActions({
      ensureRunning: (url) => this.ensureRunning(url),
      requireClient: () => this.requireClient(),
      getClient: () => this.client,
      isRunning: () => this.status === 'running',
      getUrl: () => this.url,
      getTitle: () => this.title,
      setPageIdentity: (nextUrl, nextTitle) => {
        this.url = nextUrl || this.url;
        this.title = nextTitle || this.title;
        this.emitState();
      },
      getViewport: () => ({ width: this.viewportWidth, height: this.viewportHeight }),
      navigate: (url) => this.navigate(url),
      syncNavigationState: () => this.syncNavigationState(),
      dispatchMouse: (input) => this.input.dispatchMouse(input),
      dispatchKey: (input) => this.input.dispatchKey(input),
      recordAiAction: (tool, summary, x, y) => this.recordAiAction(tool, summary, x, y),
      domInspector: this.domInspector,
      devtools: this.devtools,
    });
  }

  getState(): BrowserState {
    return {
      ...(this.options.tabId ? { tabId: this.options.tabId } : {}),
      ...(this.ownerSession ? { ownerSession: this.ownerSession } : {}),
      status: this.status,
      url: this.url,
      title: this.title,
      loading: this.loading,
      canGoBack: this.canGoBack,
      canGoForward: this.canGoForward,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
      viewportPreset: this.viewportPreset,
      aiEnabled: this.aiEnabled,
      ...(this.mcpUrl ? { mcpUrl: this.mcpUrl } : {}),
      ...(this.cdpUrl ? { cdpUrl: this.cdpUrl } : {}),
      ...(this.executablePath ? { executablePath: this.executablePath } : {}),
      ...(this.detectedExecutable ? { detectedExecutable: this.detectedExecutable } : {}),
      ...(this.lastAiAction ? { lastAiAction: this.lastAiAction } : {}),
      consoleLogs: this.devtools.getConsoleLogs(),
      preserveConsoleLog: this.devtools.getPreserveConsoleLog(),
      networkRequests: this.devtools.getNetworkRequests(),
      pageGeneration: this.pageGeneration,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  getLastFrame(): BrowserFramePayload | undefined {
    return this.screencast.getLastFrame();
  }

  /** Webview 完成一帧渲染后的背压回执：立即释放下一帧并通知 Chromium 继续推流。 */
  ackFrame(timestamp?: number): void {
    this.screencast.ackFrame(timestamp);
  }

  isAiEnabled(): boolean {
    return this.aiEnabled;
  }

  setAiEnabled(enabled: boolean): void {
    if (this.aiEnabled === enabled) return;
    this.aiEnabled = enabled;
    this.emitState();
    this.options.onAiEnabledChange?.(enabled);
  }

  setMcpUrl(url: string | undefined): void {
    if (this.mcpUrl === url) return;
    this.mcpUrl = url;
    this.emitState();
  }

  getOwnerSession(): string | undefined {
    return this.ownerSession;
  }

  setOwnerSession(session: string | undefined): void {
    if (this.ownerSession === session) return;
    this.ownerSession = session;
    this.emitState();
  }

  // ---- DevTools & DOM 检查器委托 ----

  setConsoleOptions(options: { readonly preserveLog: boolean }): void {
    this.devtools.setConsoleOptions(options);
  }

  clearConsole(): void {
    this.devtools.clearConsole();
  }

  clearNetwork(): void {
    this.devtools.clearNetwork();
  }

  getNetworkBody(requestId: string): Promise<{
    readonly requestId: string;
    readonly body?: string;
    readonly base64Encoded?: boolean;
    readonly error?: string;
  }> {
    return this.devtools.getNetworkBody(requestId);
  }

  clearSelectedElement(): void {
    this.domInspector.clearSelectedElement();
  }

  getSelectedElement(): BrowserDomElement | undefined {
    return this.domInspector.getSelectedElement();
  }

  getSelectedElementSummary(): BrowserSelectedElementSummary | undefined {
    return this.domInspector.getSelectedElementSummary();
  }

  inspectAt(x: number, y: number, includeDetail = true): Promise<BrowserDomElement | undefined> {
    return this.domInspector.inspectAt(x, y, includeDetail);
  }

  selectElement(selector: string, scrollIntoView = false, implicit = false): Promise<BrowserDomElement | undefined> {
    return this.domInspector.selectElement(selector, scrollIntoView, implicit);
  }

  hoverElement(selector?: string): Promise<BrowserDomElement | undefined> {
    return this.domInspector.hoverElement(selector);
  }

  getDomChildren(selector: string): Promise<{ readonly children: readonly BrowserDomTreeNode[]; readonly hasMore: boolean }> {
    return this.domInspector.getDomChildren(selector);
  }

  deleteElement(selector: string): Promise<BrowserDomElement | undefined> {
    return this.domInspector.deleteElement(selector);
  }

  searchDom(query: string): Promise<BrowserDomElement | undefined> {
    return this.domInspector.searchDom(query);
  }

  findInPage(params: {
    readonly query: string;
    readonly caseSensitive?: boolean;
    readonly direction?: 'next' | 'prev';
    readonly clear?: boolean;
  }): Promise<{ readonly query: string; readonly activeIndex: number; readonly total: number }> {
    return this.domInspector.findInPage(params);
  }

  editElementStyle(selector: string, property: string, value: string): Promise<BrowserDomElement | undefined> {
    return this.domInspector.editElementStyle(selector, property, value);
  }

  evalConsole(expression: string, selectedSelector?: string): Promise<void> {
    return this.devtools.evalConsole(expression, selectedSelector);
  }

  getConsoleObject(objectId: string): Promise<{
    readonly objectId: string;
    readonly properties?: readonly BrowserConsoleProperty[];
    readonly error?: string;
  }> {
    return this.devtools.getConsoleObject(objectId);
  }

  completeConsole(
    expression: string,
    selectedSelector?: string,
  ): Promise<{ readonly prefix: string; readonly items: readonly string[] }> {
    return this.devtools.completeConsole(expression, selectedSelector);
  }

  // ---- 生命周期 ----

  /** Lazily probe the local Chromium executable without blocking startup. */
  async refreshAvailable(force = false): Promise<string | undefined> {
    if (this.executableProbed && !force) {
      return this.detectedExecutable;
    }
    if (this.executableProbePromise && !force) {
      return this.executableProbePromise;
    }
    const gen = ++this.executableProbeGen;
    const probe = discoverBrowserExecutableAsync({
      configuredPath: this.options.configuredExecutablePath?.(),
      force,
    })
      .then((found) => {
        if (this.executableProbeGen !== gen) {
          return this.detectedExecutable;
        }
        const changed = found !== this.detectedExecutable;
        this.detectedExecutable = found;
        this.executableProbed = true;
        if (changed && !this.disposed) {
          this.emitState();
        }
        return found;
      })
      .finally(() => {
        if (this.executableProbePromise === probe) {
          this.executableProbePromise = undefined;
        }
      });
    this.executableProbePromise = probe;
    return probe;
  }

  async ensureRunning(url?: string): Promise<void> {
    if (this.status === 'running' && this.client?.connected) {
      return;
    }
    const next = await this.launch(url ? { url } : undefined);
    if (next.status !== 'running' || !this.client?.connected) {
      throw new Error(next.error || 'Failed to launch embedded browser');
    }
  }

  async launch(params?: {
    readonly url?: string;
    readonly cdpUrl?: string;
    readonly executablePath?: string;
    readonly width?: number;
    readonly height?: number;
    readonly deviceScaleFactor?: number;
    readonly disableScreencast?: boolean;
  }): Promise<BrowserState> {
    if (this.launching) {
      const state = await this.launching;
      if (params?.url?.trim() && this.status === 'running' && this.client?.connected) {
        const nextUrl = normalizeBrowserUrl(params.url);
        if (nextUrl !== this.url) {
          await this.navigate(nextUrl).catch(() => undefined);
          return this.getState();
        }
      }
      return state;
    }
    this.launching = this.doLaunch(params).finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  async stop(): Promise<void> {
    this.error = undefined;
    await this.stopInternal(true);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopInternal(false);
  }

  // ---- 导航与视口 ----

  async navigate(rawUrl: string): Promise<{ readonly url: string; readonly title: string }> {
    const normalized = normalizeBrowserUrl(rawUrl);
    await this.ensureRunning();
    const client = this.requireClient();
    const navSeq = ++this.navigationSeq;
    const prevUrl = this.url;

    this.loading = true;
    this.url = normalized;
    this.error = undefined;
    this.emitState();

    const loadWait = this.waitForLoadEvent(client, 15_000);
    try {
      const navResult = await client.send<{ frameId?: string; loaderId?: string; errorText?: string }>(
        'Page.navigate',
        { url: normalized },
      );
      if (navResult.errorText) {
        loadWait.cancel();
        await this.screencast.captureQuickFrame('png');
        throw new Error(`Navigation failed: ${navResult.errorText}`);
      }
      if (!navResult.loaderId) {
        // 同文档导航（如仅切换 #hash 或重复提交相同地址）：Chrome 不会触发 loadEventFired，避免白等 15 秒
        if (normalized === prevUrl) {
          await client.send('Page.reload', { ignoreCache: false });
          await loadWait.promise;
        } else {
          loadWait.cancel();
          await this.sleep(60);
        }
      } else {
        await loadWait.promise;
      }
      if (navSeq !== this.navigationSeq) {
        return { url: this.url, title: this.title };
      }
      await this.syncNavigationState();
      // 跨域导航在 Chromium --headless=new 下会切换 RenderFrameHost，重新挂载 screencast 防止画面卡死在旧页面
      await this.screencast.restartScreencast(client);
      await this.screencast.captureQuickFrame('png');
      this.screencast.scheduleCrispFrame(350);
      return { url: this.url, title: this.title };
    } catch (error) {
      loadWait.cancel();
      if (navSeq === this.navigationSeq) {
        this.loading = false;
        this.error = error instanceof Error ? error.message : String(error);
        this.emitState();
      }
      throw error;
    }
  }

  async goBack(): Promise<{ readonly url: string; readonly title: string }> {
    return this.navigateHistory(-1);
  }

  async goForward(): Promise<{ readonly url: string; readonly title: string }> {
    return this.navigateHistory(1);
  }

  async reload(): Promise<{ readonly url: string; readonly title: string }> {
    const client = this.requireClient();
    if (this.error && this.url && this.url !== 'about:blank') {
      return this.navigate(this.url);
    }
    this.loading = true;
    this.error = undefined;
    this.domInspector.resetSelectedElementState();
    this.pageGeneration += 1;
    this.emitState();
    const loadWait = this.waitForLoadEvent(client, 15_000);
    try {
      await client.send('Page.reload', { ignoreCache: false });
      await loadWait.promise;
    } finally {
      loadWait.cancel();
    }
    await this.syncNavigationState();
    await this.screencast.restartScreencast(client);
    await this.screencast.captureQuickFrame('png');
    this.screencast.scheduleCrispFrame(300);
    return { url: this.url, title: this.title };
  }

  async resize(
    width: number,
    height: number,
    preset?: BrowserViewportPreset,
    deviceScaleFactor?: number,
  ): Promise<void> {
    const nextW = Math.max(320, Math.min(2_560, Math.round(width)));
    const nextH = Math.max(240, Math.min(2_000, Math.round(height)));
    const nextPreset = preset ?? this.viewportPreset;
    const nextDpr = deviceScaleFactor !== undefined ? this.clampDeviceScaleFactor(deviceScaleFactor) : this.deviceScaleFactor;
    if (
      nextW === this.viewportWidth &&
      nextH === this.viewportHeight &&
      nextPreset === this.viewportPreset &&
      nextDpr === this.deviceScaleFactor
    ) {
      return;
    }
    this.viewportWidth = nextW;
    this.viewportHeight = nextH;
    this.viewportPreset = nextPreset;
    this.deviceScaleFactor = nextDpr;
    this.emitState();

    if (!this.client?.connected) return;
    try {
      await this.screencast.restartScreencast(this.client);
      await this.screencast.captureQuickFrame('png');
    } catch {
      // ignore transient resize errors
    }
  }

  // ---- 鼠标 / 键盘 / 剪贴板委托 ----

  dispatchMouse(input: BrowserMouseInput): Promise<void> {
    return this.input.dispatchMouse(input);
  }

  copySelection(cut = false): Promise<string> {
    return this.input.copySelection(cut);
  }

  pasteText(text: string): Promise<void> {
    return this.input.pasteText(text);
  }

  selectAll(): Promise<void> {
    return this.input.selectAll();
  }

  dispatchKey(input: BrowserKeyInput): Promise<void> {
    return this.input.dispatchKey(input);
  }

  // ---- AI 自动化原语委托 ----

  aiNavigate(url: string): Promise<{ readonly url: string; readonly title: string }> {
    return this.aiActions.aiNavigate(url);
  }

  aiSnapshot(maxElements = 60): Promise<BrowserPageSnapshot> {
    return this.aiActions.aiSnapshot(maxElements);
  }

  aiGetSelectedElement(): Promise<Record<string, unknown>> {
    return this.aiActions.aiGetSelectedElement();
  }

  aiClick(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly x?: number;
    readonly y?: number;
    readonly button?: 'left' | 'middle' | 'right';
    readonly doubleClick?: boolean;
  }): Promise<{ readonly x: number; readonly y: number; readonly label?: string }> {
    return this.aiActions.aiClick(args);
  }

  aiType(args: {
    readonly ref?: string;
    readonly selector?: string;
    readonly text: string;
    readonly clear?: boolean;
    readonly submit?: boolean;
  }): Promise<{ readonly typed: number }> {
    return this.aiActions.aiType(args);
  }

  aiPressKey(args: { readonly key: string; readonly modifiers?: number }): Promise<void> {
    return this.aiActions.aiPressKey(args);
  }

  aiScroll(args: {
    readonly deltaY?: number;
    readonly deltaX?: number;
    readonly x?: number;
    readonly y?: number;
    readonly selector?: string;
  }): Promise<void> {
    return this.aiActions.aiScroll(args);
  }

  aiScreenshot(args?: { readonly fullPage?: boolean }): Promise<{
    readonly data: string;
    readonly mimeType: 'image/png';
    readonly url: string;
    readonly title: string;
    readonly width: number;
    readonly height: number;
  }> {
    return this.aiActions.aiScreenshot(args);
  }

  captureElementScreenshot(rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }): Promise<{ readonly data: string; readonly mediaType: 'image/png' } | undefined> {
    return this.aiActions.captureElementScreenshot(rect);
  }

  aiEvaluate(expression: string): Promise<{ readonly value?: unknown; readonly error?: string }> {
    return this.aiActions.aiEvaluate(expression);
  }

  aiConsole(args?: { readonly limit?: number; readonly level?: string }): readonly BrowserConsoleEntry[] {
    return this.aiActions.aiConsole(args);
  }

  aiWait(args: {
    readonly ms?: number;
    readonly selector?: string;
    readonly text?: string;
    readonly timeoutMs?: number;
  }): Promise<{ readonly matched: boolean }> {
    return this.aiActions.aiWait(args);
  }

  // ---- 内部实现 ----

  private clampDeviceScaleFactor(raw?: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return this.deviceScaleFactor;
    return Math.round(Math.max(1, Math.min(3, raw)) * 100) / 100;
  }

  private async doLaunch(params?: {
    readonly url?: string;
    readonly cdpUrl?: string;
    readonly executablePath?: string;
    readonly width?: number;
    readonly height?: number;
    readonly deviceScaleFactor?: number;
    readonly disableScreencast?: boolean;
  }): Promise<BrowserState> {
    await this.stopInternal(false);

    if (params?.width) this.viewportWidth = Math.max(320, Math.min(2_560, Math.round(params.width)));
    if (params?.height) this.viewportHeight = Math.max(240, Math.min(2_000, Math.round(params.height)));
    if (params?.deviceScaleFactor !== undefined) {
      this.deviceScaleFactor = this.clampDeviceScaleFactor(params.deviceScaleFactor);
    }
    this.screencastDisabled = params?.disableScreencast === true;

    let targetUrl = 'about:blank';
    if (params?.url?.trim()) {
      try {
        targetUrl = normalizeBrowserUrl(params.url);
      } catch (err) {
        this.status = 'error';
        this.error = err instanceof Error ? err.message : String(err);
        this.emitState();
        return this.getState();
      }
    }

    this.status = 'starting';
    this.error = undefined;
    this.loading = true;
    this.emitState();

    try {
      let cdpHttpOrigin: string;
      let launchedWslWinExe = false;
      const requestedCdp = params?.cdpUrl?.trim();

      if (requestedCdp) {
        cdpHttpOrigin = requestedCdp.replace(/\/+$/u, '');
        this.executablePath = cdpHttpOrigin;
      } else {
        const execPath = await discoverBrowserExecutableAsync({
          configuredPath: params?.executablePath?.trim() || this.options.configuredExecutablePath?.(),
        });
        this.executableProbeGen += 1;
        this.detectedExecutable = execPath;
        this.executableProbed = true;
        if (!execPath) {
          throw new Error(
            '未检测到本地 Chrome / Edge / Chromium 浏览器。请在连接设置中指定浏览器路径，或连接到已开启 --remote-debugging-port 的 CDP 地址。',
          );
        }
        this.executablePath = execPath;
        launchedWslWinExe = process.platform === 'linux' && /\.exe$/iu.test(execPath);
        cdpHttpOrigin = await this.spawnChromium(execPath);
      }

      const client = await this.connectCdpClient(cdpHttpOrigin, launchedWslWinExe);
      this.client = client;
      this.cdpUrl = cdpHttpOrigin;

      client.onClose(() => {
        if (this.client !== client) return;
        this.client = undefined;
        if (!this.disposed && this.status !== 'stopped') {
          this.status = 'stopped';
          this.loading = false;
          this.cdpUrl = undefined;
          this.emitState();
        }
      });

      this.wireCdpEvents(client);

      await Promise.all([
        client.send('Page.enable'),
        client.send('Runtime.enable'),
        client.send('Log.enable').catch(() => undefined),
        client.send('Network.enable').catch(() => undefined),
        this.applyViewportMetrics(client),
      ]);

      await this.screencast.startScreencast(client);

      this.status = 'running';
      this.loading = false;
      this.error = undefined;
      this.emitState();

      if (targetUrl !== 'about:blank') {
        try {
          await this.navigate(targetUrl);
        } catch (navError) {
          if (!this.client?.connected) {
            throw navError;
          }
          // 浏览器进程与 CDP 已成功就绪；初始页面导航失败（如本地端口尚未启动）仅记录页面错误，不终止浏览器实例
          this.options.log?.(
            `EmbeddedBrowser initial navigation failed: ${navError instanceof Error ? navError.message : String(navError)}`,
          );
          await this.syncNavigationState();
          if (!this.screencast.getLastFrame()) {
            await this.screencast.captureQuickFrame('png');
          }
        }
      } else {
        await this.syncNavigationState();
        await this.screencast.captureQuickFrame('png');
      }

      return this.getState();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.log?.(`EmbeddedBrowser launch failed: ${msg}`);
      await this.stopInternal(false);
      this.status = 'error';
      this.error = msg;
      this.loading = false;
      this.emitState();
      return this.getState();
    }
  }

  private async stopInternal(emit: boolean): Promise<void> {
    this.screencast.reset();
    this.input.reset();
    this.domInspector.resetSession();
    this.devtools.cancelPendingEmits();
    this.usingWslBridge = false;
    this.screencastDisabled = false;

    const client = this.client;
    this.client = undefined;
    const child = this.child;
    this.child = undefined;
    if (client) {
      try {
        await client.send('Page.stopScreencast', undefined, 1_000).catch(() => undefined);
        // 由我们拉起的浏览器进程（尤其是 WSL2 下的 Windows Chrome）先通过 CDP 优雅关闭，确保立即释放 NTFS profile 锁
        if (child) {
          await client.send('Browser.close', undefined, 1_000).catch(() => undefined);
        }
      } catch {
        // ignore
      }
      client.close();
    }

    if (child) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        await this.waitForChildExit(child, 2_000);
      }
    }

    this.status = 'stopped';
    this.loading = false;
    this.cdpUrl = undefined;
    this.screencast.clearLastFrame();
    this.pageGeneration += 1;
    if (emit && !this.disposed) {
      this.emitState();
    }
  }

  private waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let done = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(hardTimer);
        if (killTimer) clearTimeout(killTimer);
        child.off('exit', finish);
        child.off('close', finish);
        resolve();
      };
      child.once('exit', finish);
      child.once('close', finish);
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, Math.max(200, Math.floor(timeoutMs * 0.7)));
      killTimer.unref?.();
      const hardTimer = setTimeout(finish, timeoutMs);
      hardTimer.unref?.();
    });
  }

  private async navigateHistory(delta: -1 | 1): Promise<{ readonly url: string; readonly title: string }> {
    const client = this.requireClient();
    const history = await client.send<{
      currentIndex: number;
      entries: readonly { id: number; url: string; title: string }[];
    }>('Page.getNavigationHistory');
    const targetIndex = history.currentIndex + delta;
    if (targetIndex >= 0 && targetIndex < history.entries.length) {
      const target = history.entries[targetIndex];
      if (target) {
        this.loading = true;
        this.emitState();
        const loadWait = this.waitForLoadEvent(client, 10_000);
        try {
          await client.send('Page.navigateToHistoryEntry', { entryId: target.id });
          await loadWait.promise;
        } finally {
          loadWait.cancel();
        }
        await this.syncNavigationState();
        await this.screencast.restartScreencast(client);
        await this.screencast.captureQuickFrame('png');
        this.screencast.scheduleCrispFrame(300);
      }
    }
    return { url: this.url, title: this.title };
  }

  private requireClient(): CdpClient {
    if (!this.client?.connected) {
      throw new Error('Embedded browser is not running');
    }
    return this.client;
  }

  private recordAiAction(tool: string, summary: string, x?: number, y?: number): void {
    const action: BrowserAiActionView = {
      tool,
      summary,
      at: Date.now(),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
    };
    this.lastAiAction = action;
    this.emitState();
    this.options.onAiActivity?.(action);
  }

  private async spawnChromium(execPath: string): Promise<string> {
    // 多个 IDE 窗口共用同一 globalStorage 时，主配置目录可能已被另一窗口的浏览器进程占用（Chromium code=21）。
    // 优先使用主配置目录以保留登录态；若被锁则自动依次回退到独立槽位配置目录，避免多窗口互相阻塞。
    const profileSuffixes: readonly (string | undefined)[] = [
      undefined,
      'slot-2',
      'slot-3',
      'slot-4',
      'slot-5',
      `run-${process.pid}-${Date.now().toString(36)}`,
    ];

    let lastError: Error | undefined;
    for (let i = 0; i < profileSuffixes.length; i += 1) {
      const suffix = profileSuffixes[i];
      const attempt = await this.spawnChromiumOnce(execPath, suffix);
      if (attempt.ok) {
        if (suffix) {
          this.options.log?.(
            `EmbeddedBrowser launched with fallback profile (${suffix}) because primary profile was in use`,
          );
        }
        return attempt.cdpOrigin;
      }
      lastError = attempt.error;
      if (!attempt.profileInUse || !attempt.usedUserDataDir || this.disposed || this.status === 'stopped') {
        throw attempt.error;
      }
      const nextSuffix = profileSuffixes[i + 1];
      if (nextSuffix) {
        this.options.log?.(
          `EmbeddedBrowser profile ${suffix ?? 'primary'} is locked by another instance (code=${String(attempt.code)}); retrying with fallback profile ${nextSuffix}`,
        );
      }
    }

    throw lastError ?? new Error('Failed to launch Chromium');
  }

  private async spawnChromiumOnce(
    execPath: string,
    profileSuffix?: string,
  ): Promise<
    | { readonly ok: true; readonly cdpOrigin: string }
    | {
        readonly ok: false;
        readonly error: Error;
        readonly profileInUse: boolean;
        readonly usedUserDataDir: boolean;
        readonly code: number | null;
      }
  > {
    const resolved = resolveChromiumUserDataDir(
      this.options.storageRoot,
      execPath,
      profileSuffix ? { profileSuffix } : undefined,
    );
    if (resolved.linuxDir) {
      await mkdir(resolved.linuxDir, { recursive: true }).catch(() => undefined);
    }

    const args = buildChromiumLaunchArgs({
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
      deviceScaleFactor: this.deviceScaleFactor,
      ...(resolved.arg ? { userDataDir: resolved.arg } : {}),
      isWslWinExe: resolved.isWslWinExe,
    });

    const spec = resolveWslWindowsSpawnSpec(execPath, args);
    const cwd = resolved.isWslWinExe && existsSync('/mnt/c') ? '/mnt/c' : undefined;
    if (spec.viaInit) {
      this.options.log?.(
        `WSL2 binfmt_misc WSLInterop unavailable; launching Windows browser via ${spec.file}: ${execPath}`,
      );
    }
    const child = spawn(spec.file, [...spec.args], {
      ...(cwd ? { cwd } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    const result = await new Promise<
      | { readonly ok: true; readonly cdpOrigin: string }
      | {
          readonly ok: false;
          readonly error: Error;
          readonly profileInUse: boolean;
          readonly usedUserDataDir: boolean;
          readonly code: number | null;
        }
    >((resolve) => {
      let settled = false;
      let stderrBuf = '';

      const finishOk = (origin: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stderr?.off('data', handleChunk);
        child.stdout?.off('data', handleChunk);
        // 必须持续排空 stdout/stderr：移除最后一个 data 监听后 Node 会暂停流读取，
        // 在 Windows 4KB 匿名管道缓冲区写满后会同步阻塞 Chrome/Edge 日志锁与主线程，导致 Page.enable 超时。
        child.stdout?.resume();
        child.stderr?.resume();
        resolve({ ok: true, cdpOrigin: origin });
      };

      const finishErr = (error: Error, profileInUse: boolean, code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stderr?.off('data', handleChunk);
        child.stdout?.off('data', handleChunk);
        resolve({
          ok: false,
          error,
          profileInUse,
          usedUserDataDir: Boolean(resolved.arg),
          code,
        });
      };

      const timer = setTimeout(() => {
        finishErr(new Error(`Timed out waiting for Chromium CDP endpoint (${stderrBuf.slice(-240)})`), false, null);
      }, 15_000);
      timer.unref?.();

      const handleChunk = (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 8_192) stderrBuf = stderrBuf.slice(-8_192);
        const match = /DevTools listening on ws:\/\/([^/\s]+)/u.exec(stderrBuf);
        if (match?.[1]) {
          finishOk(`http://${match[1]}`);
        }
      };

      child.stderr?.on('data', handleChunk);
      child.stdout?.on('data', handleChunk);
      child.once('error', (error) => finishErr(error, false, null));
      child.once('exit', (code, signal) => {
        if (this.child === child) this.child = undefined;
        const profileInUse = isChromiumProfileInUseExit(code, signal, stderrBuf);
        finishErr(new Error(formatChromiumEarlyExitError(code, signal, stderrBuf, execPath)), profileInUse, code);
      });
    });

    if (result.ok) {
      child.once('exit', () => {
        if (this.child !== child) return;
        this.child = undefined;
        if (!this.disposed && this.status !== 'stopped') {
          void this.stopInternal(true);
        }
      });
    } else if (this.child === child) {
      this.child = undefined;
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }

    return result;
  }

  private async connectCdpClient(cdpHttpOrigin: string, preferWslBridgeFallback: boolean): Promise<CdpClient> {
    try {
      const wsUrl = await this.resolvePageTargetWsUrl(cdpHttpOrigin, preferWslBridgeFallback ? 1_500 : undefined);
      this.usingWslBridge = false;
      return await CdpClient.connect(wsUrl);
    } catch (directError) {
      if (!preferWslBridgeFallback) throw directError;
      const psPath = findWslPowerShell();
      if (!psPath) throw directError;
      this.options.log?.(
        `WSL2 direct CDP fetch to ${cdpHttpOrigin} failed (${directError instanceof Error ? directError.message : String(directError)}); falling back to Windows stdio CDP bridge`,
      );
      const client = await CdpClient.connect(cdpHttpOrigin, {
        timeoutMs: 15_000,
        socketFactory: (origin) => new WslCdpBridgeSocket(origin, psPath),
      });
      this.usingWslBridge = true;
      return client;
    }
  }

  private async resolvePageTargetWsUrl(cdpHttpOrigin: string, timeoutMs?: number): Promise<string> {
    if (/^wss?:\/\//iu.test(cdpHttpOrigin)) return cdpHttpOrigin;
    const listUrl = `${cdpHttpOrigin}/json/list`;
    const effectiveTimeout = timeoutMs ?? 5_000;
    const res = await fetch(listUrl, { signal: AbortSignal.timeout(effectiveTimeout) });
    if (!res.ok) {
      throw new Error(`CDP /json/list failed (${res.status})`);
    }
    const targets = (await res.json()) as CdpTargetDescriptor[];
    const selected = selectDebuggablePageTarget(targets);
    if (selected.preferred) {
      return selected.preferred;
    }
    const newUrl = `${cdpHttpOrigin}/json/new?about:blank`;
    let createRes = await fetch(newUrl, {
      method: 'PUT',
      signal: AbortSignal.timeout(effectiveTimeout),
    });
    if (createRes.status === 405) {
      createRes = await fetch(newUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(effectiveTimeout),
      });
    }
    if (createRes.ok) {
      const created = (await createRes.json()) as { webSocketDebuggerUrl?: string };
      if (created.webSocketDebuggerUrl) return created.webSocketDebuggerUrl;
    }
    if (selected.fallback) {
      return selected.fallback;
    }
    throw new Error('No debuggable browser page target available');
  }

  private wireCdpEvents(client: CdpClient): void {
    client.on('Page.screencastFrame', (params) => {
      if (this.client !== client) return;
      this.screencast.handleScreencastFrame(params);
    });

    client.on('Page.frameNavigated', (params) => {
      const frame = params.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && frame.url) {
        if (frame.url.startsWith('chrome-error://')) {
          return;
        }
        this.url = frame.url;
        this.error = undefined;
        this.devtools.handleMainFrameNavigated(client, frame.url, this.lastCommittedFrameUrl);
        this.domInspector.resetSelectedElementState();
        this.pageGeneration += 1;
        this.lastCommittedFrameUrl = frame.url;
        this.emitState();
        void this.syncNavigationState();
      }
    });

    client.on('Page.navigatedWithinDocument', (params) => {
      const nextUrl = typeof params.url === 'string' ? params.url : '';
      if (nextUrl) {
        this.url = nextUrl;
        this.emitState();
        void this.syncNavigationState();
      }
    });

    client.on('Page.windowOpen', (params) => {
      const targetUrl = typeof params.url === 'string' ? params.url.trim() : '';
      if (targetUrl && targetUrl !== 'about:blank') {
        void this.navigate(targetUrl).catch(() => undefined);
      }
    });

    client.on('Page.loadEventFired', () => {
      this.loading = false;
      void this.syncNavigationState();
      this.screencast.scheduleCrispFrame(150);
    });

    client.on('Page.javascriptDialogOpening', () => {
      void client.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
    });

    this.domInspector.wireCdpEvents(client);
    this.devtools.wireCdpEvents(client);
  }

  private async applyViewportMetrics(client: CdpClient): Promise<void> {
    if (this.screencastDisabled) return;
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: this.viewportWidth,
      height: this.viewportHeight,
      screenWidth: this.viewportWidth,
      screenHeight: this.viewportHeight,
      deviceScaleFactor: this.deviceScaleFactor,
      mobile: this.viewportPreset === 'mobile',
    });
  }

  private async syncNavigationState(): Promise<void> {
    const client = this.client;
    if (!client?.connected) return;
    try {
      const history = await client.send<{
        currentIndex: number;
        entries: readonly { id: number; url: string; title: string }[];
      }>('Page.getNavigationHistory', undefined, 5_000);
      const current = history.entries[history.currentIndex];
      if (current) {
        const nextUrl = current.url;
        if (
          nextUrl &&
          !nextUrl.startsWith('chrome-error://') &&
          !(this.error && nextUrl === 'about:blank' && this.url !== 'about:blank')
        ) {
          this.url = nextUrl;
        }
        this.title = current.title || '';
      }
      this.canGoBack = history.currentIndex > 0;
      this.canGoForward = history.currentIndex + 1 < history.entries.length;
      this.loading = false;
      this.emitState();
    } catch {
      // ignore
    }
  }

  private waitForLoadEvent(
    client: CdpClient,
    timeoutMs: number,
  ): { readonly promise: Promise<void>; readonly cancel: () => void } {
    let cancel: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      let done = false;
      let domTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (domTimer) clearTimeout(domTimer);
        unsubLoad();
        unsubDom();
        unsubSameDoc();
        resolve();
      };
      cancel = finish;
      const timer = setTimeout(finish, timeoutMs);
      const unsubLoad = client.on('Page.loadEventFired', finish);
      const unsubSameDoc = client.on('Page.navigatedWithinDocument', finish);
      const unsubDom = client.on('Page.domContentEventFired', () => {
        if (domTimer) clearTimeout(domTimer);
        domTimer = setTimeout(finish, 250);
      });
    });
    return { promise, cancel };
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private emitState(): void {
    if (this.disposed) return;
    this.devtools.cancelPendingEmits();
    this.options.onStateChange(this.getState());
  }
}
