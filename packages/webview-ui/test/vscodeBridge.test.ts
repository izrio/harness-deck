// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostToWebview } from '@harness-deck/shared';
import { isTrustedIdeMessageEvent, startHostBridge } from '../src/vscode.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

describe('IDE Webview Host Bridge (VS Code / JetBrains)', () => {
  let stopBridge: (() => void) | undefined;

  beforeEach(() => {
    vscode.reset();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    stopBridge?.();
    stopBridge = undefined;
    document.body.innerHTML = '';
  });

  it('accepts host messages from VS Code outer webview shell when window.parent is shadowed to window', () => {
    const received: HostToWebview[] = [];
    stopBridge = startHostBridge((msg) => received.push(msg));
    expect(vscode.posted).toEqual([{ type: 'ready', payload: {} }]);

    // VS Code's active-frame preload runs `window.parent = window`, so the real outer webview host
    // window passed as `event.source` is distinct from both `window` and `window.parent`.
    const outerVsCodeHostWindow = {} as unknown as Window;
    expect(window.parent).toBe(window);
    expect(outerVsCodeHostWindow).not.toBe(window);
    expect(outerVsCodeHostWindow).not.toBe(window.parent);

    const snapshotMessage: HostToWebview = { type: 'snapshot', payload: makeSnapshot() };
    const event = new MessageEvent('message', {
      data: snapshotMessage,
      origin: 'vscode-webview://0a1b2c3d4e5f',
    });
    Object.defineProperty(event, 'source', { value: outerVsCodeHostWindow });
    window.dispatchEvent(event);

    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe('snapshot');
  });

  it('accepts same-origin host messages in VS Code Web / code-server even with external parent source', () => {
    const received: HostToWebview[] = [];
    stopBridge = startHostBridge((msg) => received.push(msg));

    const outerHostWindow = {} as unknown as Window;
    const msg: HostToWebview = { type: 'toast', payload: { level: 'info', text: 'ok' } };
    const event = new MessageEvent('message', {
      data: msg,
      origin: window.location.origin,
    });
    Object.defineProperty(event, 'source', { value: outerHostWindow });
    window.dispatchEvent(event);

    expect(received).toEqual([msg]);
  });

  it('accepts synthetic MessageEvents dispatched by JetBrains JCEF (source=null, origin="")', () => {
    const received: HostToWebview[] = [];
    stopBridge = startHostBridge((msg) => received.push(msg));

    const msg: HostToWebview = { type: 'toast', payload: { level: 'info', text: 'jcef' } };
    window.dispatchEvent(new MessageEvent('message', { data: msg }));

    expect(received).toEqual([msg]);
  });

  it('rejects messages from sandboxed opaque-origin ("null") and cross-origin senders', () => {
    const received: HostToWebview[] = [];
    stopBridge = startHostBridge((msg) => received.push(msg));

    const payload: HostToWebview = { type: 'toast', payload: { level: 'error', text: 'spoofed' } };

    window.dispatchEvent(new MessageEvent('message', { data: payload, origin: 'null' }));
    window.dispatchEvent(new MessageEvent('message', { data: payload, origin: 'https://evil.example' }));

    expect(received).toHaveLength(0);
  });

  it('rejects messages originating from child iframes even when origin matches', () => {
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const childWindow = iframe.contentWindow;
    expect(childWindow).toBeTruthy();

    const received: HostToWebview[] = [];
    stopBridge = startHostBridge((msg) => received.push(msg));

    const payload: HostToWebview = { type: 'toast', payload: { level: 'error', text: 'from-child' } };
    const event = new MessageEvent('message', {
      data: payload,
      origin: window.location.origin,
    });
    Object.defineProperty(event, 'source', { value: childWindow });
    window.dispatchEvent(event);

    expect(isTrustedIdeMessageEvent(event)).toBe(false);
    expect(received).toHaveLength(0);
  });

  it('ignores malformed payloads without a string type field', () => {
    const received: HostToWebview[] = [];
    stopBridge = startHostBridge((msg) => received.push(msg));

    window.dispatchEvent(new MessageEvent('message', { data: null }));
    window.dispatchEvent(new MessageEvent('message', { data: 'hello' }));
    window.dispatchEvent(new MessageEvent('message', { data: { payload: {} } }));

    expect(received).toHaveLength(0);
  });
});
