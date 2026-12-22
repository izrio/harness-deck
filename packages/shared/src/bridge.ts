/**
 * Host ↔ Webview 消息。所有消息都是 `{ type, payload }`；Host 收到 Webview 消息后先用 schema 校验再处理。
 * 设计见 docs/DESIGN.md 5.6。
 */

import { z } from 'zod';
import { chatMessages } from './bridge/chat.ts';
import { circleMessages } from './bridge/circle.ts';
import { extensionsMessages } from './bridge/extensions.ts';
import { providersAccountsMessages } from './bridge/providersAccounts.ts';
import { remoteMessages } from './bridge/remote.ts';
import { settingsMessages } from './bridge/settings.ts';
import { sourceControlMessages } from './bridge/sourceControl.ts';
import { storageMessages } from './bridge/storage.ts';
import { terminalBrowserMessages } from './bridge/terminalBrowser.ts';
import { workbenchMessages } from './bridge/workbench.ts';

export { filePickKindSchema, type FilePickKind, type PromptImage } from './bridge/primitives.ts';
export type { HostIdeKind, HostSnapshot, HostToWebview, ItemsPatch } from './bridge/hostToWebview.ts';

export const webviewToHostSchema = z.discriminatedUnion('type', [
  ...chatMessages,
  ...sourceControlMessages,
  ...terminalBrowserMessages,
  ...settingsMessages,
  ...workbenchMessages,
  ...extensionsMessages,
  ...circleMessages,
  ...providersAccountsMessages,
  ...remoteMessages,
  ...storageMessages,
]);

export type WebviewToHost = z.infer<typeof webviewToHostSchema>;

/**
 * 解析来自 Webview 的消息；格式不对时返回 undefined，由调用方记录日志并丢弃。
 * @param value - `onDidReceiveMessage` 收到的原始值。
 */
export function parseWebviewMessage(value: unknown): WebviewToHost | undefined {
  const parsed = webviewToHostSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
