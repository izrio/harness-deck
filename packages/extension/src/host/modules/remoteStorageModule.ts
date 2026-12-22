import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type {
  ClientSurface,
  HostToWebview,
  RemoteStorageAuthState,
  RemoteStoragesState,
  WebviewToHost,
} from '@harness-deck/shared';
import { t } from '../../i18n.ts';
import { createProxyAwareFetch, describeFetchError } from '../../providers/proxyFetch.ts';
import { buildMobileFileContent } from '../../remote/mobileDiff.ts';
import {
  GOOGLE_OAUTH_CLIENT_ID_KEY,
  GOOGLE_OAUTH_CLIENT_SECRET_KEY,
  probeGcloudAuth,
  startGcloudAdcAuth,
  startGoogleLoopbackOAuth,
  type ActiveGoogleAuthHandle,
  type GcloudProbeResult,
} from '../../storage/GoogleStorageAuth.ts';
import { createRemoteStorageAdapter, type RemoteStorageAdapter } from '../../storage/RemoteStorageClient.ts';
import { RemoteStorageStore } from '../../storage/RemoteStorageStore.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface RemoteStorageModuleDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly getWorkspacePath: () => string;
  readonly getClientSurface: () => ClientSurface | undefined;
  readonly processEnv: (extra?: Readonly<Record<string, string | undefined>>) => Record<string, string | undefined>;
  readonly fetchImpl?: typeof fetch;
  readonly onCancelMcpOAuth?: () => void;
}

export interface RemoteStorageModule {
  readonly buildState: () => RemoteStoragesState;
  readonly push: () => void;
  readonly hydrateOnBoot: () => void;
  readonly resolveAdapter: (storageId: string) => Promise<RemoteStorageAdapter | undefined>;
  readonly handleMessage: (message: WebviewToHost) => boolean;
  readonly dispose: () => void;
}

export function createRemoteStorageModule(deps: RemoteStorageModuleDeps): RemoteStorageModule {
  const { platform, post } = deps;
  const remoteStorageStore = new RemoteStorageStore(platform.globalState, platform.secrets);
  const remoteStorageAdapters = new Map<string, { readonly signature: string; readonly adapter: RemoteStorageAdapter }>();
  let gcloudProbeCache: GcloudProbeResult | undefined;
  let googleOAuthHasSecretCache = Boolean(process.env.HALO_GOOGLE_OAUTH_CLIENT_SECRET?.trim());
  let remoteStorageAuthState: RemoteStorageAuthState = { status: 'idle' };
  let activeGoogleAuthHandle: ActiveGoogleAuthHandle | undefined;
  let googleAuthSeq = 0;

  const refreshGoogleOAuthSecretStatus = async (): Promise<boolean> => {
    const stored = (await platform.secrets.get(GOOGLE_OAUTH_CLIENT_SECRET_KEY))?.trim();
    googleOAuthHasSecretCache = Boolean(stored || process.env.HALO_GOOGLE_OAUTH_CLIENT_SECRET?.trim());
    return googleOAuthHasSecretCache;
  };

  const resolveGoogleOAuthClientId = (): string | undefined => {
    const saved = platform.globalState.get<unknown>(GOOGLE_OAUTH_CLIENT_ID_KEY);
    if (typeof saved === 'string' && saved.trim()) return saved.trim();
    const envVal = process.env.HALO_GOOGLE_OAUTH_CLIENT_ID?.trim();
    return envVal || undefined;
  };

  const buildState = (): RemoteStoragesState => {
    const googleClientId = resolveGoogleOAuthClientId();
    const googleOAuthHasSecret = googleOAuthHasSecretCache;
    return {
      ...remoteStorageStore.toState(),
      googleOAuthConfigured: Boolean(googleClientId && googleOAuthHasSecret),
      googleOAuthHasSecret,
      ...(googleClientId ? { googleClientId } : {}),
      ...(gcloudProbeCache
        ? { gcloudAvailable: gcloudProbeCache.gcloudAvailable, gcloudAdcReady: gcloudProbeCache.adcReady }
        : {}),
      ...(remoteStorageAuthState.status !== 'idle' ? { auth: remoteStorageAuthState } : {}),
    };
  };

  const push = (): void => {
    post({ type: 'remoteStorages', payload: buildState() });
  };

  const setAuthState = (next: RemoteStorageAuthState): void => {
    remoteStorageAuthState = next;
    post({ type: 'remoteStorageAuthProgress', payload: next });
    push();
  };

  const resolveStorageAdapter = async (storageId: string): Promise<{
    readonly config: ReturnType<RemoteStorageStore['get']>;
    readonly adapter?: RemoteStorageAdapter;
  }> => {
    const config = remoteStorageStore.get(storageId);
    if (!config) return { config: undefined };
    const secret = await remoteStorageStore.getSecret(storageId);
    const signature = JSON.stringify([
      config.kind,
      config.endpoint,
      config.bucket,
      config.rootPath,
      config.username,
      secret ?? '',
    ]);
    const cached = remoteStorageAdapters.get(storageId);
    if (cached && cached.signature === signature) {
      return { config, adapter: cached.adapter };
    }
    const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
    const adapter = createRemoteStorageAdapter(config, secret, fetchImpl);
    remoteStorageAdapters.set(storageId, { signature, adapter });
    return { config, adapter };
  };

  const resolveAdapter = async (storageId: string): Promise<RemoteStorageAdapter | undefined> => {
    const { adapter } = await resolveStorageAdapter(storageId);
    return adapter;
  };

  const hydrateOnBoot = (): void => {
    void Promise.all([remoteStorageStore.hydrateSecretPresence(), refreshGoogleOAuthSecretStatus()]).then(
      ([, hasSecret]) => {
        if (remoteStorageStore.list().length > 0 || hasSecret) {
          push();
        }
      },
    );
  };

  const handleMessage = (message: WebviewToHost): boolean => {
    if (message.type === 'upsertRemoteStorage') {
      void (async () => {
        const saved = await remoteStorageStore.upsert(message.payload);
        remoteStorageAdapters.delete(saved.id);
        push();
        post({ type: 'toast', payload: { level: 'info', text: t('storage.saved', saved.name) } });
      })();
      return true;
    }

    if (message.type === 'deleteRemoteStorage') {
      void (async () => {
        const existing = remoteStorageStore.get(message.payload.id);
        remoteStorageAdapters.delete(message.payload.id);
        const removed = await remoteStorageStore.remove(message.payload.id);
        push();
        if (removed && existing) {
          post({ type: 'toast', payload: { level: 'info', text: t('storage.deleted', existing.name) } });
        }
      })();
      return true;
    }

    if (message.type === 'probeRemoteStorageAuth') {
      void (async () => {
        const [probe] = await Promise.all([probeGcloudAuth(), refreshGoogleOAuthSecretStatus()]);
        gcloudProbeCache = probe;
        push();
      })();
      return true;
    }

    if (message.type === 'cancelRemoteStorageOAuth') {
      googleAuthSeq += 1;
      activeGoogleAuthHandle?.cancel();
      activeGoogleAuthHandle = undefined;
      deps.onCancelMcpOAuth?.();
      setAuthState({ status: 'idle' });
      return true;
    }

    if (message.type === 'startRemoteStorageOAuth') {
      void (async () => {
        const { kind, method, storageId, name, bucket, rootPath, clientId, clientSecret } = message.payload;
        if (kind === 'google-cloud-storage' && !bucket?.trim()) {
          const err = t('storage.authBucketMissing');
          setAuthState({ status: 'error', kind, method, error: err });
          post({ type: 'toast', payload: { level: 'error', text: err } });
          return;
        }

        const seq = ++googleAuthSeq;
        activeGoogleAuthHandle?.cancel();
        activeGoogleAuthHandle = undefined;

        const previousClientId = resolveGoogleOAuthClientId();
        const incomingClientId = clientId?.trim();
        const incomingClientSecret = clientSecret?.trim();
        const resolvedClientId = incomingClientId || previousClientId;
        let resolvedClientSecret = incomingClientSecret || undefined;
        if (method === 'oauth') {
          if (!resolvedClientId) {
            const err = t('storage.authClientIdMissing');
            setAuthState({ status: 'error', kind, method, error: err });
            post({ type: 'toast', payload: { level: 'error', text: err } });
            return;
          }
          const clientIdChanged = Boolean(incomingClientId && previousClientId && incomingClientId !== previousClientId);
          if (clientIdChanged && !incomingClientSecret) {
            const err = t('storage.authClientSecretMissing');
            setAuthState({ status: 'error', kind, method, error: err });
            post({ type: 'toast', payload: { level: 'error', text: err } });
            return;
          }
          if (incomingClientSecret) {
            await platform.secrets.store(GOOGLE_OAUTH_CLIENT_SECRET_KEY, incomingClientSecret);
            googleOAuthHasSecretCache = true;
          } else {
            resolvedClientSecret =
              (await platform.secrets.get(GOOGLE_OAUTH_CLIENT_SECRET_KEY))?.trim() ||
              process.env.HALO_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ||
              undefined;
            googleOAuthHasSecretCache = Boolean(resolvedClientSecret);
          }
          if (seq !== googleAuthSeq) return;
          if (!resolvedClientSecret) {
            if (incomingClientId) {
              await platform.globalState.update(GOOGLE_OAUTH_CLIENT_ID_KEY, resolvedClientId);
            }
            const err = t('storage.authClientSecretMissing');
            setAuthState({ status: 'error', kind, method, error: err });
            post({ type: 'toast', payload: { level: 'error', text: err } });
            return;
          }
          if (incomingClientId) {
            await platform.globalState.update(GOOGLE_OAUTH_CLIENT_ID_KEY, resolvedClientId);
          }
          if (seq !== googleAuthSeq) return;
        }

        setAuthState({ status: 'authorizing', kind, method });

        let handle: ActiveGoogleAuthHandle | undefined;
        try {
          const fetchImpl = deps.fetchImpl ?? createProxyAwareFetch(() => platform.settings.getHttpProxy());
          handle =
            method === 'oauth'
              ? await startGoogleLoopbackOAuth({
                  kind,
                  clientId: resolvedClientId!,
                  ...(resolvedClientSecret ? { clientSecret: resolvedClientSecret } : {}),
                  openExternal: (url) => platform.openExternal(url),
                  fetchImpl,
                })
              : startGcloudAdcAuth({ kind, env: deps.processEnv() });

          if (seq !== googleAuthSeq) {
            handle.cancel();
            return;
          }
          activeGoogleAuthHandle = handle;
          const result = await handle.promise;
          if (seq !== googleAuthSeq || activeGoogleAuthHandle !== handle) {
            return;
          }
          activeGoogleAuthHandle = undefined;

          const defaultName =
            kind === 'google-drive'
              ? result.email
                ? `Google Drive · ${result.email.split('@')[0]}`
                : 'Google Drive'
              : bucket?.trim() || 'Google Cloud Storage';

          const saved = await remoteStorageStore.upsert({
            ...(storageId ? { id: storageId } : {}),
            name: name?.trim() || defaultName,
            kind,
            ...(kind === 'google-cloud-storage' && bucket?.trim() ? { bucket: bucket.trim() } : {}),
            ...(rootPath?.trim() ? { rootPath: rootPath.trim() } : {}),
            ...(result.email ? { username: result.email } : {}),
            secret: result.secretJson,
          });
          remoteStorageAdapters.delete(saved.id);
          setAuthState({
            status: 'succeeded',
            kind,
            method,
            storageId: saved.id,
            ...(result.email ? { email: result.email } : {}),
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.authSucceeded', saved.name) } });
        } catch (error) {
          if (seq !== googleAuthSeq || (handle && activeGoogleAuthHandle !== handle)) {
            return;
          }
          activeGoogleAuthHandle = undefined;
          const detail = describeFetchError(error);
          if (detail === 'Authorization cancelled') {
            setAuthState({ status: 'idle' });
            return;
          }
          setAuthState({ status: 'error', kind, method, error: detail });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.authFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'testRemoteStorage') {
      void (async () => {
        try {
          const { config, adapter } = await resolveStorageAdapter(message.payload.id);
          if (!config || !adapter) {
            post({
              type: 'remoteFileActionDone',
              payload: { storageId: message.payload.id, action: 'test', ok: false, message: t('storage.notFound') },
            });
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          await adapter.test();
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: config.id, action: 'test', ok: true, message: t('storage.testOk', config.name) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.testOk', config.name) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId: message.payload.id, action: 'test', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.testFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'listRemoteFiles') {
      void (async () => {
        const { requestId, storageId, dirPath, query } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({
              type: 'remoteFilesListed',
              payload: {
                requestId,
                storageId,
                dirPath: dirPath ?? '',
                breadcrumbs: [],
                items: [],
                error: t('storage.notFound'),
              },
            });
            return;
          }
          const result = await adapter.list(dirPath ?? '', query);
          post({
            type: 'remoteFilesListed',
            payload: {
              requestId,
              storageId,
              dirPath: result.dirPath,
              breadcrumbs: result.breadcrumbs,
              items: result.items,
            },
          });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFilesListed',
            payload: {
              requestId,
              storageId,
              dirPath: dirPath ?? '',
              breadcrumbs: [],
              items: [],
              error: detail,
            },
          });
        }
      })();
      return true;
    }

    if (message.type === 'previewRemoteFile') {
      void (async () => {
        const { storageId, entryId, path: remotePath, name } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          const { bytes } = await adapter.read(entryId, remotePath);
          if (bytes.length > 512 * 1024) {
            post({
              type: 'diffContent',
              payload: { path: remotePath, title: name, kind: 'cannotPreview', message: t('storage.previewTooLarge') },
            });
            return;
          }
          if (bytes.subarray(0, 8_192).includes(0)) {
            post({
              type: 'diffContent',
              payload: { path: remotePath, title: name, kind: 'cannotPreview', message: t('storage.previewBinary') },
            });
            return;
          }
          post({
            type: 'diffContent',
            payload: buildMobileFileContent(remotePath, bytes.toString('utf8'), t('storage.previewFailed', 'empty'), {
              editable: false,
            }),
          });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'diffContent',
            payload: {
              path: remotePath,
              title: name,
              kind: 'cannotPreview',
              message: t('storage.previewFailed', detail),
            },
          });
        }
      })();
      return true;
    }

    if (message.type === 'downloadRemoteFile') {
      void (async () => {
        const { storageId, entryId, path: remotePath, name } = message.payload;
        const surface = deps.getClientSurface();
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          const { bytes, mimeType } = await adapter.read(entryId, remotePath);
          const safeName = basename(name) || 'download';
          if (surface === 'mobile-web') {
            post({
              type: 'remoteFileActionDone',
              payload: {
                storageId,
                action: 'download',
                ok: true,
                message: t('storage.downloadReady', safeName),
                download: {
                  name: safeName,
                  ...(mimeType ? { mimeType } : {}),
                  dataBase64: bytes.toString('base64'),
                },
              },
            });
            post({ type: 'toast', payload: { level: 'info', text: t('storage.downloadReady', safeName) } });
            return;
          }
          const picked = await platform.pickOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            defaultPath: deps.getWorkspacePath(),
            title: t('storage.downloadDirTitle'),
          });
          const destDir = picked[0];
          if (!destDir) return;
          const destPath = resolve(destDir, safeName);
          await writeFile(destPath, bytes);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'download', ok: true, message: t('storage.downloaded', safeName, destDir) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.downloaded', safeName, destDir) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'download', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.downloadFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'uploadRemoteFiles') {
      void (async () => {
        const { storageId, dirPath, files } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          const uploadList: { readonly name: string; readonly bytes: Buffer; readonly mimeType?: string }[] = [];
          if (files && files.length > 0) {
            for (const f of files) {
              uploadList.push({
                name: basename(f.name) || f.name,
                bytes: Buffer.from(f.dataBase64, 'base64'),
                ...(f.mimeType ? { mimeType: f.mimeType } : {}),
              });
            }
          } else {
            const picked = await platform.pickOpenDialog({
              canSelectFiles: true,
              canSelectFolders: false,
              canSelectMany: true,
              defaultPath: deps.getWorkspacePath(),
              title: t('storage.uploadTitle'),
            });
            if (picked.length === 0) return;
            for (const filePath of picked) {
              const data = await readFile(filePath);
              uploadList.push({ name: basename(filePath), bytes: data });
            }
          }
          for (const item of uploadList) {
            await adapter.upload(dirPath ?? '', item.name, item.bytes, item.mimeType);
          }
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'upload', ok: true, message: t('storage.uploaded', uploadList.length) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.uploaded', uploadList.length) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'upload', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.uploadFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'deleteRemoteFile') {
      void (async () => {
        const { storageId, entryId, path: remotePath, name, kind } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          await adapter.delete(entryId, remotePath, kind);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'delete', ok: true, message: t('storage.fileDeleted', name) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.fileDeleted', name) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'delete', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.deleteFailed', detail) } });
        }
      })();
      return true;
    }

    if (message.type === 'createRemoteFolder') {
      void (async () => {
        const { storageId, dirPath, name } = message.payload;
        try {
          const { adapter } = await resolveStorageAdapter(storageId);
          if (!adapter) {
            post({ type: 'toast', payload: { level: 'error', text: t('storage.notFound') } });
            return;
          }
          await adapter.mkdir(dirPath ?? '', name);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'mkdir', ok: true, message: t('storage.folderCreated', name) },
          });
          post({ type: 'toast', payload: { level: 'info', text: t('storage.folderCreated', name) } });
        } catch (error) {
          const detail = describeFetchError(error);
          post({
            type: 'remoteFileActionDone',
            payload: { storageId, action: 'mkdir', ok: false, message: detail },
          });
          post({ type: 'toast', payload: { level: 'error', text: t('storage.mkdirFailed', detail) } });
        }
      })();
      return true;
    }

    return false;
  };

  const dispose = (): void => {
    googleAuthSeq += 1;
    activeGoogleAuthHandle?.cancel();
    activeGoogleAuthHandle = undefined;
  };

  return {
    buildState,
    push,
    hydrateOnBoot,
    resolveAdapter,
    handleMessage,
    dispose,
  };
}
