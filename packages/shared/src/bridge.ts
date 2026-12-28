/**
 * Host ↔ Webview 消息。所有消息都是 `{ type, payload }`；Host 收到 Webview 消息后先用 schema 校验再处理。
 * 设计见 docs/DESIGN.md 5.6。
 */

import { z } from 'zod';
import { chatMessages } from './bridge/chat.ts';
import { circleMessages } from './bridge/circle.ts';
import { extensionsMessages } from './bridge/extensions.ts';
import { memoryMessages } from './bridge/memory.ts';
import { providersAccountsMessages } from './bridge/providersAccounts.ts';
import { remoteMessages } from './bridge/remote.ts';
import { settingsMessages } from './bridge/settings.ts';
import { sourceControlMessages } from './bridge/sourceControl.ts';
import { storageMessages } from './bridge/storage.ts';
import { terminalBrowserMessages } from './bridge/terminalBrowser.ts';
import { workbenchMessages } from './bridge/workbench.ts';

export { filePickKindSchema, type FilePickKind, type PromptImage } from './bridge/primitives.ts';
export type { HostIdeKind, HostSnapshot, HostToWebview, ItemsPatch } from './bridge/hostToWebview.ts';

const webviewToHostMessages = [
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
  ...memoryMessages,
] as const;

export const webviewToHostSchema = z.discriminatedUnion('type', [...webviewToHostMessages]);

export type WebviewToHost = z.infer<typeof webviewToHostSchema>;

let messageSchemaByType: Map<string, z.ZodType> | undefined;

function getMessageSchemaByType(): Map<string, z.ZodType> {
  if (!messageSchemaByType) {
    const map = new Map<string, z.ZodType>();
    for (const schema of webviewToHostMessages) {
      const literalValue = schema.shape.type.value;
      if (typeof literalValue === 'string') {
        map.set(literalValue, schema);
      }
    }
    messageSchemaByType = map;
  }
  return messageSchemaByType;
}

/**
 * 解析来自 Webview 的消息；格式不对时返回 undefined，由调用方记录日志并丢弃。
 * 按 `type` 惰性构建索引 `Map` 直接定位单条 schema，避免每次校验遍历/构造全量联合错误。
 * @param value - `onDidReceiveMessage` 收到的原始值。
 */
export function parseWebviewMessage(value: unknown): WebviewToHost | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const msgType = (value as { type?: unknown }).type;
  if (typeof msgType !== 'string') return undefined;
  const schema = getMessageSchemaByType().get(msgType);
  if (!schema) return undefined;
  const parsed = schema.safeParse(value);
  return parsed.success ? (parsed.data as WebviewToHost) : undefined;
}
