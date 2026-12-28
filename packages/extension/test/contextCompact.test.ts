import { describe, expect, it, vi } from 'vitest';
import { backendCapabilities } from '@harness-deck/shared';
import { parseWebviewMessage } from '@harness-deck/shared/bridge-schema';
import { tryHandleCommonWebviewMessage, type CommonMessageHandlerContext } from '../src/backend/controllerHelpers.ts';
import { ClaudeSessionProjection } from '../src/claude/projection.ts';
import { CodebuddySessionProjection } from '../src/codebuddy/projection.ts';
import { CodexSessionProjection } from '../src/codex/projection.ts';
import { PiSessionProjection } from '../src/pi/projection.ts';

describe('跨底层原生上下文压缩', () => {
  it('capabilities 声明 6 个原生底层为 native，ACP 代理为 dynamic', () => {
    for (const kind of ['dsh', 'claude', 'codex', 'pi', 'codebuddy', 'zcode'] as const) {
      expect(backendCapabilities({ id: kind, kind }).compact).toBe('native');
    }
    expect(backendCapabilities({ id: 'opencode', kind: 'acp' }).compact).toBe('dynamic');
    expect(backendCapabilities({ id: 'custom-acp', kind: 'acp', command: 'my-agent acp' }).compact).toBe('dynamic');
  });

  it('bridge 契约解析 compactSession 消息（含可选 instructions）', () => {
    expect(parseWebviewMessage({ type: 'compactSession', payload: {} })).toEqual({
      type: 'compactSession',
      payload: {},
    });
    expect(
      parseWebviewMessage({ type: 'compactSession', payload: { instructions: '保留 API 变更与报错' } }),
    ).toEqual({
      type: 'compactSession',
      payload: { instructions: '保留 API 变更与报错' },
    });
  });

  it('tryHandleCommonWebviewMessage 分发 compactSession，未实现时给出不支持提示', async () => {
    const compactSpy = vi.fn(async () => {});
    const toastSpy = vi.fn();
    const baseCtx = {
      toast: toastSpy,
    } as unknown as CommonMessageHandlerContext;

    await tryHandleCommonWebviewMessage(
      { type: 'compactSession', payload: { instructions: 'keep errors' } },
      { ...baseCtx, compactSession: compactSpy },
    );
    expect(compactSpy).toHaveBeenCalledWith('keep errors');
    expect(toastSpy).not.toHaveBeenCalled();

    await tryHandleCommonWebviewMessage({ type: 'compactSession', payload: {} }, baseCtx);
    expect(toastSpy).toHaveBeenCalledTimes(1);
    expect(toastSpy.mock.calls[0]?.[0]).toBe('info');
  });

  it('Claude / CodeBuddy / Codex / Pi 投影正确处理各自原生压缩事件', () => {
    // 1. Claude compact_boundary
    const claude = new ClaudeSessionProjection('/repo');
    claude.applyEvent({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 148000 } });
    expect(claude.snapshotItems().some((item) => item.kind === 'notice' && item.text.includes('148,000'))).toBe(true);

    // 2. CodeBuddy compact_boundary
    const cb = new CodebuddySessionProjection('/repo');
    cb.applyEvent({ type: 'system', subtype: 'compact_boundary', compact_metadata: { pre_tokens: 92000 } });
    expect(cb.snapshotItems().some((item) => item.kind === 'notice' && item.text.includes('92,000'))).toBe(true);

    // 3. Codex contextCompaction item started -> completed
    const codex = new CodexSessionProjection('/repo');
    codex.applyNotification('item/started', { item: { id: 'cmp-1', type: 'contextCompaction' } });
    expect(codex.compacting).toBe(true);
    codex.applyNotification('item/completed', { item: { id: 'cmp-1', type: 'contextCompaction' } });
    expect(codex.compacting).toBe(false);
    expect(codex.snapshotItems().some((item) => item.kind === 'notice')).toBe(true);

    // 4. Pi auto_compaction_start -> auto_compaction_end
    const pi = new PiSessionProjection('/repo');
    pi.applyEvent({ type: 'auto_compaction_start' });
    expect(pi.compacting).toBe(true);
    pi.applyEvent({ type: 'auto_compaction_end', result: { tokensBefore: 120000 } });
    expect(pi.compacting).toBe(false);
    expect(pi.snapshotItems().some((item) => item.kind === 'notice' && item.text.includes('120,000'))).toBe(true);
  });
});
