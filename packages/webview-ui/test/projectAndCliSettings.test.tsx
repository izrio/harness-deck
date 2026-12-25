// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

describe('ProjectSettings (F1: repo worktree config & force-remove)', () => {
  it('shows halo.yaml and .worktreeinclude badges and expands merged preview', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'en',
        projects: {
          currentPath: '/repo/demo',
          recent: [{ path: '/repo/demo', name: 'demo', lastOpenedAt: 1000, isCurrent: true }],
          configs: {
            '/repo/demo': {
              copyFiles: ['.env.local'],
              setupCommands: ['pnpm build'],
              verifyCommands: ['pnpm test'],
              archiveCommands: ['pnpm clean'],
              setupAgentStartupPolicy: 'parallel',
              portOffsetStep: 200,
            },
          },
          repoConfigs: {
            '/repo/demo': {
              sourceFile: 'halo.yaml',
              hasWorktreeInclude: true,
              config: {
                copyFiles: ['.env', '.env.local'],
                setupCommands: ['pnpm install'],
                verifyCommands: ['pnpm typecheck'],
                archiveCommands: ['rm -rf tmp'],
                setupAgentStartupPolicy: 'wait-for-setup',
                portOffsetStep: 100,
              },
            },
          },
        },
      }),
    });

    render(<ProjectSettings />);

    expect(screen.getByTestId('project-repo-config-badge').textContent).toContain('halo.yaml');
    expect(screen.getByTestId('project-repo-config-include').textContent).toContain('.worktreeinclude');
    expect(screen.queryByTestId('project-repo-config-preview')).toBeNull();

    fireEvent.click(screen.getByTestId('project-repo-config-toggle'));
    const preview = screen.getByTestId('project-repo-config-preview');
    expect(preview.textContent).toContain('.env, .env.local');
    expect(preview.textContent).toContain('pnpm install && pnpm build');
    expect(preview.textContent).toContain('pnpm typecheck && pnpm test');
    expect(preview.textContent).toContain('rm -rf tmp && pnpm clean');
    expect(preview.textContent).toContain('parallel');
    expect(preview.textContent).toContain('200');
  });

  it('shows error alert when repo config is malformed', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'zh',
        projects: {
          currentPath: '/repo/demo',
          recent: [{ path: '/repo/demo', name: 'demo', lastOpenedAt: 1000, isCurrent: true }],
          configs: {},
          repoConfigs: {
            '/repo/demo': {
              sourceFile: 'orca.yaml',
              config: { copyFiles: [], setupCommands: [], verifyCommands: [] },
              error: 'unexpected indentation at line 4',
            },
          },
        },
      }),
    });

    render(<ProjectSettings />);

    expect(screen.getByTestId('project-repo-config-badge').textContent).toContain('orca.yaml');
    expect(screen.getByTestId('project-repo-config-error').textContent).toContain(
      'unexpected indentation at line 4',
    );
    expect(screen.queryByTestId('project-repo-config-toggle')).toBeNull();
  });

  it('saves archiveCommands, setupAgentStartupPolicy, and portOffsetStep', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'en',
        projects: {
          currentPath: '/repo/demo',
          recent: [{ path: '/repo/demo', name: 'demo', lastOpenedAt: 1000, isCurrent: true }],
          configs: {
            '/repo/demo': {
              copyFiles: ['.env'],
              setupCommands: ['pnpm install'],
              verifyCommands: ['pnpm test'],
            },
          },
        },
      }),
    });

    render(<ProjectSettings />);

    fireEvent.change(screen.getByTestId('project-archive-commands'), {
      target: { value: 'pnpm clean\nrm -rf .cache' },
    });
    chooseSelectOption('project-startup-policy', /Start in parallel/u);
    fireEvent.change(screen.getByTestId('project-port-offset-step'), {
      target: { value: '250' },
    });
    fireEvent.click(screen.getByTestId('project-save-btn'));

    expect(vscodeMock.posted).toContainEqual({
      type: 'setProjectWorktreeConfig',
      payload: {
        path: '/repo/demo',
        copyFiles: ['.env'],
        setupCommands: ['pnpm install'],
        verifyCommands: ['pnpm test'],
        archiveCommands: ['pnpm clean', 'rm -rf .cache'],
        setupAgentStartupPolicy: 'parallel',
        portOffsetStep: 250,
      },
    });
  });

  it('opens force-remove dialog on worktreeRemoveBlocked and sends force: true', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'en',
        projects: {
          currentPath: '/repo/demo-wt',
          recent: [{ path: '/repo/demo-wt', name: 'demo-wt', lastOpenedAt: 1000, isCurrent: true }],
          configs: {},
        },
      }),
    });

    render(<ProjectSettings />);
    expect(screen.queryByTestId('force-remove-worktree-dialog')).toBeNull();

    act(() => {
      applyHostMessage({
        type: 'worktreeRemoveBlocked',
        payload: {
          path: '/repo/demo-wt',
          dirtyFilesCount: 3,
          unmergedCommitsCount: 2,
          reason: '3 uncommitted files and 2 unmerged commits',
        },
      });
    });

    expect(screen.getByTestId('force-remove-worktree-dialog')).toBeTruthy();
    expect(screen.getByTestId('force-remove-dirty-count').textContent).toContain('3');
    expect(screen.getByTestId('force-remove-unmerged-count').textContent).toContain('2');

    // Cancel closes the dialog without forcing removal
    fireEvent.click(screen.getByTestId('force-remove-worktree-cancel'));
    expect(screen.queryByTestId('force-remove-worktree-dialog')).toBeNull();
    expect(vscodeMock.posted.some((m) => m.type === 'removeWorktree')).toBe(false);

    // Subsequent blocked event re-opens dialog and confirming sends force: true
    act(() => {
      applyHostMessage({
        type: 'worktreeRemoveBlocked',
        payload: {
          path: '/repo/demo-wt',
          dirtyFilesCount: 4,
          unmergedCommitsCount: 1,
          reason: 'still dirty',
        },
      });
    });

    fireEvent.click(screen.getByTestId('force-remove-worktree-confirm'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'removeWorktree',
      payload: { path: '/repo/demo-wt', confirmed: true, force: true },
    });
    expect(screen.queryByTestId('force-remove-worktree-dialog')).toBeNull();
  });
});

describe('AdvancedSettings (F2 & F8: Halo CLI & Headless Server)', () => {
  it('requests cliStatus on mount when absent and supports install', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({ locale: 'en' }),
    });

    render(<AdvancedSettings />);

    expect(vscodeMock.posted).toContainEqual({ type: 'getCliStatus', payload: {} });
    expect(screen.getByTestId('cli-status-badge').textContent).toContain('Not installed');

    vscodeMock.reset();
    fireEvent.click(screen.getByTestId('cli-install-btn'));
    expect(vscodeMock.posted).toContainEqual({ type: 'installHaloCli', payload: {} });
  });

  it('shows installed status, PATH warning hint, uninstall and refresh actions', () => {
    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'en',
        cliStatus: {
          installed: true,
          installPath: '/home/dev/.local/bin/halo',
          onPath: false,
          version: '0.32.0',
          platform: 'linux',
          hint: 'Add ~/.local/bin to your PATH in ~/.bashrc',
        },
      }),
    });

    render(<AdvancedSettings />);

    expect(vscodeMock.posted.some((m) => m.type === 'getCliStatus')).toBe(false);
    expect(screen.getByTestId('cli-status-badge').textContent).toContain('Installed');
    expect(screen.getByTestId('cli-version-badge').textContent).toContain('v0.32.0');
    expect(screen.getByTestId('cli-path-badge').textContent).toContain('Not on PATH');
    expect(screen.getByTestId('cli-install-path').textContent).toBe('/home/dev/.local/bin/halo');
    expect(screen.getByTestId('cli-path-hint').textContent).toContain('~/.local/bin');

    fireEvent.click(screen.getByTestId('cli-uninstall-btn'));
    expect(vscodeMock.posted).toContainEqual({ type: 'uninstallHaloCli', payload: {} });

    fireEvent.click(screen.getByTestId('cli-refresh-btn'));
    expect(vscodeMock.posted).toContainEqual({ type: 'getCliStatus', payload: {} });
  });

  it('copies headless server quick commands to clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    applyHostMessage({
      type: 'snapshot',
      payload: makeSnapshot({
        locale: 'en',
        cliStatus: {
          installed: true,
          installPath: '/home/dev/.local/bin/halo',
          onPath: true,
          platform: 'linux',
        },
      }),
    });

    render(<AdvancedSettings />);

    fireEvent.click(screen.getByTestId('cli-copy-serve-cmd'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('halo serve --host 0.0.0.0 --port 4127');
    });

    fireEvent.click(screen.getByTestId('cli-copy-systemd-cmd'));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('halo serve install-systemd');
    });
  });
});
