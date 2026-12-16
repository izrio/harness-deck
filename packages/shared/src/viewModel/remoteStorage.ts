// ────────────────────────────────────────────────────────────
// 工作区文件 -> 远端存储（Google Cloud Storage / Google Drive / WebDAV）
// ────────────────────────────────────────────────────────────

export type RemoteStorageKind = 'google-cloud-storage' | 'google-drive' | 'webdav';

/** 已保存的远端存储源视图（不含任何密钥或私钥）。 */
export interface RemoteStorageView {
  readonly id: string;
  readonly name: string;
  readonly kind: RemoteStorageKind;
  /** WebDAV 服务地址（如 https://dav.example.com/dav）。 */
  readonly endpoint?: string;
  /** Google Cloud Storage Bucket 名称。 */
  readonly bucket?: string;
  /** 根目录路径/前缀或 Google Drive 根文件夹 ID（缺省为根目录）。 */
  readonly rootPath?: string;
  /** 脱敏展示用账号标识（WebDAV 用户名或 Service Account client_email）。 */
  readonly username?: string;
  /** 是否已在本地 SecretStorage 中保存认证凭据。 */
  readonly hasSecret: boolean;
  readonly createdAt: number;
}

/** 远端文件/目录条目。 */
export interface RemoteFileEntry {
  /** 底层唯一标识（GCS object key / Google Drive fileId / WebDAV 相对路径）。 */
  readonly id: string;
  readonly name: string;
  /** 相对于存储根路径的规范化路径（以 `/` 分隔）。 */
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly size?: number;
  readonly modifiedAt?: number;
  readonly mimeType?: string;
}

export interface RemoteStorageBreadcrumb {
  readonly id: string;
  readonly label: string;
}

/** 列出远端某目录内容的单播结果。 */
export interface RemoteStorageListResult {
  readonly requestId: number;
  readonly storageId: string;
  readonly dirPath: string;
  readonly breadcrumbs: readonly RemoteStorageBreadcrumb[];
  readonly items: readonly RemoteFileEntry[];
  readonly error?: string;
}

/** 远端存储一键登录授权进度与结果。 */
export interface RemoteStorageAuthState {
  readonly status: 'idle' | 'authorizing' | 'succeeded' | 'error';
  readonly kind?: RemoteStorageKind;
  readonly method?: 'oauth' | 'gcloud';
  readonly email?: string;
  readonly storageId?: string;
  readonly error?: string;
}

/** 已配置的远端存储源列表状态。 */
export interface RemoteStoragesState {
  readonly items: readonly RemoteStorageView[];
  /** 是否已完整配置 Google OAuth 桌面端凭据（同时具备 Client ID 与 Client Secret）。 */
  readonly googleOAuthConfigured?: boolean;
  /** 本机安全存储或环境变量中是否已保存 Google OAuth Client Secret（明文绝不下发到 Webview）。 */
  readonly googleOAuthHasSecret?: boolean;
  /** 已保存的 Google OAuth Client ID（非敏感，用于表单回显）。 */
  readonly googleClientId?: string;
  /** 本机是否检测到 gcloud CLI（可零配置拉起官方浏览器授权）。 */
  readonly gcloudAvailable?: boolean;
  /** 本机是否已存在可直接复用的 gcloud ADC 登录态。 */
  readonly gcloudAdcReady?: boolean;
  /** 当前进行中或最近一次一键授权的状态。 */
  readonly auth?: RemoteStorageAuthState;
}
