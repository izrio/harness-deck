// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AccountAutomationDialog } from '../src/components/settings/AccountDialogs.tsx';
import { ConfigSyncSection } from '../src/components/settings/ConfigSyncSection.tsx';
import { AdvancedSettings } from '../src/components/settings/OtherSettings.tsx';
import { ProjectSettings } from '../src/components/settings/ProjectSettings.tsx';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { makeSnapshot, mockVsCodeApi } from './setup.ts';

const vscodeMock = mockVsCodeApi();

function chooseSelectOption(testId: string, optionName: string | RegExp): void {
  const trigger = screen.getByTestId(testId);
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('option', { name: optionName }));
}

beforeEach(() => {
  resetStoreForTests();
  vscodeMock.reset();
});

describe('AccountAutomationDialog enhancements', () => {
  it('supports expiring-soon strategy and cacheStickySession toggle', () => {
    applyHostMessage({ type: 'snapshot', payload: makeSnapshot({ locale: 'zh' }) });

    const { rerender } = render(
      <AccountAutomationDialog
        open
        onOpenChange={() => undefined}
        automation={{
          autoSwitchEnabled: true,
          autoSwitchThresholdPercent: 10,
          autoSwitchStrategy: 'highest-quota',
          autoRefreshIntervalMin: 15,
        }}
      />,
    );
    vscodeMock.reset();

    chooseSelectOption('account-auto-strategy', /即将重置优先/u);
    expect(vscodeMock.posted).toContainEqual({
      type: 'setAccountAutomation',
      payload: { autoSwitchStrategy: 'expiring-soon' },
    });

    const stickySwitch = screen.getByTestId('account-auto-cache-sticky');
    expect(stickySwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(stickySwitch);
    expect(vscodeMock.posted).toContainEqual({
      type: 'setAccountAutomation',
      payload: { cacheStickySession: true },
    });

    vscodeMock.reset();
    rerender(
      <AccountAutomationDialog
        open
        onOpenChange={() => undefined}
        automation={{
          autoSwitchEnabled: true,
          autoSwitchThresholdPercent: 10,
          autoSwitchStrategy: 'expiring-soon',
          cacheStickySession: true,
          autoRefreshIntervalMin: 15,
        }}
      />,
    );

    const stickyChecked = screen.getByTestId('account-auto-cache-sticky');
    expect(stickyChecked.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(stickyChecked);
    expect(vscodeMock.posted).toContainEqual({
      type: 'setAccountAutomation',
      payload: { cacheStickySession: false },
    });
  });
});

describe('ConfigSyncSection & AdvancedSettings mount', () => {
  it('shows empty-storage guidance when no remote storage is configured and mounts inside AdvancedSettings', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        remoteStorages: { items: [] },
        providers: { items: [] },
      }),
    });

    render(<AdvancedSettings />);

    expect(screen.getByTestId('settings-config-sync')).toBeTruthy();
    expect(screen.getByTestId('config-sync-no-storage').textContent).toContain('WebDAV');
    expect((screen.getByTestId('config-sync-push') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('config-sync-pull') as HTMLButtonElement).disabled).toBe(true);

    // 即使未配置任何云端存储，也可以直接选择「本机共享目录」免云盘实时加密同步
    chooseSelectOption('config-sync-storage', /本机共享目录/u);
    expect(screen.getByTestId('config-sync-local-hint')).toBeTruthy();
    expect((screen.getByTestId('config-sync-push') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('config-sync-pull') as HTMLButtonElement).disabled).toBe(false);

    vscodeMock.reset();
    fireEvent.change(screen.getByTestId('config-sync-passphrase'), {
      target: { value: 'local-pass-123' },
    });
    fireEvent.click(screen.getByTestId('config-sync-save'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: '__local_shared__',
        remoteFileName: 'halo-sync-bundle.enc.json',
        includeSecrets: true,
        autoSyncIntervalMin: 0,
        passphrase: 'local-pass-123',
      },
    });
  });

  it('configures sync settings, saves, pushes, pulls, and displays sync status banner', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        remoteStorages: {
          items: [
            {
              id: 'dav-1',
              name: 'NAS WebDAV',
              kind: 'webdav',
              endpoint: 'https://nas.example/dav',
              hasSecret: true,
              createdAt: 1_760_000_000_000,
            },
            {
              id: 'gcs-1',
              name: 'Team Bucket',
              kind: 'google-cloud-storage',
              bucket: 'halo-sync',
              hasSecret: true,
              createdAt: 1_760_000_001_000,
            },
          ],
        },
        providers: {
          items: [],
          configSync: {
            enabled: false,
            includeSecrets: true,
            autoSyncIntervalMin: 0,
            hasPassphrase: true,
          },
        },
      }),
    });

    render(<ConfigSyncSection />);
    vscodeMock.reset();

    expect(screen.getByTestId('config-sync-passphrase-saved')).toBeTruthy();
    expect((screen.getByTestId('config-sync-filename') as HTMLInputElement).value).toBe(
      'halo-sync-bundle.enc.json',
    );

    chooseSelectOption('config-sync-storage', /NAS WebDAV \(WebDAV\)/u);
    fireEvent.change(screen.getByTestId('config-sync-filename'), {
      target: { value: 'work-halo.enc.json' },
    });
    fireEvent.change(screen.getByTestId('config-sync-passphrase'), {
      target: { value: 'correct-horse-battery' },
    });
    fireEvent.click(screen.getByTestId('config-sync-include-secrets'));
    chooseSelectOption('config-sync-interval', /每 30 分钟/u);

    fireEvent.click(screen.getByTestId('config-sync-save'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'setConfigSync',
      payload: {
        enabled: true,
        storageId: 'dav-1',
        remoteFileName: 'work-halo.enc.json',
        includeSecrets: false,
        autoSyncIntervalMin: 30,
        passphrase: 'correct-horse-battery',
      },
    });

    vscodeMock.reset();
    fireEvent.click(screen.getByTestId('config-sync-push'));
    expect(vscodeMock.posted).toHaveLength(1);
    expect(vscodeMock.posted[0]).toMatchObject({
      type: 'runConfigSync',
      payload: {
        direction: 'push',
        passphrase: 'correct-horse-battery',
      },
    });

    vscodeMock.reset();
    chooseSelectOption('config-sync-strategy', /以远端覆盖本地/u);
    fireEvent.click(screen.getByTestId('config-sync-pull'));
    expect(vscodeMock.posted).toHaveLength(1);
    expect(vscodeMock.posted[0]).toMatchObject({
      type: 'runConfigSync',
      payload: {
        direction: 'pull',
        strategy: 'overwrite',
        passphrase: 'correct-horse-battery',
      },
    });

    act(() => {
      applyHostMessage({
        type: 'configSyncDone',
        payload: {
          requestId: 10,
          direction: 'push',
          ok: true,
          message: 'Encrypted bundle uploaded',
          syncedAt: 1_760_000_500_000,
        },
      });
    });

    expect(screen.getByTestId('config-sync-status').textContent).toContain('Encrypted bundle uploaded');
    expect(screen.getByTestId('config-sync-status-pill').className).toContain('text-green');

    act(() => {
      applyHostMessage({
        type: 'configSyncDone',
        payload: {
          requestId: 11,
          direction: 'pull',
          ok: false,
          message: 'Invalid passphrase',
          syncedAt: 1_760_000_600_000,
        },
      });
    });

    expect(screen.getByTestId('config-sync-status').textContent).toContain('Invalid passphrase');
    expect(screen.getByTestId('config-sync-status-pill').className).toContain('text-red');
  });
});

describe('SessionRelocationDialog & ProjectSettings trigger', () => {
  it('opens from ProjectSettings, previews impact with conflict, executes with overwrite, and rolls back history', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        projects: {
          currentPath: '/workspace/old-repo',
          recent: [
            { path: '/workspace/old-repo', name: 'old-repo', lastOpenedAt: 200, isCurrent: true },
          ],
          configs: {},
        },
        providers: {
          items: [],
          relocationHistory: [
            {
              id: 'reloc-1',
              oldPath: '/workspace/a',
              newPath: '/workspace/b',
              migratedAt: 1_760_000_100_000,
              totalSessions: 3,
              backupDir: '/tmp/backup-1',
            },
            {
              id: 'reloc-2',
              oldPath: '/workspace/c',
              newPath: '/workspace/d',
              migratedAt: 1_760_000_200_000,
              totalSessions: 2,
              backupDir: '/tmp/backup-2',
              rolledBack: true,
            },
          ],
        },
      }),
    });

    render(<ProjectSettings />);
    vscodeMock.reset();

    fireEvent.click(screen.getByTestId('project-relocate-sessions-btn'));
    expect(screen.getByTestId('session-relocation-dialog')).toBeTruthy();

    const oldInput = screen.getByTestId('relocation-old-path') as HTMLInputElement;
    expect(oldInput.value).toBe('/workspace/old-repo');

    fireEvent.change(screen.getByTestId('relocation-new-path'), {
      target: { value: '/workspace/new-repo' },
    });
    fireEvent.click(screen.getByTestId('relocation-preview-btn'));

    expect(vscodeMock.posted).toHaveLength(1);
    const previewMsg = vscodeMock.posted[0];
    expect(previewMsg).toMatchObject({
      type: 'previewSessionRelocation',
      payload: {
        oldPath: '/workspace/old-repo',
        newPath: '/workspace/new-repo',
      },
    });
    const previewReqId =
      previewMsg && previewMsg.type === 'previewSessionRelocation' ? previewMsg.payload.requestId : 1;

    act(() => {
      applyHostMessage({
        type: 'sessionRelocationPreviewed',
        payload: {
          requestId: previewReqId,
          plan: {
            oldPath: '/workspace/old-repo',
            newPath: '/workspace/new-repo',
            totalSessions: 5,
            items: [
              {
                store: 'claude',
                sourcePath: '/home/u/.claude/projects/-workspace-old-repo',
                targetPath: '/home/u/.claude/projects/-workspace-new-repo',
                sessionCount: 3,
                hasConflict: true,
              },
              {
                store: 'halo-registry',
                sourcePath: '/home/u/.halo/registry/old-repo',
                targetPath: '/home/u/.halo/registry/new-repo',
                sessionCount: 2,
                hasConflict: false,
              },
            ],
            warnings: ['Target Claude directory already contains 1 session file'],
          },
        },
      });
    });

    expect(screen.getByTestId('relocation-summary').textContent).toContain('5');
    expect(screen.getByTestId('relocation-summary').textContent).toContain('2');
    expect(screen.getByTestId('relocation-item-claude').textContent).toContain('Claude Code');
    expect(screen.getByTestId('relocation-item-halo-registry').textContent).toContain('Halo Registry');
    expect(screen.getByTestId('relocation-conflict-claude')).toBeTruthy();
    expect(screen.getByTestId('relocation-warnings').textContent).toContain(
      'Target Claude directory already contains 1 session file',
    );

    const executeBtn = screen.getByTestId('relocation-execute-btn') as HTMLButtonElement;
    expect(executeBtn.disabled).toBe(true);

    fireEvent.click(screen.getByTestId('relocation-overwrite'));
    expect(executeBtn.disabled).toBe(false);

    vscodeMock.reset();
    fireEvent.click(executeBtn);
    expect(vscodeMock.posted).toHaveLength(1);
    expect(vscodeMock.posted[0]).toMatchObject({
      type: 'executeSessionRelocation',
      payload: {
        oldPath: '/workspace/old-repo',
        newPath: '/workspace/new-repo',
        overwrite: true,
      },
    });

    act(() => {
      applyHostMessage({
        type: 'sessionRelocationDone',
        payload: {
          requestId: 99,
          action: 'execute',
          ok: true,
          message: 'Relocated 5 sessions successfully',
        },
      });
    });
    expect(screen.getByTestId('relocation-result').textContent).toContain(
      'Relocated 5 sessions successfully',
    );

    // History records: active record can roll back, rolledBack record shows badge
    expect(screen.getByTestId('relocation-rolledback-reloc-2')).toBeTruthy();
    expect(screen.queryByTestId('relocation-rollback-reloc-2')).toBeNull();

    vscodeMock.reset();
    fireEvent.click(screen.getByTestId('relocation-rollback-reloc-1'));
    expect(vscodeMock.posted).toHaveLength(1);
    expect(vscodeMock.posted[0]).toMatchObject({
      type: 'rollbackSessionRelocation',
      payload: {
        relocationId: 'reloc-1',
      },
    });
  });
});
