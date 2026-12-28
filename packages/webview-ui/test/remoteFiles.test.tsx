// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WorkbenchRightPanel } from '../src/components/workbench/WorkbenchRightPanel.tsx';
import { applyHostMessage, resetStoreForTests, setRightPanelOpen, setRightPanelTab } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscode = mockVsCodeApi();

beforeEach(() => {
  vscode.reset();
  resetStoreForTests();
});

describe('工作区文件面板（本地与远端存储）', () => {
  it('支持添加远端存储弹窗（含标题问号指引），以及本地上传、新建目录与删除二次确认', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remoteStorages: {
            items: [
              {
                id: 'gcs-1',
                name: 'Google Cloud Bucket',
                kind: 'google-cloud-storage',
                bucket: 'my-bucket',
                hasSecret: true,
                createdAt: 1,
              },
            ],
          },
        }),
      });
    });
    await screen.findByTestId('right-panel-files-add-storage', {}, { timeout: 5000 });
    const listMsg = vscode.posted.find((m) => m.type === 'listWorkspaceFiles');
    const listReqId = listMsg && listMsg.type === 'listWorkspaceFiles' ? listMsg.payload.requestId : 1;
    act(() => {
      applyHostMessage({
        type: 'workspaceFilesListed',
        payload: {
          requestId: listReqId,
          dirPath: '',
          query: '',
          items: [{ path: 'README.md', kind: 'file' }],
        },
      });
    });
    vscode.posted.length = 0;

    // 1. 打开添加远端存储弹窗，先展示带品牌图标的厂商卡片
    fireEvent.click(screen.getByTestId('right-panel-files-add-storage'));
    expect(screen.getByTestId('remote-storage-dialog')).toBeTruthy();
    expect(screen.getByTestId('remote-storage-vendor-cards')).toBeTruthy();
    expect(screen.getByTestId('remote-storage-card-google-drive')).toBeTruthy();
    expect(screen.getByTestId('remote-storage-card-google-cloud-storage')).toBeTruthy();
    expect(screen.getByTestId('remote-storage-card-webdav')).toBeTruthy();

    fireEvent.click(screen.getByTestId('remote-storage-guide-toggle'));
    expect(screen.getByTestId('remote-storage-guide-popover')).toBeTruthy();

    // 选择 Google Cloud Storage 卡片 → 支持一键跳转浏览器授权，也支持展开高级手动凭据
    fireEvent.click(screen.getByTestId('remote-storage-card-google-cloud-storage'));
    fireEvent.change(screen.getByTestId('remote-storage-bucket-input'), { target: { value: 'halo-files' } });
    fireEvent.change(screen.getByTestId('remote-storage-oauth-client-id'), {
      target: { value: 'demo.apps.googleusercontent.com' },
    });
    fireEvent.change(screen.getByTestId('remote-storage-oauth-client-secret'), {
      target: { value: 'GOCSPX-demo-secret' },
    });
    fireEvent.click(screen.getByTestId('remote-storage-oauth-btn'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'startRemoteStorageOAuth',
      payload: {
        kind: 'google-cloud-storage',
        method: 'oauth',
        bucket: 'halo-files',
        clientId: 'demo.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-demo-secret',
      },
    });

    // 展开高级手动凭据也可保存
    fireEvent.click(screen.getByTestId('remote-storage-manual-toggle'));
    fireEvent.change(screen.getByTestId('remote-storage-name-input'), { target: { value: 'My GCS' } });
    fireEvent.change(screen.getByTestId('remote-storage-secret-input'), { target: { value: 'ya29.token' } });
    fireEvent.click(screen.getByTestId('remote-storage-submit-btn'));

    expect(vscode.posted.at(-1)).toEqual({
      type: 'upsertRemoteStorage',
      payload: {
        name: 'My GCS',
        kind: 'google-cloud-storage',
        bucket: 'halo-files',
        secret: 'ya29.token',
      },
    });

    // 2. 本地上传按钮触发 uploadLocalFiles
    fireEvent.click(screen.getByTestId('right-panel-files-upload'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'uploadLocalFiles',
      payload: {},
    });

    // 3. 本地新建文件夹弹窗
    fireEvent.click(screen.getByTestId('right-panel-files-mkdir'));
    fireEvent.change(screen.getByTestId('right-panel-mkdir-input'), { target: { value: 'docs' } });
    fireEvent.click(screen.getByTestId('right-panel-mkdir-confirm'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'createLocalFolder',
      payload: { name: 'docs' },
    });

    // 4. 本地删除先弹二次确认再发送 deleteLocalFile
    fireEvent.click(screen.getByTestId('right-panel-delete-README.md'));
    expect(screen.getByTestId('right-panel-delete-dialog')).toBeTruthy();
    fireEvent.click(screen.getByTestId('right-panel-delete-confirm'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'deleteLocalFile',
      payload: { path: 'README.md', kind: 'file' },
    });
  });

  it('Google Drive 授权表单提供「如何获取？」指引浮窗并支持粘贴 OAuth 客户端 JSON 自动填入', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remoteStorages: { items: [] },
        }),
      });
    });
    vscode.posted.length = 0;

    fireEvent.click(await screen.findByTestId('right-panel-files-add-storage'));
    fireEvent.click(screen.getByTestId('remote-storage-card-google-drive'));

    // 点击「如何获取？」打开获取步骤指引，并可快捷跳转 Google Cloud Console 凭据页
    fireEvent.click(screen.getByTestId('remote-storage-oauth-help-toggle'));
    expect(screen.getByTestId('remote-storage-oauth-help-popover')).toBeTruthy();
    fireEvent.click(screen.getByTestId('remote-storage-open-credentials-btn'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'openExternal',
      payload: { url: 'https://console.cloud.google.com/apis/credentials' },
    });

    // 粘贴 Google Cloud Console 下载的客户端 JSON 时自动提取 client_id 与 client_secret
    fireEvent.change(screen.getByTestId('remote-storage-oauth-client-id'), {
      target: {
        value: JSON.stringify({
          installed: {
            client_id: '12345.apps.googleusercontent.com',
            client_secret: 'GOCSPX-demo-secret',
          },
        }),
      },
    });
    expect((screen.getByTestId('remote-storage-oauth-client-id') as HTMLInputElement).value).toBe(
      '12345.apps.googleusercontent.com',
    );
    expect((screen.getByTestId('remote-storage-oauth-client-secret') as HTMLInputElement).value).toBe(
      'GOCSPX-demo-secret',
    );

    fireEvent.click(screen.getByTestId('remote-storage-oauth-btn'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'startRemoteStorageOAuth',
      payload: {
        kind: 'google-drive',
        method: 'oauth',
        clientId: '12345.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-demo-secret',
      },
    });
  });

  it('仅保存了 Google Client ID 但缺少 Client Secret 时自动展开表单并禁用登录按钮，补填 Secret 后可发起授权', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remoteStorages: {
            items: [],
            googleClientId: 'saved-only-id.apps.googleusercontent.com',
            googleOAuthConfigured: false,
            googleOAuthHasSecret: false,
          },
        }),
      });
    });
    vscode.posted.length = 0;

    fireEvent.click(await screen.findByTestId('right-panel-files-add-storage'));
    fireEvent.click(screen.getByTestId('remote-storage-card-google-drive'));

    // Client ID 已回显，Client Secret 输入框自动可见，且未填 Secret 前登录按钮禁用
    expect((screen.getByTestId('remote-storage-oauth-client-id') as HTMLInputElement).value).toBe(
      'saved-only-id.apps.googleusercontent.com',
    );
    const secretInput = screen.getByTestId('remote-storage-oauth-client-secret') as HTMLInputElement;
    const oauthBtn = screen.getByTestId('remote-storage-oauth-btn') as HTMLButtonElement;
    expect(oauthBtn.disabled).toBe(true);

    // 补充填写 Client Secret 后按钮启用并携带 clientSecret 发起授权
    fireEvent.change(secretInput, { target: { value: 'GOCSPX-filled-secret' } });
    expect(oauthBtn.disabled).toBe(false);
    fireEvent.click(oauthBtn);
    expect(vscode.posted.at(-1)).toEqual({
      type: 'startRemoteStorageOAuth',
      payload: {
        kind: 'google-drive',
        method: 'oauth',
        clientId: 'saved-only-id.apps.googleusercontent.com',
        clientSecret: 'GOCSPX-filled-secret',
      },
    });
  });

  it('远端文件列表支持预览、下载、删除与面包屑展示', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          remoteStorages: {
            items: [
              {
                id: 'gcs-1',
                name: 'Google Cloud',
                kind: 'google-cloud-storage',
                bucket: 'my-bucket',
                hasSecret: true,
                createdAt: 1,
              },
            ],
          },
        }),
      });
    });

    // 切换到远端存储源，应立即发出 listRemoteFiles 请求
    fireEvent.click(await screen.findByTestId('right-panel-files-source'));
    fireEvent.click(screen.getByText('Google Cloud'));

    const listMsg = [...vscode.posted].reverse().find((m) => m.type === 'listRemoteFiles');
    expect(listMsg).toBeTruthy();
    const listReqId = listMsg && listMsg.type === 'listRemoteFiles' ? listMsg.payload.requestId : 1;

    act(() => {
      applyHostMessage({
        type: 'remoteFilesListed',
        payload: {
          requestId: listReqId,
          storageId: 'gcs-1',
          dirPath: 'docs',
          breadcrumbs: [
            { id: '', label: 'Google Cloud' },
            { id: 'docs', label: 'docs' },
          ],
          items: [
            { id: 'docs/sub/', name: 'sub', path: 'docs/sub', kind: 'directory' },
            { id: 'docs/guide.md', name: 'guide.md', path: 'docs/guide.md', kind: 'file', size: 2048 },
          ],
        },
      });
    });
    vscode.posted.length = 0;

    expect(screen.getByTestId('right-panel-remote-breadcrumbs')).toBeTruthy();
    expect(screen.getByTestId('right-panel-remote-item-guide.md')).toBeTruthy();

    // 点击远端文件触发预览
    fireEvent.click(screen.getByTestId('right-panel-remote-item-guide.md'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'previewRemoteFile',
      payload: { storageId: 'gcs-1', entryId: 'docs/guide.md', path: 'docs/guide.md', name: 'guide.md' },
    });

    // 点击下载
    fireEvent.click(screen.getByTestId('right-panel-remote-download-guide.md'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'downloadRemoteFile',
      payload: { storageId: 'gcs-1', entryId: 'docs/guide.md', path: 'docs/guide.md', name: 'guide.md' },
    });

    // 点击删除触发二次确认
    fireEvent.click(screen.getByTestId('right-panel-remote-delete-guide.md'));
    fireEvent.click(screen.getByTestId('right-panel-delete-confirm'));
    expect(vscode.posted.at(-1)).toEqual({
      type: 'deleteRemoteFile',
      payload: {
        storageId: 'gcs-1',
        entryId: 'docs/guide.md',
        path: 'docs/guide.md',
        name: 'guide.md',
        kind: 'file',
      },
    });
  });

  it('本地工作区按目录懒加载支持超过 50 个文件、空目录、搜索定位与切换项目后自动刷新', async () => {
    render(<WorkbenchRightPanel />);
    act(() => {
      setRightPanelOpen(true);
      setRightPanelTab('files');
      applyHostMessage({
        type: 'snapshot',
        payload: makeSnapshot({
          projects: { currentPath: '/workspace/proj-a', recent: [], configs: {} },
        }),
      });
    });
    await screen.findByTestId('right-panel-files');
    vi.useFakeTimers();
    try {

      const rootMsg = vscode.posted.find((m) => m.type === 'listWorkspaceFiles');
      expect(rootMsg && rootMsg.type === 'listWorkspaceFiles' ? rootMsg.payload.dirPath : 'bad').toBeUndefined();
      const rootReqId = rootMsg && rootMsg.type === 'listWorkspaceFiles' ? rootMsg.payload.requestId : 1;

      // 返回 80 个文件 + 2 个目录（含空目录），确认无 50 条截断
      const manyItems = [
        { path: 'empty-dir', kind: 'directory' as const },
        { path: 'packages', kind: 'directory' as const },
        ...Array.from({ length: 80 }, (_, idx) => ({
          path: `file-${String(idx + 1).padStart(3, '0')}.ts`,
          kind: 'file' as const,
        })),
      ];
      act(() => {
        applyHostMessage({
          type: 'workspaceFilesListed',
          payload: { requestId: rootReqId, dirPath: '', query: '', items: manyItems },
        });
      });

      expect(screen.getByTestId('right-panel-file-file-001.ts')).toBeTruthy();
      expect(screen.getByTestId('right-panel-file-file-080.ts')).toBeTruthy();

      // 展开空目录显示「空文件夹」提示
      fireEvent.click(screen.getByTestId('right-panel-dir-empty-dir'));
      const emptyReq = [...vscode.posted]
        .reverse()
        .find((m) => m.type === 'listWorkspaceFiles' && m.payload.dirPath === 'empty-dir');
      expect(emptyReq).toBeTruthy();
      act(() => {
        applyHostMessage({
          type: 'workspaceFilesListed',
          payload: {
            requestId: emptyReq && emptyReq.type === 'listWorkspaceFiles' ? emptyReq.payload.requestId : 2,
            dirPath: 'empty-dir',
            query: '',
            items: [],
          },
        });
      });
      expect(screen.getByTestId('right-panel-dir-empty-empty-dir')).toBeTruthy();

      // 搜索框输入关键词后防抖发出带 query 的 listWorkspaceFiles，并展示截断提示
      vscode.posted.length = 0;
      fireEvent.change(screen.getByTestId('right-panel-files-search'), { target: { value: 'packages' } });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      const queryReq = vscode.posted.find((m) => m.type === 'listWorkspaceFiles' && m.payload.query === 'packages');
      expect(queryReq).toBeTruthy();
      act(() => {
        applyHostMessage({
          type: 'workspaceFilesListed',
          payload: {
            requestId: queryReq && queryReq.type === 'listWorkspaceFiles' ? queryReq.payload.requestId : 3,
            dirPath: '',
            query: 'packages',
            items: [
              { path: 'packages/core', kind: 'directory' },
              { path: 'packages/core/index.ts', kind: 'file' },
            ],
            truncated: true,
          },
        });
      });
      expect(screen.getByTestId('right-panel-files-flat')).toBeTruthy();
      expect(screen.getByTestId('right-panel-files-truncated')).toBeTruthy();

      // 清空搜索并切换工作区项目路径：应自动重置并重新请求新项目根目录，且忽略旧项目的延迟回包
      fireEvent.change(screen.getByTestId('right-panel-files-search'), { target: { value: '' } });
      const staleReq = [...vscode.posted].reverse().find((m) => m.type === 'listWorkspaceFiles');
      const staleReqId = staleReq && staleReq.type === 'listWorkspaceFiles' ? staleReq.payload.requestId : 4;
      vscode.posted.length = 0;

      act(() => {
        applyHostMessage({
          type: 'projects',
          payload: { currentPath: '/workspace/proj-b', recent: [], configs: {} },
        });
      });
      const nextRootReq = vscode.posted.find((m) => m.type === 'listWorkspaceFiles' && !m.payload.dirPath);
      expect(nextRootReq).toBeTruthy();

      // 旧工作区过期回包被忽略
      act(() => {
        applyHostMessage({
          type: 'workspaceFilesListed',
          payload: {
            requestId: staleReqId,
            dirPath: '',
            query: '',
            items: [{ path: 'stale-old-project.ts', kind: 'file' }],
          },
        });
      });
      expect(screen.queryByTestId('right-panel-file-stale-old-project.ts')).toBeNull();

      // 新工作区回包正常渲染
      act(() => {
        applyHostMessage({
          type: 'workspaceFilesListed',
          payload: {
            requestId: nextRootReq && nextRootReq.type === 'listWorkspaceFiles' ? nextRootReq.payload.requestId : 5,
            dirPath: '',
            query: '',
            items: [{ path: 'proj-b-entry.ts', kind: 'file' }],
          },
        });
      });
      expect(screen.getByTestId('right-panel-file-proj-b-entry.ts')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
