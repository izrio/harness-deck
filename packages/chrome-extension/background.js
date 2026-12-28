/**
 * Halo Browser Relay (Manifest V3 Service Worker)
 * - 连接宿主本地回环 `ws://127.0.0.1:<port>/relay?token=<token>`，支持自动重连与 alarm 保活；
 * - 按 `scopeId` 维护独立 Chrome Tab Group（`Halo` / `Halo 2` / `Halo 3`...）；
 * - 所有新开标签默认 `active: false` 不抢占用户焦点；标签内点击链接新开的标签自动归入同组；
 * - 支持指令：open / snapshot / click / type / screenshot / listTabs / closeGroup。
 */

const STORAGE_CONFIG_KEY = 'haloRelay.config';
const STORAGE_GROUPS_KEY = 'haloRelay.groups';
const RECONNECT_ALARM = 'haloRelay.reconnect';
const HEARTBEAT_ALARM = 'haloRelay.heartbeat';
const GROUP_COLORS = ['blue', 'cyan', 'purple', 'green', 'orange', 'pink', 'yellow', 'grey'];
const DEBUGGER_PROTOCOL_VERSION = '1.3';
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000];

const state = {
  host: '127.0.0.1',
  port: null,
  token: '',
  autoConnect: false,
  socket: null,
  connected: false,
  connecting: false,
  lastError: '',
  reconnectAttempt: 0,
  reconnectTimer: null,
  /** @type {Map<string, { scopeId: string, groupId: number, title: string, color: string, tabIds: number[], lastActiveAt: number }>} */
  scopes: new Map(),
  /** @type {Map<number, string>} tabId -> scopeId */
  tabToScope: new Map(),
  /** @type {Map<number, string>} groupId -> scopeId */
  groupToScope: new Map(),
  /** @type {Set<number>} 已附加 chrome.debugger 的 tabId */
  attachedTabs: new Set(),
};

let hydrated = false;

async function hydrate() {
  if (hydrated) return;
  hydrated = true;
  const stored = await chrome.storage.local.get([STORAGE_CONFIG_KEY, STORAGE_GROUPS_KEY]);
  const cfg = stored[STORAGE_CONFIG_KEY];
  if (cfg && typeof cfg === 'object') {
    if (typeof cfg.port === 'number' && cfg.port >= 1 && cfg.port <= 65535) {
      state.port = cfg.port;
    }
    if (typeof cfg.token === 'string') {
      state.token = cfg.token;
    }
    state.autoConnect = Boolean(cfg.autoConnect);
  }
  const savedGroups = stored[STORAGE_GROUPS_KEY];
  if (Array.isArray(savedGroups)) {
    for (const entry of savedGroups) {
      if (!entry || typeof entry.scopeId !== 'string' || typeof entry.groupId !== 'number') continue;
      try {
        const group = await chrome.tabGroups.get(entry.groupId);
        const tabs = await chrome.tabs.query({ groupId: group.id });
        const tabIds = tabs.map((t) => t.id).filter((id) => typeof id === 'number');
        if (tabIds.length === 0) continue;
        const normalized = {
          scopeId: entry.scopeId,
          groupId: group.id,
          title: group.title || entry.title || 'Halo',
          color: group.color || entry.color || 'blue',
          tabIds,
          lastActiveAt: typeof entry.lastActiveAt === 'number' ? entry.lastActiveAt : Date.now(),
        };
        state.scopes.set(entry.scopeId, normalized);
        state.groupToScope.set(group.id, entry.scopeId);
        for (const tabId of tabIds) state.tabToScope.set(tabId, entry.scopeId);
      } catch {
        // group no longer exists
      }
    }
  }
}

async function persistGroups() {
  const serialized = [...state.scopes.values()].map((g) => ({
    scopeId: g.scopeId,
    groupId: g.groupId,
    title: g.title,
    color: g.color,
    lastActiveAt: g.lastActiveAt,
  }));
  await chrome.storage.local.set({ [STORAGE_GROUPS_KEY]: serialized });
}

async function persistConfig() {
  await chrome.storage.local.set({
    [STORAGE_CONFIG_KEY]: {
      port: state.port,
      token: state.token,
      autoConnect: state.autoConnect,
    },
  });
}

function getGroupsSummary() {
  return [...state.scopes.values()].map((g) => ({
    scopeId: g.scopeId,
    groupId: g.groupId,
    title: g.title,
    color: g.color,
    tabCount: g.tabIds.length,
    lastActiveAt: g.lastActiveAt,
  }));
}

function getPopupState() {
  const groups = getGroupsSummary();
  return {
    connected: state.connected,
    connecting: state.connecting,
    host: state.host,
    port: state.port,
    token: state.token,
    autoConnect: state.autoConnect,
    groupCount: groups.length,
    groups,
    lastError: state.lastError,
  };
}

function sendJson(payload) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) return false;
  state.socket.send(JSON.stringify(payload));
  return true;
}

function broadcastGroups() {
  sendJson({ type: 'groups', groups: getGroupsSummary() });
}

function clearReconnectTimer() {
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function scheduleReconnect() {
  if (!state.autoConnect || !state.port || !state.token) return;
  clearReconnectTimer();
  const delay = RECONNECT_DELAYS_MS[Math.min(state.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
  state.reconnectAttempt += 1;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void connect();
  }, delay);
  chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: Math.max(0.5, delay / 60000) });
}

function closeSocket(reason = 'Client disconnect') {
  const ws = state.socket;
  state.socket = null;
  state.connected = false;
  state.connecting = false;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    try {
      ws.close(1000, reason);
    } catch {
      // ignore
    }
  }
}

async function connect() {
  await hydrate();
  if (!state.port || !state.token) {
    state.lastError = '请先配置端口与认证 Token';
    return;
  }
  clearReconnectTimer();
  closeSocket('Reconnecting');

  state.connecting = true;
  state.lastError = '';
  const url = `ws://${state.host}:${String(state.port)}/relay?token=${encodeURIComponent(state.token)}`;

  let ws;
  try {
    ws = new WebSocket(url);
  } catch (err) {
    state.connecting = false;
    state.lastError = err && err.message ? err.message : String(err);
    scheduleReconnect();
    return;
  }

  state.socket = ws;

  ws.addEventListener('open', () => {
    if (state.socket !== ws) return;
    state.connected = true;
    state.connecting = false;
    state.reconnectAttempt = 0;
    state.lastError = '';
    chrome.alarms.clear(RECONNECT_ALARM);
    chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.4 });
    const manifest = chrome.runtime.getManifest();
    sendJson({
      type: 'hello',
      extensionId: chrome.runtime.id,
      extensionVersion: manifest.version,
      groups: getGroupsSummary(),
    });
  });

  ws.addEventListener('message', (event) => {
    if (state.socket !== ws) return;
    let frame;
    try {
      frame = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'pong' || frame.type === 'welcome') return;
    if (frame.type === 'request' && typeof frame.id === 'string') {
      void handleRequest(frame);
    }
  });

  ws.addEventListener('close', (event) => {
    if (state.socket !== ws) return;
    state.socket = null;
    state.connected = false;
    state.connecting = false;
    chrome.alarms.clear(HEARTBEAT_ALARM);
    if (event.code === 4001) {
      state.lastError = '宿主已重新生成 Token，请更新配置后重连';
      state.autoConnect = false;
      void persistConfig();
      return;
    }
    if (event.code === 4000) {
      return;
    }
    if (state.autoConnect) {
      if (!state.lastError && event.reason) {
        state.lastError = event.reason;
      }
      scheduleReconnect();
    }
  });

  ws.addEventListener('error', () => {
    if (state.socket !== ws) return;
    state.lastError = '无法连接到 Halo 宿主（请确认端口与 Token 正确）';
  });
}

function allocateGroupTitleAndColor() {
  const usedTitles = new Set([...state.scopes.values()].map((g) => g.title));
  let index = 1;
  while (index < 1000) {
    const title = index === 1 ? 'Halo' : `Halo ${index}`;
    if (!usedTitles.has(title)) {
      return {
        title,
        color: GROUP_COLORS[(index - 1) % GROUP_COLORS.length],
      };
    }
    index += 1;
  }
  return { title: `Halo ${Date.now()}`, color: GROUP_COLORS[0] };
}

function sanitizeNavigationUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return 'about:blank';
  }
  const trimmed = rawUrl.trim();
  if (trimmed === 'about:blank') return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

async function pruneScope(scopeId) {
  const scope = state.scopes.get(scopeId);
  if (!scope) return null;
  const alive = [];
  for (const tabId of scope.tabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && typeof tab.id === 'number') {
        alive.push(tab.id);
      }
    } catch {
      state.tabToScope.delete(tabId);
      state.attachedTabs.delete(tabId);
    }
  }
  if (alive.length === 0) {
    state.groupToScope.delete(scope.groupId);
    state.scopes.delete(scopeId);
    await persistGroups();
    return null;
  }
  scope.tabIds = alive;
  return scope;
}

async function ensureScopeTab(scopeId, options = {}) {
  const existing = await pruneScope(scopeId);
  const url = options.url !== undefined ? sanitizeNavigationUrl(options.url) : undefined;
  const forceNewTab = Boolean(options.newTab);

  if (!existing) {
    const tab = await chrome.tabs.create({ url: url || 'about:blank', active: false });
    if (typeof tab.id !== 'number') throw new Error('Failed to create Chrome tab');
    const { title, color } = allocateGroupTitleAndColor();
    const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(groupId, { title, color, collapsed: false });
    const record = {
      scopeId,
      groupId,
      title,
      color,
      tabIds: [tab.id],
      lastActiveAt: Date.now(),
    };
    state.scopes.set(scopeId, record);
    state.groupToScope.set(groupId, scopeId);
    state.tabToScope.set(tab.id, scopeId);
    await persistGroups();
    broadcastGroups();
    return { scope: record, tabId: tab.id, created: true };
  }

  if (forceNewTab) {
    const tab = await chrome.tabs.create({ url: url || 'about:blank', active: false });
    if (typeof tab.id !== 'number') throw new Error('Failed to create Chrome tab');
    await chrome.tabs.group({ groupId: existing.groupId, tabIds: [tab.id] });
    if (!existing.tabIds.includes(tab.id)) existing.tabIds.push(tab.id);
    existing.lastActiveAt = Date.now();
    state.tabToScope.set(tab.id, scopeId);
    await persistGroups();
    broadcastGroups();
    return { scope: existing, tabId: tab.id, created: true };
  }

  const targetTabId =
    typeof options.tabId === 'number' && existing.tabIds.includes(options.tabId)
      ? options.tabId
      : existing.tabIds[existing.tabIds.length - 1];
  existing.lastActiveAt = Date.now();
  if (url !== undefined) {
    await chrome.tabs.update(targetTabId, { url });
  }
  await persistGroups();
  return { scope: existing, tabId: targetTabId, created: false };
}

async function resolveScopeTab(scopeId, explicitTabId) {
  const scope = await pruneScope(scopeId);
  if (!scope) {
    throw new Error(`No active tab group for scope "${scopeId}". Call "open" first.`);
  }
  if (typeof explicitTabId === 'number') {
    if (!scope.tabIds.includes(explicitTabId)) {
      throw new Error(`Tab ${explicitTabId} does not belong to scope "${scopeId}"`);
    }
    return { scope, tabId: explicitTabId };
  }
  return { scope, tabId: scope.tabIds[scope.tabIds.length - 1] };
}

function waitForTabComplete(tabId, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    const onUpdated = (updatedId, info) => {
      if (updatedId === tabId && info.status === 'complete') finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId)
      .then((tab) => {
        if (tab && tab.status === 'complete') finish();
      })
      .catch(finish);
  });
}

async function ensureDebuggerAttached(tabId) {
  if (state.attachedTabs.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
    state.attachedTabs.add(tabId);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (/already attached/i.test(msg)) {
      state.attachedTabs.add(tabId);
      return;
    }
    throw err;
  }
}

async function cdpSend(tabId, method, params = {}) {
  await ensureDebuggerAttached(tabId);
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function evaluateJson(tabId, expression) {
  const res = await cdpSend(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res && res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || 'Script evaluation failed');
  }
  return res && res.result ? res.result.value : undefined;
}

function buildSnapshotExpression(maxElements) {
  const limit = Math.max(10, Math.min(150, Math.round(maxElements || 60)));
  return `(() => {
    const maxElements = ${limit};
    const selectors = [
      'a[href]',
      'button',
      'input:not([type="hidden"])',
      'textarea',
      'select',
      '[role="button"]',
      '[role="link"]',
      '[role="textbox"]',
      '[role="checkbox"]',
      '[role="radio"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="combobox"]',
      '[contenteditable="true"]',
    ].join(',');
    document.querySelectorAll('[data-halo-ref]').forEach((el) => el.removeAttribute('data-halo-ref'));
    const nodes = Array.from(document.querySelectorAll(selectors));
    const elements = [];
    let seq = 1;
    for (const el of nodes) {
      if (elements.length >= maxElements) break;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      if (rect.bottom < 0 || rect.right < 0 || rect.top > window.innerHeight * 2.5 || rect.left > window.innerWidth * 2) continue;
      const ref = 'e' + seq++;
      el.setAttribute('data-halo-ref', ref);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || undefined;
      const ariaLabel = el.getAttribute('aria-label') || '';
      const placeholder = el.getAttribute('placeholder') || undefined;
      const titleAttr = el.getAttribute('title') || '';
      const textContent = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      const name = (ariaLabel || textContent || placeholder || titleAttr || el.getAttribute('name') || '').slice(0, 120);
      const type = el.getAttribute('type') || undefined;
      const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 200) : undefined;
      const isInput = tag === 'input' || tag === 'textarea' || tag === 'select';
      const rawValue = isInput ? String(el.value ?? '') : undefined;
      const value = rawValue !== undefined ? (type === 'password' ? '***' : rawValue.slice(0, 120)) : undefined;
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      elements.push({
        ref,
        tag,
        ...(role ? { role } : {}),
        name,
        ...(type ? { type } : {}),
        ...(value !== undefined && value !== '' ? { value } : {}),
        ...(placeholder ? { placeholder } : {}),
        ...(href ? { href } : {}),
        ...(disabled ? { disabled: true } : {}),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    }
    const rawText = (document.body?.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim();
    const text = rawText.length > 4000 ? rawText.slice(0, 4000) + '…' : rawText;
    return {
      url: window.location.href,
      title: document.title || '',
      viewport: { width: window.innerWidth, height: window.innerHeight },
      text,
      elements,
    };
  })()`;
}

async function resolveElementCenter(tabId, ref, selector) {
  const refJson = JSON.stringify(typeof ref === 'string' ? ref.trim() : '');
  const selJson = JSON.stringify(typeof selector === 'string' ? selector.trim() : '');
  return evaluateJson(
    tabId,
    `(() => {
      const ref = ${refJson};
      const selector = ${selJson};
      let el = null;
      if (ref) el = document.querySelector('[data-halo-ref=' + JSON.stringify(ref) + ']');
      if (!el && selector) el = document.querySelector(selector);
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const rect = el.getBoundingClientRect();
      return {
        found: true,
        tag: el.tagName.toLowerCase(),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    })()`,
  );
}

async function executeAction(scopeId, action, params = {}) {
  switch (action) {
    case 'open': {
      const { scope, tabId } = await ensureScopeTab(scopeId, {
        url: params.url,
        newTab: params.newTab,
        tabId: params.tabId,
      });
      if (params.url) {
        await waitForTabComplete(tabId, typeof params.timeoutMs === 'number' ? params.timeoutMs : 10000);
      }
      const tab = await chrome.tabs.get(tabId);
      return {
        scopeId,
        groupId: scope.groupId,
        groupTitle: scope.title,
        color: scope.color,
        tabId,
        tabCount: scope.tabIds.length,
        url: tab.url || '',
        title: tab.title || '',
      };
    }

    case 'snapshot': {
      const { scope, tabId } = await resolveScopeTab(scopeId, params.tabId);
      const snapshot = await evaluateJson(tabId, buildSnapshotExpression(params.maxElements));
      return {
        scopeId,
        groupId: scope.groupId,
        groupTitle: scope.title,
        tabId,
        ...snapshot,
      };
    }

    case 'click': {
      const { scope, tabId } = await resolveScopeTab(scopeId, params.tabId);
      let x = typeof params.x === 'number' ? params.x : undefined;
      let y = typeof params.y === 'number' ? params.y : undefined;
      let targetTag;
      if (params.ref || params.selector) {
        const resolved = await resolveElementCenter(tabId, params.ref, params.selector);
        if (!resolved || !resolved.found) {
          throw new Error(`Element not found (${params.ref || params.selector})`);
        }
        x = resolved.x;
        y = resolved.y;
        targetTag = resolved.tag;
      }
      if (typeof x !== 'number' || typeof y !== 'number') {
        throw new Error('click requires ref, selector, or (x, y) coordinates');
      }
      const button = params.button === 'right' || params.button === 'middle' ? params.button : 'left';
      const clickCount = params.doubleClick ? 2 : 1;
      await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
      await cdpSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
      return { ok: true, scopeId, groupId: scope.groupId, tabId, x, y, ...(targetTag ? { target: targetTag } : {}) };
    }

    case 'type': {
      const { scope, tabId } = await resolveScopeTab(scopeId, params.tabId);
      const text = typeof params.text === 'string' ? params.text : '';
      const clear = Boolean(params.clear);
      const submit = Boolean(params.submit);
      if (params.ref || params.selector) {
        const refJson = JSON.stringify(typeof params.ref === 'string' ? params.ref.trim() : '');
        const selJson = JSON.stringify(typeof params.selector === 'string' ? params.selector.trim() : '');
        const clearFlag = clear ? 'true' : 'false';
        const focusRes = await evaluateJson(
          tabId,
          `(() => {
            const ref = ${refJson};
            const selector = ${selJson};
            let el = null;
            if (ref) el = document.querySelector('[data-halo-ref=' + JSON.stringify(ref) + ']');
            if (!el && selector) el = document.querySelector(selector);
            if (!el) return { found: false };
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            el.focus();
            if (${clearFlag}) {
              if ('value' in el) {
                const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                if (setter) setter.call(el, '');
                else el.value = '';
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
              } else if (el.isContentEditable) {
                el.textContent = '';
              }
            }
            return { found: true };
          })()`,
        );
        if (!focusRes || !focusRes.found) {
          throw new Error(`Input element not found (${params.ref || params.selector})`);
        }
      } else if (clear) {
        await evaluateJson(
          tabId,
          `(() => {
            const el = document.activeElement;
            if (!el) return;
            if ('value' in el) {
              el.value = '';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (el.isContentEditable) {
              el.textContent = '';
            }
          })()`,
        );
      }

      if (text) {
        await cdpSend(tabId, 'Input.insertText', { text });
      }
      if (submit) {
        await cdpSend(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
        await cdpSend(tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
        });
      }
      return { ok: true, scopeId, groupId: scope.groupId, tabId, typedLength: text.length };
    }

    case 'screenshot': {
      const { scope, tabId } = await resolveScopeTab(scopeId, params.tabId);
      const result = await cdpSend(tabId, 'Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: Boolean(params.fullPage),
      });
      return {
        scopeId,
        groupId: scope.groupId,
        tabId,
        mimeType: 'image/png',
        dataBase64: result.data,
      };
    }

    case 'listTabs': {
      const scope = await pruneScope(scopeId);
      const tabs = [];
      if (scope) {
        for (const tabId of scope.tabIds) {
          try {
            const tab = await chrome.tabs.get(tabId);
            tabs.push({
              tabId: tab.id,
              url: tab.url || '',
              title: tab.title || '',
              active: Boolean(tab.active),
            });
          } catch {
            // ignore closed tab
          }
        }
      }
      return {
        scopeId,
        ...(scope ? { groupId: scope.groupId, groupTitle: scope.title, color: scope.color } : {}),
        tabs,
        groups: getGroupsSummary(),
      };
    }

    case 'closeGroup': {
      const scope = await pruneScope(scopeId);
      if (!scope) {
        return { ok: true, scopeId, closedTabs: 0 };
      }
      const tabIds = [...scope.tabIds];
      state.scopes.delete(scopeId);
      state.groupToScope.delete(scope.groupId);
      for (const tabId of tabIds) {
        state.tabToScope.delete(tabId);
        if (state.attachedTabs.has(tabId)) {
          state.attachedTabs.delete(tabId);
          try {
            await chrome.debugger.detach({ tabId });
          } catch {
            // ignore
          }
        }
      }
      try {
        await chrome.tabs.remove(tabIds);
      } catch {
        // tabs may already be closed
      }
      await persistGroups();
      broadcastGroups();
      return { ok: true, scopeId, closedTabs: tabIds.length };
    }

    default:
      throw new Error(`Unsupported relay action: ${action}`);
  }
}

async function handleRequest(frame) {
  const { id, scopeId, action, params } = frame;
  try {
    if (typeof scopeId !== 'string' || !scopeId.trim()) {
      throw new Error('Missing scopeId');
    }
    const result = await executeAction(scopeId.trim(), action, params || {});
    sendJson({ type: 'response', id, ok: true, result });
  } catch (err) {
    sendJson({
      type: 'response',
      id,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
}

// Auto-group tabs opened from links inside a Halo-managed tab without stealing focus
chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab.id !== 'number' || typeof tab.openerTabId !== 'number') return;
  const scopeId = state.tabToScope.get(tab.openerTabId);
  if (!scopeId) return;
  const scope = state.scopes.get(scopeId);
  if (!scope) return;
  chrome.tabs.group({ groupId: scope.groupId, tabIds: [tab.id] })
    .then(() => {
      if (!scope.tabIds.includes(tab.id)) {
        scope.tabIds.push(tab.id);
      }
      state.tabToScope.set(tab.id, scopeId);
      scope.lastActiveAt = Date.now();
      void persistGroups();
      broadcastGroups();
    })
    .catch(() => {
      // ignore if tab/group already closed
    });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  state.attachedTabs.delete(tabId);
  const scopeId = state.tabToScope.get(tabId);
  if (!scopeId) return;
  state.tabToScope.delete(tabId);
  const scope = state.scopes.get(scopeId);
  if (!scope) return;
  scope.tabIds = scope.tabIds.filter((id) => id !== tabId);
  if (scope.tabIds.length === 0) {
    state.scopes.delete(scopeId);
    state.groupToScope.delete(scope.groupId);
  }
  void persistGroups();
  broadcastGroups();
});

chrome.tabGroups.onRemoved.addListener((group) => {
  const scopeId = state.groupToScope.get(group.id);
  if (!scopeId) return;
  state.groupToScope.delete(group.id);
  const scope = state.scopes.get(scopeId);
  if (scope) {
    for (const tabId of scope.tabIds) {
      state.tabToScope.delete(tabId);
    }
    state.scopes.delete(scopeId);
  }
  void persistGroups();
  broadcastGroups();
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === 'number') {
    state.attachedTabs.delete(source.tabId);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    if (!state.connected && !state.connecting && state.autoConnect) {
      void connect();
    }
  } else if (alarm.name === HEARTBEAT_ALARM) {
    if (state.connected) {
      sendJson({ type: 'ping' });
    } else if (state.autoConnect && !state.connecting) {
      void connect();
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    await hydrate();
    if (!message || typeof message !== 'object') {
      sendResponse(getPopupState());
      return;
    }
    switch (message.type) {
      case 'getState':
        sendResponse(getPopupState());
        return;
      case 'saveConfigAndConnect': {
        state.port = Number(message.port);
        state.token = String(message.token || '').trim();
        state.autoConnect = true;
        state.reconnectAttempt = 0;
        await persistConfig();
        await connect();
        sendResponse(getPopupState());
        return;
      }
      case 'reconnect': {
        state.autoConnect = true;
        state.reconnectAttempt = 0;
        await persistConfig();
        await connect();
        sendResponse(getPopupState());
        return;
      }
      case 'disconnect': {
        state.autoConnect = false;
        state.lastError = '';
        clearReconnectTimer();
        chrome.alarms.clear(RECONNECT_ALARM);
        chrome.alarms.clear(HEARTBEAT_ALARM);
        closeSocket('User disconnected');
        await persistConfig();
        sendResponse(getPopupState());
        return;
      }
      default:
        sendResponse(getPopupState());
    }
  })().catch((err) => {
    sendResponse({ ...getPopupState(), lastError: String(err) });
  });
  return true;
});

chrome.runtime.onInstalled.addListener(() => {
  void hydrate();
});

chrome.runtime.onStartup.addListener(() => {
  void hydrate().then(() => {
    if (state.autoConnect) void connect();
  });
});

void hydrate().then(() => {
  if (state.autoConnect) void connect();
});
