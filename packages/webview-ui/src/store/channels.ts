import type {
  BrowserConsoleCompletionsEvent,
  BrowserConsoleObjectEvent,
  BrowserDomChildrenEvent,
  BrowserElementScreenshotEvent,
  BrowserFindInPageEvent,
  BrowserFrameEvent,
  BrowserInspectEvent,
  BrowserNetworkBodyEvent,
} from './types.ts';

const MAX_LOCAL_TERM_BUF = 512 * 1024;

const terminalOutputListeners = new Set<(event: { readonly id: string; readonly data: string; readonly reset?: boolean }) => void>();
const terminalBuffers = new Map<string, string>();

const DEFAULT_BROWSER_TAB_ID = 'browser';
const browserFrameListeners = new Set<(frame: BrowserFrameEvent) => void>();
const lastBrowserFramesByTab = new Map<string, BrowserFrameEvent>();
const browserInspectListeners = new Set<(event: BrowserInspectEvent) => void>();
const browserDomChildrenListeners = new Set<(event: BrowserDomChildrenEvent) => void>();
const browserNetworkBodyListeners = new Set<(event: BrowserNetworkBodyEvent) => void>();
const browserClipboardListeners = new Set<(text: string) => void>();
const browserConsoleObjectListeners = new Set<(event: BrowserConsoleObjectEvent) => void>();
const browserConsoleCompletionsListeners = new Set<(event: BrowserConsoleCompletionsEvent) => void>();
const browserElementScreenshotListeners = new Set<(event: BrowserElementScreenshotEvent) => void>();
const browserFindInPageListeners = new Set<(event: BrowserFindInPageEvent) => void>();

export function subscribeTerminalOutput(
  listener: (event: { readonly id: string; readonly data: string; readonly reset?: boolean }) => void,
): () => void {
  terminalOutputListeners.add(listener);
  return () => terminalOutputListeners.delete(listener);
}

export function getTerminalBuffer(id: string): string {
  return terminalBuffers.get(id) ?? '';
}

export function clearTerminalBuffer(id: string): void {
  terminalBuffers.delete(id);
}

export function recordTerminalOutput(id: string, data: string, reset?: boolean): void {
  if (reset) {
    terminalBuffers.set(id, data);
    return;
  }
  const next = (terminalBuffers.get(id) ?? '') + data;
  terminalBuffers.set(id, next.length > MAX_LOCAL_TERM_BUF ? next.slice(next.length - MAX_LOCAL_TERM_BUF) : next);
}

export function emitTerminalOutput(event: { readonly id: string; readonly data: string; readonly reset?: boolean }): void {
  for (const listener of terminalOutputListeners) listener(event);
}

export function subscribeBrowserFrame(listener: (frame: BrowserFrameEvent) => void): () => void {
  browserFrameListeners.add(listener);
  return () => browserFrameListeners.delete(listener);
}

export function getLastBrowserFrame(tabId = DEFAULT_BROWSER_TAB_ID): BrowserFrameEvent | undefined {
  return lastBrowserFramesByTab.get(tabId);
}

export function clearBrowserFrameForTab(tabId: string): void {
  lastBrowserFramesByTab.delete(tabId);
}

export function emitBrowserFrame(frame: BrowserFrameEvent, tabId?: string): void {
  const resolvedTabId = tabId ?? frame.tabId ?? DEFAULT_BROWSER_TAB_ID;
  const enriched: BrowserFrameEvent = { ...frame, tabId: resolvedTabId };
  lastBrowserFramesByTab.set(resolvedTabId, enriched);
  for (const listener of browserFrameListeners) listener(enriched);
}

export function subscribeBrowserInspect(listener: (event: BrowserInspectEvent) => void): () => void {
  browserInspectListeners.add(listener);
  return () => browserInspectListeners.delete(listener);
}

export function emitBrowserInspect(event: BrowserInspectEvent): void {
  for (const listener of browserInspectListeners) listener(event);
}

export function subscribeBrowserDomChildren(listener: (event: BrowserDomChildrenEvent) => void): () => void {
  browserDomChildrenListeners.add(listener);
  return () => browserDomChildrenListeners.delete(listener);
}

export function emitBrowserDomChildren(event: BrowserDomChildrenEvent): void {
  for (const listener of browserDomChildrenListeners) listener(event);
}

export function subscribeBrowserNetworkBody(listener: (event: BrowserNetworkBodyEvent) => void): () => void {
  browserNetworkBodyListeners.add(listener);
  return () => browserNetworkBodyListeners.delete(listener);
}

export function emitBrowserNetworkBody(event: BrowserNetworkBodyEvent): void {
  for (const listener of browserNetworkBodyListeners) listener(event);
}

export function subscribeBrowserClipboard(listener: (text: string) => void): () => void {
  browserClipboardListeners.add(listener);
  return () => browserClipboardListeners.delete(listener);
}

export function emitBrowserClipboard(text: string): void {
  for (const listener of browserClipboardListeners) listener(text);
}

export function subscribeBrowserConsoleObject(listener: (event: BrowserConsoleObjectEvent) => void): () => void {
  browserConsoleObjectListeners.add(listener);
  return () => browserConsoleObjectListeners.delete(listener);
}

export function emitBrowserConsoleObject(event: BrowserConsoleObjectEvent): void {
  for (const listener of browserConsoleObjectListeners) listener(event);
}

export function subscribeBrowserConsoleCompletions(
  listener: (event: BrowserConsoleCompletionsEvent) => void,
): () => void {
  browserConsoleCompletionsListeners.add(listener);
  return () => browserConsoleCompletionsListeners.delete(listener);
}

export function emitBrowserConsoleCompletions(event: BrowserConsoleCompletionsEvent): void {
  for (const listener of browserConsoleCompletionsListeners) listener(event);
}

export function subscribeBrowserElementScreenshot(
  listener: (event: BrowserElementScreenshotEvent) => void,
): () => void {
  browserElementScreenshotListeners.add(listener);
  return () => browserElementScreenshotListeners.delete(listener);
}

export function emitBrowserElementScreenshot(event: BrowserElementScreenshotEvent): void {
  for (const listener of browserElementScreenshotListeners) listener(event);
}

export function subscribeBrowserFindInPage(
  listener: (event: BrowserFindInPageEvent) => void,
): () => void {
  browserFindInPageListeners.add(listener);
  return () => browserFindInPageListeners.delete(listener);
}

export function emitBrowserFindInPage(event: BrowserFindInPageEvent): void {
  for (const listener of browserFindInPageListeners) listener(event);
}

export function resetChannelsForTests(): void {
  terminalBuffers.clear();
  lastBrowserFramesByTab.clear();
}
