/**
 * SSH 远端宿主一键纳管与本地端口转发管理器：
 * - 通过本机系统 `ssh` 自动探测/拉起远端 Halo 无头宿主（`sidecar.cjs --headless-server`）
 * - 建立 `ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>` 隧道
 * - 复用现有 `pairWithCloudHost` + `CloudHostConnection` 无缝接入（零公网端口暴露）
 * - 严格遵守子进程规范：`stdin: 'ignore'`、所有超时定时器 `.unref?.()`、断开与销毁自动清理进程
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createTcpServer, connect as connectTcp } from 'node:net';
import type { CloudSshConfig } from '@harness-deck/shared';

const DEFAULT_REMOTE_PORT = 37_890;
const BOOTSTRAP_TIMEOUT_MS = 25_000;
const TUNNEL_READY_TIMEOUT_MS = 12_000;
const UNSAFE_SSH_PART_RE = /[\s\u0000-\u001f\u007f]/u;

export interface ActiveSshTunnel {
  readonly envId: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly localEndpointUrl: string;
  readonly pairingCode?: string;
  readonly close: () => void;
}

/** 校验 SSH 目标主机/用户名：禁止以 `-` 开头以及包含空白或控制字符，防止参数注入。 */
export function isValidSshPart(raw: string | undefined): boolean {
  const trimmed = raw?.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('-')) return false;
  if (UNSAFE_SSH_PART_RE.test(trimmed)) return false;
  return true;
}

/** 构造 SSH 连接目标（`user@host` 或纯 `host`）。 */
export function buildSshTarget(ssh: CloudSshConfig): string {
  const host = ssh.host.trim();
  const user = ssh.user?.trim();
  if (!isValidSshPart(ssh.host)) {
    throw new Error('Invalid SSH host: must not start with "-" or contain whitespace or control characters');
  }
  if (ssh.user !== undefined && ssh.user !== '' && !isValidSshPart(ssh.user)) {
    throw new Error('Invalid SSH user: must not start with "-" or contain whitespace or control characters');
  }
  if (!user || host.includes('@')) return host;
  return `${user}@${host}`;
}

/** 构造通用非交互 SSH 参数（支持自定义端口、私钥文件与心跳保活）。 */
export function buildSshBaseArgs(ssh: CloudSshConfig): string[] {
  const args: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
  ];
  if (ssh.port && Number.isInteger(ssh.port) && ssh.port > 0 && ssh.port <= 65535) {
    args.push('-p', String(ssh.port));
  }
  if (ssh.identityFile?.trim()) {
    args.push('-i', ssh.identityFile.trim());
  }
  return args;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/gu, "'\\''")}'`;
}

/**
 * 构造远端自举命令（纯 POSIX sh，无 `eval` 注入风险）：
 * 1. 若 `~/.halo-ssh/headless-server.json` 中的守护进程仍在运行，通过 `SIGUSR1` 刷新一次有效配对码并输出状态；
 * 2. 否则校验 Node 与 sidecar 存在后，使用 `--bind 127.0.0.1 --scope owner` 后台拉起无头宿主并等待就绪。
 */
export function buildRemoteBootstrapCommand(ssh: CloudSshConfig): string {
  const remotePort = ssh.remotePort && ssh.remotePort > 0 ? Math.floor(ssh.remotePort) : DEFAULT_REMOTE_PORT;
  const remotePath = ssh.remotePath.trim() || '~';
  const sidecarPath = ssh.sidecarPath?.trim() || '~/.halo-ssh/sidecar.cjs';
  return [
    'set -e',
    'CFG="$HOME/.halo-ssh"',
    'mkdir -p "$CFG"',
    `PORT=${remotePort}`,
    `PROJ=${shellQuote(remotePath)}`,
    'case "$PROJ" in',
    '  "~") PROJ_EVAL="$HOME" ;;',
    '  "~/"*) PROJ_EVAL="$HOME/${PROJ#~/}" ;;',
    '  *) PROJ_EVAL="$PROJ" ;;',
    'esac',
    `SIDECAR_RAW=${shellQuote(sidecarPath)}`,
    'case "$SIDECAR_RAW" in',
    '  "~") SIDECAR="$HOME" ;;',
    '  "~/"*) SIDECAR="$HOME/${SIDECAR_RAW#~/}" ;;',
    '  *) SIDECAR="$SIDECAR_RAW" ;;',
    'esac',
    'if ! command -v node >/dev/null 2>&1; then echo "HALO_SSH_ERR:NODE_MISSING"; exit 0; fi',
    'if [ -f "$CFG/headless-server.json" ]; then',
    '  EXISTING_PID=$(node -e "try{const d=JSON.parse(require(\'fs\').readFileSync(process.argv[1],\'utf8\'));if(typeof d.pid===\'number\')console.log(d.pid)}catch{}" "$CFG/headless-server.json" 2>/dev/null || true)',
    '  if [ -n "$EXISTING_PID" ] && kill -0 "$EXISTING_PID" 2>/dev/null; then',
    '    kill -USR1 "$EXISTING_PID" 2>/dev/null || true',
    '    sleep 0.4',
    '    cat "$CFG/headless-server.json"',
    '    echo ""',
    '    exit 0',
    '  fi',
    '  rm -f "$CFG/headless-server.json"',
    'fi',
    'if [ ! -f "$SIDECAR" ]; then echo "HALO_SSH_ERR:SIDECAR_MISSING:$SIDECAR"; exit 0; fi',
    'nohup node "$SIDECAR" --headless-server "$CFG" "$PROJ_EVAL" --port "$PORT" --bind 127.0.0.1 --scope owner > "$CFG/headless.log" 2>&1 </dev/null &',
    'for _ in 1 2 3 4 5 6 7 8 9 10; do',
    '  if [ -f "$CFG/headless-server.json" ]; then',
    '    cat "$CFG/headless-server.json"',
    '    echo ""',
    '    exit 0',
    '  fi',
    '  sleep 0.5',
    'done',
    'echo "HALO_SSH_READY_NO_JSON"',
  ].join('\n');
}

/** 从远端自举 stdout 提取 pairingCode 与实际端口。 */
export function parseRemoteBootstrapOutput(stdout: string, fallbackPort: number): {
  readonly port: number;
  readonly pairingCode?: string;
  readonly error?: string;
} {
  const errMatch = /HALO_SSH_ERR:([^\r\n]+)/u.exec(stdout);
  if (errMatch) {
    return { port: fallbackPort, error: errMatch[1] };
  }
  const codeMatch = /[#?&]code=([A-Za-z0-9_-]+)/u.exec(stdout);
  const jsonMatch = /\{[\s\S]*"port"\s*:\s*(\d+)[\s\S]*\}/u.exec(stdout);
  let port = fallbackPort;
  let pairingCode = codeMatch?.[1];
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { port?: unknown; pairingUrl?: unknown; pairingCode?: unknown };
      if (typeof parsed.port === 'number' && parsed.port > 0) port = parsed.port;
      if (typeof parsed.pairingCode === 'string' && parsed.pairingCode.trim()) pairingCode = parsed.pairingCode.trim();
      if (!pairingCode && typeof parsed.pairingUrl === 'string') {
        const m = /[#?&]code=([A-Za-z0-9_-]+)/u.exec(parsed.pairingUrl);
        if (m?.[1]) pairingCode = m[1];
      }
    } catch {
      // fallback to regex matches
    }
  }
  return { port, ...(pairingCode ? { pairingCode } : {}) };
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createTcpServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => {
        if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate local loopback port'));
      });
    });
  });
}

function runSshCommand(args: readonly string[], timeoutMs: number): Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error(`SSH command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 32_768) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

function waitForTcpReady(port: number, timeoutMs: number, isProcessAlive: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const probe = () => {
      if (!isProcessAlive()) {
        reject(new Error('SSH tunnel process exited before port forwarding became ready'));
        return;
      }
      const sock = connectTcp({ host: '127.0.0.1', port });
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) {
          reject(new Error(`SSH port forward 127.0.0.1:${port} timed out`));
          return;
        }
        const t = setTimeout(probe, 200);
        t.unref?.();
      });
    };
    probe();
  });
}

export class SshRemoteTunnelManager {
  private readonly tunnels = new Map<string, ActiveSshTunnel>();

  get(envId: string): ActiveSshTunnel | undefined {
    return this.tunnels.get(envId);
  }

  close(envId: string): void {
    const existing = this.tunnels.get(envId);
    if (!existing) return;
    this.tunnels.delete(envId);
    existing.close();
  }

  closeAll(): void {
    for (const tunnel of this.tunnels.values()) {
      tunnel.close();
    }
    this.tunnels.clear();
  }

  async connect(envId: string, ssh: CloudSshConfig, onClosed?: () => void): Promise<ActiveSshTunnel> {
    this.close(envId);
    const target = buildSshTarget(ssh);
    const baseArgs = buildSshBaseArgs(ssh);
    const fallbackPort = ssh.remotePort && ssh.remotePort > 0 ? ssh.remotePort : DEFAULT_REMOTE_PORT;

    // 1. 远端自举（若远端未部署 sidecar 则提示，若已在监听则直接读取端口与配对码）
    const bootRes = await runSshCommand(
      [...baseArgs, '--', target, buildRemoteBootstrapCommand(ssh)],
      BOOTSTRAP_TIMEOUT_MS,
    );
    const parsed = parseRemoteBootstrapOutput(bootRes.stdout, fallbackPort);
    if (parsed.error && bootRes.code !== 0) {
      throw new Error(parsed.error);
    }
    if (parsed.error?.startsWith('SIDECAR_MISSING:')) {
      const missingPath = parsed.error.slice('SIDECAR_MISSING:'.length);
      throw new Error(
        `Remote Halo sidecar not found at ${missingPath}. Upload sidecar.cjs there or configure Sidecar Path.`,
      );
    }
    if (parsed.error === 'NODE_MISSING') {
      throw new Error('Node.js (>= 20) is required on the remote SSH host.');
    }

    // 2. 建立本地回环端口转发 `ssh -N -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>`
    const localPort = await allocateLoopbackPort();
    const forwardArgs = [
      ...baseArgs,
      '-N',
      '-o',
      'ExitOnForwardFailure=yes',
      '-L',
      `127.0.0.1:${localPort}:127.0.0.1:${parsed.port}`,
      '--',
      target,
    ];
    let alive = true;
    const child: ChildProcess = spawn('ssh', forwardArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrTail = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-500);
    });
    child.once('error', () => {
      alive = false;
      if (this.tunnels.get(envId)?.localPort === localPort) {
        this.tunnels.delete(envId);
        onClosed?.();
      }
    });
    child.once('exit', () => {
      alive = false;
      if (this.tunnels.get(envId)?.localPort === localPort) {
        this.tunnels.delete(envId);
        onClosed?.();
      }
    });

    try {
      await waitForTcpReady(localPort, TUNNEL_READY_TIMEOUT_MS, () => alive);
    } catch (err) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      const suffix = stderrTail.trim() ? ` (${stderrTail.trim()})` : '';
      throw new Error(`${err instanceof Error ? err.message : String(err)}${suffix}`);
    }

    const tunnel: ActiveSshTunnel = {
      envId,
      localPort,
      remotePort: parsed.port,
      localEndpointUrl: `http://127.0.0.1:${localPort}`,
      ...(parsed.pairingCode ? { pairingCode: parsed.pairingCode } : {}),
      close: () => {
        alive = false;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      },
    };
    this.tunnels.set(envId, tunnel);
    return tunnel;
  }
}
