/**
 * 宿主传输抽象（HD-22）：
 * - IDE 模式（VS Code / JetBrains JCEF）：走 `acquireVsCodeApi()` 与 `window.addEventListener('message')`
 * - 手机浏览器 / PWA 模式：走 `WebSocketTransport` + `ConnectionSupervisor` + `localStorage`
 */
import { useSyncExternalStore } from 'react';
import {
  decryptE2eeEnvelope,
  deriveE2eeSessionKey,
  encryptE2eeEnvelope,
  generateE2eeKeyPair,
  importE2eeRawKey,
  isE2eeEnvelope,
  type BackendView,
  type BrowserElementAnnotation,
  type E2eeCryptoKey,
  type HostToWebview,
  type WebviewToHost,
  type WorkbenchModule,
} from '@harness-deck/shared';
import { getDesktopHostBridge } from './lib/desktopShell.ts';
import {
  ConnectionSupervisor,
  extractE2eePubKeyFromHash,
  extractHandoffTokenFromHash,
  extractPairCodeFromHash,
  extractSessionIdFromSearch,
  isIdeWebviewEnvironment,
  loadKnownRoutes,
  probeFallbackRoute,
  saveKnownRoutes,
  urlBase64ToUint8Array,
  type MobileDeviceInfo,
  type RemoteRouteEntry,
  type SocketLike,
  type TransportState,
} from './transport.ts';

export type { MobileDeviceInfo, RemoteRouteEntry, TransportState, TransportStatus } from './transport.ts';
export {
  ConnectionSupervisor,
  computeReconnectDelayMs,
  detectDefaultDeviceName,
  extractHandoffTokenFromHash,
  extractPairCodeFromHash,
  extractSessionIdFromSearch,
  probeFallbackRoute,
} from './transport.ts';

/** Webview 本地保存的状态（输入框草稿等），刷新和隐藏后仍在。 */
export interface PersistedState {
  readonly draft?: string;
  /** 其他标签的草稿，键是标签的 key。 */
  readonly drafts?: Readonly<Record<string, string>>;
  /** 用户拖动设定的输入框高度（px）；没有时随内容自动增高。 */
  readonly inputHeight?: number | undefined;
  /** 会话改动栏是否展开（旧版本保存的；现在用 dockOpen）。 */
  readonly changesOpen?: boolean;
  /** 输入框上方状态栏里展开的那一项。 */
  readonly dockOpen?: 'todos' | 'changes' | 'subSessions' | undefined;
  /** 被隐藏时的会话改动签名；改动变化后重新显示。 */
  readonly changesDismissed?: string;
  /** 工作台当前选中的顶层模块。 */
  readonly activeModule?: WorkbenchModule;
  /** 顶部标签栏已打开的多实例工作台模块页签（与会话页签同栏展示）。 */
  readonly workbenchTabs?: readonly { readonly id: string; readonly module: 'overview' | 'artifacts' | 'schedules' | 'marketplace' | 'agents' | 'circle' }[];
  /** 当前激活的工作台模块页签 ID（未设置时激活会话页签）。 */
  readonly activeWorkbenchTabId?: string;
  /** 顶部标签栏会话页签与模块页签的统一排序。 */
  readonly tabOrder?: readonly string[];
  /** 会话模块左侧按项目分组面板是否展开。 */
  readonly sessionsSidebarOpen?: boolean;
  /** 左侧「项目」大菜单下的项目列表是否展开（默认首次收起）。 */
  readonly projectsExpanded?: boolean;
  /** 左侧项目树中用户主动展开的项目路径集合（旧版保留）。 */
  readonly expandedProjectPaths?: Readonly<Record<string, boolean>>;
  /** 左侧项目会话列表中用户主动折叠的项目路径集合（默认展开）。 */
  readonly collapsedProjectPaths?: Readonly<Record<string, boolean>>;
  /** 右侧文件/Git 面板是否展开。 */
  readonly rightPanelOpen?: boolean;
  /** 右侧面板已打开的标签页列表（支持同类型多开；首次打开默认为空）。 */
  readonly rightPanelTabs?: readonly ('files' | 'git' | 'terminal' | 'browser' | 'canvas')[];
  /** 右侧面板当前激活的标签页类型。 */
  readonly rightPanelTab?: 'files' | 'git' | 'terminal' | 'browser' | 'canvas';
  /** 右侧面板当前激活的标签页实例 ID。 */
  readonly rightPanelActiveTabId?: string;
  /** 右侧面板桌面端拖动设定的宽度（px）。 */
  readonly rightPanelWidth?: number;
  /** 按标签页 key 缓存的内置浏览器页面元素引用芯片列表。 */
  readonly browserAnnotationsByTab?: Readonly<Record<string, readonly BrowserElementAnnotation[]>>;
  /** 上次选中的智能体，用于在冷启动收到 Host 快照前立即显示正确的智能体名称而不回退到 DeepSeek。 */
  readonly activeBackend?: { readonly id: string; readonly name: string; readonly kind?: BackendView['kind'] };
}

const MOBILE_STATE_KEY = 'harness-deck:mobile-persisted-state';

/** 第一次用到时才取（acquireVsCodeApi 每个页面只能调一次；仅在测试替换 mock 函数时重新获取）。 */
let cachedVsCodeApi: ReturnType<typeof acquireVsCodeApi<PersistedState>> | undefined;
let cachedVsCodeApiFactory: unknown;
function getVsCodeApi(): ReturnType<typeof acquireVsCodeApi<PersistedState>> | undefined {
  const factory = (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi;
  if (typeof factory !== 'function') return undefined;
  if (cachedVsCodeApi && cachedVsCodeApiFactory === factory) {
    return cachedVsCodeApi;
  }
  cachedVsCodeApiFactory = factory;
  cachedVsCodeApi = acquireVsCodeApi<PersistedState>();
  return cachedVsCodeApi;
}

/** 这些消息带一次性 commandId；宿主在 5 分钟内忽略重复 id（HD-16）。 */
const IDEMPOTENT_TYPES: ReadonlySet<WebviewToHost['type']> = new Set([
  'sendMessage',
  'respondApproval',
  'answerQuestion',
  'runScheduleNow',
]);

function newCommandId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return uuid ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function stampCommandId(message: WebviewToHost): WebviewToHost {
  if (!IDEMPOTENT_TYPES.has(message.type)) return message;
  const existing = 'commandId' in message ? message.commandId : undefined;
  return { ...message, commandId: existing ?? newCommandId() } as WebviewToHost;
}

const transportListeners = new Set<() => void>();
let supervisor: ConnectionSupervisor | undefined;
let messageHandler: ((message: HostToWebview) => void) | undefined;

let transportState: TransportState = {
  mode: isIdeWebviewEnvironment() ? 'ide' : 'mobile-web',
  status: isIdeWebviewEnvironment() ? 'ide' : 'checking',
  routes: typeof window !== 'undefined' && !isIdeWebviewEnvironment() ? loadKnownRoutes() : [],
  pendingOutboxCount: 0,
  reconnectAttempt: 0,
};

function updateTransportState(patch: Partial<TransportState>): void {
  transportState = { ...transportState, ...patch };
  for (const listener of transportListeners) listener();
}

export function getTransportState(): TransportState {
  return transportState;
}

function subscribeTransportState(listener: () => void): () => void {
  transportListeners.add(listener);
  return () => {
    transportListeners.delete(listener);
  };
}

export function useTransportState(): TransportState {
  return useSyncExternalStore(subscribeTransportState, getTransportState);
}

function buildWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

let e2eeConnEpoch = 0;
let e2eeSendSeq = 0;
let e2eeLastRecvSeq = 0;

function resetMobileE2eeSessionSeq(): void {
  e2eeConnEpoch += 1;
  e2eeSendSeq = 0;
  e2eeLastRecvSeq = 0;
}

function ensureSupervisor(): ConnectionSupervisor {
  if (!supervisor) {
    supervisor = new ConnectionSupervisor({
      wsUrl: buildWsUrl,
      createSocket: (url) => new WebSocket(url) as unknown as SocketLike,
      onConnectionReset: resetMobileE2eeSessionSeq,
      encodeOutgoing: async (plaintextJson) => {
        const epoch = e2eeConnEpoch;
        const ctx = await loadMobileE2eeKey();
        if (!ctx) return plaintextJson;
        if (epoch !== e2eeConnEpoch) {
          throw new Error('E2EE connection reset');
        }
        const seq = ++e2eeSendSeq;
        const env = await encryptE2eeEnvelope(ctx.key, plaintextJson, { kid: ctx.deviceId, aad: 'w2h', seq });
        return JSON.stringify(env);
      },
      decodeIncoming: async (rawParsed) => {
        const epoch = e2eeConnEpoch;
        const ctx = await loadMobileE2eeKey();
        if (!ctx) {
          return isE2eeEnvelope(rawParsed) ? undefined : rawParsed;
        }
        // 已激活 E2EE 时严格丢弃任何明文帧，阻断中继降级注入
        if (!isE2eeEnvelope(rawParsed)) return undefined;
        if (rawParsed.seq === undefined || rawParsed.seq <= e2eeLastRecvSeq) {
          return undefined;
        }
        const plain = await decryptE2eeEnvelope(ctx.key, rawParsed, { aad: 'h2w' });
        if (epoch !== e2eeConnEpoch || rawParsed.seq <= e2eeLastRecvSeq) {
          return undefined;
        }
        e2eeLastRecvSeq = rawParsed.seq;
        return JSON.parse(plain) as unknown;
      },
      onHostMessage: (msg) => messageHandler?.(msg),
      onStatusChange: (status, attempt) => {
        if (status === 'connected') {
          updateTransportState({ status, reconnectAttempt: attempt, suggestedRoute: undefined });
          return;
        }
        updateTransportState({ status, reconnectAttempt: attempt });
        if (
          (status === 'reconnecting' || status === 'offline') &&
          attempt >= 2 &&
          transportState.routes.length > 1 &&
          typeof window !== 'undefined'
        ) {
          void probeFallbackRoute(transportState.routes, window.location.origin).then((route) => {
            if (route && transportState.status !== 'connected') {
              updateTransportState({ suggestedRoute: route });
            }
          });
        }
      },
      onPendingCountChange: (count) => {
        updateTransportState({ pendingOutboxCount: count });
      },
      onRevoked: () => {
        pendingPairE2eeKey = undefined;
        saveMobileE2eeRecord(undefined);
        resetMobileE2eeSessionSeq();
        updateTransportState({
          device: undefined,
          status: 'unauthenticated',
          pendingOutboxCount: 0,
          error: 'revoked',
        });
      },
      isOnline: () => (typeof navigator !== 'undefined' ? navigator.onLine : true),
      isVisible: () => (typeof document !== 'undefined' ? !document.hidden : true),
    });
  }
  return supervisor;
}

let pendingPairE2eeKey: string | undefined;

async function checkMobileSession(): Promise<void> {
  if (typeof window === 'undefined') return;

  const pairCode = extractPairCodeFromHash(window.location.hash);
  const pairE2eeKey = extractE2eePubKeyFromHash(window.location.hash);
  const handoffToken = extractHandoffTokenFromHash(window.location.hash);
  const sessionId = extractSessionIdFromSearch(window.location.search);
  if (pairCode || pairE2eeKey || handoffToken) {
    try {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    } catch {
      // ignore
    }
  }
  if (pairE2eeKey) {
    pendingPairE2eeKey = pairE2eeKey;
  }
  if (pairCode) {
    updateTransportState({ pendingPairCode: pairCode });
  }
  if (sessionId) {
    updateTransportState({ pendingSessionId: sessionId });
  }

  updateTransportState({ mode: 'mobile-web', status: 'checking', error: undefined });

  // 跨入口无缝漫游票据：自动换取当前 Origin 的 HttpOnly Cookie，免重扫二维码
  if (handoffToken) {
    try {
      const redeemRes = await fetch('/api/auth/handoff/redeem', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: handoffToken }),
      });
      if (redeemRes.ok) {
        const redeemed = (await redeemRes.json()) as {
          ok?: boolean;
          device?: MobileDeviceInfo;
          vapidPublicKey?: string;
          routes?: RemoteRouteEntry[];
        };
        if (redeemed.ok && redeemed.device) {
          const routes = Array.isArray(redeemed.routes) ? redeemed.routes : loadKnownRoutes();
          if (routes.length > 0) saveKnownRoutes(routes);
          updateTransportState({
            device: redeemed.device,
            ...(redeemed.vapidPublicKey ? { vapidPublicKey: redeemed.vapidPublicKey } : {}),
            routes,
            pendingPairCode: undefined,
            error: undefined,
          });
          ensureSupervisor().start();
          return;
        }
      }
    } catch {
      // 票据失效或网络异常时继续走常规会话检查
    }
  }

  try {
    const res = await fetch('/api/auth/session', {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!res.ok) {
      updateTransportState({ status: 'unauthenticated' });
      return;
    }
    const data = (await res.json()) as {
      authenticated?: boolean;
      device?: MobileDeviceInfo;
      vapidPublicKey?: string;
      routes?: RemoteRouteEntry[];
    };
    const routes = Array.isArray(data.routes) ? data.routes : loadKnownRoutes();
    if (routes.length > 0) saveKnownRoutes(routes);
    if (data.authenticated && data.device) {
      updateTransportState({
        device: data.device,
        ...(data.vapidPublicKey ? { vapidPublicKey: data.vapidPublicKey } : {}),
        routes,
        error: undefined,
      });
      ensureSupervisor().start();
    } else {
      updateTransportState({
        device: undefined,
        ...(data.vapidPublicKey ? { vapidPublicKey: data.vapidPublicKey } : {}),
        routes,
        status: 'unauthenticated',
      });
    }
  } catch (error) {
    updateTransportState({
      status: 'unauthenticated',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** 消费通知深链（`?session=<id>`），消费后清理地址栏参数避免重复跳转。 */
export function consumePendingDeepLinkSession(): string | undefined {
  const id = transportState.pendingSessionId;
  if (!id) return undefined;
  updateTransportState({ pendingSessionId: undefined });
  if (typeof window !== 'undefined') {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('session')) {
        url.searchParams.delete('session');
        const nextSearch = url.searchParams.toString();
        window.history.replaceState(null, '', `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`);
      }
    } catch {
      // ignore
    }
  }
  return id;
}

/** 请求一次性跨入口漫游票据并跳转目标入口（目标 Origin 自动换取 Cookie 免重扫）。 */
export async function navigateToRemoteRoute(targetUrl: string): Promise<void> {
  if (typeof window === 'undefined') return;
  const cleanTarget = targetUrl.replace(/\/+$/u, '');
  let finalUrl = `${cleanTarget}/`;
  try {
    const res = await fetch('/api/auth/handoff', {
      method: 'POST',
      credentials: 'same-origin',
    });
    if (res.ok) {
      const data = (await res.json()) as { ok?: boolean; token?: string };
      if (data.ok && data.token) {
        finalUrl = `${cleanTarget}/#handoff=${encodeURIComponent(data.token)}`;
      }
    }
  } catch {
    // 当前入口已离线时直接降级跳转目标地址
  }
  window.location.assign(finalUrl);
}

const MOBILE_E2EE_KEY = 'halo.e2ee.v1';

interface StoredMobileE2ee {
  readonly deviceId: string;
  readonly keyB64: string;
  readonly fingerprint: string;
}

let cachedMobileE2ee: { readonly deviceId: string; readonly keyB64: string; readonly key: E2eeCryptoKey; readonly fingerprint: string } | undefined;

function saveMobileE2eeRecord(record: StoredMobileE2ee | undefined): void {
  cachedMobileE2ee = undefined;
  try {
    if (!record) {
      window.localStorage.removeItem(MOBILE_E2EE_KEY);
    } else {
      window.localStorage.setItem(MOBILE_E2EE_KEY, JSON.stringify(record));
    }
  } catch {
    // ignore storage quota
  }
}

async function loadMobileE2eeKey(): Promise<{ readonly deviceId: string; readonly key: E2eeCryptoKey; readonly fingerprint: string } | undefined> {
  if (typeof window === 'undefined' || !globalThis.crypto?.subtle) return undefined;
  try {
    const raw = window.localStorage.getItem(MOBILE_E2EE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<StoredMobileE2ee>;
    if (!parsed.deviceId || !parsed.keyB64 || !parsed.fingerprint) return undefined;
    const currentDeviceId = transportState.device?.id;
    if (currentDeviceId && parsed.deviceId !== currentDeviceId) {
      saveMobileE2eeRecord(undefined);
      return undefined;
    }
    if (cachedMobileE2ee && cachedMobileE2ee.keyB64 === parsed.keyB64 && cachedMobileE2ee.deviceId === parsed.deviceId) {
      return cachedMobileE2ee;
    }
    const key = await importE2eeRawKey(parsed.keyB64);
    cachedMobileE2ee = { deviceId: parsed.deviceId, keyB64: parsed.keyB64, key, fingerprint: parsed.fingerprint };
    return cachedMobileE2ee;
  } catch {
    return undefined;
  }
}

export async function pairWithHost(
  code: string,
  deviceName: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string; readonly remainingAttempts?: number }> {
  try {
    const cleanCode = code.trim();
    const clientPair = globalThis.crypto?.subtle ? await generateE2eeKeyPair().catch(() => undefined) : undefined;
    const res = await fetch('/api/pair', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: cleanCode,
        deviceName: deviceName.trim() || 'Mobile Browser',
        ...(clientPair ? { clientPublicKey: clientPair.publicKeyB64 } : {}),
      }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      reason?: string;
      remainingAttempts?: number;
      device?: MobileDeviceInfo;
      vapidPublicKey?: string;
      routes?: RemoteRouteEntry[];
      e2ee?: { readonly hostPublicKey?: string; readonly fingerprint?: string };
    };
    if (!res.ok || !data.ok || !data.device) {
      return {
        ok: false,
        reason: data.reason ?? 'invalid',
        ...(data.remainingAttempts !== undefined ? { remainingAttempts: data.remainingAttempts } : {}),
      };
    }
    if (clientPair && data.e2ee?.hostPublicKey) {
      // 若扫码 URL fragment 钉扎了宿主公钥（#ek=），强制比对以阻断恶意中继 MITM 替换公钥
      if (pendingPairE2eeKey && data.e2ee.hostPublicKey !== pendingPairE2eeKey) {
        saveMobileE2eeRecord(undefined);
        return { ok: false, reason: 'e2ee_mismatch' };
      }
      try {
        const derived = await deriveE2eeSessionKey({
          privateKey: clientPair.privateKey,
          peerPublicKeyB64: data.e2ee.hostPublicKey,
          salt: cleanCode,
        });
        saveMobileE2eeRecord({
          deviceId: data.device.id,
          keyB64: derived.rawKeyB64,
          fingerprint: derived.fingerprint,
        });
        pendingPairE2eeKey = undefined;
      } catch {
        saveMobileE2eeRecord(undefined);
        return { ok: false, reason: 'e2ee_mismatch' };
      }
    } else if (pendingPairE2eeKey || data.e2ee) {
      saveMobileE2eeRecord(undefined);
      return { ok: false, reason: 'e2ee_mismatch' };
    } else {
      saveMobileE2eeRecord(undefined);
    }
    const routes = Array.isArray(data.routes) ? data.routes : [];
    if (routes.length > 0) saveKnownRoutes(routes);
    updateTransportState({
      mode: 'mobile-web',
      device: data.device,
      ...(data.vapidPublicKey ? { vapidPublicKey: data.vapidPublicKey } : {}),
      routes,
      pendingPairCode: undefined,
      error: undefined,
    });
    ensureSupervisor().start();
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : 'network' };
  }
}

export async function logoutMobileDevice(): Promise<void> {
  supervisor?.clearOutbox();
  supervisor?.stop('unauthenticated');
  pendingPairE2eeKey = undefined;
  saveMobileE2eeRecord(undefined);
  resetMobileE2eeSessionSeq();
  try {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' });
  } catch {
    // ignore network failure on logout
  }
  updateTransportState({ device: undefined, status: 'unauthenticated', pendingOutboxCount: 0, error: undefined });
}

export function reconnectMobileTransport(): void {
  if (isIdeWebviewEnvironment()) return;
  if (transportState.device) {
    ensureSupervisor().reconnectNow();
  } else {
    void checkMobileSession();
  }
}

export async function registerMobilePush(vapidPublicKey: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return false;
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return false;
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    const keyBytes = urlBase64ToUint8Array(vapidPublicKey);
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes as unknown as BufferSource,
    });
  }
  const json = subscription.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!json.endpoint || !p256dh || !auth) return false;
  postToHost({
    type: 'registerWebPushSubscription',
    payload: {
      endpoint: json.endpoint,
      keys: { p256dh, auth },
    },
  });
  return true;
}

export async function unregisterMobilePush(): Promise<void> {
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription();
      const endpoint = subscription?.endpoint;
      if (subscription) {
        await subscription.unsubscribe();
      }
      postToHost({
        type: 'unregisterWebPushSubscription',
        payload: endpoint ? { endpoint } : {},
      });
      return;
    } catch {
      // fall through
    }
  }
  postToHost({ type: 'unregisterWebPushSubscription', payload: {} });
}

function isDescendantFrameWindow(root: Window, target: MessageEventSource): boolean {
  if (target === root) return false;
  if (typeof document !== 'undefined') {
    const iframes = document.querySelectorAll('iframe');
    for (let i = 0; i < iframes.length; i += 1) {
      if (iframes[i]?.contentWindow === target) return true;
    }
  }
  const visited = new Set<unknown>([root]);
  const walk = (win: Window, depth: number): boolean => {
    if (depth > 8) return false;
    let count = 0;
    try {
      count = win.frames?.length ?? 0;
    } catch {
      return false;
    }
    for (let i = 0; i < count; i += 1) {
      let child: Window | undefined;
      try {
        child = win.frames[i];
      } catch {
        continue;
      }
      if (!child || visited.has(child)) continue;
      if (child === target) return true;
      visited.add(child);
      if (walk(child, depth + 1)) return true;
    }
    return false;
  };
  return walk(root, 0);
}

/**
 * 校验 IDE Webview 收到的 `window` message 事件是否来自可信宿主。
 *
 * VS Code 会在内层 `active-frame` 中覆盖 `window.parent = window; window.top = window;`，
 * 而外层壳页面 `index.html` 仍以真实父窗口作为 `event.source` 调用 `contentWindow.postMessage(..., window.origin)`；
 * 因此不能按 `event.source !== window.parent` 过滤，需以 origin 校验并拒绝所有子 iframe 及非 Window 来源。
 */
export function isTrustedIdeMessageEvent(event: MessageEvent): boolean {
  const source = event.source;
  if (source !== null && source !== undefined) {
    if (typeof MessagePort !== 'undefined' && source instanceof MessagePort) return false;
    if (typeof ServiceWorker !== 'undefined' && source instanceof ServiceWorker) return false;
    if (typeof window !== 'undefined' && isDescendantFrameWindow(window, source)) return false;
  }
  // 拒绝沙箱 srcDoc 等不透明 'null' 来源与不匹配的非空来源
  if (event.origin === 'null') return false;
  if (event.origin) {
    const expectedOrigin =
      typeof window !== 'undefined' && typeof window.location?.origin === 'string' ? window.location.origin : '';
    const isVsCodeOrigin =
      event.origin.startsWith('vscode-webview://') || event.origin.startsWith('vscode-file://');
    if (event.origin !== expectedOrigin && !isVsCodeOrigin) {
      return false;
    }
  }
  return true;
}

/** 启动宿主通信通道（IDE 模式走 postMessage，独立桌面端走 Electron IPC，浏览器模式走 WS + ConnectionSupervisor）。 */
export function startHostBridge(onMessage: (message: HostToWebview) => void): () => void {
  messageHandler = onMessage;
  const desktopBridge = getDesktopHostBridge();
  if (desktopBridge) {
    updateTransportState({ mode: 'ide', status: 'ide', reconnectAttempt: 0 });
    const unsub = desktopBridge.onMessage((msg) => onMessage(msg as HostToWebview));
    const onVisibilityChange = () => {
      desktopBridge.setVisible(!document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    desktopBridge.setVisible(true);
    postToHost({ type: 'ready', payload: {} });
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsub();
      if (messageHandler === onMessage) messageHandler = undefined;
    };
  }
  if (isIdeWebviewEnvironment()) {
    updateTransportState({ mode: 'ide', status: 'ide', reconnectAttempt: 0 });
    const onWindowMessage = (event: MessageEvent<HostToWebview>) => {
      if (!isTrustedIdeMessageEvent(event)) return;
      const data = event.data as unknown;
      if (!data || typeof data !== 'object' || typeof (data as { type?: unknown }).type !== 'string') {
        return;
      }
      onMessage(data as HostToWebview);
    };
    window.addEventListener('message', onWindowMessage);
    postToHost({ type: 'ready', payload: {} });
    return () => {
      window.removeEventListener('message', onWindowMessage);
      if (messageHandler === onMessage) messageHandler = undefined;
    };
  }

  const onVisibilityChange = () => {
    supervisor?.notifyVisibility(!document.hidden);
  };
  const onOnline = () => {
    supervisor?.notifyOnline();
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  void checkMobileSession();

  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('online', onOnline);
    supervisor?.dispose();
    supervisor = undefined;
    if (messageHandler === onMessage) messageHandler = undefined;
  };
}

/** 向 Extension Host / 独立桌面 Sidecar 发消息。 */
export function postToHost(message: WebviewToHost): void {
  const stamped = stampCommandId(message);
  const api = getVsCodeApi();
  if (api) {
    api.postMessage(stamped);
    return;
  }
  const desktopBridge = getDesktopHostBridge();
  if (desktopBridge) {
    desktopBridge.postMessage(stamped);
    return;
  }
  supervisor?.sendMessage(stamped);
}

/** 单条草稿持久化上限（字符数），防止大文本通过 vscode.setState 同步序列化阻塞 VS Code IPC。 */
export const MAX_PERSISTED_DRAFT_CHARS = 32_768;
const MAX_PERSISTED_DRAFT_TABS = 10;

function sanitizePersistedState(state: PersistedState): PersistedState {
  let draft = state.draft;
  if (typeof draft === 'string' && draft.length > MAX_PERSISTED_DRAFT_CHARS) {
    draft = undefined;
  }

  let drafts = state.drafts;
  if (drafts) {
    const entries = Object.entries(drafts);
    let dirty = entries.length > MAX_PERSISTED_DRAFT_TABS;
    if (!dirty) {
      for (const [, value] of entries) {
        if (typeof value !== 'string' || value.length > MAX_PERSISTED_DRAFT_CHARS) {
          dirty = true;
          break;
        }
      }
    }
    if (dirty) {
      const nextDrafts: Record<string, string> = {};
      for (const [key, value] of entries.slice(-MAX_PERSISTED_DRAFT_TABS)) {
        if (typeof value === 'string' && value.length <= MAX_PERSISTED_DRAFT_CHARS) {
          nextDrafts[key] = value;
        }
      }
      drafts = nextDrafts;
    }
  }

  if (draft === state.draft && drafts === state.drafts) {
    return state;
  }
  return {
    ...state,
    draft,
    ...(drafts !== undefined ? { drafts } : {}),
  };
}

export function loadState(): PersistedState {
  const api = getVsCodeApi();
  if (api) {
    return api.getState() ?? {};
  }
  try {
    const raw = window.localStorage.getItem(MOBILE_STATE_KEY);
    return raw ? (JSON.parse(raw) as PersistedState) : {};
  } catch {
    return {};
  }
}

export function saveState(patch: Partial<PersistedState>): void {
  const next = sanitizePersistedState({ ...loadState(), ...patch });
  const api = getVsCodeApi();
  if (api) {
    api.setState(next);
    return;
  }
  try {
    window.localStorage.setItem(MOBILE_STATE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}
