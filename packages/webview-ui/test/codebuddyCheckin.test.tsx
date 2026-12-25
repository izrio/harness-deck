// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { backendCapabilities, type HostSnapshot } from '@harness-deck/shared';
import { applyHostMessage, resetStoreForTests } from '../src/store.ts';
import { AccountSettings } from '../src/components/settings/AccountSettings.tsx';
import { mockVsCodeApi } from './setup.ts';

const vscodeMock = mockVsCodeApi();

function makeSnapshot(): HostSnapshot {
  return {
    runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [{ key: 't1', title: 'New', running: false }], active: 't1' },
    session: { title: 'New', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: { options: [], current: undefined },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'zh',
    appearance: {},
    backends: {
      active: 'codebuddy',
      items: [
        {
          id: 'codebuddy',
          name: 'CodeBuddy',
          kind: 'codebuddy',
          capabilities: backendCapabilities({ id: 'codebuddy', kind: 'codebuddy' }),
          activeChannel: { mode: 'official', accountId: 'system:codebuddy' },
        },
        {
          id: 'claude',
          name: 'Claude Code',
          kind: 'claude',
          capabilities: backendCapabilities({ id: 'claude', kind: 'claude' }),
          activeChannel: { mode: 'official', accountId: 'system:claude' },
        },
      ],
    },
    providers: { items: [] },
    accounts: {
      items: [
        {
          id: 'system:codebuddy',
          backendId: 'codebuddy',
          label: '本机默认账号',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'cb@example.com',
          checkin: {
            day: '2026-12-25',
            at: Date.parse('2026-12-25T02:00:00.000Z'),
            outcome: 'claimed',
            credit: 100,
            streak: 3,
          },
        },
        {
          id: 'cb-2',
          backendId: 'codebuddy',
          label: '备用号',
          status: 'authenticated',
          identity: 'cb2@example.com',
        },
        {
          id: 'system:claude',
          backendId: 'claude',
          label: '本机默认账号',
          isSystemDefault: true,
          status: 'authenticated',
          identity: 'claude@example.com',
        },
      ],
      channels: {
        codebuddy: { mode: 'official', accountId: 'system:codebuddy' },
        claude: { mode: 'official', accountId: 'system:claude' },
      },
      automation: {
        autoSwitchEnabled: false,
        autoSwitchThresholdPercent: 5,
        autoSwitchStrategy: 'highest-quota',
        cacheStickySession: true,
        autoRefreshIntervalMin: 0,
        codebuddyAutoCheckin: false,
      },
    },
  };
}

describe('CodeBuddy daily check-in UI', () => {
  beforeEach(() => {
    resetStoreForTests();
    vscodeMock.posted.length = 0;
    act(() => {
      applyHostMessage({ type: 'snapshot', payload: makeSnapshot() });
    });
  });

  it('renders check-in controls only for capabilities.account.supportsCheckin backends and posts messages', () => {
    render(<AccountSettings />);
    vscodeMock.posted.length = 0;

    // CodeBuddy shows group check-in button, single-row button, and today's check-in badge
    const groupBtn = screen.getByTestId('checkin-backend-codebuddy');
    expect(screen.queryByTestId('checkin-backend-claude')).toBeNull();
    expect(screen.queryByTestId('account-checkin-system:claude')).toBeNull();

    const badge = screen.getByTestId('account-checkin-badge-system:codebuddy');
    expect(badge.textContent).toContain('+100');

    fireEvent.click(groupBtn);
    expect(vscodeMock.posted).toContainEqual({
      type: 'checkinAccount',
      payload: { backendId: 'codebuddy' },
    });

    vscodeMock.posted.length = 0;
    fireEvent.click(screen.getByTestId('account-checkin-cb-2'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'checkinAccount',
      payload: { id: 'cb-2', backendId: 'codebuddy' },
    });
  });

  it('toggles codebuddyAutoCheckin and runs check-in now from AccountAutomationDialog', () => {
    render(<AccountSettings />);
    fireEvent.click(screen.getByTestId('accounts-automation-btn'));
    vscodeMock.posted.length = 0;

    const toggle = screen.getByTestId('account-codebuddy-auto-checkin-toggle');
    fireEvent.click(toggle);
    expect(vscodeMock.posted).toContainEqual({
      type: 'setAccountAutomation',
      payload: { codebuddyAutoCheckin: true },
    });

    vscodeMock.posted.length = 0;
    fireEvent.click(screen.getByTestId('account-codebuddy-checkin-now'));
    expect(vscodeMock.posted).toContainEqual({
      type: 'checkinAccount',
      payload: {},
    });
  });
});
