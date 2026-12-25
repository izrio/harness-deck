import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostToWebview, Item } from '@harness-deck/shared';
import { CLAUDE_PROFILE, npmPackageFor } from '../src/backend/profiles.ts';
import { buildClaudeArgs, ClaudeConnection, type ClaudeLink } from '../src/claude/connection.ts';
import { ClaudeController } from '../src/claude/ClaudeController.ts';
import { locateClaude } from '../src/claude/locate.ts';
import { ClaudeSessionProjection } from '../src/claude/projection.ts';
import { encodeClaudeProjectDir, readClaudeSessionEvents, scanClaudeSessions } from '../src/claude/sessions.ts';
import { buildBuiltinBrowserMcpConfig, BUILTIN_BROWSER_MCP_NAME } from '../src/browser/BrowserMcpServer.ts';
import { prepareBackendLaunch } from '../src/extensions/mcpService.ts';
import { UnattendedRunner } from '../src/hub/UnattendedRunner.ts';
import { setLocale } from '../src/i18n.ts';
import { prepareClaudeProviderRuntime } from '../src/providers/ProviderRuntime.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('Claude Code 原生接入（claude -p）', () => {
  it('内置配置为原生 kind=claude，npm 包为 @anthropic-ai/claude-code，启动参数包含 -p 与 stream-json', async () => {
    expect(CLAUDE_PROFILE).toEqual({ id: 'claude', kind: 'claude', name: 'Claude Code' });
    expect(npmPackageFor('claude')).toBe('@anthropic-ai/claude-code');
    expect(
      buildClaudeArgs({
        resumeSessionId: 'sess-abc',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        extraArgs: ['--add-dir', '/bundle', '--mcp-config', '/mcp.json'],
      }),
    ).toEqual([
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--resume',
      'sess-abc',
      '--model',
      'sonnet',
      '--permission-mode',
      'acceptEdits',
      '--add-dir',
      '/bundle',
      '--mcp-config',
      '/mcp.json',
    ]);

    const dir = await mkdtemp(join(tmpdir(), 'hd-claude-loc-'));
    tempDirs.push(dir);
    const binDir = join(dir, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeClaude = join(binDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    await writeFile(fakeClaude, '#!/bin/sh\nexit 0\n', 'utf8');
    if (process.platform !== 'win32') await chmod(fakeClaude, 0o755);

    const located = await locateClaude({ env: { PATH: binDir }, platform: process.platform });
    expect(located).toEqual({ kind: 'found', command: fakeClaude, source: 'path' });

    const invalid = await locateClaude({
      configuredPath: join(dir, 'missing-claude'),
      env: { PATH: binDir },
      platform: process.platform,
    });
    expect(invalid).toEqual({ kind: 'notFound', configuredPathInvalid: true });
  });

  it('为原生 Claude Code 准备服务商代理环境变量，并通过 --add-dir 与 --mcp-config 挂载 Skills 和 MCP', async () => {
    const storageRoot = await mkdtemp(join(tmpdir(), 'hd-claude-ext-'));
    tempDirs.push(storageRoot);
    const skillDir = join(storageRoot, 'skills', 'installed', 'ui-review');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: ui-review\ndescription: UI review\n---\nBody', 'utf8');

    const prepared = await prepareBackendLaunch({
      storageRoot,
      profile: CLAUDE_PROFILE,
      skills: [
        {
          id: 'ui-review',
          name: 'ui-review',
          description: 'UI review',
          repoUrl: 'https://github.com/org/repo.git',
          skillMdPath: join(skillDir, 'SKILL.md'),
          enabled: true,
          installedAt: 1,
          updatedAt: 1,
        },
      ],
      mcpServers: [
        buildBuiltinBrowserMcpConfig({
          mcpUrl: 'http://127.0.0.1:43224/mcp',
          token: 'claude-browser-token',
          bridgeScriptPath: join(storageRoot, 'runtime', 'browser-mcp-bridge.cjs'),
          nodeCommand: process.execPath,
          agents: ['claude'],
        }),
        {
          id: 'fs',
          name: 'filesystem',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', 'server-fs'],
          enabled: true,
          agents: ['claude'],
        },
      ],
    });
    expect(prepared.extraArgs).toContain('--add-dir');
    expect(prepared.extraArgs).toContain('--mcp-config');
    const mcpIdx = prepared.extraArgs.indexOf('--mcp-config');
    const claudeMcpDoc = JSON.parse(await readFile(prepared.extraArgs[mcpIdx + 1]!, 'utf8')) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(claudeMcpDoc.mcpServers[BUILTIN_BROWSER_MCP_NAME]).toMatchObject({
      type: 'stdio',
      command: process.execPath,
    });
    // Claude Code 严格校验 --mcp-config，不写入 CodeBuddy 专属字段 defer_loading
    expect(claudeMcpDoc.mcpServers[BUILTIN_BROWSER_MCP_NAME]).not.toHaveProperty('defer_loading');

    const providerEnv = prepareClaudeProviderRuntime({
      provider: {
        id: 'ark',
        name: 'Volcengine',
        anthropicUrl: 'https://ark.example.com/api/coding',
        models: [{ id: 'ark-code-latest' }],
        defaultModel: 'ark-code-latest',
        boundBackendIds: ['claude'],
      },
      proxyOrigin: 'http://127.0.0.1:43210',
      proxyToken: 'tok-local',
      baseEnv: { PATH: '/usr/bin', ANTHROPIC_AUTH_TOKEN: 'secret-leak' },
    });
    expect(providerEnv?.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(providerEnv?.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:43210/p/ark/anthropic');
    expect(providerEnv?.env.ANTHROPIC_API_KEY).toBe('tok-local');
  });

  it('投影 stream_event 增量与 assistant 完整消息不重复拼接，合并只读工具，提取文件 Diff 与 TodoWrite', () => {
    setLocale('zh');
    const p = new ClaudeSessionProjection('/repo');
    p.addUserMessage('重构配置');
    p.startTurn(1_000);

    p.applyEvent({
      type: 'system',
      subtype: 'init',
      session_id: 'cs-1',
      model: 'claude-sonnet-4-6',
      permissionMode: 'default',
      slash_commands: ['/compact', '/review'],
    });

    // 流式分块（thinking_delta + text_delta）
    p.applyEvent({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'message_start', message: { usage: { input_tokens: 1200, cache_read_input_tokens: 800 } } },
    });
    p.applyEvent({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '先查看配置。' } },
    });
    p.applyEvent({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '我来检查并修改文件。' } },
    });

    // 随后到达的 assistant 完整消息不应把已流式输出的文本重复拼一遍
    p.applyEvent({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'thinking', thinking: '先查看配置。' },
          { type: 'text', text: '我来检查并修改文件。' },
          { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: '/repo/src/a.ts' } },
          { type: 'tool_use', id: 'tu_grep', name: 'Grep', input: { pattern: 'PORT' } },
        ],
      },
    });
    p.applyEvent({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu_read', content: 'export const PORT = 3000;' },
          { type: 'tool_result', tool_use_id: 'tu_grep', content: 'src/a.ts:1' },
        ],
      },
    });

    // 编辑文件 + TodoWrite
    p.applyEvent({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'tu_todo',
            name: 'TodoWrite',
            input: { todos: [{ content: '更新端口', status: 'completed' }] },
          },
          {
            type: 'tool_use',
            id: 'tu_edit',
            name: 'Edit',
            input: {
              file_path: '/repo/src/a.ts',
              old_string: 'export const PORT = 3000;',
              new_string: 'export const PORT = 8080;\nexport const HOST = "127.0.0.1";',
            },
          },
        ],
      },
    });
    p.applyEvent({
      type: 'user',
      parent_tool_use_id: null,
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_edit', content: 'File updated' }],
      },
    });
    p.applyEvent(
      {
        type: 'result',
        subtype: 'success',
        session_id: 'cs-1',
        is_error: false,
        usage: { input_tokens: 2500, output_tokens: 500 },
        modelUsage: { 'claude-sonnet-4-6': { contextWindow: 200_000 } },
      },
      2_500,
    );

    const items = p.snapshotItems();
    expect(items).toMatchObject([
      { kind: 'user', text: '重构配置' },
      { kind: 'assistant', markdown: '我来检查并修改文件。', reasoning: '先查看配置。', streaming: false },
      { kind: 'explore', status: 'ok', entries: [{ label: 'Read  src/a.ts' }, { label: 'Grep  PORT' }] },
      { kind: 'activity', variant: 'edit', label: 'src/a.ts', status: 'ok', stats: { additions: 2, deletions: 1 } },
      { kind: 'turnDone', completed: true, durationMs: 1_500 },
    ]);
    expect(p.todos).toEqual([{ content: '更新端口', status: 'completed' }]);
    expect(p.fileChanges()).toHaveLength(1);
    // 单次请求（message_start）为 1200 + 800 = 2000，不被 result.usage 的整轮累计值（3000）覆盖
    expect(p.usage).toEqual({ used: 2_000, size: 200_000 });
  });

  it('多步工具调用轮次：不被 result.usage 累计总量覆盖上下文占用，且 message_delta、主模型窗口与单次请求生成速度均精确', () => {
    const p = new ClaudeSessionProjection('/repo');
    p.addUserMessage('检查上下文');
    p.startTurn(1_000);
    p.applyEvent(
      { type: 'system', subtype: 'init', session_id: 'cs-ctx', model: 'gemini-4-neon-cc-format' },
      1_000,
    );

    // 第 1 次 API 请求（触发工具调用）
    p.applyEvent(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { id: 'msg_1', usage: { input_tokens: 4_000, cache_read_input_tokens: 160_000, output_tokens: 1 } },
        },
      },
      1_000,
    );
    p.applyEvent(
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"cmd":"pnpm test"}' } },
      },
      2_000,
    );
    // message_delta 只带 output_tokens，不能把 usage.used 砸成 200；且 gemini 模型在收到 result 前默认按 1M 窗口估算
    p.applyEvent(
      { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 200 } } },
      3_000,
    );
    expect(p.usage).toEqual({ used: 164_200, size: 1_000_000 });
    p.applyEvent({ type: 'stream_event', event: { type: 'message_stop' } }, 3_000);

    // 模拟工具执行耗时 10 分钟（600_000ms），不计入模型生成速度
    // 第 2 次 API 请求（最终回复）
    p.applyEvent(
      {
        type: 'stream_event',
        event: {
          type: 'message_start',
          message: { id: 'msg_2', usage: { input_tokens: 5_900, cache_read_input_tokens: 178_700, output_tokens: 1 } },
        },
      },
      603_000,
    );
    p.applyEvent(
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '修复完成' } } },
      605_000,
    );
    p.applyEvent(
      { type: 'stream_event', event: { type: 'message_delta', usage: { output_tokens: 1_000 } } },
      615_000,
    );
    p.applyEvent({ type: 'stream_event', event: { type: 'message_stop' } }, 615_000);
    p.applyEvent(
      {
        type: 'assistant',
        message: {
          id: 'msg_2',
          model: 'gemini-4-neon-cc-format',
          usage: { input_tokens: 5_900, cache_read_input_tokens: 178_700, output_tokens: 1_000 },
          content: [{ type: 'text', text: '修复完成' }],
        },
      },
      615_050,
    );

    // result 携带整轮累计 6.8M，以及包含辅助小模型在内的多模型 modelUsage
    p.applyEvent(
      {
        type: 'result',
        subtype: 'success',
        session_id: 'cs-ctx',
        is_error: false,
        usage: { input_tokens: 200_000, cache_read_input_tokens: 6_500_000, output_tokens: 100_000 },
        modelUsage: {
          'claude-haiku-4-5': { contextWindow: 200_000, inputTokens: 500, outputTokens: 50 },
          'gemini-4-neon-cc-format': { contextWindow: 4_194_304, inputTokens: 200_000, outputTokens: 100_000 },
        },
      },
      615_100,
    );

    // 1. 当前上下文占用保持最后一次请求的 185,600，而非整轮累计的 6.8M；窗口命中主模型 4,194,304
    expect(p.usage).toEqual({ used: 185_600, size: 4_194_304 });
    // 2. 性能按最后一次请求自身耗时（TTFT=2s，生成 10s，1000 tok → 100 tok/s）而非整轮 10 分钟计算
    const detail = p.contextDetail();
    expect(detail?.lastRequest).toEqual({ input: 5_900, cacheRead: 178_700, cacheWrite: 0, output: 1_000 });
    expect(detail?.requests).toBe(2);
    expect(detail?.performance).toMatchObject({ ttftMs: 2_000, tokensPerSec: 100 });

    // 3. compact_boundary 后清空旧的压缩前上下文占用
    p.applyEvent({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 185_600 } }, 620_000);
    expect(p.usage).toBeUndefined();
  });

  it('流式 Read 通过 input_json_delta 实时展示具体文件，且缺少参数时可从 tool_use_result 兜底恢复路径', () => {
    const p = new ClaudeSessionProjection('/repo');
    p.startTurn(1_000);
    // 场景 1：content_block_start 初始 input 为空，随后通过 input_json_delta 补全
    p.applyEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'tu_stream_read', name: 'Read', input: {} },
      },
    });
    p.applyEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":"/repo/src/' },
      },
    });
    p.applyEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'input_json_delta', partial_json: 'index.ts","limit":50}' },
      },
    });
    p.applyEvent({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } });

    expect(p.snapshotItems()).toMatchObject([
      {
        kind: 'explore',
        status: 'running',
        entries: [{ id: 'tu_stream_read', label: 'Read  src/index.ts', path: 'src/index.ts', status: 'running' }],
      },
    ]);

    // 场景 2：未收到参数增量也未收到 assistant 重复参数，完成时由 tool_use_result.file.filePath 兜底
    p.applyEvent({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'tool_use', id: 'tu_fallback_read', name: 'Read', input: {} },
      },
    });
    p.applyEvent({
      type: 'user',
      tool_use_result: { type: 'text', file: { filePath: '/repo/packages/app.ts' } },
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_fallback_read', content: '1->hello' }],
      },
    });
    expect(p.snapshotItems()).toMatchObject([
      {
        kind: 'explore',
        entries: [
          { id: 'tu_stream_read', label: 'Read  src/index.ts', path: 'src/index.ts' },
          { id: 'tu_fallback_read', label: 'Read  packages/app.ts', path: 'packages/app.ts', status: 'ok' },
        ],
      },
    ]);
  });

  it('扫描并回放 ~/.claude/projects/<encoded-cwd>/*.jsonl 历史会话', async () => {
    const claudeDir = await mkdtemp(join(tmpdir(), 'hd-claude-hist-'));
    tempDirs.push(claudeDir);
    const ws = '/workspace/demo-app';
    const projDir = join(claudeDir, 'projects', encodeClaudeProjectDir(ws));
    await mkdir(projDir, { recursive: true });
    const sessionFile = join(projDir, 'sess-history-1.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', cwd: ws, message: { role: 'user', content: '帮我加个健康检查接口' } }),
      JSON.stringify({
        type: 'assistant',
        cwd: ws,
        message: { role: 'assistant', content: [{ type: 'text', text: '已添加 `/healthz` 路由。' }] },
      }),
      JSON.stringify({ type: 'custom-title', sessionId: 'sess-history-1', customTitle: '添加健康检查接口' }),
    ];
    await writeFile(sessionFile, `${lines.join('\n')}\n`, 'utf8');

    const scanned = await scanClaudeSessions(ws, claudeDir);
    expect(scanned).toHaveLength(1);
    expect(scanned[0]).toMatchObject({
      id: 'sess-history-1',
      cwd: ws,
      title: '添加健康检查接口',
    });

    const records = await readClaudeSessionEvents(sessionFile);
    const p = new ClaudeSessionProjection(ws);
    p.applyHistoryRecords(records);
    expect(p.title).toBe('添加健康检查接口');
    expect(p.snapshotItems()).toMatchObject([
      { kind: 'user', text: '帮我加个健康检查接口' },
      { kind: 'assistant', markdown: '已添加 `/healthz` 路由。', streaming: false },
    ]);
  });

  it('ClaudeController 处理临时会话转正、can_use_tool 权限审批、AskUserQuestion 提问以及模型/模式切换', async () => {
    setLocale('zh');
    const posted: HostToWebview[] = [];
    const userSent: unknown[] = [];
    const controlSent: Record<string, unknown>[] = [];
    let emitEvent: ((ev: Record<string, unknown>) => void) | undefined;
    let askControl: ((reqId: string, req: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;

    const fakeLink: ClaudeLink = {
      running: true,
      sendUserMessage: (content, sid) => {
        userSent.push({ content, sid });
      },
      sendControlRequest: async <T,>(req: Record<string, unknown>) => {
        controlSent.push(req);
        return {} as T;
      },
      dispose: async () => undefined,
    };

    let savedActive: string | undefined;
    const controller = new ClaudeController({
      workspacePath: '/repo',
      renderDelayMs: 0,
      post: (msg) => posted.push(msg),
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => savedActive,
      saveActiveSessionId: (sid) => {
        savedActive = sid;
      },
      loadSessions: () => [],
      saveSessions: () => undefined,
    });

    controller.setSpawner(async (params) => {
      emitEvent = params.onEvent;
      askControl = params.onControlRequest;
      return fakeLink;
    });

    await controller.handle({ type: 'sendMessage', payload: { text: '部署检查' } });
    expect(userSent).toHaveLength(1);

    // 收到 init 后 pending 会话自动转正为真实 session_id
    emitEvent!({ type: 'system', subtype: 'init', session_id: 'claude-real-99', model: 'sonnet' });
    expect(savedActive).toBe('claude-real-99');

    // 1. 普通工具审批 + 始终允许携带 updatedPermissions
    const permPromise = askControl!('req_1', {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: 'pnpm test' },
      decision_reason: 'Run test suite',
      permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }] }],
    });
    const permSnap = controller.snapshot();
    expect(permSnap.interactions).toHaveLength(1);
    expect(permSnap.interactions[0]).toMatchObject({
      kind: 'approval',
      toolName: 'Bash',
      subject: 'pnpm test',
      subjectKind: 'command',
    });
    await controller.handle({
      type: 'respondApproval',
      payload: { id: permSnap.interactions[0]!.id, decision: 'allowAlways' },
    });
    await expect(permPromise).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { command: 'pnpm test' },
      updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }] }],
    });

    // 2. AskUserQuestion 提问卡片经 updatedInput.answers 回传
    const questionPromise = askControl!('req_2', {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: {
        questions: [
          {
            id: 'env',
            header: '环境',
            question: '部署到哪个环境？',
            options: [{ label: 'Staging' }, { label: 'Production' }],
          },
        ],
      },
    });
    const qSnap = controller.snapshot();
    expect(qSnap.interactions[0]).toMatchObject({ kind: 'question' });
    await controller.handle({
      type: 'answerQuestion',
      payload: { id: qSnap.interactions[0]!.id, answers: [{ id: 'env', selected: ['Staging'] }] },
    });
    await expect(questionPromise).resolves.toEqual({
      behavior: 'allow',
      updatedInput: {
        questions: [
          {
            id: 'env',
            header: '环境',
            question: '部署到哪个环境？',
            options: [{ label: 'Staging' }, { label: 'Production' }],
          },
        ],
        answers: { '部署到哪个环境？': 'Staging' },
      },
    });

    // 3. 在线切换模型（立即生效）与权限模式（回复进行中延后到下一轮生效）
    await controller.handle({ type: 'selectModel', payload: { provider: 'anthropic', model: 'opus' } });
    expect(controlSent).toContainEqual({ subtype: 'set_model', model: 'opus' });

    await controller.handle({ type: 'selectPermission', payload: { preset: 'plan' } });
    expect(controlSent).not.toContainEqual({ subtype: 'set_permission_mode', mode: 'plan' });
    expect(controller.snapshot().permissions.current).toBe('plan');

    emitEvent!({ type: 'assistant', message: { content: [{ type: 'text', text: '检查完毕。' }] } });
    emitEvent!({ type: 'result', subtype: 'success', session_id: 'claude-real-99', is_error: false });

    const finalAssistant = controller.snapshot().items.find((i): i is Extract<Item, { kind: 'assistant' }> => i.kind === 'assistant');
    expect(finalAssistant?.markdown).toBe('检查完毕。');

    // 下一轮发送前自动下发延后的权限切换
    await controller.handle({ type: 'sendMessage', payload: { text: '第二轮继续' } });
    expect(controlSent).toContainEqual({ subtype: 'set_permission_mode', mode: 'plan' });
    controller.dispose();
  });

  it('ClaudeConnection 与 UnattendedRunner 通过真实 claude -p 子进程双向跑通无人值守流式对话', async () => {
    if (process.platform === 'win32') return;
    const dir = await mkdtemp(join(tmpdir(), 'hd-claude-proc-'));
    tempDirs.push(dir);
    const fakeClaude = join(dir, 'claude');
    const mockScript = `#!/usr/bin/env node
const readline = require('node:readline');
if (!process.argv.includes('-p') || !process.argv.includes('stream-json')) {
  process.stderr.write('missing -p or stream-json flags\\n');
  process.exit(2);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let pendingPerm = false;
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'user') {
    send({ type: 'system', subtype: 'init', session_id: 'claude-bg-1', model: 'sonnet' });
    pendingPerm = true;
    send({
      type: 'control_request',
      request_id: 'perm_1',
      request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path: 'README.md' } },
    });
    return;
  }
  if (msg.type === 'control_response' && pendingPerm) {
    pendingPerm = false;
    const allow = msg.response?.response?.behavior === 'allow';
    send({
      type: 'stream_event',
      parent_tool_use_id: null,
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: allow ? 'Claude 定时报告生成成功。' : '被拒绝' } },
    });
    send({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'text', text: allow ? 'Claude 定时报告生成成功。' : '被拒绝' }] },
    });
    send({ type: 'result', subtype: 'success', session_id: 'claude-bg-1', is_error: false });
  }
});
`;
    await writeFile(fakeClaude, mockScript, 'utf8');
    await chmod(fakeClaude, 0o755);

    const hiddenIds: string[] = [];
    const runner = new UnattendedRunner({
      getActiveDshClient: () => undefined,
      getDshConfig: () => ({ configuredPath: '', profile: 'web', env: {} }),
      getClaudeConfig: () => ({ configuredPath: fakeClaude, env: process.env }),
      getEnvForProfile: () => process.env,
      extensionVersion: '0.4.0',
      log: () => undefined,
    });

    const outcome = await runner.run({
      profile: CLAUDE_PROFILE,
      projectPath: dir,
      prompt: '生成巡检报告',
      permission: 'read-only',
      onSessionCreated: (sid) => hiddenIds.push(sid),
    });

    expect(hiddenIds).toEqual(['claude-bg-1']);
    expect(outcome).toEqual({
      status: 'succeeded',
      sessionId: 'claude-bg-1',
      output: 'Claude 定时报告生成成功。',
    });

    // 验证直接连接控制指令
    const conn = new ClaudeConnection({
      command: fakeClaude,
      cwd: dir,
      env: process.env,
      onControlRequest: async () => ({ behavior: 'allow', updatedInput: {} }),
      onEvent: () => undefined,
      onExit: () => undefined,
    });
    await conn.start();
    await conn.dispose();
  });

  it('新会话切换项目（setWorkspace）绝不停止其他项目正在运行的会话进程或丢失其输出', async () => {
    interface SpawnedFake {
      readonly cwd: string;
      disposed: boolean;
      emit: (event: Record<string, unknown>) => void;
    }
    const spawned: SpawnedFake[] = [];
    const controller = new ClaudeController({
      workspacePath: '/repo/alpha',
      post: () => undefined,
      log: () => undefined,
      openExternal: () => undefined,
      showLogs: () => undefined,
      restartRuntime: () => undefined,
      loadActiveSessionId: () => undefined,
      saveActiveSessionId: () => undefined,
      loadSessions: () => [],
      saveSessions: () => undefined,
      claudeConfigDir: () => '/nonexistent-claude-dir',
      renderDelayMs: 0,
    });

    controller.setSpawner(async (params) => {
      const record: SpawnedFake = {
        cwd: params.cwd,
        disposed: false,
        emit: params.onEvent,
      };
      spawned.push(record);
      const link: ClaudeLink = {
        get running() {
          return !record.disposed;
        },
        sendUserMessage: () => undefined,
        sendControlRequest: async <T = unknown>() => ({}) as T,
        dispose: async () => {
          record.disposed = true;
        },
      };
      return link;
    });

    // 1. 在项目 alpha 启动会话 1 并保持运行中
    expect(await controller.send('分析 alpha 项目')).toBe(true);
    expect(spawned).toHaveLength(1);
    const linkAlpha = spawned[0]!;
    expect(linkAlpha.cwd).toBe('/repo/alpha');
    linkAlpha.emit({ type: 'system', subtype: 'init', session_id: 'claude-alpha-1' });
    linkAlpha.emit({
      type: 'stream_event',
      session_id: 'claude-alpha-1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '正在分析 alpha…' } },
    });

    // 2. 新会话切换到项目 beta 并发送消息
    controller.setWorkspace('/repo/beta', { skipAutoOpen: true });
    await controller.handle({ type: 'newSession', payload: {} });
    expect(linkAlpha.disposed).toBe(false);

    expect(await controller.send('分析 beta 项目')).toBe(true);
    expect(spawned).toHaveLength(2);
    const linkBeta = spawned[1]!;
    expect(linkBeta.cwd).toBe('/repo/beta');
    linkBeta.emit({ type: 'system', subtype: 'init', session_id: 'claude-beta-1' });
    linkBeta.emit({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-beta-1' });

    // 3. 项目 alpha 的会话进程未被销毁，仍在后台运行并通过 allWorkspaceSessions 上报 running=true
    expect(linkAlpha.disposed).toBe(false);
    const crossAlpha = controller.allWorkspaceSessions().find((s) => s.id === 'claude-alpha-1');
    expect(crossAlpha?.running).toBe(true);
    expect(crossAlpha?.cwd).toBe('/repo/alpha');

    // 4. 后台继续输出并切回 alpha 标签，输出与运行态完整保留
    linkAlpha.emit({
      type: 'stream_event',
      session_id: 'claude-alpha-1',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '完成！' } },
    });
    controller.setWorkspace('/repo/alpha', { skipAutoOpen: true });
    await controller.handle({ type: 'switchSession', payload: { sessionId: 'claude-alpha-1' } });
    const snapAlpha = controller.snapshot();
    expect(snapAlpha.session.id).toBe('claude-alpha-1');
    expect(snapAlpha.session.running).toBe(true);
    expect(snapAlpha.items.some((i) => i.kind === 'assistant' && i.markdown === '正在分析 alpha…完成！')).toBe(true);

    controller.dispose();
  });

  it('恢复旧会话或历史回放包含 permissionMode=default 时不会静默跳回 default，且重启后保留已选权限', async () => {
    // 1. 历史 .jsonl 回放中的 system.init(permissionMode=default) 不能覆盖会话权限
    const replayProj = new ClaudeSessionProjection('/repo');
    replayProj.applyHistoryRecords([
      { type: 'system', subtype: 'init', session_id: 'sess-disk', permissionMode: 'default' },
      { type: 'user', message: { role: 'user', content: '你好' } },
    ]);
    expect(replayProj.mode).toBeUndefined();

    // 2. 控制器持久化偏好权限与会话权限；重启恢复旧会话并发消息收到 init(default) 时不回退
    let savedPreferred: string | undefined;
    let savedSessions: Record<string, string> = {};
    const makeController = (activeId?: string) =>
      new ClaudeController({
        workspacePath: '/repo/alpha',
        post: () => undefined,
        log: () => undefined,
        openExternal: () => undefined,
        showLogs: () => undefined,
        restartRuntime: () => undefined,
        loadActiveSessionId: () => activeId,
        saveActiveSessionId: () => undefined,
        loadSessions: () => (activeId ? [{ id: activeId, title: '旧会话', updatedAt: 1 }] : []),
        saveSessions: () => undefined,
        loadPreferredPermission: () => savedPreferred,
        savePreferredPermission: (m) => {
          savedPreferred = m;
        },
        loadSessionPermissions: () => savedSessions,
        saveSessionPermissions: (m) => {
          savedSessions = { ...m };
        },
        claudeConfigDir: () => '/nonexistent-claude-dir',
        renderDelayMs: 0,
      });

    const c1 = makeController();
    let emit1: ((ev: Record<string, unknown>) => void) | undefined;
    c1.setSpawner(async (params) => {
      emit1 = params.onEvent;
      return {
        running: true,
        sendUserMessage: () => undefined,
        sendControlRequest: async <T = unknown>() => ({}) as T,
        dispose: async () => undefined,
      };
    });
    await c1.handle({ type: 'selectPermission', payload: { preset: 'bypassPermissions', confirmed: true } });
    expect(await c1.send('第一轮')).toBe(true);
    emit1?.({ type: 'system', subtype: 'init', session_id: 'claude-keep-1', permissionMode: 'default' });
    emit1?.({ type: 'result', subtype: 'success', is_error: false, session_id: 'claude-keep-1' });
    expect(c1.snapshot().permissions.current).toBe('bypassPermissions');
    expect(savedPreferred).toBe('bypassPermissions');
    expect(savedSessions['claude-keep-1']).toBe('bypassPermissions');
    c1.dispose();

    // 重启控制器恢复该会话并继续发消息，即使 CLI init 回报 default 也仍保持 bypassPermissions
    const c2 = makeController('claude-keep-1');
    let emit2: ((ev: Record<string, unknown>) => void) | undefined;
    let controlReqHandler: ((id: string, req: Record<string, unknown>) => Promise<Record<string, unknown>>) | undefined;
    c2.setSpawner(async (params) => {
      emit2 = params.onEvent;
      controlReqHandler = params.onControlRequest;
      return {
        running: true,
        sendUserMessage: () => undefined,
        sendControlRequest: async <T = unknown>() => ({}) as T,
        dispose: async () => undefined,
      };
    });
    expect(c2.snapshot().permissions.current).toBe('bypassPermissions');
    expect(await c2.send('继续执行')).toBe(true);
    emit2?.({ type: 'system', subtype: 'init', session_id: 'claude-keep-1', permissionMode: 'default' });
    expect(c2.snapshot().permissions.current).toBe('bypassPermissions');
    const decision = await controlReqHandler?.('req-1', { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } });
    expect(decision).toMatchObject({ behavior: 'allow' });
    c2.dispose();
  });

  it('重启回放 .jsonl 历史时正确还原大窗口模型的上下文窗口，不会误报 100%', async () => {
    // 1. 直接回放含 >200k token 与 camelCase compactMetadata 的历史（无 result 帧）：按模型族/实测用量推断 1M，而非卡死在 200k -> 100%
    const projGemini = new ClaudeSessionProjection('/repo');
    projGemini.applyHistoryRecords([
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 682_094 } },
      {
        type: 'assistant',
        message: {
          id: 'msg-1',
          model: 'gemini-4-neon-cc-format',
          content: [{ type: 'text', text: '已处理' }],
          usage: { input_tokens: 5_000, cache_read_input_tokens: 245_000, output_tokens: 1_000 },
        },
      },
    ]);
    expect(projGemini.usage).toEqual({ used: 251_000, size: 1_000_000 });
    expect(projGemini.snapshotItems().some((i) => i.kind === 'notice' && i.text.includes('682,094'))).toBe(true);

    // 2. [1m] 后缀模型与无名大上下文模型（单次请求 >200k）同样不误判为 200k 满载
    const proj1m = new ClaudeSessionProjection('/repo');
    proj1m.applyHistoryRecords([
      {
        type: 'assistant',
        message: {
          id: 'msg-2',
          model: 'claude-opus-4-6[1m]',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 100_000, output_tokens: 1_000 },
        },
      },
    ]);
    expect(proj1m.usage).toEqual({ used: 101_000, size: 1_000_000 });

    const projCustomBig = new ClaudeSessionProjection('/repo');
    projCustomBig.applyHistoryRecords([
      {
        type: 'assistant',
        message: {
          id: 'msg-3',
          model: 'custom-proxy-model',
          content: [{ type: 'text', text: 'ok' }],
          usage: { input_tokens: 240_000, output_tokens: 500 },
        },
      },
    ]);
    expect(projCustomBig.usage).toEqual({ used: 240_500, size: 1_000_000 });

    // 3. 控制器持久化实时 result.modelUsage 实测窗口，重启回放 .jsonl 后立即按精确窗口计算占比
    const tmpDir = await mkdtemp(join(tmpdir(), 'halo-claude-ctxwin-'));
    try {
      const workspace = join(tmpDir, 'repo');
      const configDir = join(tmpDir, 'claude-cfg');
      const encoded = workspace.replace(/[^a-zA-Z0-9]/gu, '-');
      const sessDir = join(configDir, 'projects', encoded);
      await mkdir(sessDir, { recursive: true });
      const sessId = 'sess-ctx-1';
      await writeFile(
        join(sessDir, `${sessId}.jsonl`),
        [
          JSON.stringify({ type: 'user', sessionId: sessId, message: { role: 'user', content: 'hi' } }),
          JSON.stringify({
            type: 'assistant',
            sessionId: sessId,
            message: {
              id: 'msg-live',
              model: 'my-500k-model',
              content: [{ type: 'text', text: 'done' }],
              usage: { input_tokens: 190_000, output_tokens: 10_000 },
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      let savedWindows: Record<string, number> = {};
      const makeController = (activeId?: string) =>
        new ClaudeController({
          workspacePath: workspace,
          post: () => undefined,
          log: () => undefined,
          openExternal: () => undefined,
          showLogs: () => undefined,
          restartRuntime: () => undefined,
          loadActiveSessionId: () => activeId,
          saveActiveSessionId: () => undefined,
          loadSessions: () => (activeId ? [{ id: activeId, title: 'ctx', updatedAt: 1 }] : []),
          saveSessions: () => undefined,
          loadModelContextWindows: () => savedWindows,
          saveModelContextWindows: (w) => {
            savedWindows = { ...w };
          },
          claudeConfigDir: () => configDir,
          renderDelayMs: 0,
        });

      const c1 = makeController();
      let emit1: ((ev: Record<string, unknown>) => void) | undefined;
      c1.setSpawner(async (params) => {
        emit1 = params.onEvent;
        return {
          running: true,
          sendUserMessage: () => undefined,
          sendControlRequest: async <T = unknown>() => ({}) as T,
          dispose: async () => undefined,
        };
      });
      expect(await c1.send('hi')).toBe(true);
      emit1?.({ type: 'system', subtype: 'init', session_id: sessId, model: 'my-500k-model' });
      emit1?.({
        type: 'assistant',
        session_id: sessId,
        message: {
          id: 'msg-live',
          model: 'my-500k-model',
          content: [{ type: 'text', text: 'done' }],
          usage: { input_tokens: 190_000, output_tokens: 10_000 },
        },
      });
      emit1?.({
        type: 'result',
        subtype: 'success',
        is_error: false,
        session_id: sessId,
        modelUsage: { 'my-500k-model': { contextWindow: 500_000, inputTokens: 190_000, outputTokens: 10_000 } },
      });
      expect(savedWindows['my-500k-model']).toBe(500_000);
      c1.dispose();

      // 重启控制器并回放同一会话的 .jsonl：应还原 200k / 500k = 40%，而非 200k / 200k = 100%
      const c2 = makeController(sessId);
      c2.setSpawner(async () => ({
        running: true,
        sendUserMessage: () => undefined,
        sendControlRequest: async <T = unknown>() => ({}) as T,
        dispose: async () => undefined,
      }));
      await vi.waitFor(() => {
        const snap2 = c2.snapshot();
        expect(snap2.session.contextTokens).toEqual({ used: 200_000, window: 500_000 });
        expect(snap2.session.contextUsage).toBeCloseTo(0.4, 5);
      });
      c2.dispose();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('历史回放自动过滤压缩摘要与内部 XML 命令标签，并干净还原普通斜杠命令', () => {
    const proj = new ClaudeSessionProjection('/repo');
    proj.applyHistoryRecords([
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { preTokens: 682_094 } },
      {
        type: 'user',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        message: {
          role: 'user',
          content: 'This session is being continued from a previous conversation that ran out of context.',
        },
      },
      {
        type: 'user',
        isMeta: true,
        message: {
          role: 'user',
          content: '<local-command-caveat>The command below was run directly...</local-command-caveat>',
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content:
            '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>',
        },
      },
      {
        type: 'user',
        message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: '<task-notification><task-id>t1</task-id><status>completed</status></task-notification>',
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content:
            '<command-name>/code-review</command-name>\n<command-message>code-review</command-message>\n<command-args>high</command-args>',
        },
      },
      {
        type: 'user',
        message: { role: 'user', content: '优化下移动端布局' },
      },
    ]);

    const users = proj.snapshotItems().filter((i) => i.kind === 'user');
    expect(users.map((u) => u.text)).toEqual(['/code-review high', '优化下移动端布局']);
    const notices = proj.snapshotItems().filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain('682,094');
  });
});
