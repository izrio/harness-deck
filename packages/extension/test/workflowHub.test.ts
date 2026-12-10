import { describe, expect, it } from 'vitest';
import type { HostSnapshot, HostToWebview } from '@harness-deck/shared';
import type { KeyValueStore } from '../src/host/HostPlatform.ts';
import type { UnattendedRunner } from '../src/hub/UnattendedRunner.ts';
import { WorkbenchHub } from '../src/hub/WorkbenchHub.ts';

class MemoryKVStore implements KeyValueStore {
  private readonly map = new Map<string, unknown>();
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.map.has(key) ? (this.map.get(key) as T) : defaultValue;
  }
  async update(key: string, value: unknown): Promise<void> {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
}

function emptySnap(sessionId: string): HostSnapshot {
  return {
    hostKind: 'vscode',
    runtime: { kind: 'connected', version: '1.0.0', newerThanTested: false },
    connection: 'connected',
    sessions: [],
    tabs: { items: [], active: '' },
    session: { id: sessionId, title: 's', running: false, hasOlder: false, loadingOlder: false, sync: 'live' },
    items: [],
    models: { options: [] },
    interactions: [],
    permissions: { options: [] },
    workspace: { dirtyFiles: 0 },
    context: { includeActiveByDefault: true, pinned: [] },
    commands: [],
    locale: 'en',
    appearance: {},
    preferences: {
      language: 'en',
      includeActiveEditor: true,
      showTurnChanges: false,
      fetchQuota: false,
      sessionExpirationDays: 7,
      schedulePermission: 'danger-full-access',
      notifications: {
        enabled: false,
        onlyWhenUnfocused: true,
        onAttention: true,
        onTurnComplete: true,
        onUnexpectedExit: true,
        onScheduledComplete: true,
      },
      advanced: { dshPath: '', dshProfile: 'web', backendTrace: false },
    },
    backends: { items: [], active: 'claude' },
    projects: { currentPath: '/repo', recent: [], configs: {} },
  };
}

describe('WorkbenchHub multi-step YAML workflow & manual gates', () => {
  it('pauses at manual gate, clears awaitingGate on approve/retry/cancel, and switches backends per step', async () => {
    const kv = new MemoryKVStore();
    let activeBackend = 'claude';
    const prompts: Array<{ backendId: string; prompt: string; sessionId: string }> = [];
    const outputs = new Map<string, string>();
    const waiters: Array<() => void> = [];
    const notifyWaiters = () => {
      for (const fn of waiters.splice(0)) fn();
    };
    const waitUntil = (pred: () => boolean): Promise<void> => {
      if (pred()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = () => {
          if (pred()) resolve();
          else waiters.push(check);
        };
        waiters.push(check);
      });
    };
    let nextSid = 1;

    const hub = new WorkbenchHub({
      globalState: kv,
      runner: {
        run: async () => ({ status: 'succeeded', sessionId: 'unused', output: '' }),
      } as unknown as UnattendedRunner,
      locale: () => 'en',
      isWorkspaceTrusted: () => true,
      isWebviewVisible: () => true,
      workspacePath: () => '/repo',
      projects: () => ({ currentPath: '/repo', recent: [], configs: {} }),
      profiles: () => [],
      schedulePermission: () => 'danger-full-access',
      activeContext: () => ({
        backendId: activeBackend,
        backendName: activeBackend,
        workspacePath: '/repo',
        snapshot: emptySnap('idle'),
        crossProjectSessions: [],
        latestAssistantText: (sid) => outputs.get(sid),
      }),
      backendContext: (bid) => ({
        backendId: bid,
        backendName: bid,
        workspacePath: '/repo',
        snapshot: emptySnap('idle'),
        crossProjectSessions: [],
        latestAssistantText: (sid) => outputs.get(sid),
      }),
      switchProjectAndBackend: async (_projectPath, backendId) => {
        if (backendId) activeBackend = backendId;
      },
      startProgrammaticSession: async (req) => {
        const sid = `sess-${nextSid++}`;
        prompts.push({ backendId: activeBackend, prompt: req.prompt ?? '', sessionId: sid });
        notifyWaiters();
        return sid;
      },
      switchSessionInActive: async () => undefined,
      openNewSessionInActive: async () => undefined,
      post: (_m: HostToWebview) => notifyWaiters(),
      focusView: () => Promise.resolve(),
      openPanel: () => undefined,
      log: () => undefined,
      enableTimer: false,
      enableGitWatch: false,
    });

    const yaml = `
name: Plan Then Code
steps:
  - id: plan
    name: Plan
    backend: claude
    prompt: "Plan: {{task.prompt}}"
    gateAfter: true
    gatePrompt: Approve plan?
  - id: code
    name: Code
    backend: dsh
    prompt: "Implement {{steps.plan.output}} with {{gate.feedback}}"
`;

    await hub.handleMessage({
      type: 'createTask',
      payload: {
        prompt: 'Add OAuth',
        projectPath: '/repo',
        backendId: 'claude',
        workflowYaml: yaml,
        autoStart: true,
      },
    });

    await waitUntil(() => prompts.length >= 1 && hub.state().tasks.items[0]?.sessionId === prompts[0]?.sessionId);
    expect(prompts[0]).toMatchObject({ backendId: 'claude', prompt: 'Plan: Add OAuth' });

    const taskId = hub.state().tasks.items[0]!.id;
    const step1Sid = prompts[0]!.sessionId;
    outputs.set(step1Sid, 'Step1-Plan-Output');

    // Step 1 finishes -> should pause at manual gate
    hub.observeSession({ sessionId: step1Sid, title: 'Plan', running: true, sync: 'live', interactionIds: [] }, 'claude');
    hub.observeSession(
      { sessionId: step1Sid, title: 'Plan', running: false, sync: 'live', interactionIds: [], hasTurnOutput: true },
      'claude',
    );
    await waitUntil(() => Boolean(hub.state().tasks.items.find((t) => t.id === taskId)?.workflow?.awaitingGate));

    const gatedTask = hub.state().tasks.items.find((t) => t.id === taskId)!;
    expect(gatedTask.status).toBe('review');
    expect(gatedTask.workflow?.awaitingGate?.stepId).toBe('plan_gate');
    expect(gatedTask.workflow?.steps[0]?.status).toBe('completed');
    expect(gatedTask.workflow?.steps[1]?.status).toBe('waiting_approval');

    // Reject with retry_prev -> awaitingGate must be cleared and Step 1 re-runs with revision feedback
    await hub.handleMessage({
      type: 'rejectTaskGate',
      payload: { taskId, action: 'retry_prev', feedback: 'Include PKCE' },
    });
    await waitUntil(() => prompts.length >= 2 && hub.state().tasks.items.find((t) => t.id === taskId)?.sessionId === prompts[1]?.sessionId);

    const retriedTask = hub.state().tasks.items.find((t) => t.id === taskId)!;
    expect(retriedTask.workflow?.awaitingGate).toBeUndefined();
    expect(prompts[1]!.prompt).toContain('Include PKCE');

    // Finish retried Step 1 -> back to gate
    const retrySid = prompts[1]!.sessionId;
    outputs.set(retrySid, 'Updated-PKCE-Plan');
    hub.observeSession({ sessionId: retrySid, title: 'Plan', running: true, sync: 'live', interactionIds: [] }, 'claude');
    hub.observeSession(
      { sessionId: retrySid, title: 'Plan', running: false, sync: 'live', interactionIds: [], hasTurnOutput: true },
      'claude',
    );
    await waitUntil(() => Boolean(hub.state().tasks.items.find((t) => t.id === taskId)?.workflow?.awaitingGate));

    // Approve gate -> awaitingGate MUST be cleared, Step 2 dispatches on `dsh` with interpolated vars
    await hub.handleMessage({
      type: 'approveTaskGate',
      payload: { taskId, feedback: 'Ship it' },
    });
    await waitUntil(() => prompts.length >= 3 && hub.state().tasks.items.find((t) => t.id === taskId)?.sessionId === prompts[2]?.sessionId);

    const afterApprove = hub.state().tasks.items.find((t) => t.id === taskId)!;
    expect(afterApprove.workflow?.awaitingGate).toBeUndefined();
    expect(prompts[2]).toMatchObject({
      backendId: 'dsh',
      prompt: 'Implement Updated-PKCE-Plan with Ship it',
    });

    // Abort Step 2 -> step status resets from 'running' back to 'pending'
    const step2Sid = prompts[2]!.sessionId;
    hub.observeSession({ sessionId: step2Sid, title: 'Code', running: true, sync: 'live', interactionIds: [] }, 'dsh');
    hub.observeSession(
      { sessionId: step2Sid, title: 'Code', running: false, sync: 'live', interactionIds: [], turnAborted: true },
      'dsh',
    );
    await waitUntil(() => hub.state().tasks.items.find((t) => t.id === taskId)?.status === 'todo');

    const afterAbort = hub.state().tasks.items.find((t) => t.id === taskId)!;
    expect(afterAbort.workflow?.steps[2]?.status).toBe('pending');
    expect(afterAbort.workflow?.awaitingGate).toBeUndefined();

    hub.dispose();
  });
});
