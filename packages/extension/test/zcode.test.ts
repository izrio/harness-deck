import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostToWebview, Item, McpServerConfig, ProviderConfig, RuntimeStatus } from '@harness-deck/shared';
import { createZcodeBackend } from '../src/backend/zcode.ts';
import type { BackendHost } from '../src/backend/host.ts';
import { buildBuiltinBrowserMcpConfig, BUILTIN_BROWSER_MCP_NAME } from '../src/browser/BrowserMcpServer.ts';
import {
  buildZcodeRuntimeSettings,
  prepareBackendLaunch,
  toZcodeMcpServers,
  ZCODE_BUILTIN_BROWSER_PLUGIN_ID,
} from '../src/extensions/mcpService.ts';
import { UnattendedRunner } from '../src/hub/UnattendedRunner.ts';
import { setLocale } from '../src/i18n.ts';
import { prepareZcodeProviderRuntime } from '../src/providers/ProviderRuntime.ts';
import { ZcodeClosedError, ZcodeConnection, ZcodeError, ZcodeTimeoutError, type ZcodeLink } from '../src/zcode/connection.ts';
import { defaultRuntimePreferences, extractZcodeSessionId } from '../src/zcode/interactions.ts';
import { isZcodeDesktopAppPath, locateZcode } from '../src/zcode/locate.ts';
import { ZcodeSessionProjection } from '../src/zcode/projection.ts';
import { buildZcodeAttachments, ZcodeController } from '../src/zcode/ZcodeController.ts';
import { ZCODE_PROFILE, npmPackageFor } from '../src/backend/profiles.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('ZCode 运行时查找（locateZcode）', () => {
  it('支持在 PATH 中查找 zcode 可执行文件，以及识别桌面端 zcode.cjs 脚本并用 node 启动', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-loc-'));
    tempDirs.push(dir);

    const binDir = join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeNode = join(binDir, process.platform === 'win32' ? 'node.cmd' : 'node');
    await writeFile(fakeNode, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(fakeNode, 0o755);

    const scriptPath = join(dir, 'zcode.cjs');
    await writeFile(scriptPath, 'console.log("zcode");\n', 'utf8');

    const byScript = await locateZcode({
      configuredPath: scriptPath,
      env: { PATH: binDir },
      platform: process.platform,
    });
    expect(byScript).toEqual({
      kind: 'found',
      command: fakeNode,
      scriptArgs: [scriptPath],
      extraEnv: {},
      targetPath: scriptPath,
      source: 'setting',
    });

    const zcodeBin = join(binDir, process.platform === 'win32' ? 'zcode.cmd' : 'zcode');
    await writeFile(zcodeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(zcodeBin, 0o755);

    const byPath = await locateZcode({
      env: { PATH: binDir, HOME: dir },
      platform: process.platform,
    });
    expect(byPath).toEqual({
      kind: 'found',
      command: zcodeBin,
      scriptArgs: [],
      extraEnv: {},
      targetPath: zcodeBin,
      source: 'path',
    });

    expect(npmPackageFor('zcode')).toBe('zcode-app-cli');
  });

  it('仅安装 ZCode 桌面端时不误判为已安装，且 PATH 中存在桌面端 GUI 可执行文件时跳过并继续查找 CLI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-desktop-'));
    tempDirs.push(dir);

    // 1. 模拟仅安装了 ZCode 桌面端（带 resources/app.asar 与 resources/glm/zcode.cjs），未安装 zcode-app-cli
    const desktopDir = join(dir, 'ZCodeDesktop');
    await mkdir(join(desktopDir, 'resources', 'glm'), { recursive: true });
    await writeFile(join(desktopDir, 'resources', 'app.asar'), 'asar', 'utf8');
    await writeFile(join(desktopDir, 'resources', 'glm', 'zcode.cjs'), 'module.exports = {};\n', 'utf8');
    const desktopBin = join(desktopDir, process.platform === 'win32' ? 'zcode.exe' : 'zcode');
    await writeFile(desktopBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(desktopBin, 0o755);

    // 模拟 Linux 默认桌面端目录（HOME/.local/share/zcode/resources/glm/zcode.cjs）
    await mkdir(join(dir, '.local', 'share', 'zcode', 'resources', 'glm'), { recursive: true });
    await writeFile(join(dir, '.local', 'share', 'zcode', 'resources', 'glm', 'zcode.cjs'), 'module.exports = {};\n', 'utf8');

    const desktopOnly = await locateZcode({
      env: { PATH: desktopDir, HOME: dir, LOCALAPPDATA: dir },
      platform: process.platform,
    });
    expect(desktopOnly).toEqual({ kind: 'notFound', configuredPathInvalid: false });

    // 2. 当 PATH 中桌面端在前、CLI 在后时，跳过桌面端并命中真正的 CLI
    const cliDir = join(dir, 'npm-bin');
    await mkdir(cliDir, { recursive: true });
    const cliBin = join(cliDir, process.platform === 'win32' ? 'zcode.cmd' : 'zcode');
    await writeFile(cliBin, '#!/bin/sh\necho 1.2.3\n', 'utf8');
    if (process.platform !== 'win32') await chmod(cliBin, 0o755);

    const sep = process.platform === 'win32' ? ';' : ':';
    const mixed = await locateZcode({
      env: { PATH: `${desktopDir}${sep}${cliDir}`, HOME: dir, LOCALAPPDATA: dir },
      platform: process.platform,
    });
    expect(mixed).toEqual({
      kind: 'found',
      command: cliBin,
      scriptArgs: [],
      extraEnv: {},
      targetPath: cliBin,
      source: 'path',
    });

    // 3. 未打包 asar 的 Electron 桌面端（resources/app/package.json）同样被跳过
    const unpackedDesktopDir = join(dir, 'UnpackedZCode');
    await mkdir(join(unpackedDesktopDir, 'resources', 'app'), { recursive: true });
    await writeFile(join(unpackedDesktopDir, 'resources', 'app', 'package.json'), '{"name":"zcode"}', 'utf8');
    const unpackedBin = join(unpackedDesktopDir, process.platform === 'win32' ? 'zcode.exe' : 'zcode');
    await writeFile(unpackedBin, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(unpackedBin, 0o755);
    const unpackedOnly = await locateZcode({
      env: { PATH: unpackedDesktopDir, HOME: dir },
      platform: process.platform,
    });
    expect(unpackedOnly).toEqual({ kind: 'notFound', configuredPathInvalid: false });

    // 4. 跨平台 Windows PATH（分号分隔）可正确拆分目录并跳过桌面端命中 CLI
    const winDesktopDir = join(dir, 'WinDesktop');
    await mkdir(join(winDesktopDir, 'resources'), { recursive: true });
    await writeFile(join(winDesktopDir, 'resources', 'app.asar'), 'asar', 'utf8');
    await writeFile(join(winDesktopDir, 'zcode.exe'), 'gui', 'utf8');
    const winCliDir = join(dir, 'WinCli');
    await mkdir(winCliDir, { recursive: true });
    const winCliBin = join(winCliDir, 'zcode.cmd');
    await writeFile(winCliBin, '@echo off\r\n', 'utf8');
    const winLocated = await locateZcode({
      env: { PATH: `${winDesktopDir};${winCliDir}`, PATHEXT: '.EXE;.CMD', USERPROFILE: dir },
      platform: 'win32',
    });
    expect(winLocated).toEqual({
      kind: 'found',
      command: winCliBin,
      scriptArgs: [],
      extraEnv: {},
      targetPath: winCliBin,
      source: 'path',
    });

    // 5. 纯路径判定覆盖 macOS / Windows（含 Program Files (x86)）/ Linux 桌面端路径，不误伤 CLI 路径
    expect(isZcodeDesktopAppPath('/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs')).toBe(true);
    expect(isZcodeDesktopAppPath('C:\\Users\\dev\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs')).toBe(true);
    expect(isZcodeDesktopAppPath('C:\\Users\\dev\\AppData\\Local\\Programs\\ZCode\\ZCode.exe')).toBe(true);
    expect(isZcodeDesktopAppPath('C:\\Program Files (x86)\\ZCode\\ZCode.exe')).toBe(true);
    expect(isZcodeDesktopAppPath('/opt/ZCode/zcode')).toBe(true);
    expect(isZcodeDesktopAppPath('/usr/local/bin/zcode')).toBe(false);
    expect(isZcodeDesktopAppPath('C:\\Users\\dev\\AppData\\Roaming\\npm\\zcode.cmd')).toBe(false);
  });
});

describe('ZCode NDJSON 连接（不含 jsonrpc 信封字段）', () => {
  it('双向请求、通知与反向请求应答均不附带 jsonrpc 字段', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-conn-'));
    tempDirs.push(dir);
    const serverScript = join(dir, 'mock-zcode.mjs');
    await writeFile(
      serverScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if ('jsonrpc' in msg) {
    process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'Unrecognized key: "jsonrpc"' } }) + '\\n');
    return;
  }
  if (msg.method === 'session/create') {
    // 发起反向请求 session/requestRuntimePreferences
    process.stdout.write(JSON.stringify({ id: 'srv-1', method: 'session/requestRuntimePreferences', params: {} }) + '\\n');
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { sessionId: 'sess_123' } }) + '\\n');
      process.stdout.write(JSON.stringify({ method: 'session/event', params: { sessionId: 'sess_123', event: { type: 'session.titleUpdated', title: '测试会话' } } }) + '\\n');
    }, 15);
  }
});
`,
      'utf8',
    );

    const receivedNotifications: { method: string; params: unknown }[] = [];
    const reverseRequests: string[] = [];
    const outboundLines: string[] = [];

    const conn = new ZcodeConnection({
      command: process.execPath,
      args: [serverScript],
      cwd: dir,
      env: process.env,
      trace: (direction, line) => {
        if (direction === 'out') outboundLines.push(line);
      },
      onNotification: (method, params) => receivedNotifications.push({ method, params }),
      onRequest: async (method) => {
        reverseRequests.push(method);
        return { nativeSearchEnhancementsEnabled: true, memoryEnabled: true };
      },
      onExit: () => undefined,
    });

    await conn.start();
    const res = await conn.request<{ sessionId: string }>('session/create', {
      workspace: { workspacePath: dir, workspaceKey: dir },
    });
    expect(res.sessionId).toBe('sess_123');
    await new Promise((r) => setTimeout(r, 30));

    expect(reverseRequests).toEqual(['session/requestRuntimePreferences']);
    expect(receivedNotifications).toHaveLength(1);
    expect(outboundLines.length).toBeGreaterThanOrEqual(2);
    for (const line of outboundLines) {
      expect(JSON.parse(line)).not.toHaveProperty('jsonrpc');
    }

    await conn.dispose();
  });
});

describe('ZCode 会话投影与控制器', () => {
  it('实时流式输出（推理 + 正文）、浏览归并、文件修改 Diff、待办、子代理与目标状态', () => {
    setLocale('zh');
    const p = new ZcodeSessionProjection('/repo');
    p.addUserMessage('重构并运行测试');
    p.applyEvent({ type: 'turn.started', executionStartedAt: 1000 });
    p.applyEvent({
      type: 'model.streaming',
      delta: { reasoning_content: '先读一下入口文件。', content: '正在检查项目结构。' },
    });
    p.applyEvent({
      type: 'tool.updated',
      toolCallId: 'call_read',
      toolName: 'Read',
      status: 'success',
      input: { file_path: '/repo/src/index.ts' },
    });
    p.applyEvent({
      type: 'tool.updated',
      toolCallId: 'call_grep',
      toolName: 'Grep',
      status: 'success',
      input: { pattern: 'initApp' },
    });
    p.applyEvent({
      type: 'tool.updated',
      toolCallId: 'call_edit',
      toolName: 'Edit',
      status: 'success',
      input: {
        file_path: '/repo/src/index.ts',
        old_string: 'const debug = false;\n',
        new_string: 'const debug = true;\nexport { debug };\n',
      },
    });
    p.applyEvent({
      type: 'tool.updated',
      toolCallId: 'call_todo',
      toolName: 'TodoWrite',
      status: 'success',
      input: {
        todos: [
          { content: '修改 debug 导出', status: 'completed' },
          { content: '执行单元测试', status: 'in_progress' },
        ],
      },
    });
    p.applyEvent({
      type: 'tool.updated',
      toolCallId: 'call_sub',
      toolName: 'Task',
      status: 'success',
      input: { description: '验证类型检查' },
      output: '所有类型检查已通过',
    });
    p.applyEvent({
      type: 'goal.updated',
      goal: { objective: '完成全量测试收敛', phase: 'active', round: 2, maxRounds: 5 },
    });
    p.applyEvent({
      type: 'model.streaming',
      delta: { content: '已完成全部修改。' },
    });
    p.applyEvent({
      type: 'turn.completed',
      usage: { contextUsed: 12_000, contextWindow: 128_000 },
    }, 3200);

    const items = p.snapshotItems().filter((i) => i.kind !== 'turnDone');
    expect(items).toMatchObject([
      { kind: 'user', text: '重构并运行测试' },
      { kind: 'assistant', reasoning: '先读一下入口文件。', markdown: '正在检查项目结构。', streaming: false },
      { kind: 'explore', summary: '读取 1 个文件，搜索 1 次' },
      { kind: 'activity', variant: 'edit', tool: 'Edit', label: 'src/index.ts', stats: { additions: 2, deletions: 1 } },
      {
        kind: 'activity',
        variant: 'subagent',
        subagent: { state: 'done', prompt: '验证类型检查', result: '所有类型检查已通过' },
      },
      { kind: 'assistant', markdown: '已完成全部修改。', streaming: false },
    ]);
    expect(p.todos).toHaveLength(2);
    expect(p.goal).toEqual({ objective: '完成全量测试收敛', phase: 'active', round: 2, maxRounds: 5 });
    expect(p.usage).toEqual({ used: 12_000, size: 128_000 });
    expect(p.fileChanges()).toMatchObject([{ path: '/repo/src/index.ts', additions: 2, deletions: 1 }]);
  });

  it('不因流式 usage.updated 与快照回放重复累计会话 Token 用量', () => {
    const p = new ZcodeSessionProjection('/repo');
    p.startTurn(1000);
    p.applyEvent({
      type: 'usage.updated',
      usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 5 },
    }, 1200);
    p.applyEvent({
      type: 'usage.updated',
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 10 },
    }, 1500);
    p.applyEvent({
      type: 'turn.completed',
      usage: { inputTokens: 100, outputTokens: 80, reasoningTokens: 20 },
    }, 2000);
    // 再次回放历史快照不得重复加一次请求数与 Token
    p.applySnapshot({
      usage: { inputTokens: 100, outputTokens: 80, reasoningTokens: 20 },
    });

    const stats = p.usageTracker.detail();
    expect(stats?.requests).toBe(1);
    expect(stats?.session?.input).toBe(100);
    expect(stats?.session?.output).toBe(80);
    expect(stats?.session?.reasoning).toBe(20);
  });

  it('兼容 ZCode Protocol v1 字符串 delta 流式帧、tool.updated kind 状态与嵌套快照', () => {
    setLocale('zh');
    expect(defaultRuntimePreferences(false)).toEqual({
      nativeSearchEnhancementsEnabled: true,
      memoryEnabled: true,
      askUserQuestionAutoResolutionEnabled: false,
      modelContextBudgetStrategy: 'preflight-v1',
    });
    expect(defaultRuntimePreferences(true).askUserQuestionAutoResolutionEnabled).toBe(true);
    expect(extractZcodeSessionId({ session: { sessionId: 'sess_v1' } })).toBe('sess_v1');
    expect(extractZcodeSessionId({ sessionId: 'sess_flat' })).toBe('sess_flat');

    const p = new ZcodeSessionProjection('/repo');
    p.applyMetadata({
      session: { title: '实时任务', mode: 'build' },
      projection: { contextUsed: 1_500, contextWindow: 200_000, mode: 'build', status: 'idle' },
    });
    expect(p.title).toBe('实时任务');
    expect(p.mode).toBe('build');
    expect(p.usage).toEqual({ used: 1_500, size: 200_000 });

    p.addUserMessage('检查状态');
    p.applyEvent({ type: 'turn.started', executionStartedAt: 1000 });
    p.applyEvent({ type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: '思考中…' } });
    p.applyEvent({ type: 'model.streaming', payload: { kind: 'text_delta', delta: '开始检查' } });
    p.applyEvent({
      type: 'tool.updated',
      payload: { kind: 'scheduled', toolCallId: 'tc_bash', toolName: 'Bash', input: { command: 'git status' } },
    });
    p.applyEvent({
      type: 'tool.updated',
      payload: { kind: 'result', toolCallId: 'tc_bash', result: { stdout: 'clean' }, duration: 12 },
    });
    p.applyEvent({ type: 'turn.completed', payload: { resultType: 'success', response: '开始检查' } }, 2500);

    const items = p.snapshotItems().filter((i) => i.kind !== 'turnDone');
    expect(items).toMatchObject([
      { kind: 'user', text: '检查状态' },
      { kind: 'assistant', reasoning: '思考中…', markdown: '开始检查', streaming: false },
      { kind: 'activity', variant: 'command', tool: 'Bash', status: 'ok', output: 'clean' },
    ]);
  });

  it('控制器支持空闲逐出自动恢复（-32004 -> session/resume）、未保存文件审批保护、提问卡片与运行中插队（steer）', async () => {
    setLocale('zh');
    const posted: HostToWebview[] = [];
    const rpcCalls: { method: string; params: unknown }[] = [];
    let sendAttempt = 0;
    let dirtyList: string[] = [];

    const link: ZcodeLink = {
      request: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
        rpcCalls.push({ method, params });
        if (method === 'session/create') {
          return {
            session: { sessionId: 'sess_z1', mode: 'build' },
            projection: { contextUsed: 0, contextWindow: 200_000, mode: 'build', status: 'idle' },
          } as T;
        }
        if (method === 'session/subscribe') return { subscribed: true } as T;
        if (method === 'model/list') {
          return {
            models: [
              { providerId: 'zai', modelId: 'glm-5.3', name: 'GLM-5.3' },
              { providerId: 'zai', modelId: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
            ],
          } as T;
        }
        if (method === 'session/send') {
          sendAttempt++;
          if (sendAttempt === 1) {
            throw new ZcodeError('session/send', -32004, 'Session is not active');
          }
          return { ok: true } as T;
        }
        if (method === 'session/steer') return { ok: true } as T;
        return {} as T;
      },
      notify: () => undefined,
    };

    const controller = new ZcodeController({
      workspacePath: '/repo',
      post: (msg) => posted.push(msg),
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      renderDelayMs: 0,
      workbench: {
        openDiff: async () => undefined,
        openFile: async () => undefined,
        readFile: async () => undefined,
        writeFile: async (path, content) => {
          await writeFile(path, content, 'utf8');
        },
        deleteFile: async () => undefined,
        dirtyFiles: () => dirtyList,
        saveAll: async () => {
          dirtyList = [];
        },
        confirm: async () => true,
        input: async () => undefined,
        activeEditor: () => undefined,
        findFiles: async () => [],
      },
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });

    controller.setLink(link);
    await new Promise((r) => setTimeout(r, 15));

    // 1. 发送首条消息：触发 session/create -> session/subscribe（含 deliveryKind）-> session/send 遇到 -32004 -> 自动 session/resume + subscribe 并重试成功
    await controller.handle({ type: 'sendMessage', payload: { text: '你好 ZCode', includeActive: false } });
    expect(rpcCalls).toContainEqual({
      method: 'session/subscribe',
      params: { sessionId: 'sess_z1', deliveryKind: 'desktop-continuous' },
    });
    expect(rpcCalls.filter((c) => c.method === 'session/send')).toHaveLength(2);
    expect(rpcCalls.some((c) => c.method === 'session/resume')).toBe(true);

    // 2. 运行中收到新消息进入队列，点击插队调用 session/steer
    await controller.handle({ type: 'sendMessage', payload: { text: '顺便加个日志', includeActive: false } });
    const queuedSnap = controller.snapshot();
    const queuedItem = queuedSnap.items.find((i): i is Extract<Item, { kind: 'user' }> => i.kind === 'user' && i.pending === 'queued');
    expect(queuedItem?.queue?.itemId).toBeDefined();
    await controller.handle({ type: 'queueAction', payload: { action: 'steer', itemId: queuedItem!.queue!.itemId } });
    expect(rpcCalls).toContainEqual({ method: 'session/steer', params: { sessionId: 'sess_z1', content: '顺便加个日志' } });

    // 3. 审批请求：目标文件有未保存内容时拦截放行，保存后放行（严格遵循 ZCode V4 响应 schema）
    dirtyList = ['/repo/src/app.ts'];
    const suggestedRules = [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Edit' }] }];
    const permPromise = controller.onAgentRequest('interaction/requestPermission', {
      sessionId: 'sess_z1',
      toolCallId: 'tc_edit_1',
      toolName: 'Edit',
      input: { file_path: '/repo/src/app.ts' },
      reason: '修改应用入口',
      suggestedPermissionUpdates: suggestedRules,
    });
    const permSnap = controller.snapshot();
    expect(permSnap.interactions).toHaveLength(1);
    const permId = permSnap.interactions[0]!.id;

    // 未保存时点击 allow 被拦截
    await controller.handle({ type: 'respondApproval', payload: { id: permId, decision: 'allow' } });
    expect(controller.snapshot().interactions).toHaveLength(1);

    // 保存后点击 allowAlways 放行
    dirtyList = [];
    await controller.handle({ type: 'respondApproval', payload: { id: permId, decision: 'allowAlways' } });
    await expect(permPromise).resolves.toEqual({ decision: 'allow', permissionUpdates: suggestedRules });

    // 4. 提问卡片交互（interaction/requestUserInput，严格遵循 ZCode jLe 响应 schema）
    const questionPromise = controller.onAgentRequest('interaction/requestUserInput', {
      sessionId: 'sess_z1',
      requestId: 'req_q1',
      questions: [
        {
          id: 'db',
          question: '使用哪种数据库？',
          options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
        },
      ],
    });
    const qSnap = controller.snapshot();
    expect(qSnap.interactions[0]).toMatchObject({ kind: 'question' });
    await controller.handle({
      type: 'answerQuestion',
      payload: { id: qSnap.interactions[0]!.id, answers: [{ id: 'db', selected: ['SQLite'] }] },
    });
    await expect(questionPromise).resolves.toEqual({
      action: 'accept',
      content: {
        answer: 'SQLite',
        answer_0: 'SQLite',
        answers: { '使用哪种数据库？': 'SQLite', db: 'SQLite' },
      },
    });

    // 5. 反向请求 session/requestRuntimePreferences 返回合法 modelContextBudgetStrategy
    await expect(controller.onAgentRequest('session/requestRuntimePreferences', {})).resolves.toMatchObject({
      modelContextBudgetStrategy: 'preflight-v1',
    });

    controller.dispose();
  });

  it('ExitPlanMode 批准回传 ZCode 协议约定的 "approve"（而非本地化按钮文案），并正确处理修改反馈、拒绝、多题提问、options.permissionUpdates 与 planEnabled', async () => {
    setLocale('zh');
    const link: ZcodeLink = {
      request: async <T,>(method: string): Promise<T> => {
        if (method === 'session/create') {
          return {
            session: { sessionId: 'sess_plan', mode: 'yolo', planEnabled: true },
            projection: { contextUsed: 0, contextWindow: 200_000, mode: 'yolo', planEnabled: true, status: 'idle' },
          } as T;
        }
        if (method === 'session/subscribe') return { subscribed: true } as T;
        if (method === 'session/send') return { ok: true } as T;
        return {} as T;
      },
      notify: () => undefined,
    };

    const controller = new ZcodeController({
      workspacePath: '/repo',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      renderDelayMs: 0,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });
    controller.setLink(link);
    await controller.handle({ type: 'sendMessage', payload: { text: '规划一下', includeActive: false } });

    // 模拟 ZCode 在 yolo 模式下通过 EnterPlanMode 或 session.updated 开启 planEnabled=true
    controller.onNotification('session/event', {
      sessionId: 'sess_plan',
      event: {
        type: 'session.updated',
        payload: { mode: 'yolo', planEnabled: true },
      },
    });
    expect(controller.snapshot().session.planMode).toBe(true);

    // 1. ExitPlanMode：点击批准必须回传 value "approve"
    const exitPlanParams = {
      sessionId: 'sess_plan',
      requestId: 'req_plan_1',
      toolCallId: 'tc_plan_1',
      toolName: 'ExitPlanMode',
      input: { plan: '## 实施计划\n1. 修复协议\n2. 补单测' },
      prompt: 'ExitPlanMode changes session mode after user plan approval',
      schema: { interaction: 'plan_approval', toolName: 'ExitPlanMode' },
      questions: [
        {
          header: 'Plan',
          question: 'Review this implementation plan.',
          options: [{ description: 'Exit plan mode and start implementation.', label: 'Approve', value: 'approve' }],
        },
      ],
    };
    const approvePromise = controller.onAgentRequest('interaction/requestUserInput', exitPlanParams);
    const planCard = controller.snapshot().interactions[0];
    expect(planCard).toMatchObject({
      kind: 'question',
      questions: [
        {
          id: 'plan',
          detail: '## 实施计划\n1. 修复协议\n2. 补单测',
          intent: { kind: 'plan-review' },
        },
      ],
    });
    const approveLabel = (planCard as Extract<typeof planCard, { kind: 'question' }>).questions[0]!.intent!.approve;
    const keepLabel = (planCard as Extract<typeof planCard, { kind: 'question' }>).questions[0]!.intent!.keepPlanning!;
    await controller.handle({
      type: 'answerQuestion',
      payload: { id: planCard!.id, answers: [{ id: 'plan', selected: [approveLabel] }] },
    });
    await expect(approvePromise).resolves.toEqual({
      action: 'accept',
      content: {
        answer: 'approve',
        answer_0: 'approve',
        answers: { 'Review this implementation plan.': 'approve' },
      },
    });

    // ExitPlanMode 工具执行完成后 planEnabled 归位 false
    controller.onNotification('session/event', {
      sessionId: 'sess_plan',
      event: {
        type: 'tool.updated',
        payload: { kind: 'result', toolCallId: 'tc_plan_1', toolName: 'ExitPlanMode', result: { mode: 'yolo', planEnabled: false } },
      },
    });
    expect(controller.snapshot().session.planMode).toBeUndefined();

    // 2. ExitPlanMode：带自定义修改反馈时以非 approve 文本作为 plan_approval_feedback 回传
    const feedbackPromise = controller.onAgentRequest('interaction/requestUserInput', {
      ...exitPlanParams,
      requestId: 'req_plan_2',
      toolCallId: 'tc_plan_2',
    });
    const planCard2 = controller.snapshot().interactions[0]!;
    await controller.handle({
      type: 'answerQuestion',
      payload: { id: planCard2.id, answers: [{ id: 'plan', selected: [keepLabel], custom: '第 2 步加上集成测试' }] },
    });
    await expect(feedbackPromise).resolves.toEqual({
      action: 'accept',
      content: {
        answer: '第 2 步加上集成测试',
        answer_0: '第 2 步加上集成测试',
        answers: { 'Review this implementation plan.': '第 2 步加上集成测试' },
      },
    });

    // 3. ExitPlanMode：选继续规划但无反馈时返回 decline，不把按钮文案误当反馈
    const declinePromise = controller.onAgentRequest('interaction/requestUserInput', {
      ...exitPlanParams,
      requestId: 'req_plan_3',
      toolCallId: 'tc_plan_3',
    });
    const planCard3 = controller.snapshot().interactions[0]!;
    await controller.handle({
      type: 'answerQuestion',
      payload: { id: planCard3.id, answers: [{ id: 'plan', selected: [keepLabel] }] },
    });
    await expect(declinePromise).resolves.toEqual({ action: 'decline' });

    // 4. 多题 AskUserQuestion：同时回传 answers[questionText] 与 answer_0 / answer_1
    const multiQPromise = controller.onAgentRequest('interaction/requestUserInput', {
      sessionId: 'sess_plan',
      requestId: 'req_multi_q',
      toolName: 'AskUserQuestion',
      questions: [
        { header: 'DB', question: '选择数据库', options: [{ label: 'PostgreSQL', value: 'PostgreSQL' }] },
        { header: 'ORM', question: '选择 ORM', options: [{ label: 'Drizzle', value: 'Drizzle' }] },
      ],
    });
    const multiCard = controller.snapshot().interactions[0]!;
    await controller.handle({
      type: 'answerQuestion',
      payload: {
        id: multiCard.id,
        answers: [
          { id: 'q1', selected: ['PostgreSQL'] },
          { id: 'q2', selected: ['Drizzle'] },
        ],
      },
    });
    await expect(multiQPromise).resolves.toEqual({
      action: 'accept',
      content: {
        answer: 'PostgreSQL',
        answer_0: 'PostgreSQL',
        answer_1: 'Drizzle',
        answers: {
          选择数据库: 'PostgreSQL',
          q1: 'PostgreSQL',
          '选择 ORM': 'Drizzle',
          q2: 'Drizzle',
        },
      },
    });

    // 5. interaction/requestPermission 从 ZCode Protocol v1 的 options[].response.permissionUpdates 提取始终允许规则
    const optionRules = [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'pnpm test' }] }];
    const permPromise = controller.onAgentRequest('interaction/requestPermission', {
      sessionId: 'sess_plan',
      requestId: 'req_perm_opt',
      toolCallId: 'tc_bash_opt',
      toolName: 'Bash',
      input: { command: 'pnpm test' },
      options: [
        { kind: 'allow_once', optionId: 'allow_once', name: 'Allow once', response: { decision: 'allow', reason: 'Approved once' } },
        {
          kind: 'allow_always',
          optionId: 'allow_project',
          name: 'Always allow in this project',
          response: { decision: 'allow', permissionUpdates: optionRules, reason: 'Approved for this project' },
        },
        { kind: 'deny', optionId: 'deny', name: 'Deny', response: { decision: 'deny' } },
      ],
    });
    const permCard = controller.snapshot().interactions[0]!;
    await controller.handle({ type: 'respondApproval', payload: { id: permCard.id, decision: 'allowAlways' } });
    await expect(permPromise).resolves.toEqual({ decision: 'allow', permissionUpdates: optionRules });

    controller.dispose();
  });

  it('UnattendedRunner 支持以无人值守模式运行 ZCode 定时任务', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-unattended-'));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'fake-zcode.cjs');
    await writeFile(
      scriptPath,
      `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let pendingCreateId = null;
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/create') {
    const ws = msg.params?.workspace;
    if (!ws || typeof ws.workspacePath !== 'string' || typeof ws.workspaceKey !== 'string' || 'path' in ws) {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'invalid workspace payload' } }) + '\\n');
      return;
    }
    pendingCreateId = msg.id;
    process.stdout.write(JSON.stringify({ id: 'p1', method: 'session/requestRuntimePreferences', params: {} }) + '\\n');
  } else if (msg.id === 'p1' && msg.result) {
    const strategy = msg.result.modelContextBudgetStrategy;
    if (strategy !== 'legacy' && strategy !== 'preflight-v1') {
      process.stdout.write(JSON.stringify({ id: pendingCreateId, error: { code: -32602, message: 'invalid modelContextBudgetStrategy' } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ id: pendingCreateId, result: { session: { sessionId: 'sess_cron_1' } } }) + '\\n');
  } else if (msg.method === 'session/subscribe') {
    if (msg.params?.deliveryKind !== 'desktop-continuous') {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32602, message: 'missing deliveryKind' } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'session/setMode') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
  } else if (msg.method === 'session/send') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'session/event', params: { sessionId: 'sess_cron_1', event: { type: 'turn.started' } } }) + '\\n');
    process.stdout.write(JSON.stringify({ id: 'perm1', method: 'interaction/requestPermission', params: { sessionId: 'sess_cron_1', toolName: 'Read', input: { path: 'README.md' } } }) + '\\n');
  } else if (msg.id === 'perm1' && msg.result) {
    process.stdout.write(JSON.stringify({ method: 'session/event', params: { sessionId: 'sess_cron_1', event: { type: 'model.streaming', payload: { kind: 'text_delta', delta: '巡检报告：一切正常。' } } } }) + '\\n');
    process.stdout.write(JSON.stringify({ method: 'session/event', params: { sessionId: 'sess_cron_1', event: { type: 'turn.completed', payload: { resultType: 'success' } } } }) + '\\n');
  }
});
`,
      'utf8',
    );

    const hiddenIds: string[] = [];
    const runner = new UnattendedRunner({
      getActiveDshClient: () => undefined,
      getDshConfig: () => ({ configuredPath: '', profile: 'web', env: process.env }),
      getZcodeConfig: () => ({ configuredPath: scriptPath, env: process.env }),
      getEnvForProfile: () => process.env,
      extensionVersion: '0.4.0',
      log: () => undefined,
    });

    const outcome = await runner.run({
      profile: ZCODE_PROFILE,
      projectPath: dir,
      prompt: '执行健康巡检',
      permission: 'read-only',
      onSessionCreated: (id) => hiddenIds.push(id),
    });

    expect(outcome).toEqual({
      status: 'succeeded',
      sessionId: 'sess_cron_1',
      output: '巡检报告：一切正常。',
    });
    expect(hiddenIds).toEqual(['sess_cron_1']);
  });

  it('绑定自定义服务商时生成 ZCode provider_config.json（schemaVersion=1）并注入 ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-provider-'));
    tempDirs.push(dir);
    const provider: ProviderConfig = {
      id: 'aco',
      name: 'ACO',
      openaiChatUrl: 'https://api.example.com/v1',
      models: [{ id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash', contextWindow: '128k', maxOutputTokens: '16k' }],
      defaultModel: 'GLM-5.3-Flash',
      boundBackendIds: ['zcode'],
    };

    const patch = await prepareZcodeProviderRuntime({
      provider,
      proxyOrigin: 'http://127.0.0.1:43123',
      proxyToken: 'local-proxy-token-only',
      storageDir: dir,
      baseEnv: {},
    });

    expect(patch).toBeTruthy();
    const configPath = patch?.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
    expect(configPath).toBeTruthy();
    expect(patch?.env.NO_PROXY).toContain('127.0.0.1');

    const raw = await readFile(configPath!, 'utf8');
    const parsed = JSON.parse(raw) as {
      schemaVersion: number;
      config: {
        providerConfigRules: { providerRules: Array<{ providerId: string; config: { api: { type: string; baseUrl: string }; access: { apiKey: string }; personalModelIds: string[] } }> };
        modelConfigRules: { providerModelRules: Array<{ providerId: string; modelId: string }> };
        defaultModelSelection: { providerId: string; modelId: string };
      };
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.config.providerConfigRules.providerRules[0]).toMatchObject({
      providerId: 'aco',
      config: {
        access: { apiKey: 'local-proxy-token-only' },
        api: {
          type: 'openai-chat-completions',
          baseUrl: 'http://127.0.0.1:43123/p/aco/openai-chat',
        },
        personalModelIds: ['GLM-5.3-Flash'],
      },
    });
    expect(parsed.config.modelConfigRules.providerModelRules[0]).toMatchObject({
      providerId: 'aco',
      modelId: 'GLM-5.3-Flash',
    });
    expect(parsed.config.defaultModelSelection).toEqual({
      providerId: 'aco',
      modelId: 'GLM-5.3-Flash',
    });
  });

  it('ZcodeController 从 session/create 解析 settings.model.available 并在 session/send 时自动补齐 reasoningLevel', async () => {
    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const link: ZcodeLink = {
      request: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        sentRequests.push({ method, params });
        if (method === 'session/create') {
          return {
            session: { sessionId: 'sess_custom_1', model: { providerId: 'aco', modelId: 'GLM-5.3-Flash' } },
            settings: {
              model: {
                available: [
                  {
                    ref: { providerId: 'aco', modelId: 'GLM-5.3-Flash' },
                    label: 'GLM-5.3-Flash',
                    providerLabel: 'ACO',
                    reasoning: {
                      levels: [
                        { value: 'low', label: 'low' },
                        { value: 'high', label: 'high' },
                        { value: 'max', label: 'max' },
                      ],
                      defaultLevel: 'max',
                    },
                  },
                ],
              },
            },
          } as T;
        }
        return { ok: true } as T;
      },
      notify: () => undefined,
    };

    const provider: ProviderConfig = {
      id: 'aco',
      name: 'ACO',
      openaiChatUrl: 'https://api.example.com/v1',
      models: [{ id: 'GLM-5.3-Flash', name: 'GLM-5.3-Flash' }],
      defaultModel: 'GLM-5.3-Flash',
      boundBackendIds: ['zcode'],
    };

    const controller = new ZcodeController({
      workspacePath: '/tmp/ws',
      workbench: {
        activeEditor: () => undefined,
        dirtyFiles: () => [],
        openFile: async () => undefined,
        openDiff: async () => undefined,
        readFile: async () => undefined,
        writeFile: async () => undefined,
        deleteFile: async () => undefined,
        saveAll: async () => undefined,
        confirm: async () => true,
        input: async () => undefined,
        findFiles: async () => [],
      },
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      loadPreferredModel: () => ({ provider: 'aco', model: 'GLM-5.3-Flash' }),
      savePreferredModel: () => undefined,
      loadOpenTabs: () => [],
      saveOpenTabs: () => undefined,
      boundProvider: () => provider,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });
    controller.setLink(link);

    await controller.send('你好');

    const sendCall = sentRequests.find((r) => r.method === 'session/send');
    expect(sendCall?.params.modelSelection).toEqual({
      providerId: 'aco',
      modelId: 'GLM-5.3-Flash',
      options: { reasoningLevel: 'max' },
    });

    const snap = controller.snapshot();
    expect(snap.models.options).toHaveLength(1);
    expect(snap.models.options[0]).toMatchObject({
      provider: 'aco',
      model: 'GLM-5.3-Flash',
      defaultEffort: 'max',
    });

    controller.dispose();
  });

  it('refreshCatalogs 调用 skills/referenceCatalog 并按 workspacePath 同步项目技能，切换项目时自动刷新', async () => {
    const dirA = await mkdtemp(join(tmpdir(), 'zcode-ws-a-'));
    const dirB = await mkdtemp(join(tmpdir(), 'zcode-ws-b-'));
    tempDirs.push(dirA, dirB);

    // 项目 B 放一个本地 .zcode/skills 技能
    const localSkillDir = join(dirB, '.zcode', 'skills', 'deploy-check');
    await mkdir(localSkillDir, { recursive: true });
    await writeFile(
      join(localSkillDir, 'SKILL.md'),
      '---\nname: deploy-check\ndescription: Verify deploy config\n---\nCheck env.\n',
      'utf8',
    );

    const catalogCalls: { method: string; params: Record<string, unknown> }[] = [];
    const link: ZcodeLink = {
      async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        if (method === 'skills/referenceCatalog' || method === 'skills/list') {
          catalogCalls.push({ method, params: params ?? {} });
        }
        if (method === 'skills/referenceCatalog') {
          const ws = (params?.workspace as { workspacePath?: string } | undefined)?.workspacePath;
          if (ws === dirA) {
            return {
              authority: 'workspace',
              skills: [{ id: 'glm:workspace:a', name: 'skill-a', description: 'Skill from project A', scope: 'workspace' }],
            } as T;
          }
          return {
            authority: 'workspace',
            skills: [{ id: 'glm:workspace:b', name: 'skill-b', description: 'Skill from project B', scope: 'workspace' }],
          } as T;
        }
        if (method === 'session/list') return { sessions: [] } as T;
        return {} as T;
      },
      notify: () => undefined,
    };

    const controller = new ZcodeController({
      workspacePath: dirA,
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      renderDelayMs: 0,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });

    try {
      controller.setLink(link);
      await vi.waitFor(() => {
        expect(controller.snapshot().commands.some((c) => c.name === 'skill-a' && c.source === 'skill')).toBe(true);
      });
      expect(catalogCalls).toContainEqual({
        method: 'skills/referenceCatalog',
        params: { workspace: { workspacePath: dirA, workspaceKey: dirA } },
      });

      // 切换到项目 B：清空项目 A 技能、重新调用 skills/referenceCatalog 并扫描项目 B 的 .zcode/skills
      controller.setWorkspace(dirB);
      await vi.waitFor(() => {
        const names = controller.snapshot().commands.map((c) => c.name);
        expect(names).toContain('skill-b');
        expect(names).toContain('deploy-check');
        expect(names).not.toContain('skill-a');
      });
      expect(catalogCalls).toContainEqual({
        method: 'skills/referenceCatalog',
        params: { workspace: { workspacePath: dirB, workspaceKey: dirB } },
      });
    } finally {
      controller.dispose();
    }
  });

  it('applySnapshot 正确解析真实 ZCode Protocol v1（info.role + parts[].state）历史消息并过滤隐藏/合成消息', () => {
    setLocale('zh');
    const p = new ZcodeSessionProjection('/repo');
    p.applySnapshot(
      {
        session: { title: '排查重启恢复', mode: 'auto', status: 'idle' },
        projection: { contextUsed: 2_000, contextWindow: 200_000, mode: 'auto', status: 'idle' },
      },
      {
        messages: [
          {
            info: {
              messageId: 'm_u1',
              role: 'user',
              semantics: { origin: 'real_user', kind: 'user_prompt', uiVisibility: 'visible', transcriptVisibility: 'visible' },
            },
            parts: [
              { type: 'text', text: '修复会话恢复问题' },
              { type: 'text', text: '内部上下文', synthetic: true },
              { type: 'file', partId: 'img_1', mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AA==' },
            ],
          },
          {
            info: {
              messageId: 'm_hidden',
              role: 'user',
              synthetic: true,
              semantics: { kind: 'compact_summary', uiVisibility: 'hidden' },
            },
            parts: [{ type: 'text', text: '压缩摘要不应展示' }],
          },
          {
            info: {
              messageId: 'm_a1',
              role: 'assistant',
              semantics: { kind: 'assistant_response', uiVisibility: 'visible', transcriptVisibility: 'visible' },
            },
            parts: [
              { type: 'reasoning', text: '先检查投影逻辑。' },
              { type: 'text', text: '正在定位问题。' },
              {
                type: 'tool',
                callId: 'tc_read_1',
                tool: 'Read',
                state: { status: 'completed', input: { file_path: '/repo/src/zcode/projection.ts' }, output: 'ok' },
              },
              {
                type: 'tool',
                callId: 'tc_edit_1',
                tool: 'Edit',
                state: {
                  status: 'completed',
                  input: {
                    file_path: '/repo/src/zcode/projection.ts',
                    old_string: 'const role = msg.role;\n',
                    new_string: 'const role = info?.role ?? msg.role;\n',
                  },
                  output: 'updated',
                },
              },
              {
                type: 'tool',
                callId: 'tc_bash_err',
                tool: 'Bash',
                state: { status: 'error', input: { command: 'pnpm test' }, error: 'exit code 1' },
              },
              { type: 'text', text: '已修复并补充测试。' },
            ],
          },
        ],
      },
    );

    const items = p.snapshotItems();
    expect(items).toMatchObject([
      { kind: 'user', text: '修复会话恢复问题', images: [{ localId: 'img_1', mediaType: 'image/png', name: 'shot.png' }] },
      { kind: 'assistant', reasoning: '先检查投影逻辑。', markdown: '正在定位问题。', streaming: false },
      { kind: 'explore', summary: '读取 1 个文件' },
      { kind: 'activity', variant: 'edit', tool: 'Edit', status: 'ok', stats: { additions: 1, deletions: 1 } },
      { kind: 'activity', variant: 'command', tool: 'Bash', status: 'error', output: 'exit code 1' },
      { kind: 'assistant', markdown: '已修复并补充测试。', streaming: false },
    ]);
    expect(items.some((item) => item.kind === 'user' && item.text.includes('压缩摘要'))).toBe(false);
    expect(p.fileChanges()).toMatchObject([{ path: '/repo/src/zcode/projection.ts', additions: 1, deletions: 1 }]);
  });

  it('连接中断/重载时 openExisting 不清空 activeSessionId，重连后恢复历史；支持临时错误重试、非 NotFound 错误保留并重试、NotFound 清理', async () => {
    setLocale('zh');
    const savedActive: Array<string | undefined> = [];
    const posted: HostToWebview[] = [];

    let rejectFirstResume!: (err: Error) => void;
    const staleLink: ZcodeLink = {
      request: <T,>(method: string): Promise<T> => {
        if (method === 'session/resume') {
          return new Promise<T>((_res, rej) => {
            rejectFirstResume = rej;
          });
        }
        return Promise.resolve({} as T);
      },
      notify: () => undefined,
    };

    const controller = new ZcodeController({
      workspacePath: '/repo',
      post: (msg) => posted.push(msg),
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => 'sess_restore_1',
      saveActiveSessionId: (sid) => savedActive.push(sid),
      loadSessions: () => [{ id: 'sess_restore_1', title: '上次的 ZCode 会话', updatedAt: 100 }],
      saveSessions: () => undefined,
      renderDelayMs: 0,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });

    try {
      // 1. 首次连接正在执行 session/resume 时，宿主关闭连接（如启动重载）-> 绝不清空 activeSessionId，也不弹错误提示
      controller.setLink(staleLink);
      controller.setLink(undefined);
      rejectFirstResume(new ZcodeClosedError('连接已关闭'));
      await Promise.resolve();
      await Promise.resolve();

      expect(savedActive).toEqual([]);
      expect(controller.snapshot().session.id).toBe('sess_restore_1');
      expect(posted.some((m) => m.type === 'toast' && m.payload.level === 'error')).toBe(false);

      // 2. 新连接恢复：首次遇到临时 runtimeNotReady 自动重试成功，且 session/read & session/messages 失败时回退使用 session/resume 快照消息
      let resumeAttempts = 0;
      const recoveredLink: ZcodeLink = {
        request: async <T,>(method: string): Promise<T> => {
          if (method === 'session/resume') {
            resumeAttempts += 1;
            if (resumeAttempts === 1) {
              throw new ZcodeError('session/resume', -32004, 'Session runtime is not ready', { code: 'runtimeNotReady' });
            }
            return {
              session: { sessionId: 'sess_restore_1', title: '恢复成功标题', mode: 'auto' },
              messages: [
                {
                  info: { role: 'user', semantics: { origin: 'real_user', uiVisibility: 'visible' } },
                  parts: [{ type: 'text', text: '重启前的问题' }],
                },
                {
                  info: { role: 'assistant', semantics: { kind: 'assistant_response', uiVisibility: 'visible', transcriptVisibility: 'visible' } },
                  parts: [{ type: 'text', text: '重启前的回答' }],
                },
              ],
            } as T;
          }
          if (method === 'session/subscribe') return { eventSeq: 2, events: [] } as T;
          if (method === 'session/read' || method === 'session/messages') {
            throw new Error('temporary read error');
          }
          return {} as T;
        },
        notify: () => undefined,
      };

      controller.setLink(recoveredLink);
      await vi.waitFor(
        () => {
          expect(controller.snapshot().items).toMatchObject([
            { kind: 'user', text: '重启前的问题' },
            { kind: 'assistant', markdown: '重启前的回答' },
          ]);
        },
        { timeout: 2_000 },
      );
      expect(resumeAttempts).toBe(2);
      expect(controller.snapshot().session).toMatchObject({ id: 'sess_restore_1', title: '上次的 ZCode 会话', sync: 'live' });

      // 3. 切换到另一个会话时遭遇超时（非 NotFound）：保留 activeId 不清空，再次点击可重试恢复
      let timeoutCalls = 0;
      const flakyLink: ZcodeLink = {
        request: async <T,>(method: string, params?: Record<string, unknown>): Promise<T> => {
          if (method === 'session/resume' && params?.sessionId === 'sess_flaky') {
            timeoutCalls += 1;
            if (timeoutCalls <= 2) throw new ZcodeTimeoutError('session/resume', 25_000);
            return {
              session: { sessionId: 'sess_flaky', title: '重试后恢复' },
              messages: [{ info: { role: 'user' }, parts: [{ type: 'text', text: '终于打开了' }] }],
            } as T;
          }
          if (method === 'session/resume' && params?.sessionId === 'sess_missing') {
            throw new ZcodeError('session/resume', -32004, 'Session not found: sess_missing');
          }
          if (method === 'session/subscribe') return { eventSeq: 1, events: [] } as T;
          if (method === 'session/list') return { sessions: [] } as T;
          return {} as T;
        },
        notify: () => undefined,
      };
      controller.setLink(flakyLink);
      await controller.handle({ type: 'switchSession', payload: { sessionId: 'sess_flaky' } });
      await vi.waitFor(() => {
        expect(timeoutCalls).toBe(2);
        expect(controller.snapshot().session.sync).toBe('live');
      }, { timeout: 2_000 });
      // 未清空 sess_flaky
      expect(controller.snapshot().session.id).toBe('sess_flaky');
      expect(savedActive.at(-1)).toBe('sess_flaky');

      // 再次点击 sess_flaky 可重新触发加载并成功恢复
      await controller.handle({ type: 'switchSession', payload: { sessionId: 'sess_flaky' } });
      await vi.waitFor(() => {
        expect(controller.snapshot().items).toMatchObject([{ kind: 'user', text: '终于打开了' }]);
      }, { timeout: 2_000 });

      // 4. 明确返回 -32004 Session not found 时才清理 activeSessionId
      await controller.handle({ type: 'switchSession', payload: { sessionId: 'sess_missing' } });
      await vi.waitFor(() => {
        expect(controller.snapshot().session.id).toBeUndefined();
      });
      expect(savedActive.at(-1)).toBeUndefined();
    } finally {
      controller.dispose();
    }
  });

  it('内置浏览器 MCP 注入 ZCode 隔离 setting.json（alwaysLoad + 抑制内置 browser-use 插件），且不修改用户原文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-browser-mcp-'));
    tempDirs.push(dir);
    const fakeHome = join(dir, 'home');
    const storageRoot = join(dir, 'storage');
    const userSettingsPath = join(fakeHome, '.zcode', 'cli', 'setting.json');
    await mkdir(join(fakeHome, '.zcode', 'cli'), { recursive: true });
    const originalUserSettings = {
      ui: { theme: 'dark' },
      mcp: {
        servers: {
          'user-custom-mcp': { type: 'http', url: 'http://127.0.0.1:9999/mcp' },
        },
      },
      plugins: {
        enabled: true,
        enabledPlugins: { 'documents@zcode-plugins-official': true, [ZCODE_BUILTIN_BROWSER_PLUGIN_ID]: true },
        suppressedBuiltins: ['other-plugin@zcode-plugins-official'],
      },
    };
    await writeFile(userSettingsPath, `${JSON.stringify(originalUserSettings, null, 2)}\n`, 'utf8');

    const browserMcp = buildBuiltinBrowserMcpConfig({
      mcpUrl: 'http://127.0.0.1:43210/mcp',
      token: 'ephemeral-browser-token',
      bridgeScriptPath: join(storageRoot, 'runtime', 'browser-mcp-bridge.cjs'),
      nodeCommand: process.execPath,
      agents: ['zcode'],
    });
    const extraMcp: McpServerConfig = {
      id: 'docs',
      name: 'docs',
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
      headers: { 'X-Api': '1' },
      enabled: true,
      agents: ['zcode'],
    };

    // 1. toZcodeMcpServers 只为 halo-browser 附加 alwaysLoad: true
    expect(toZcodeMcpServers([browserMcp, extraMcp])).toEqual([
      {
        name: BUILTIN_BROWSER_MCP_NAME,
        command: process.execPath,
        args: [join(storageRoot, 'runtime', 'browser-mcp-bridge.cjs')],
        env: expect.arrayContaining([
          { name: 'HALO_BROWSER_MCP_URL', value: 'http://127.0.0.1:43210/mcp' },
          { name: 'HALO_BROWSER_MCP_TOKEN', value: 'ephemeral-browser-token' },
        ]),
        alwaysLoad: true,
      },
      {
        type: 'http',
        name: 'docs',
        url: 'http://127.0.0.1:8787/mcp',
        headers: [{ name: 'X-Api', value: '1' }],
      },
    ]);

    // 2. prepareBackendLaunch 生成隔离 ZCODE_CLI_SETTINGS_FILE，合并用户 MCP 并抑制 browser-use
    const prepared = await prepareBackendLaunch({
      storageRoot,
      profile: ZCODE_PROFILE,
      skills: [],
      mcpServers: [browserMcp, extraMcp],
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    expect(prepared.zcodeSettingsPath).toContain(join(storageRoot, 'runtime', 'launches'));
    expect(prepared.zcodeSettingsPath?.endsWith('zcode.setting.json')).toBe(true);
    const generated = JSON.parse(await readFile(prepared.zcodeSettingsPath!, 'utf8')) as {
      ui?: { theme?: string };
      features?: { mcp?: boolean };
      mcp?: { servers?: Record<string, Record<string, unknown>> };
      plugins?: { enabledPlugins?: Record<string, boolean>; suppressedBuiltins?: string[] };
    };
    expect(generated.ui?.theme).toBe('dark');
    expect(generated.features?.mcp).toBe(true);
    expect(generated.mcp?.servers?.['user-custom-mcp']).toEqual({ type: 'http', url: 'http://127.0.0.1:9999/mcp' });
    expect(generated.mcp?.servers?.docs).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:8787/mcp',
      headers: { 'X-Api': '1' },
    });
    expect(generated.mcp?.servers?.[BUILTIN_BROWSER_MCP_NAME]).toMatchObject({
      type: 'stdio',
      command: process.execPath,
      args: [join(storageRoot, 'runtime', 'browser-mcp-bridge.cjs')],
      alwaysLoad: true,
    });
    expect(generated.plugins?.enabledPlugins).toEqual({
      'documents@zcode-plugins-official': true,
      [ZCODE_BUILTIN_BROWSER_PLUGIN_ID]: false,
    });
    expect(generated.plugins?.suppressedBuiltins).toEqual([
      'other-plugin@zcode-plugins-official',
      ZCODE_BUILTIN_BROWSER_PLUGIN_ID,
    ]);
    // 用户原始 ~/.zcode/cli/setting.json 保持原样未被修改
    expect(JSON.parse(await readFile(userSettingsPath, 'utf8'))).toEqual(originalUserSettings);

    // 3. 未启用内置浏览器 MCP 时不抑制 browser-use 插件
    const withoutBrowser = buildZcodeRuntimeSettings(originalUserSettings, [extraMcp]) as {
      plugins?: { enabledPlugins?: Record<string, boolean>; suppressedBuiltins?: string[] };
    };
    expect(withoutBrowser.plugins?.enabledPlugins?.[ZCODE_BUILTIN_BROWSER_PLUGIN_ID]).toBe(true);
    expect(withoutBrowser.plugins?.suppressedBuiltins).toEqual(['other-plugin@zcode-plugins-official']);

    // 4. 无任何 MCP 时清理隔离配置文件
    const preparedEmpty = await prepareBackendLaunch({
      storageRoot,
      profile: ZCODE_PROFILE,
      skills: [],
      mcpServers: [],
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    expect(preparedEmpty.zcodeSettingsPath).toBeUndefined();
  });

  it('ZcodeController 在新建与恢复会话时均正确透传 halo-browser MCP，并在隔离设置已生效时保留用户/项目 MCP', async () => {
    const browserMcp = buildBuiltinBrowserMcpConfig({
      mcpUrl: 'http://127.0.0.1:43211/mcp',
      token: 'tok-1',
      bridgeScriptPath: '/tmp/browser-mcp-bridge.cjs',
      nodeCommand: process.execPath,
      agents: ['zcode'],
    });

    // 场景 A：未启用隔离设置文件时，session/create 与 session/resume 均携带带 alwaysLoad 的 mcpServers
    const callsA: Array<{ method: string; params: Record<string, unknown> }> = [];
    const linkA: ZcodeLink = {
      request: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        callsA.push({ method, params });
        if (method === 'session/create') return { session: { sessionId: 'sess_new_mcp' } } as T;
        if (method === 'session/resume') return { session: { sessionId: 'sess_old_mcp', title: '旧会话' }, messages: [] } as T;
        return { ok: true } as T;
      },
      notify: () => undefined,
    };
    const ctrlA = new ZcodeController({
      workspacePath: '/repo',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => 'sess_old_mcp',
      saveActiveSessionId: () => undefined,
      loadSessions: () => [{ id: 'sess_old_mcp', title: '旧会话', updatedAt: 1 }],
      saveSessions: () => undefined,
      runtimeMcpServers: () => [browserMcp],
      renderDelayMs: 0,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });
    try {
      ctrlA.setLink(linkA);
      await vi.waitFor(() => {
        expect(callsA.some((c) => c.method === 'session/resume')).toBe(true);
      });
      const resumeCall = callsA.find((c) => c.method === 'session/resume');
      expect(resumeCall?.params.mcpServers).toEqual([
        expect.objectContaining({ name: BUILTIN_BROWSER_MCP_NAME, alwaysLoad: true }),
      ]);

      await ctrlA.handle({ type: 'newSession', payload: {} });
      await ctrlA.send('看看页面');
      const createCall = callsA.find((c) => c.method === 'session/create');
      expect(createCall?.params.mcpServers).toEqual([
        expect.objectContaining({ name: BUILTIN_BROWSER_MCP_NAME, alwaysLoad: true }),
      ]);
    } finally {
      ctrlA.dispose();
    }

    // 场景 B：启用隔离 ZCODE_CLI_SETTINGS_FILE 且 mcp/list(status) 确认已加载 halo-browser 时，
    // session/create 与 session/resume 省略 session 级 mcpServers，避免覆盖用户/项目自定义 MCP
    const callsB: Array<{ method: string; params: Record<string, unknown> }> = [];
    const linkB: ZcodeLink = {
      request: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        callsB.push({ method, params });
        if (method === 'mcp/list') {
          return { statuses: { [BUILTIN_BROWSER_MCP_NAME]: { status: 'disconnected', transport: 'stdio' } } } as T;
        }
        if (method === 'session/create') return { session: { sessionId: 'sess_managed_new' } } as T;
        if (method === 'session/resume') return { session: { sessionId: 'sess_managed_old' }, messages: [] } as T;
        return { ok: true } as T;
      },
      notify: () => undefined,
    };
    const ctrlB = new ZcodeController({
      workspacePath: '/repo',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => 'sess_managed_old',
      saveActiveSessionId: () => undefined,
      loadSessions: () => [{ id: 'sess_managed_old', title: '托管会话', updatedAt: 1 }],
      saveSessions: () => undefined,
      runtimeMcpServers: () => [browserMcp],
      isZcodeSettingsManaged: () => true,
      renderDelayMs: 0,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });
    try {
      ctrlB.setLink(linkB);
      await vi.waitFor(() => {
        expect(callsB.some((c) => c.method === 'session/resume')).toBe(true);
      });
      const resumeB = callsB.find((c) => c.method === 'session/resume');
      expect(resumeB?.params).toEqual({ sessionId: 'sess_managed_old' });

      await ctrlB.handle({ type: 'newSession', payload: {} });
      await ctrlB.send('检查画布');
      const createB = callsB.find((c) => c.method === 'session/create');
      expect(createB?.params).not.toHaveProperty('mcpServers');
    } finally {
      ctrlB.dispose();
    }

    // 场景 C：旧版 ZCode 忽略 ZCODE_CLI_SETTINGS_FILE（mcp/list 未含 halo-browser）且 session/resume 拒绝 mcpServers 时自动回退
    const callsC: Array<{ method: string; params: Record<string, unknown> }> = [];
    let resumeCountC = 0;
    const linkC: ZcodeLink = {
      request: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        callsC.push({ method, params });
        if (method === 'mcp/list') return { statuses: {} } as T;
        if (method === 'session/resume') {
          resumeCountC += 1;
          if ('mcpServers' in params) {
            throw new ZcodeError('session/resume', -32602, 'Unrecognized key(s) in object: "mcpServers"');
          }
          return { session: { sessionId: 'sess_legacy' }, messages: [] } as T;
        }
        return { ok: true } as T;
      },
      notify: () => undefined,
    };
    const ctrlC = new ZcodeController({
      workspacePath: '/repo',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => 'sess_legacy',
      saveActiveSessionId: () => undefined,
      loadSessions: () => [{ id: 'sess_legacy', title: '旧版会话', updatedAt: 1 }],
      saveSessions: () => undefined,
      runtimeMcpServers: () => [browserMcp],
      isZcodeSettingsManaged: () => true,
      renderDelayMs: 0,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });
    try {
      ctrlC.setLink(linkC);
      await vi.waitFor(() => {
        expect(resumeCountC).toBe(2);
        expect(ctrlC.snapshot().session.sync).toBe('live');
      });
      const resumeCallsC = callsC.filter((c) => c.method === 'session/resume');
      expect(resumeCallsC[0]?.params.mcpServers).toEqual([
        expect.objectContaining({ name: BUILTIN_BROWSER_MCP_NAME, alwaysLoad: true }),
      ]);
      expect(resumeCallsC[1]?.params).toEqual({ sessionId: 'sess_legacy' });
    } finally {
      ctrlC.dispose();
    }
  });

  it('createZcodeBackend 启动时调用 prepareBackendLaunch 并将隔离 ZCODE_CLI_SETTINGS_FILE 注入 ZCode 子进程', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hd-zcode-backend-mcp-'));
    tempDirs.push(dir);
    const storageRoot = join(dir, 'storage');
    const envCaptureFile = join(dir, 'captured-env.json');
    const fakeZcode = join(dir, 'fake-zcode.cjs');
    await writeFile(
      fakeZcode,
      `
const fs = require('node:fs');
const readline = require('node:readline');
fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify({
  ZCODE_CLI_SETTINGS_FILE: process.env.ZCODE_CLI_SETTINGS_FILE || null,
}));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'session/list') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { sessions: [] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`,
      'utf8',
    );

    const browserMcp = buildBuiltinBrowserMcpConfig({
      mcpUrl: 'http://127.0.0.1:43212/mcp',
      token: 'tok-backend',
      bridgeScriptPath: join(storageRoot, 'runtime', 'browser-mcp-bridge.cjs'),
      nodeCommand: process.execPath,
      agents: ['zcode'],
    });
    let prepareCalled = 0;
    let lastStatus: RuntimeStatus = { kind: 'idle' };
    const kv = new Map<string, unknown>();
    const store = {
      get: <T,>(k: string, fallback?: T): T | undefined => (kv.has(k) ? (kv.get(k) as T) : fallback),
      update: async (k: string, v: unknown) => {
        kv.set(k, v);
      },
    };
    const host: BackendHost = {
      globalState: store,
      workspaceState: store,
      storageRoot,
      extensionVersion: '0.14.0',
      settings: {
        get: <T,>(k: string, fallback: T): T => (k === 'zcode.path' ? (fakeZcode as T) : fallback),
        update: async () => undefined,
        getHttpProxy: () => undefined,
        onDidChange: () => () => undefined,
      },
      isWorkspaceTrusted: () => true,
      processEnv: () => ({ ...process.env, HOME: dir, USERPROFILE: dir }),
      openExternal: async () => true,
      resolveExternalOrigin: async (o) => o,
      writeClipboard: async () => undefined,
      showMessage: async () => undefined,
      pickQuickItem: async () => undefined,
      withCancellableProgress: async (_t, task) => task(() => undefined),
      log: () => undefined,
      runtimeLog: () => undefined,
      workspacePath: () => dir,
      stateKey: (n) => n,
      controllerOptions: () => ({
        post: () => undefined,
        log: () => undefined,
        openExternal: () => undefined,
        showLogs: () => undefined,
        runtimeMcpServers: () => [browserMcp],
        renderDelayMs: 0,
      }),
      onStatus: (st) => {
        lastStatus = st;
      },
      prepareBackendLaunch: async (targetProfile) => {
        prepareCalled += 1;
        return prepareBackendLaunch({
          storageRoot,
          profile: targetProfile,
          skills: [],
          mcpServers: [browserMcp],
          env: { HOME: dir, USERPROFILE: dir },
        });
      },
    };

    const backend = createZcodeBackend(ZCODE_PROFILE, host);
    try {
      backend.start();
      await vi.waitFor(
        () => {
          expect(lastStatus.kind).toBe('connected');
        },
        { timeout: 5_000 },
      );
      expect(prepareCalled).toBe(1);
      const captured = JSON.parse(await readFile(envCaptureFile, 'utf8')) as { ZCODE_CLI_SETTINGS_FILE: string | null };
      expect(captured.ZCODE_CLI_SETTINGS_FILE).toContain(join(storageRoot, 'runtime', 'launches'));
      expect(captured.ZCODE_CLI_SETTINGS_FILE?.endsWith('zcode.setting.json')).toBe(true);
      const settingsDoc = JSON.parse(await readFile(captured.ZCODE_CLI_SETTINGS_FILE!, 'utf8')) as {
        mcp?: { servers?: Record<string, { alwaysLoad?: boolean }> };
        plugins?: { enabledPlugins?: Record<string, boolean>; suppressedBuiltins?: string[] };
      };
      expect(settingsDoc.mcp?.servers?.[BUILTIN_BROWSER_MCP_NAME]?.alwaysLoad).toBe(true);
      expect(settingsDoc.plugins?.enabledPlugins?.[ZCODE_BUILTIN_BROWSER_PLUGIN_ID]).toBe(false);
      expect(settingsDoc.plugins?.suppressedBuiltins).toContain(ZCODE_BUILTIN_BROWSER_PLUGIN_ID);
    } finally {
      await backend.stop();
    }
  });

  it('buildZcodeAttachments 与 ZcodeController.send 按 ZCode 协议字段（kind/filename/mimeType/sizeBytes/dataBase64）发送图片附件', async () => {
    const rawBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const base64 = rawBytes.toString('base64');

    expect(buildZcodeAttachments([])).toBeUndefined();
    expect(
      buildZcodeAttachments([
        { localId: 'img-1', mediaType: 'image/png', data: base64 },
        { localId: 'img-2', mediaType: 'image/jpeg', data: `data:image/jpeg;base64,${base64}`, name: 'chart.jpg' },
      ]),
    ).toEqual([
      {
        kind: 'image',
        filename: 'image-1.png',
        mimeType: 'image/png',
        sizeBytes: rawBytes.byteLength,
        dataBase64: base64,
      },
      {
        kind: 'image',
        filename: 'chart.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: rawBytes.byteLength,
        dataBase64: base64,
      },
    ]);

    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const posted: HostToWebview[] = [];
    const dataUrl = `data:image/png;base64,${base64}`;
    const link: ZcodeLink = {
      request: async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
        sentRequests.push({ method, params });
        if (method === 'session/create') {
          return { session: { sessionId: 'sess_img_1' } } as T;
        }
        if (method === 'session/messages') {
          return {
            messages: [
              {
                info: { id: 'msg_1', role: 'user' },
                parts: [
                  { type: 'text', text: '这个图你能看到吗' },
                  { type: 'file', partId: 'part_img_1', mime: 'image/png', filename: 'screenshot.png', url: dataUrl },
                ],
              },
            ],
          } as T;
        }
        return { ok: true } as T;
      },
      notify: () => undefined,
    };

    const controller = new ZcodeController({
      workspacePath: '/tmp/ws',
      workbench: {
        activeEditor: () => undefined,
        dirtyFiles: () => [],
        openFile: async () => undefined,
        openDiff: async () => undefined,
        readFile: async () => undefined,
        writeFile: async () => undefined,
        deleteFile: async () => undefined,
        saveAll: async () => undefined,
        confirm: async () => true,
        input: async () => undefined,
        findFiles: async () => [],
      },
      post: (msg) => {
        posted.push(msg);
      },
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      loadPreferredModel: () => undefined,
      savePreferredModel: () => undefined,
      loadOpenTabs: () => [],
      saveOpenTabs: () => undefined,
      backends: () => ({ items: [{ id: 'zcode', name: 'ZCode', kind: 'zcode' }], active: 'zcode' }),
    });
    controller.setLink(link);

    await controller.send('这个图你能看到吗', {
      images: [{ localId: 'local-1', mediaType: 'image/png', data: base64 }],
    });

    const sendCall = sentRequests.find((r) => r.method === 'session/send');
    expect(sendCall?.params.attachments).toEqual([
      {
        kind: 'image',
        filename: 'image-1.png',
        mimeType: 'image/png',
        sizeBytes: rawBytes.byteLength,
        dataBase64: base64,
      },
    ]);

    // 历史加载带 data:image/... 的图片应映射为 attachmentId 并支持 loadImage 回传缩略图
    await controller.handle({ type: 'switchSession', payload: { sessionId: 'sess_img_2' } });
    await vi.waitFor(() => {
      const snap = controller.snapshot();
      const userMsg = snap.items.find((it): it is Extract<Item, { kind: 'user' }> => it.kind === 'user');
      expect(userMsg?.images).toEqual([
        { attachmentId: 'zcode:part_img_1', localId: 'part_img_1', mediaType: 'image/png', name: 'screenshot.png' },
      ]);
    });

    posted.length = 0;
    await controller.handle({ type: 'loadImage', payload: { attachmentId: 'zcode:part_img_1' } });
    expect(posted).toContainEqual({
      type: 'imageData',
      payload: { attachmentId: 'zcode:part_img_1', dataUrl },
    });

    controller.dispose();
  });

  it('preserves trailing stderr and exit code on ZcodeClosedError when process exits during startup probe', async () => {
    let exitedStderr = '';
    const conn = new ZcodeConnection({
      command: process.execPath,
      args: ['-e', 'process.stderr.write("fatal zcode startup error"); process.exit(1);'],
      cwd: process.cwd(),
      env: process.env,
      onRequest: async () => ({}),
      onNotification: () => undefined,
      onExit: (_code, _signal, stderr) => {
        exitedStderr = stderr;
      },
    });
    await conn.start();
    await expect(conn.request('session/list', { limit: 1 }, 5_000)).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ZcodeClosedError);
      const closed = err as ZcodeClosedError;
      expect(closed.code).toBe(1);
      expect(closed.stderr).toContain('fatal zcode startup error');
      expect(closed.message).toContain('fatal zcode startup error');
      return true;
    });
    expect(exitedStderr).toContain('fatal zcode startup error');
    await conn.dispose();
  });
});
