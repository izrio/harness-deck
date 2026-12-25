/**
 * 无头远程服务（`halo serve`）的系统服务单元生成器与终端二维码渲染器（F8）。
 *
 * - systemd user unit: `~/.config/systemd/user/halo-server.service`
 * - macOS launchd plist: `~/Library/LaunchAgents/com.halo.server.plist`
 * - `renderAsciiQrHint(url)`: 零外部依赖生成紧凑 Unicode 半块二维码（超出 V10 容量时优雅降级为线框横幅）。
 */
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ServiceTemplateOptions {
  readonly nodePath?: string;
  readonly cliPath: string;
  readonly workspace: string;
  readonly host?: string;
  readonly port?: number;
  readonly configDir?: string;
  readonly relayUrl?: string;
  readonly relayToken?: string;
  readonly relayTunnelId?: string;
  readonly publicUrl?: string;
  readonly tunnel?: 'none' | 'quick' | 'tailscale' | 'relay';
  readonly scope?: 'read-only' | 'operate' | 'owner';
  readonly env?: Readonly<Record<string, string>>;
}

export interface ServiceInstallResult {
  readonly ok: boolean;
  readonly unitPath: string;
  readonly activated: boolean;
  readonly manualCommands: readonly string[];
  readonly error?: string;
}

export type ServiceCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<{ readonly exitCode: number; readonly stderr: string }>;

function defaultCommandRunner(
  command: string,
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exitCode: number, stderr: string): void => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, stderr });
    };
    const child = execFile(
      command,
      [...args],
      {
        timeout: 5_000,
        windowsHide: true,
      },
      (err, _stdout, stderr) => {
        if (!err) {
          finish(0, '');
          return;
        }
        const code = typeof (err as NodeJS.ErrnoException).code === 'number'
          ? (err as NodeJS.ErrnoException).code as unknown as number
          : 1;
        finish(code, String(stderr || err.message || 'command failed').trim());
      },
    );
    child.stdin?.end();
    child.unref?.();
    const timer = setTimeout(() => {
      child.kill();
      finish(1, 'command timed out');
    }, 5_500);
    timer.unref?.();
    child.once('close', () => clearTimeout(timer));
  });
}

function quoteSystemdValue(value: string): string {
  const escaped = value
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/%/gu, '%%')
    .replace(/\$/gu, '$$$$');
  return `"${escaped}"`;
}

function quoteSystemdArg(arg: string): string {
  if (/^[a-zA-Z0-9._/:=-]+$/u.test(arg)) return arg;
  return quoteSystemdValue(arg);
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function buildServeArgs(options: ServiceTemplateOptions): string[] {
  const args: string[] = [options.cliPath, 'serve', '--workspace', options.workspace];
  if (options.host) args.push('--host', options.host);
  if (options.port !== undefined) args.push('--port', String(options.port));
  if (options.configDir) args.push('--config-dir', options.configDir);
  if (options.tunnel) args.push('--tunnel', options.tunnel);
  if (options.relayUrl) args.push('--relay-url', options.relayUrl);
  if (options.relayTunnelId) args.push('--relay-tunnel-id', options.relayTunnelId);
  if (options.publicUrl) args.push('--public-url', options.publicUrl);
  if (options.scope) args.push('--scope', options.scope);
  return args;
}

/** 渲染 Linux systemd user unit（`~/.config/systemd/user/halo-server.service`）。 */
export function renderSystemdUserUnit(options: ServiceTemplateOptions): string {
  const nodeBin = options.nodePath?.trim() || process.execPath;
  const execParts = [nodeBin, ...buildServeArgs(options)].map(quoteSystemdArg);
  const envLines: string[] = ['Environment=NODE_ENV=production'];
  if (options.relayToken) {
    envLines.push(`Environment=${quoteSystemdValue(`HALO_RELAY_TOKEN=${options.relayToken}`)}`);
  }
  if (options.env) {
    for (const [k, v] of Object.entries(options.env)) {
      if (k === 'NODE_ENV') continue;
      envLines.push(`Environment=${quoteSystemdValue(`${k}=${v}`)}`);
    }
  }

  return [
    '[Unit]',
    'Description=Halo Headless Remote Server',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${options.workspace.replace(/%/gu, '%%')}`,
    ...envLines,
    `ExecStart=${execParts.join(' ')}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** 渲染 macOS launchd plist（`~/Library/LaunchAgents/com.halo.server.plist`）。 */
export function renderLaunchdPlist(options: ServiceTemplateOptions): string {
  const nodeBin = options.nodePath?.trim() || process.execPath;
  const programArgs = [nodeBin, ...buildServeArgs(options)];
  const envMap: Record<string, string> = {
    NODE_ENV: 'production',
    ...(options.relayToken ? { HALO_RELAY_TOKEN: options.relayToken } : {}),
    ...(options.env ?? {}),
  };

  const argsXml = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join('\n');
  const envXml = Object.entries(envMap)
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    '  <string>com.halo.server</string>',
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(options.workspace)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function systemdUserUnitPath(homeDir: string = homedir()): string {
  return join(homeDir, '.config', 'systemd', 'user', 'halo-server.service');
}

export function launchdPlistPath(homeDir: string = homedir()): string {
  return join(homeDir, 'Library', 'LaunchAgents', 'com.halo.server.plist');
}

/** 写入 systemd user unit，并在 systemd 用户总线可用时尝试启用；不可用时优雅返回手动命令。 */
export async function installSystemdUserUnit(
  options: ServiceTemplateOptions,
  deps: { readonly homeDir?: string; readonly runCommand?: ServiceCommandRunner } = {},
): Promise<ServiceInstallResult> {
  const unitPath = systemdUserUnitPath(deps.homeDir);
  const manualCommands = [
    'systemctl --user daemon-reload',
    'systemctl --user enable --now halo-server.service',
  ] as const;

  const content = renderSystemdUserUnit(options);
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(unitPath, content, { encoding: 'utf8', mode: 0o600 });

  const run = deps.runCommand ?? defaultCommandRunner;
  const reload = await run('systemctl', ['--user', 'daemon-reload']);
  if (reload.exitCode !== 0) {
    return {
      ok: true,
      unitPath,
      activated: false,
      manualCommands,
      error: reload.stderr || 'systemctl --user daemon-reload unavailable',
    };
  }
  const enable = await run('systemctl', ['--user', 'enable', '--now', 'halo-server.service']);
  if (enable.exitCode !== 0) {
    return {
      ok: true,
      unitPath,
      activated: false,
      manualCommands,
      error: enable.stderr || 'systemctl --user enable --now unavailable',
    };
  }
  return {
    ok: true,
    unitPath,
    activated: true,
    manualCommands,
  };
}

/** 写入 macOS launchd plist，并尝试 `launchctl load -w`；不可用时优雅返回手动命令。 */
export async function installLaunchdPlist(
  options: ServiceTemplateOptions,
  deps: { readonly homeDir?: string; readonly runCommand?: ServiceCommandRunner } = {},
): Promise<ServiceInstallResult> {
  const plistPath = launchdPlistPath(deps.homeDir);
  const manualCommands = [`launchctl load -w "${plistPath}"`] as const;

  const content = renderLaunchdPlist(options);
  await mkdir(dirname(plistPath), { recursive: true });
  await writeFile(plistPath, content, { encoding: 'utf8', mode: 0o600 });

  const run = deps.runCommand ?? defaultCommandRunner;
  const loaded = await run('launchctl', ['load', '-w', plistPath]);
  if (loaded.exitCode !== 0) {
    return {
      ok: true,
      unitPath: plistPath,
      activated: false,
      manualCommands,
      error: loaded.stderr || 'launchctl unavailable',
    };
  }
  return {
    ok: true,
    unitPath: plistPath,
    activated: true,
    manualCommands,
  };
}

// ---------------------------------------------------------------------------
// 紧凑零依赖 QR Code Unicode 半块渲染器（ISO/IEC 18004 ECC-L V1–V10）
// ---------------------------------------------------------------------------

interface QrVersionSpec {
  readonly version: number;
  readonly dataBytes: number;
  readonly ecPerBlock: number;
  readonly group1Blocks: number;
  readonly group1DataBytes: number;
  readonly group2Blocks: number;
  readonly group2DataBytes: number;
  readonly alignmentCenters: readonly number[];
}

const QR_VERSIONS: readonly QrVersionSpec[] = [
  { version: 1, dataBytes: 19, ecPerBlock: 7, group1Blocks: 1, group1DataBytes: 19, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [] },
  { version: 2, dataBytes: 34, ecPerBlock: 10, group1Blocks: 1, group1DataBytes: 34, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 18] },
  { version: 3, dataBytes: 55, ecPerBlock: 15, group1Blocks: 1, group1DataBytes: 55, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 22] },
  { version: 4, dataBytes: 80, ecPerBlock: 20, group1Blocks: 1, group1DataBytes: 80, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 26] },
  { version: 5, dataBytes: 108, ecPerBlock: 26, group1Blocks: 1, group1DataBytes: 108, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 30] },
  { version: 6, dataBytes: 136, ecPerBlock: 18, group1Blocks: 2, group1DataBytes: 68, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 34] },
  { version: 7, dataBytes: 156, ecPerBlock: 20, group1Blocks: 2, group1DataBytes: 78, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 22, 38] },
  { version: 8, dataBytes: 194, ecPerBlock: 24, group1Blocks: 2, group1DataBytes: 97, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 24, 42] },
  { version: 9, dataBytes: 232, ecPerBlock: 30, group1Blocks: 2, group1DataBytes: 116, group2Blocks: 0, group2DataBytes: 0, alignmentCenters: [6, 26, 46] },
  { version: 10, dataBytes: 274, ecPerBlock: 18, group1Blocks: 2, group1DataBytes: 68, group2Blocks: 2, group2DataBytes: 69, alignmentCenters: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  let gen = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Uint8Array(gen.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j += 1) {
      next[j]! ^= gen[j]!;
      next[j + 1]! ^= gfMul(gen[j]!, factor);
    }
    gen = next;
  }
  const res = new Uint8Array(ecCount);
  for (const byte of data) {
    const factor = byte ^ res[0]!;
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j += 1) {
      res[j]! ^= gfMul(gen[j + 1]!, factor);
    }
  }
  return res;
}

function pushBits(bits: number[], value: number, len: number): void {
  for (let i = len - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
}

function encodeQrModules(text: string): boolean[][] | undefined {
  const bytes = new TextEncoder().encode(text);
  const spec = QR_VERSIONS.find((s) => bytes.length + (s.version >= 10 ? 3 : 2) <= s.dataBytes);
  if (!spec) return undefined;

  const bits: number[] = [];
  pushBits(bits, 0b0100, 4);
  pushBits(bits, bytes.length, spec.version >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(bits, b, 8);
  const capacityBits = spec.dataBytes * 8;
  pushBits(bits, 0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) val = (val << 1) | (bits[i + b] ?? 0);
    data.push(val);
  }
  const pad = [0xec, 0x11];
  for (let i = 0; data.length < spec.dataBytes; i += 1) data.push(pad[i % 2]!);

  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.group1Blocks; i += 1) {
    const block = Uint8Array.from(data.slice(offset, offset + spec.group1DataBytes));
    offset += spec.group1DataBytes;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }
  for (let i = 0; i < spec.group2Blocks; i += 1) {
    const block = Uint8Array.from(data.slice(offset, offset + spec.group2DataBytes));
    offset += spec.group2DataBytes;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, spec.ecPerBlock));
  }
  const codewords: number[] = [];
  const maxData = Math.max(spec.group1DataBytes, spec.group2DataBytes);
  for (let i = 0; i < maxData; i += 1) {
    for (const block of dataBlocks) if (i < block.length) codewords.push(block[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ecc of eccBlocks) codewords.push(ecc[i]!);
  }

  const size = spec.version * 4 + 17;
  const modules = Array.from({ length: size }, () => Array<number>(size).fill(0));
  const isFn = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const placeFinder = (row: number, col: number): void => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const r = row + dy;
        const c = col + dx;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const on =
          dy >= 0 &&
          dy <= 6 &&
          dx >= 0 &&
          dx <= 6 &&
          (dy === 0 || dy === 6 || dx === 0 || dx === 6 || (dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4));
        modules[r]![c] = on ? 1 : 0;
        isFn[r]![c] = true;
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i += 1) {
    const bit = i % 2 === 0 ? 1 : 0;
    modules[6]![i] = bit;
    isFn[6]![i] = true;
    modules[i]![6] = bit;
    isFn[i]![6] = true;
  }

  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          modules[r + dy]![c + dx] = Math.max(Math.abs(dy), Math.abs(dx)) !== 1 ? 1 : 0;
          isFn[r + dy]![c + dx] = true;
        }
      }
    }
  }

  const drawFormat = (grid: number[][], mask: number): void => {
    const fmtData = (0b01 << 3) | mask;
    let rem = fmtData << 10;
    for (let i = 4; i >= 0; i -= 1) if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i;
    const fmtBits = ((fmtData << 10) | rem) ^ 0x5412;
    for (let i = 0; i < 6; i += 1) {
      grid[8]![i] = (fmtBits >>> (14 - i)) & 1;
      isFn[8]![i] = true;
    }
    grid[8]![7] = (fmtBits >>> 8) & 1;
    isFn[8]![7] = true;
    grid[8]![8] = (fmtBits >>> 7) & 1;
    isFn[8]![8] = true;
    grid[7]![8] = (fmtBits >>> 6) & 1;
    isFn[7]![8] = true;
    for (let row = 5; row >= 0; row -= 1) {
      grid[row]![8] = (fmtBits >>> row) & 1;
      isFn[row]![8] = true;
    }
    for (let i = 0; i < 7; i += 1) {
      grid[size - 1 - i]![8] = (fmtBits >>> (14 - i)) & 1;
      isFn[size - 1 - i]![8] = true;
    }
    grid[size - 8]![8] = 1;
    isFn[size - 8]![8] = true;
    for (let i = 0; i < 8; i += 1) {
      grid[8]![size - 8 + i] = (fmtBits >>> (7 - i)) & 1;
      isFn[8]![size - 8 + i] = true;
    }
  };

  drawFormat(modules, 0);
  if (spec.version >= 7) {
    let rem = spec.version << 12;
    for (let i = 5; i >= 0; i -= 1) if ((rem >>> (i + 12)) & 1) rem ^= 0x1f25 << i;
    const vBits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const bit = (vBits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      modules[a]![b] = bit;
      isFn[a]![b] = true;
      modules[b]![a] = bit;
      isFn[b]![a] = true;
    }
  }

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = right - dx;
        if (isFn[r]![c]) continue;
        modules[r]![c] = bitIdx < totalBits ? (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1 : 0;
        bitIdx += 1;
      }
    }
    upward = !upward;
  }

  // Mask 0 keeps encoder compact and deterministic while remaining fully spec-compliant.
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFn[r]![c] && (r + c) % 2 === 0) {
        modules[r]![c] = modules[r]![c]! ^ 1;
      }
    }
  }
  drawFormat(modules, 0);
  return modules.map((row) => row.map((v) => v === 1));
}

function renderFramedBanner(url: string): string {
  const label = `Pair URL: ${url}`;
  const width = Math.max(label.length + 2, 24);
  const border = '─'.repeat(width);
  return [`┌${border}┐`, `│ ${label.padEnd(width - 2)} │`, `└${border}┘`].join('\n');
}

/** 渲染紧凑终端 QR 二维码（Unicode 半块）；若 URL 超长则降级为线框配对横幅。 */
export function renderAsciiQrHint(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const matrix = encodeQrModules(trimmed);
  if (!matrix) return renderFramedBanner(trimmed);

  const quiet = 1;
  const size = matrix.length;
  const total = size + quiet * 2;
  const at = (r: number, c: number): boolean => {
    const mr = r - quiet;
    const mc = c - quiet;
    if (mr < 0 || mc < 0 || mr >= size || mc >= size) return false;
    return matrix[mr]![mc]!;
  };

  const lines: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c += 1) {
      const top = at(r, c);
      const bottom = r + 1 < total ? at(r + 1, c) : false;
      if (top && bottom) line += '█';
      else if (top) line += '▀';
      else if (bottom) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
