/**
 * WSL2 NAT 模式下的 CDP stdio 桥接（通过 Windows 内置 PowerShell + .NET ClientWebSocket 转发）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import type { CdpSocketLike } from './CdpClient.ts';
import { resolveWslWindowsSpawnSpec } from '../runtime/wsl.ts';
import { findInPath } from './browserDiscovery.ts';

const WSL_CDP_BRIDGE_CSHARP = [
  'using System;',
  'using System.IO;',
  'using System.Net;',
  'using System.Net.WebSockets;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Threading.Tasks;',
  'public static class HaloCdpBridge {',
  '  public static void Run(string origin) { RunAsync(origin).GetAwaiter().GetResult(); }',
  '  private static string ResolveWsUrl(string origin) {',
  '    if (origin.StartsWith("ws://", StringComparison.OrdinalIgnoreCase) || origin.StartsWith("wss://", StringComparison.OrdinalIgnoreCase)) return origin;',
  '    using (var wc = new WebClient()) {',
  '      wc.Encoding = Encoding.UTF8;',
  '      string listJson = wc.DownloadString(origin + "/json/list");',
  '      string url = ExtractPageWs(listJson);',
  '      if (!string.IsNullOrEmpty(url)) return url;',
  '      string created = wc.UploadString(origin + "/json/new?about:blank", "PUT", "");',
  '      url = ExtractWs(created);',
  '      if (!string.IsNullOrEmpty(url)) return url;',
  '    }',
  '    throw new Exception("No debuggable browser page target available");',
  '  }',
  '  private static string ExtractPageWs(string json) {',
  '    int idx = 0;',
  '    while (true) {',
  '      int t = json.IndexOf("\\"type\\"", idx, StringComparison.Ordinal);',
  '      if (t < 0) break;',
  '      int next = json.IndexOf("\\"type\\"", t + 6, StringComparison.Ordinal);',
  '      int end = next > 0 ? next : json.Length;',
  '      string slice = json.Substring(t, end - t);',
  '      if (slice.IndexOf("\\"page\\"", StringComparison.Ordinal) >= 0) {',
  '        string ws = ExtractWs(slice);',
  '        if (!string.IsNullOrEmpty(ws)) return ws;',
  '      }',
  '      idx = t + 6;',
  '    }',
  '    return ExtractWs(json);',
  '  }',
  '  private static string ExtractWs(string s) {',
  '    int k = s.IndexOf("\\"webSocketDebuggerUrl\\"", StringComparison.Ordinal);',
  '    if (k < 0) return null;',
  '    int c = s.IndexOf(":", k + 22, StringComparison.Ordinal);',
  '    if (c < 0) return null;',
  '    int q1 = s.IndexOf("\\"", c + 1, StringComparison.Ordinal);',
  '    if (q1 < 0) return null;',
  '    int q2 = s.IndexOf("\\"", q1 + 1, StringComparison.Ordinal);',
  '    if (q2 < 0) return null;',
  '    return s.Substring(q1 + 1, q2 - q1 - 1);',
  '  }',
  '  private static async Task RunAsync(string origin) {',
  '    string wsUrl = ResolveWsUrl(origin);',
  '    var stdoutStream = Console.OpenStandardOutput();',
  '    var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));',
  '    var ws = new ClientWebSocket();',
  '    await ws.ConnectAsync(new Uri(wsUrl), CancellationToken.None);',
  '    byte[] readyBytes = Encoding.UTF8.GetBytes("{\\"__halo_ready\\":true,\\"wsUrl\\":\\"" + wsUrl.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"") + "\\"}\\n");',
  '    stdoutStream.Write(readyBytes, 0, readyBytes.Length);',
  '    stdoutStream.Flush();',
  '    var cts = new CancellationTokenSource();',
  '    var readWs = Task.Run(async () => {',
  '      var buf = new byte[262144];',
  '      var ms = new MemoryStream(262144);',
  '      try {',
  '        while (ws.State == WebSocketState.Open && !cts.IsCancellationRequested) {',
  '          ms.SetLength(0);',
  '          WebSocketReceiveResult r;',
  '          do {',
  '            r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), cts.Token);',
  '            if (r.MessageType == WebSocketMessageType.Close) return;',
  '            ms.Write(buf, 0, r.Count);',
  '          } while (!r.EndOfMessage);',
  '          int len = (int)ms.Length;',
  '          byte[] raw = ms.GetBuffer();',
  '          int writePos = 0;',
  '          bool hasCrLf = false;',
  '          for (int i = 0; i < len; i++) {',
  '            byte b = raw[i];',
  '            if (b == 10 || b == 13) { hasCrLf = true; continue; }',
  '            if (hasCrLf) raw[writePos] = b;',
  '            writePos++;',
  '          }',
  '          ms.SetLength(writePos);',
  '          ms.WriteByte(10);',
  '          stdoutStream.Write(ms.GetBuffer(), 0, writePos + 1);',
  '          stdoutStream.Flush();',
  '        }',
  '      } catch {}',
  '      finally { cts.Cancel(); }',
  '    });',
  '    var readIn = Task.Run(async () => {',
  '      try {',
  '        string line;',
  '        while ((line = await stdin.ReadLineAsync()) != null && !cts.IsCancellationRequested) {',
  '          if (line.Length == 0) continue;',
  '          byte[] bytes = Encoding.UTF8.GetBytes(line);',
  '          await ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, cts.Token);',
  '        }',
  '      } catch {}',
  '      finally { cts.Cancel(); }',
  '    });',
  '    await Task.WhenAny(readWs, readIn);',
  '    try { await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None); } catch {}',
  '  }',
  '}',
].join('\n');

export function findWslPowerShell(): string | undefined {
  const candidates = [
    '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
    '/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe',
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return findInPath(['powershell.exe', 'pwsh.exe'], 'linux');
}

/**
 * O(n) 按行分帧解码器：用 `Buffer[]` 累积跨 chunk 的大帧，仅在命中 `\n`（0x0a）时
 * 一次性合并并提取完整行，避免大消息到达时字符串 `+=` + `split('\n')` 带来的 O(n²) 拷贝抖动。
 */
export class Utf8LineChunkDecoder {
  private chunks: Buffer[] = [];
  private totalLength = 0;

  push(chunk: Buffer): string[] {
    if (chunk.length === 0) return [];
    const nlIndex = chunk.indexOf(0x0a);
    if (nlIndex === -1) {
      this.chunks.push(chunk);
      this.totalLength += chunk.length;
      return [];
    }

    const lines: string[] = [];
    let start = 0;
    let nextNl = nlIndex;
    while (nextNl !== -1) {
      let lineBuf: Buffer;
      if (this.chunks.length > 0) {
        if (nextNl > start) {
          this.chunks.push(chunk.subarray(start, nextNl));
          this.totalLength += nextNl - start;
        }
        lineBuf = Buffer.concat(this.chunks, this.totalLength);
        this.chunks = [];
        this.totalLength = 0;
      } else {
        lineBuf = chunk.subarray(start, nextNl);
      }
      const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
      lines.push(lineBuf.toString('utf8', 0, end));
      start = nextNl + 1;
      nextNl = chunk.indexOf(0x0a, start);
    }

    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.chunks.push(rest);
      this.totalLength += rest.length;
    }
    return lines;
  }

  reset(): void {
    this.chunks = [];
    this.totalLength = 0;
  }
}

/**
 * WSL2 NAT 模式下 Linux 无法直连 Windows `127.0.0.1:<cdpPort>`：
 * 通过 Windows 内置 PowerShell + .NET `ClientWebSocket` 走标准输入输出管道转发 CDP JSON-RPC，
 * 免防火墙配置、免管理员权限、免额外依赖。
 */
export class WslCdpBridgeSocket extends EventEmitter implements CdpSocketLike {
  readyState = 0; // CONNECTING
  private readonly proc: ChildProcess;
  private readonly lineDecoder = new Utf8LineChunkDecoder();
  private stderrBuf = '';
  private closed = false;

  constructor(cdpOrigin: string, powerShellPath: string) {
    super();
    const safeOrigin = cdpOrigin.replace(/'/gu, "''");
    const script = `$ProgressPreference = 'SilentlyContinue'\nAdd-Type -TypeDefinition @'\n${WSL_CDP_BRIDGE_CSHARP}\n'@\n[HaloCdpBridge]::Run('${safeOrigin}')`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const cwd = existsSync('/mnt/c') ? '/mnt/c' : undefined;
    const spec = resolveWslWindowsSpawnSpec(powerShellPath, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ]);
    this.proc = spawn(spec.file, [...spec.args], {
      ...(cwd ? { cwd } : {}),
      ...(spec.env ? { env: spec.env } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc.stdin?.on('error', () => undefined);

    this.proc.stdout?.on('data', (chunk: Buffer) => {
      const lines = this.lineDecoder.push(chunk);
      for (const line of lines) {
        if (!line) continue;
        if (this.readyState === 0) {
          try {
            const parsed = JSON.parse(line) as { __halo_ready?: boolean };
            if (parsed.__halo_ready) {
              this.readyState = 1; // OPEN
              this.emit('open');
              continue;
            }
          } catch {
            // ignore non-JSON preamble
          }
          continue;
        }
        this.emit('message', line);
      }
    });

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      // 忽略 PowerShell -EncodedCommand 默认输出的 CLIXML 进度流
      if (text.trimStart().startsWith('#< CLIXML')) return;
      this.stderrBuf += text;
      if (this.stderrBuf.length > 2_048) this.stderrBuf = this.stderrBuf.slice(-2_048);
    });

    this.proc.once('error', (error) => {
      this.finishClose(error);
    });

    this.proc.once('exit', (code) => {
      if (this.readyState === 0 && !this.closed) {
        const detail = this.stderrBuf.trim().slice(-300) || `exit code ${String(code)}`;
        this.finishClose(new Error(`WSL CDP bridge exited before ready: ${detail}`));
      } else {
        this.finishClose();
      }
    });
  }

  send(data: string): void {
    if (this.readyState !== 1 || this.closed || !this.proc.stdin?.writable) {
      throw new Error('WSL CDP bridge is not open');
    }
    const clean = data.replace(/[\r\n]+/gu, '');
    this.proc.stdin.write(`${clean}\n`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    try {
      this.proc.stdin?.end();
    } catch {
      // ignore
    }
    try {
      this.proc.kill('SIGKILL');
    } catch {
      // ignore
    }
    this.emit('close');
  }

  private finishClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3; // CLOSED
    if (error) {
      this.emit('error', error);
    }
    this.emit('close');
  }
}
