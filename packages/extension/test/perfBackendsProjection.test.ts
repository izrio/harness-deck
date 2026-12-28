import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpSessionProjection } from '../src/acp/projection.ts';
import { ClaudeSessionProjection } from '../src/claude/projection.ts';
import { encodeClaudeProjectDir, scanClaudeSessions } from '../src/claude/sessions.ts';
import { CodebuddySessionProjection } from '../src/codebuddy/projection.ts';
import { encodeCodebuddyProjectDir, scanCodebuddySessions } from '../src/codebuddy/sessions.ts';
import { CodexSessionProjection } from '../src/codex/projection.ts';
import { PiSessionProjection } from '../src/pi/projection.ts';
import { scanPiSessions } from '../src/pi/sessions.ts';
import { LineSplitter, trackChild } from '../src/runtime/launch.ts';
import { ZcodeSessionProjection } from '../src/zcode/projection.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

describe('projection fileChanges() cache invalidation', () => {
  it('ClaudeSessionProjection keeps exact same fileChanges reference across streaming text deltas', () => {
    const p = new ClaudeSessionProjection('/repo');
    p.startTurn(1000);
    p.applyEvent({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          {
            type: 'tool_use',
            id: 'edit1',
            name: 'Edit',
            input: { file_path: '/repo/a.ts', old_string: 'const a = 1;\n', new_string: 'const a = 2;\n' },
          },
        ],
      },
    });
    p.applyEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'edit1', content: 'ok' }] },
    });

    const first = p.fileChanges();
    expect(first).toHaveLength(1);
    expect(first[0]!.additions).toBe(1);
    expect(first[0]!.deletions).toBe(1);

    const versionBefore = p.version;
    for (let i = 0; i < 10; i++) {
      p.applyEvent({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `chunk-${i} ` } },
      });
    }
    expect(p.version).toBeGreaterThan(versionBefore);
    expect(p.fileChanges()).toBe(first);

    // Non-edit tool should also not invalidate fileChanges cache
    p.applyEvent({
      type: 'assistant',
      message: {
        id: 'm2',
        content: [{ type: 'tool_use', id: 'read1', name: 'Read', input: { file_path: '/repo/a.ts' } }],
      },
    });
    p.applyEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'read1', content: 'const a = 2;' }] },
    });
    expect(p.fileChanges()).toBe(first);

    // A new edit invalidates the cache
    p.applyEvent({
      type: 'assistant',
      message: {
        id: 'm3',
        content: [
          {
            type: 'tool_use',
            id: 'edit2',
            name: 'Edit',
            input: { file_path: '/repo/b.ts', old_string: 'x', new_string: 'y\nz' },
          },
        ],
      },
    });
    p.applyEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'edit2', content: 'ok' }] },
    });
    const second = p.fileChanges();
    expect(second).not.toBe(first);
    expect(second).toHaveLength(2);
  });

  it('CodebuddySessionProjection keeps exact same fileChanges reference across streaming text deltas', () => {
    const p = new CodebuddySessionProjection('/repo');
    p.startTurn(1000);
    p.applyEvent({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          {
            type: 'tool_use',
            id: 'edit1',
            name: 'Edit',
            input: { file_path: '/repo/a.ts', old_string: 'foo', new_string: 'bar' },
          },
        ],
      },
    });
    p.applyEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'edit1', content: 'ok' }] },
    });

    const first = p.fileChanges();
    expect(first).toHaveLength(1);

    for (let i = 0; i < 8; i++) {
      p.applyEvent({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: `tok-${i}` } },
      });
    }
    expect(p.fileChanges()).toBe(first);

    p.reset();
    expect(p.fileChanges()).not.toBe(first);
    expect(p.fileChanges()).toHaveLength(0);
  });

  it('AcpSessionProjection keeps exact same fileChanges reference across streaming text deltas', () => {
    const p = new AcpSessionProjection('/repo');
    p.startTurn(1000);
    p.apply({
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      name: 'Edit',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old\n', newText: 'new\nline2\n' }],
    });

    const first = p.fileChanges();
    expect(first).toHaveLength(1);
    expect(first[0]!.additions).toBe(2);
    expect(first[0]!.deletions).toBe(1);

    const versionBefore = p.version;
    for (let i = 0; i < 10; i++) {
      p.apply({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'msg1',
        content: { type: 'text', text: `hello ${i} ` },
      });
    }
    expect(p.version).toBeGreaterThan(versionBefore);
    expect(p.fileChanges()).toBe(first);

    // Updating the edit tool invalidates the cache
    p.apply({
      sessionUpdate: 'tool_call',
      toolCallId: 'c2',
      name: 'Edit',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: '/repo/b.ts', oldText: null, newText: 'created\n' }],
    });
    const second = p.fileChanges();
    expect(second).not.toBe(first);
    expect(second).toHaveLength(2);
  });

  it('Pi / Zcode / Codex projections keep exact same fileChanges reference across streaming deltas', () => {
    const pi = new PiSessionProjection('/repo');
    pi.applyEvent({
      type: 'tool_execution_end',
      toolCallId: 'p1',
      toolName: 'edit',
      args: { path: '/repo/a.ts', oldText: 'a', newText: 'b' },
      isError: false,
    });
    const piFirst = pi.fileChanges();
    pi.applyEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } });
    expect(pi.fileChanges()).toBe(piFirst);

    const zcode = new ZcodeSessionProjection('/repo');
    zcode.applyEvent({
      type: 'tool.completed',
      toolCallId: 'z1',
      toolName: 'Edit',
      status: 'completed',
      input: { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' },
    });
    const zFirst = zcode.fileChanges();
    zcode.applyEvent({ type: 'model.streaming', kind: 'text_delta', delta: 'streaming...' });
    expect(zcode.fileChanges()).toBe(zFirst);

    const codex = new CodexSessionProjection('/repo');
    codex.applyNotification('item/completed', {
      item: {
        id: 'x1',
        type: 'fileChange',
        status: 'completed',
        changes: [{ path: '/repo/a.ts', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-a\n+b' }],
      },
    });
    const cFirst = codex.fileChanges();
    codex.applyNotification('item/agentMessage/delta', { itemId: 'am1', delta: 'delta' });
    expect(codex.fileChanges()).toBe(cFirst);
  });
});

describe('Claude & CodeBuddy incremental usage and throttled input_json_delta', () => {
  it('maintains exact incremental usage totals across repeated updates', () => {
    const claude = new ClaudeSessionProjection('/repo');
    claude.applyEvent({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 10 } },
      },
    });
    claude.applyEvent({
      type: 'stream_event',
      event: {
        type: 'message_delta',
        usage: { output_tokens: 40 },
      },
    });
    claude.applyEvent({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'm2', usage: { input_tokens: 200, cache_creation_input_tokens: 25, output_tokens: 30 } },
      },
    });
    const detail = claude.contextDetail();
    expect(detail?.requests).toBe(2);
    expect(detail?.session).toEqual({ input: 300, output: 70, cacheRead: 50, cacheWrite: 25 });
    expect(detail?.lastRequest).toEqual({ input: 200, output: 30, cacheRead: 0, cacheWrite: 25 });

    // CodeBuddy subtracts cache tokens from input_tokens on incremental updates
    const cb = new CodebuddySessionProjection('/repo');
    cb.applyEvent({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: { id: 'cb1', usage: { input_tokens: 500, cache_read_input_tokens: 100, output_tokens: 5 } },
      },
    });
    cb.applyEvent({
      type: 'stream_event',
      event: {
        type: 'message_delta',
        usage: { input_tokens: 500, cache_read_input_tokens: 300, output_tokens: 20 },
      },
    });
    const cbDetail = cb.contextDetail();
    expect(cbDetail?.session).toEqual({ input: 200, output: 20, cacheRead: 300, cacheWrite: 0 });
  });

  it('guarantees full tool input parse on content_block_stop even for large throttled payloads', () => {
    const p = new ClaudeSessionProjection('/repo');
    const bigContent = 'a'.repeat(3_000);
    const fullJson = JSON.stringify({ file_path: '/repo/big.txt', content: bigContent });
    const mid = Math.floor(fullJson.length / 2);

    p.applyEvent(
      {
        type: 'stream_event',
        event: {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'w1', name: 'Write', input: {} },
        },
      },
      1_000,
    );
    p.applyEvent(
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fullJson.slice(0, mid) } },
      },
      1_010,
    );
    p.applyEvent(
      {
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: fullJson.slice(mid) } },
      },
      1_020,
    );
    // Throttled during streaming (< 250ms and > 2048 bytes)
    expect(p.toolCall('w1')?.input.content).toBeUndefined();

    // Guaranteed full parse on content_block_stop
    p.applyEvent({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }, 1_030);
    expect(p.toolCall('w1')?.input.content).toBe(bigContent);
  });
});

describe('session scanners cache and bounded head+tail reading', () => {
  it('scanClaudeSessions reads head+tail of >256 KiB JSONL and hits cache on unchanged stat', async () => {
    const configDir = await makeTempDir('claude-cfg-');
    const workspace = '/tmp/perf-claude-ws';
    const projDir = join(configDir, 'projects', encodeClaudeProjectDir(workspace));
    await mkdir(projDir, { recursive: true });
    const filePath = join(projDir, 'sess-big.jsonl');

    const fillerLine = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(2048) }] } });
    const lines = [
      JSON.stringify({ type: 'user', cwd: workspace, message: { content: 'Initial Claude prompt' } }),
      ...Array.from({ length: 140 }, () => fillerLine),
      JSON.stringify({ type: 'custom-title', customTitle: 'Renamed From Tail' }),
    ];
    const content = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(256 * 1024);
    await writeFile(filePath, content, 'utf8');

    const first = await scanClaudeSessions(workspace, configDir);
    expect(first).toHaveLength(1);
    expect(first[0]!.title).toBe('Renamed From Tail');
    expect(first[0]!.cwd).toBe(workspace);

    // Same (mtimeMs, size) hits cache
    const second = await scanClaudeSessions(workspace, configDir);
    expect(second).toEqual(first);

    // Changing mtime/content invalidates cache
    const updated = `${lines.slice(0, -1).join('\n')}\n${JSON.stringify({ type: 'custom-title', customTitle: 'Updated Tail Title' })}\n`;
    await writeFile(filePath, updated, 'utf8');
    const future = new Date(Date.now() + 5_000);
    await utimes(filePath, future, future);

    const third = await scanClaudeSessions(workspace, configDir);
    expect(third[0]!.title).toBe('Updated Tail Title');
  });

  it('scanCodebuddySessions reads head+tail of >256 KiB JSONL without parsing the middle', async () => {
    const configDir = await makeTempDir('cb-cfg-');
    const workspace = '/tmp/perf-cb-ws';
    const projDir = join(configDir, 'projects', encodeCodebuddyProjectDir(workspace));
    await mkdir(projDir, { recursive: true });
    const filePath = join(projDir, 'cb-big.jsonl');

    const latestTs = 1_760_000_000_000;
    const lines = [
      JSON.stringify({ type: 'message', role: 'user', cwd: workspace, content: 'Start CodeBuddy task', timestamp: 1_700_000_000_000 }),
      ...Array.from({ length: 140 }, () => `{not-valid-middle-json:${'z'.repeat(2048)}}`),
      JSON.stringify({ type: 'custom-title', customTitle: 'CB Tail Title', timestamp: latestTs }),
    ];
    const content = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(256 * 1024);
    await writeFile(filePath, content, 'utf8');

    const first = await scanCodebuddySessions(workspace, configDir);
    expect(first).toHaveLength(1);
    expect(first[0]!.title).toBe('CB Tail Title');
    expect(first[0]!.updatedAt).toBe(latestTs);

    const second = await scanCodebuddySessions(workspace, configDir);
    expect(second).toEqual(first);
  });

  it('scanPiSessions reads head+tail of >256 KiB JSONL and picks up tail session_info name', async () => {
    const agentDir = await makeTempDir('pi-agent-');
    const workspace = '/tmp/perf-pi-ws';
    const encoded = workspace.replace(/^[/\\]+/u, '').replace(/[^a-zA-Z0-9._-]+/gu, '-');
    const projDir = join(agentDir, 'sessions', `--${encoded}--`);
    await mkdir(projDir, { recursive: true });
    const filePath = join(projDir, '2026-01-01_pi-big.jsonl');

    const fillerLine = JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(2048) }] } });
    const lines = [
      JSON.stringify({ type: 'session', id: 'pi-big-id', cwd: workspace }),
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'Initial Pi prompt' } }),
      ...Array.from({ length: 140 }, () => fillerLine),
      JSON.stringify({ type: 'session_info', name: 'Pi Tail Rename' }),
    ];
    const content = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(256 * 1024);
    await writeFile(filePath, content, 'utf8');

    const first = await scanPiSessions(workspace, agentDir);
    expect(first).toHaveLength(1);
    expect(first[0]!.id).toBe('pi-big-id');
    expect(first[0]!.title).toBe('Pi Tail Rename');

    const second = await scanPiSessions(workspace, agentDir);
    expect(second).toEqual(first);
  });

  it('scanClaudeSessions and scanPiSessions discover >128 KiB sessions when line 2 exceeds 64 KiB', async () => {
    const claudeCfg = await makeTempDir('claude-huge-msg-');
    const claudeWs = '/tmp/huge-claude-ws';
    const claudeProj = join(claudeCfg, 'projects', encodeClaudeProjectDir(claudeWs));
    await mkdir(claudeProj, { recursive: true });
    const hugePayload = 'A'.repeat(72 * 1024);
    const claudeLines = [
      JSON.stringify({ type: 'file-history-snapshot', snapshot: {} }),
      JSON.stringify({ type: 'user', cwd: claudeWs, message: { content: hugePayload } }),
      ...Array.from({ length: 40 }, () =>
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'b'.repeat(2048) }] } }),
      ),
      JSON.stringify({ type: 'assistant', cwd: claudeWs, message: { content: [{ type: 'text', text: 'tail reply' }] } }),
    ];
    const claudeContent = `${claudeLines.join('\n')}\n`;
    expect(Buffer.byteLength(claudeContent, 'utf8')).toBeGreaterThan(128 * 1024);
    await writeFile(join(claudeProj, 'sess-huge-line2.jsonl'), claudeContent, 'utf8');

    const claudeRes = await scanClaudeSessions(claudeWs, claudeCfg);
    expect(claudeRes).toHaveLength(1);
    expect(claudeRes[0]!.id).toBe('sess-huge-line2');
    expect(claudeRes[0]!.cwd).toBe(claudeWs);

    const piAgent = await makeTempDir('pi-huge-msg-');
    const piWs = '/tmp/huge-pi-ws';
    const piEncoded = piWs.replace(/^[/\\]+/u, '').replace(/[^a-zA-Z0-9._-]+/gu, '-');
    const piProj = join(piAgent, 'sessions', `--${piEncoded}--`);
    await mkdir(piProj, { recursive: true });
    const piLines = [
      JSON.stringify({ type: 'session', id: 'pi-huge-line2', cwd: piWs }),
      JSON.stringify({ type: 'message', message: { role: 'user', content: hugePayload } }),
      ...Array.from({ length: 40 }, () =>
        JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'c'.repeat(2048) }] } }),
      ),
      JSON.stringify({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'tail reply' }] } }),
    ];
    const piContent = `${piLines.join('\n')}\n`;
    expect(Buffer.byteLength(piContent, 'utf8')).toBeGreaterThan(128 * 1024);
    await writeFile(join(piProj, '2026-01-01_pi-huge-line2.jsonl'), piContent, 'utf8');

    const piRes = await scanPiSessions(piWs, piAgent);
    expect(piRes).toHaveLength(1);
    expect(piRes[0]!.id).toBe('pi-huge-line2');
    expect(piRes[0]!.cwd).toBe(piWs);
  });

  it('session scanners do not negative-cache transient open/read errors', async () => {
    const configDir = await makeTempDir('claude-transient-');
    const workspace = '/tmp/transient-ws';
    const claudeProj = join(configDir, 'projects', encodeClaudeProjectDir(workspace));
    await mkdir(claudeProj, { recursive: true });
    const claudeFile = join(claudeProj, 'sess-retry.jsonl');
    await writeFile(
      claudeFile,
      `${JSON.stringify({ type: 'user', cwd: workspace, message: { content: 'Recovered prompt' } })}\n`,
      'utf8',
    );

    const piAgent = await makeTempDir('pi-transient-');
    const piEncoded = workspace.replace(/^[/\\]+/u, '').replace(/[^a-zA-Z0-9._-]+/gu, '-');
    const piProj = join(piAgent, 'sessions', `--${piEncoded}--`);
    await mkdir(piProj, { recursive: true });
    const piFile = join(piProj, '2026-01-01_pi-retry.jsonl');
    await writeFile(
      piFile,
      `${JSON.stringify({ type: 'session', id: 'pi-retry', cwd: workspace })}\n${JSON.stringify({ type: 'message', message: { role: 'user', content: 'Recovered Pi prompt' } })}\n`,
      'utf8',
    );

    const cbCfg = await makeTempDir('cb-transient-');
    const cbProj = join(cbCfg, 'projects', encodeCodebuddyProjectDir(workspace));
    await mkdir(cbProj, { recursive: true });
    const cbFile = join(cbProj, 'cb-retry.jsonl');
    await writeFile(
      cbFile,
      `${JSON.stringify({ type: 'message', role: 'user', cwd: workspace, content: 'Recovered CB prompt' })}\n`,
      'utf8',
    );

    let failOpenOnce = true;
    const failedPaths = new Set<string>();
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        open: async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
          const p = String(path);
          if (failOpenOnce && (p === claudeFile || p === piFile || p === cbFile) && !failedPaths.has(p)) {
            failedPaths.add(p);
            throw Object.assign(new Error('EMFILE: transient open failure'), { code: 'EMFILE' });
          }
          return (actual.open as (...args: unknown[]) => ReturnType<typeof actual.open>)(path, ...rest);
        },
      };
    });

    try {
      const [claudeMod, piMod, cbMod] = await Promise.all([
        import('../src/claude/sessions.ts'),
        import('../src/pi/sessions.ts'),
        import('../src/codebuddy/sessions.ts'),
      ]);

      expect(await claudeMod.scanClaudeSessions(workspace, configDir)).toEqual([]);
      expect(await piMod.scanPiSessions(workspace, piAgent)).toEqual([]);
      expect(await cbMod.scanCodebuddySessions(workspace, cbCfg)).toEqual([]);

      failOpenOnce = false;
      const claudeAfter = await claudeMod.scanClaudeSessions(workspace, configDir);
      const piAfter = await piMod.scanPiSessions(workspace, piAgent);
      const cbAfter = await cbMod.scanCodebuddySessions(workspace, cbCfg);

      expect(claudeAfter).toHaveLength(1);
      expect(claudeAfter[0]!.title).toBe('Recovered prompt');
      expect(piAfter).toHaveLength(1);
      expect(piAfter[0]!.title).toBe('Recovered Pi prompt');
      expect(cbAfter).toHaveLength(1);
      expect(cbAfter[0]!.title).toBe('Recovered CB prompt');
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
    }
  });
});

describe('LineSplitter and trackChild', () => {
  it('parses chunked multi-line input, split CRLF, and split UTF-8 accurately', () => {
    const lines: string[] = [];
    const splitter = new LineSplitter((line) => lines.push(line));

    splitter.push('first\r');
    splitter.push('\nsecond\nthird');
    splitter.push('-continued\n');
    const emoji = Buffer.from('hello 😀\n', 'utf8');
    splitter.push(emoji.subarray(0, 8));
    splitter.push(emoji.subarray(8));
    splitter.push('trailing');
    splitter.flush();

    expect(lines).toEqual(['first', 'second', 'third-continued', 'hello 😀', 'trailing']);
  });

  it('drops oversized lines across chunks and recovers on next newline', () => {
    const lines: string[] = [];
    const overflows: number[] = [];
    const splitter = new LineSplitter((line) => lines.push(line), {
      maxLineBytes: 32,
      onOverflow: (dropped) => overflows.push(dropped),
    });

    splitter.push('ok1\n');
    splitter.push('a'.repeat(20));
    splitter.push('b'.repeat(20));
    splitter.push('c'.repeat(10));
    splitter.push('\nok2\n');
    splitter.flush();

    expect(lines).toEqual(['ok1', 'ok2']);
    expect(overflows).toEqual([50]);
  });

  it('trackChild cleans up listeners when spawn emits error', () => {
    const fakeChild = new EventEmitter() as ChildProcess;
    trackChild(fakeChild);
    expect(fakeChild.listenerCount('exit')).toBe(1);
    expect(fakeChild.listenerCount('error')).toBe(1);

    fakeChild.emit('error', new Error('ENOENT'));
    expect(fakeChild.listenerCount('exit')).toBe(0);
    expect(fakeChild.listenerCount('error')).toBe(0);
  });
});
