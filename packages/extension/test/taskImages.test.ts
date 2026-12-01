import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWebviewMessage, type HostToWebview, type PromptImage } from '@harness-deck/shared';
import type { ProgrammaticSessionRequest } from '../src/backend/types.ts';
import type { UnattendedRunner } from '../src/hub/UnattendedRunner.ts';
import { WorkbenchHub, type StateStore } from '../src/hub/WorkbenchHub.ts';

class MemoryStore implements StateStore {
  private readonly map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
}

const SAMPLE_IMAGE: PromptImage = {
  localId: 'img-1',
  mediaType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  name: 'error.png',
};

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function createHub(
  store: MemoryStore,
  storageDir: string,
  started: ProgrammaticSessionRequest[],
  onStarted?: () => void,
) {
  const posted: HostToWebview[] = [];
  const hub = new WorkbenchHub({
    globalState: store,
    storageDir,
    runner: { run: async () => ({ ok: true, summary: '' }) } as unknown as UnattendedRunner,
    locale: () => 'zh',
    isWorkspaceTrusted: () => true,
    isWebviewVisible: () => true,
    workspacePath: () => '/repo/demo',
    projects: () => ({ currentPath: '/repo/demo', recent: [], worktrees: [], configs: {} }),
    profiles: () => [{ id: 'dsh', name: 'DeepSeek', kind: 'dsh' }],
    schedulePermission: () => 'workspace-write',
    activeContext: () => undefined,
    switchProjectAndBackend: async () => undefined,
    startProgrammaticSession: async (req) => {
      started.push(req);
      onStarted?.();
      return `sess-${started.length}`;
    },
    switchSessionInActive: async () => undefined,
    openNewSessionInActive: async () => undefined,
    post: (msg) => posted.push(msg),
    focusView: async () => undefined,
    openPanel: () => undefined,
    log: () => undefined,
    enableTimer: false,
  });
  return { hub, posted };
}

describe('任务看板图片附件全链路', () => {
  it('bridge schema 校验支持图文或纯图 createTask，拦截空任务', () => {
    const imageOnly = parseWebviewMessage({
      type: 'createTask',
      payload: {
        prompt: '',
        images: [SAMPLE_IMAGE],
        projectPath: '/repo/demo',
        backendId: 'dsh',
      },
    });
    expect(imageOnly?.type).toBe('createTask');

    const emptyTask = parseWebviewMessage({
      type: 'createTask',
      payload: {
        prompt: '   ',
        projectPath: '/repo/demo',
        backendId: 'dsh',
      },
    });
    expect(emptyTask).toBeUndefined();
  });

  it('创建任务时快照仅保留轻量元数据，重启后仍能从磁盘恢复图片并在删除任务时清理', async () => {
    const storageDir = await mkdtemp(join(tmpdir(), 'halo-task-img-'));
    tempDirs.push(storageDir);
    const store = new MemoryStore();
    const started1: ProgrammaticSessionRequest[] = [];

    const { hub: hub1 } = createHub(store, storageDir, started1);
    await hub1.handleMessage({ type: 'setTaskQueueAutoRun', payload: { autoRun: false } });
    await hub1.handleMessage({
      type: 'createTask',
      payload: {
        prompt: '',
        images: [SAMPLE_IMAGE],
        projectPath: '/repo/demo',
        backendId: 'dsh',
      },
    });

    const board = hub1.state().tasks;
    expect(board.items).toHaveLength(1);
    const task = board.items[0]!;
    expect(task.title).toBe('error.png');
    expect(task.images).toEqual([{ localId: 'img-1', mediaType: 'image/png', name: 'error.png' }]);
    // 快照与 globalState 中不包含 base64 内容
    expect(JSON.stringify(board)).not.toContain(SAMPLE_IMAGE.data);
    expect(JSON.stringify(store.get('harnessDeck.hub.tasks'))).not.toContain(SAMPLE_IMAGE.data);

    const filesBefore = await readdir(join(storageDir, 'task-images'));
    expect(filesBefore).toHaveLength(1);
    hub1.dispose();

    // 模拟宿主重启：新建 WorkbenchHub 实例执行该任务，应从磁盘恢复图片并传入 startProgrammaticSession
    const started2: ProgrammaticSessionRequest[] = [];
    let notifyStarted!: () => void;
    const startedReady = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const { hub: hub2 } = createHub(store, storageDir, started2, notifyStarted);
    await hub2.handleMessage({ type: 'runTaskNow', payload: { id: task.id } });
    await startedReady;

    expect(started2).toHaveLength(1);
    expect(started2[0]?.images).toEqual([SAMPLE_IMAGE]);

    // 删除任务后清理磁盘图片文件
    await hub2.handleMessage({ type: 'deleteTask', payload: { id: task.id } });
    const filesAfter = await readdir(join(storageDir, 'task-images'));
    expect(filesAfter).toHaveLength(0);
    hub2.dispose();
  });
});
