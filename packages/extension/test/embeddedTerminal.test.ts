import { describe, expect, it } from 'vitest';
import type { TerminalState } from '@harness-deck/shared';
import { EmbeddedTerminalManager, parseProcStat } from '../src/terminal/EmbeddedTerminalManager.ts';
import {
  findLocalDevUrl,
  formatCommandTitle,
  TerminalOutputScanner,
  TerminalReplayBuffer,
  trimUtf8Tail,
} from '../src/terminal/terminalOutputScanner.ts';

describe('TerminalReplayBuffer & TerminalOutputScanner (Kettu-inspired)', () => {
  it('按 UTF-8 字节上限安全裁剪并跳过残缺多字节与首行半截 ANSI', () => {
    const raw = Buffer.from('第一行中文内容\n第二行输出\n第三行完成\n', 'utf8');
    const trimmed = trimUtf8Tail(raw, 20);
    // 解码后不应出现 UTF-8 替换字符 U+FFFD
    expect(trimmed.toString('utf8')).not.toContain('\uFFFD');

    const replay = new TerminalReplayBuffer(48);
    replay.append('\x1b[32mpartial-head-very-long-line-text\n');
    replay.append('clean-line-1\n');
    replay.append('clean-line-2\n');
    const snap = replay.snapshot();
    expect(snap).not.toContain('partial-head');
    expect(snap).toContain('clean-line-2');

    replay.clear();
    expect(replay.snapshot()).toBe('');
  });

  it('跨 chunk 扫描 OSC 0/2 标题、DECSET 私有模式与本地开发服务器 URL', () => {
    const scanner = new TerminalOutputScanner();

    // 跨 chunk 拆分 OSC 2 标题与 DECSET ?2004h / ?1049h
    scanner.scan('\x1b]2;pnpm d');
    expect(scanner.oscTitle).toBeUndefined();
    const res1 = scanner.scan('ev\x07\x1b[?2004h\x1b[?1049h');
    expect(res1.oscTitleChanged).toBe(true);
    expect(res1.bracketedPasteChanged).toBe(true);
    expect(res1.altScreenChanged).toBe(true);
    expect(scanner.oscTitle).toBe('pnpm dev');
    expect(scanner.bracketedPaste).toBe(true);
    expect(scanner.altScreen).toBe(true);

    // 0.0.0.0 自动规范化为 localhost，支持剥离 ANSI 颜色码
    const res2 = scanner.scan('  ➜  Local:   \x1b[36mhttp://0.0.0.0:5173/app\x1b[0m\r\n');
    expect(res2.detectedUrlChanged).toBe(true);
    expect(scanner.detectedUrl).toBe('http://localhost:5173/app');
    expect(findLocalDevUrl('ready on http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000/');

    const res3 = scanner.scan('\x1b[?1049l\x1b[?2004l');
    expect(res3.altScreenChanged).toBe(true);
    expect(scanner.altScreen).toBe(false);
    expect(scanner.bracketedPaste).toBe(false);
  });

  it('formatCommandTitle 剥离 env/node/python 包装并保留简洁参数', () => {
    expect(formatCommandTitle(['/usr/bin/env', 'NODE_ENV=dev', '/usr/local/bin/node', '/opt/bin/pnpm', 'dev', '--port', '5173'])).toBe(
      'pnpm dev --port',
    );
    expect(formatCommandTitle(['python3', '-u', '/work/scripts/serve.py'])).toBe('serve.py');
    expect(formatCommandTitle(['git', 'status'])).toBe('git status');
  });

  it('parseProcStat 正确解析含空格与括号的 comm 字段并提取 pgrp / tpgid', () => {
    const parsed = parseProcStat('1234 (my (app) proc) S 100 1234 100 34816 5678 4194304');
    expect(parsed).toEqual({ state: 'S', pgrp: 1234, tpgid: 5678 });
  });
});

describe('EmbeddedTerminalManager (P1-4 + Kettu upgrades)', () => {
  it('支持创建、写入、重命名、探测本地 URL、缩放、清屏、单关与全关', async () => {
    let latestState: TerminalState = { sessions: [] };
    let buffer = '';
    let resolveMarker: (() => void) | undefined;
    const markerSeen = new Promise<void>((resolve) => {
      resolveMarker = resolve;
    });

    const manager = new EmbeddedTerminalManager({
      onStateChange: (s) => {
        latestState = s;
      },
      onOutput: (ev) => {
        if (ev.reset) {
          buffer = ev.data;
          return;
        }
        buffer += ev.data;
        if (buffer.includes('HD_TERM_OK') && buffer.includes('0.0.0.0:4321')) {
          resolveMarker?.();
        }
      },
    });

    try {
      const session = manager.create({ cwd: process.cwd(), title: 'test-sh', cols: 90, rows: 28 });
      expect(session.title).toBe('test-sh');
      expect(latestState.activeId).toBe(session.id);

      // 重命名 & 留空恢复默认标题
      manager.rename(session.id, 'dev-server');
      expect(manager.getState().sessions[0]?.title).toBe('dev-server');
      expect(manager.getState().sessions[0]?.customTitle).toBe('dev-server');

      manager.rename(session.id, '');
      expect(manager.getState().sessions[0]?.customTitle).toBeUndefined();
      expect(manager.getState().sessions[0]?.title).toBe('test-sh');

      manager.resize(session.id, 100, 30);
      expect(manager.getState().sessions[0]?.cols).toBe(100);

      manager.write(session.id, 'echo "HD_TERM_OK http://0.0.0.0:4321"\n');
      await markerSeen;
      expect(buffer).toContain('HD_TERM_OK');
      expect(manager.getState().sessions[0]?.detectedUrl).toBe('http://localhost:4321');

      manager.clear(session.id);
      expect(manager.getScrollback(session.id)).toBe('');

      const s2 = manager.create({ cwd: process.cwd(), title: 'second-sh' });
      expect(manager.getState().sessions).toHaveLength(2);
      expect(latestState.activeId).toBe(s2.id);

      manager.closeAll();
      expect(manager.getState().sessions).toHaveLength(0);
    } finally {
      manager.dispose();
    }
  });
});
