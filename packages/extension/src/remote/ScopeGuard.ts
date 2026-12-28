/**
 * 远程桥接安全守卫（HD-23 / HD-26）：
 * 1. Host / Origin 防 DNS Rebinding 校验
 * 2. 只读作用域（read-only）拦截写操作；operate / owner 作用域放行全部宿主与配置操作
 */
import type { RemoteScope, WebviewToHost } from '@harness-deck/shared';

/** read-only 作用域允许的只读消息类型。 */
const READ_ONLY_ALLOWED_TYPES: ReadonlySet<WebviewToHost['type']> = new Set([
  'ready',
  'loadOlder',
  'openDiff',
  'openSourceControlDiff',
  'sourceControlSetDiffMode',
  'sourceControlSetDiffBaseRef',
  'sourceControlFetchCiLogs',
  'sourceControlFetchPrReviews',
  'sourceControlFetchLog',
  'sourceControlFetchCommitDetail',
  'sourceControlOpenCommitFileDiff',
  'sourceControlFetchStashDetail',
  'sourceControlOpenStashFileDiff',
  'previewApproval',
  'previewMarkdown',
  'previewFile',
  'refreshSourceControl',
  'switchSession',
  'activateTab',
  'setSplitTabs',
  'openFile',
  'loadImage',
  'loadMarkdownImage',
  'searchFiles',
  'listWorkspaceFiles',
  'searchWorkspaceContent',
  'fetchQuota',
  'markUnreadRead',
  'markScheduleRunRead',
  'registerWebPushSubscription',
  'unregisterWebPushSubscription',
  'terminalSelect',
  'refreshPorts',
  'getCliStatus',
  'fetchSkillMarket',
  'fetchSkillMarketDetail',
  'fetchMcpMarket',
  'fetchMcpMarketDetail',
  'browserRequestFrame',
  'browserFrameAck',
  'browserGetConsoleObject',
  'browserCaptureElementScreenshot',
  'listRemoteFiles',
  'previewRemoteFile',
  'fetchUsageSummary',
  'exportUsageCsv',
  'previewSessionRelocation',
  'memoryRefresh',
  'memoryExport',
]);

export function extractHostname(hostHeader: string): string | undefined {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end <= 1) return undefined;
    return trimmed.slice(1, end);
  }
  const colon = trimmed.indexOf(':');
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}

export function isAllowedHostHeader(hostHeader: string | undefined, allowedHosts: ReadonlySet<string>): boolean {
  if (!hostHeader) return false;
  const hostname = extractHostname(hostHeader);
  if (!hostname) return false;
  return allowedHosts.has(hostname);
}

export function isAllowedOriginHeader(
  originHeader: string | undefined,
  allowedHosts: ReadonlySet<string>,
  allowedOrigins?: ReadonlySet<string>,
): boolean {
  if (!originHeader) return true;
  if (allowedOrigins?.has(originHeader.toLowerCase())) return true;
  try {
    const url = new URL(originHeader);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return allowedHosts.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function authorizeRemoteMessage(
  scope: RemoteScope,
  message: WebviewToHost,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (scope === 'read-only' && !READ_ONLY_ALLOWED_TYPES.has(message.type)) {
    return { ok: false, reason: `Read-only remote device cannot execute "${message.type}"` };
  }
  return { ok: true };
}
