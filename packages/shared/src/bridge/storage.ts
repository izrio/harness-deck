/** 远端存储（Google Cloud Storage / Google Drive / WebDAV）与本地/远端文件管理消息。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

export const storageMessages = [
  /** 远端存储（Google Cloud Storage / Google Drive / WebDAV）与文件管理操作。 */
  z.object({
    type: z.literal('upsertRemoteStorage'),
    payload: z.object({
      id: z.string().min(1).max(120).optional(),
      name: z.string().min(1).max(120),
      kind: z.enum(['google-cloud-storage', 'google-drive', 'webdav']),
      endpoint: z.string().max(2_048).optional(),
      bucket: z.string().max(256).optional(),
      rootPath: z.string().max(1_024).optional(),
      username: z.string().max(256).optional(),
      /** undefined 保留原凭据；非空写入 SecretStorage（密码 / Access Token / Service Account JSON / Refresh Token JSON）。 */
      secret: z.string().max(64_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('deleteRemoteStorage'),
    payload: z.object({ id: z.string().min(1).max(120) }),
  }),
  z.object({
    type: z.literal('testRemoteStorage'),
    payload: z.object({ id: z.string().min(1).max(120) }),
  }),
  /** 探测本机 gcloud / Google OAuth 一键授权就绪状态（只读、无副作用）。 */
  z.object({ type: z.literal('probeRemoteStorageAuth'), payload: empty }),
  /** 启动 Google 浏览器一键登录授权（本地 OAuth PKCE 回环或本机 gcloud ADC）。 */
  z.object({
    type: z.literal('startRemoteStorageOAuth'),
    payload: z.object({
      kind: z.enum(['google-drive', 'google-cloud-storage']),
      method: z.enum(['oauth', 'gcloud']),
      storageId: z.string().min(1).max(120).optional(),
      name: z.string().max(120).optional(),
      bucket: z.string().max(256).optional(),
      rootPath: z.string().max(1_024).optional(),
      clientId: z.string().max(512).optional(),
      clientSecret: z.string().max(512).optional(),
    }),
  }),
  /** 取消正在进行的浏览器授权回调等待。 */
  z.object({ type: z.literal('cancelRemoteStorageOAuth'), payload: empty }),
  z.object({
    type: z.literal('listRemoteFiles'),
    payload: z.object({
      requestId: z.number().int(),
      storageId: z.string().min(1).max(120),
      dirPath: z.string().max(4_096).optional(),
      query: z.string().max(500).optional(),
    }),
  }),
  z.object({
    type: z.literal('previewRemoteFile'),
    payload: z.object({
      storageId: z.string().min(1).max(120),
      entryId: z.string().min(1).max(4_096),
      path: z.string().min(1).max(4_096),
      name: z.string().min(1).max(512),
    }),
  }),
  z.object({
    type: z.literal('downloadRemoteFile'),
    payload: z.object({
      storageId: z.string().min(1).max(120),
      entryId: z.string().min(1).max(4_096),
      path: z.string().min(1).max(4_096),
      name: z.string().min(1).max(512),
    }),
  }),
  z.object({
    type: z.literal('uploadRemoteFiles'),
    payload: z.object({
      storageId: z.string().min(1).max(120),
      dirPath: z.string().max(4_096).optional(),
      /** 未提供时由宿主弹出系统文件选择框读取本地文件；提供时直接上传 base64 内容（支持移动端/浏览器）。 */
      files: z
        .array(
          z.object({
            name: z.string().min(1).max(512),
            dataBase64: z.string().max(32 * 1024 * 1024),
            mimeType: z.string().max(256).optional(),
          }),
        )
        .max(20)
        .optional(),
    }),
  }),
  z.object({
    type: z.literal('deleteRemoteFile'),
    payload: z.object({
      storageId: z.string().min(1).max(120),
      entryId: z.string().min(1).max(4_096),
      path: z.string().min(1).max(4_096),
      name: z.string().min(1).max(512),
      kind: z.enum(['file', 'directory']),
    }),
  }),
  z.object({
    type: z.literal('createRemoteFolder'),
    payload: z.object({
      storageId: z.string().min(1).max(120),
      dirPath: z.string().max(4_096).optional(),
      name: z.string().min(1).max(256),
    }),
  }),
  /** 本地工作区文件管理常用操作（严格限定在当前工作区目录内）。 */
  z.object({
    type: z.literal('deleteLocalFile'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      kind: z.enum(['file', 'directory']),
    }),
  }),
  z.object({
    type: z.literal('createLocalFolder'),
    payload: z.object({
      dirPath: z.string().max(4_096).optional(),
      name: z.string().min(1).max(256),
    }),
  }),
  z.object({
    type: z.literal('createLocalFile'),
    payload: z.object({
      dirPath: z.string().max(4_096).optional(),
      name: z.string().min(1).max(256),
    }),
  }),
  z.object({
    type: z.literal('renameLocalFile'),
    payload: z.object({
      oldPath: z.string().min(1).max(4_096),
      newPath: z.string().min(1).max(4_096),
    }),
  }),
  z.object({
    type: z.literal('openLocalFileInEditor'),
    payload: z.object({
      path: z.string().min(1).max(4_096),
      startLine: z.number().int().positive().max(1_000_000).optional(),
    }),
  }),
  z.object({
    type: z.literal('uploadLocalFiles'),
    payload: z.object({
      dirPath: z.string().max(4_096).optional(),
      files: z
        .array(
          z.object({
            name: z.string().min(1).max(512),
            dataBase64: z.string().max(32 * 1024 * 1024),
          }),
        )
        .max(20)
        .optional(),
    }),
  }),
] as const;
