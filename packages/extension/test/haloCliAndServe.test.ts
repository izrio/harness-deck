import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCliInstallStatus,
  installHaloCli,
  resolveBuiltCliPath,
  uninstallHaloCli,
} from '../src/cli/cliInstaller.ts';
import {
  ControlPlaneServer,
  readRuntimeDiscovery,
  type ControlPlaneHandlers,
  type CreateSessionInput,
  type CreateWorktreeInput,
  type OpenBrowserInput,
  type RemoveWorktreeInput,
  type ScreenshotBrowserInput,
  type SendSessionMessageInput,
  type SendTerminalInput,
  type WebhookDispatchInput,
} from '../src/cli/controlPlaneServer.ts';
import { runHaloCli, type HeadlessServeCliOptions } from '../src/cli/haloCli.ts';
import {
  installLaunchdPlist,
  installSystemdUserUnit,
  renderAsciiQrHint,
  renderLaunchdPlist,
  renderSystemdUserUnit,
} from '../src/cli/serviceTemplates.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

interface RecordedCalls {
  createWorktree: CreateWorktreeInput[];
  removeWorktree: RemoveWorktreeInput[];
  createSession: CreateSessionInput[];
  sendSession: Array<{ id: string; input: SendSessionMessageInput }>;
  sendTerminal: Array<{ id: string; input: SendTerminalInput }>;
  openBrowser: OpenBrowserInput[];
  screenshotBrowser: ScreenshotBrowserInput[];
  webhooks: Array<{ ruleId: string; input: WebhookDispatchInput }>;
  gitHooks: Array<{ hookEvent: string; repoPath?: string; branch?: string; summary?: string }>;
}

function makeMockHandlers(): { handlers: ControlPlaneHandlers; calls: RecordedCalls } {
  const calls: RecordedCalls = {
    createWorktree: [],
    removeWorktree: [],
    createSession: [],
    sendSession: [],
    sendTerminal: [],
    openBrowser: [],
    screenshotBrowser: [],
    webhooks: [],
    gitHooks: [],
  };
  const fakePngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

  const handlers: ControlPlaneHandlers = {
    getStatus: () => ({ running: true, activeBackend: 'claude', ports: [5173] }),
    listWorktrees: () => [{ path: '/repo', branch: 'main', portOffset: 0 }],
    createWorktree: (input) => {
      calls.createWorktree.push(input);
      return { path: '/repo-wt', branch: input.branch ?? 'feat/auto' };
    },
    removeWorktree: (input) => {
      calls.removeWorktree.push(input);
      return { removed: true, path: input.path, force: Boolean(input.force) };
    },
    listSessions: () => [{ id: 's1', title: 'Main chat', active: true }],
    createSession: (input) => {
      calls.createSession.push(input);
      return { id: 's2', backendId: input.backendId ?? 'claude' };
    },
    sendSessionMessage: (id, input) => {
      calls.sendSession.push({ id, input });
      return { sent: true, id, length: input.text.length };
    },
    listTerminals: () => [{ id: 't1', title: 'dev server' }],
    sendTerminalInput: (id, input) => {
      calls.sendTerminal.push({ id, input });
      return { sent: true, id, appendNewline: input.appendNewline };
    },
    openBrowser: (input) => {
      calls.openBrowser.push(input);
      return { opened: true, url: input.url, tabId: input.tabId ?? 'browser' };
    },
    screenshotBrowser: (input) => {
      calls.screenshotBrowser.push(input);
      return { tabId: input.tabId ?? 'browser', base64: fakePngBase64, written: false };
    },
    dispatchWebhook: (ruleId, input) => {
      calls.webhooks.push({ ruleId, input });
      return { ok: true, accepted: true, triggeredRules: [ruleId] };
    },
    dispatchGitHook: (input) => {
      calls.gitHooks.push(input);
      return { matched: 1, triggeredRuleIds: ['gh-1'], skippedRuleIds: [] };
    },
  };

  return { handlers, calls };
}

describe('ControlPlaneServer & halo CLI', () => {
  it('writes 0o600 discovery file, enforces bearer auth, handles webhooks, and cleans up only own pid', async () => {
    const dir = await makeTempDir('halo-cp-');
    const discoveryFile = join(dir, 'runtime.json');
    const { handlers, calls } = makeMockHandlers();

    const server = new ControlPlaneServer(handlers, {
      discoveryFile,
      workspacePath: '/workspace/demo',
      hostKind: 'vscode',
    });
    const discovery = await server.start();

    try {
      expect(discovery.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
      expect(discovery.token).toHaveLength(64);
      expect(discovery.pid).toBe(process.pid);

      if (process.platform !== 'win32') {
        const info = await stat(discoveryFile);
        expect(info.mode & 0o777).toBe(0o600);
      }

      const loaded = await readRuntimeDiscovery(discoveryFile);
      expect(loaded).toEqual(discovery);

      // Missing token -> 401
      const noAuth = await fetch(`${discovery.url}/v1/status`);
      expect(noAuth.status).toBe(401);

      // Wrong token -> 401
      const badAuth = await fetch(`${discovery.url}/v1/status`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(badAuth.status).toBe(401);

      // Unauthenticated webhook without signature -> 401
      const unauthWebhook = await fetch(`${discovery.url}/v1/webhooks/rule-1`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'push' }),
      });
      expect(unauthWebhook.status).toBe(401);

      // Webhook with HMAC header allowed through to handler
      const hmacWebhook = await fetch(`${discovery.url}/v1/webhooks/rule-1`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Hub-Signature-256': 'sha256=deadbeef',
        },
        body: JSON.stringify({ action: 'opened' }),
      });
      expect(hmacWebhook.status).toBe(200);
      expect(calls.webhooks).toHaveLength(1);
      expect(calls.webhooks[0]?.ruleId).toBe('rule-1');
      expect(calls.webhooks[0]?.input.authenticatedByBearer).toBe(false);
      expect(calls.webhooks[0]?.input.headers['x-hub-signature-256']).toBe('sha256=deadbeef');

      // Overwrite discovery pid to simulate another process owning the file
      await writeFile(discoveryFile, JSON.stringify({ ...discovery, pid: process.pid + 99999 }), 'utf8');
    } finally {
      await server.dispose();
    }

    // Should NOT delete discovery file owned by a different PID
    const surviving = await readRuntimeDiscovery(discoveryFile);
    expect(surviving?.pid).toBe(process.pid + 99999);
  });

  it('removes discovery file on dispose when owned by current pid', async () => {
    const dir = await makeTempDir('halo-cp-own-');
    const discoveryFile = join(dir, 'runtime.json');
    const { handlers } = makeMockHandlers();
    const server = new ControlPlaneServer(handlers, { discoveryFile });
    await server.start();
    expect(await readRuntimeDiscovery(discoveryFile)).toBeDefined();
    await server.dispose();
    expect(await readRuntimeDiscovery(discoveryFile)).toBeUndefined();
  });

  it('executes all CLI subcommands with --json against live loopback server', async () => {
    const dir = await makeTempDir('halo-cli-e2e-');
    const discoveryFile = join(dir, 'runtime.json');
    const screenshotPath = join(dir, 'shot.png');
    const { handlers, calls } = makeMockHandlers();
    const server = new ControlPlaneServer(handlers, { discoveryFile });
    const discovery = await server.start();

    const invoke = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runHaloCli(['--discovery', discoveryFile, '--json', ...args], {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });
      return {
        code,
        stdout: out.join('\n'),
        stderr: err.join('\n'),
      };
    };

    try {
      // status
      const status = await invoke(['status']);
      expect(status.code).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({ ok: true, data: { running: true, activeBackend: 'claude' } });

      // worktree list / create / remove
      const wtList = await invoke(['worktree', 'list']);
      expect(wtList.code).toBe(0);
      expect(JSON.parse(wtList.stdout).data).toHaveLength(1);

      const wtCreate = await invoke(['worktree', 'create', '--branch', 'feat/cli', '--issue', '#42', '--path', '/repo']);
      expect(wtCreate.code).toBe(0);
      expect(calls.createWorktree[0]).toEqual({ branch: 'feat/cli', issue: '#42', path: '/repo' });

      const wtRm = await invoke(['worktree', 'remove', '/repo-wt', '--force']);
      expect(wtRm.code).toBe(0);
      expect(calls.removeWorktree[0]).toEqual({ path: '/repo-wt', force: true });

      // session list / new / send
      const sessList = await invoke(['session', 'list']);
      expect(sessList.code).toBe(0);
      expect(JSON.parse(sessList.stdout).data[0].id).toBe('s1');

      const sessNew = await invoke(['session', 'new', '--backend', 'claude', '--path', '/repo', '--prompt', 'Fix tests']);
      expect(sessNew.code).toBe(0);
      expect(calls.createSession[0]).toEqual({ backendId: 'claude', projectPath: '/repo', prompt: 'Fix tests' });

      const sessSend = await invoke(['session', 'send', 'active', 'hello', 'world']);
      expect(sessSend.code).toBe(0);
      expect(calls.sendSession[0]).toEqual({ id: 'active', input: { text: 'hello world' } });

      // terminal list / send
      const termList = await invoke(['terminal', 'list']);
      expect(termList.code).toBe(0);
      expect(JSON.parse(termList.stdout).data[0].id).toBe('t1');

      const termSend = await invoke(['terminal', 'send', 't1', 'npm', 'test', '--no-newline']);
      expect(termSend.code).toBe(0);
      expect(calls.sendTerminal[0]).toEqual({ id: 't1', input: { data: 'npm test', appendNewline: false } });

      // browser open / screenshot
      const bOpen = await invoke(['browser', 'open', 'http://127.0.0.1:5173', '--tab', 'b1']);
      expect(bOpen.code).toBe(0);
      expect(calls.openBrowser[0]).toEqual({ url: 'http://127.0.0.1:5173', tabId: 'b1' });

      const bShot = await invoke(['browser', 'screenshot', '--tab', 'b1', '--out', screenshotPath]);
      expect(bShot.code).toBe(0);
      expect(calls.screenshotBrowser[0]).toEqual({ tabId: 'b1', outputPath: screenshotPath });
      const pngBytes = await readFile(screenshotPath);
      expect(pngBytes.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      // git hook dispatch
      const hookRes = await invoke([
        'hook',
        'post-commit',
        '--path',
        '/repo',
        '--branch',
        'main',
        '--summary',
        'feat: demo',
      ]);
      expect(hookRes.code).toBe(0);
      expect(JSON.parse(hookRes.stdout)).toMatchObject({ ok: true, data: { matched: 1, triggeredRuleIds: ['gh-1'] } });
      expect(calls.gitHooks[0]).toEqual({
        hookEvent: 'post-commit',
        repoPath: '/repo',
        branch: 'main',
        summary: 'feat: demo',
      });

      // Invalid token returns non-zero & structured stderr JSON
      const errOut: string[] = [];
      const badCode = await runHaloCli(['--url', discovery.url, '--token', 'bad', '--json', 'status'], {
        stdout: () => undefined,
        stderr: (line) => errOut.push(line),
      });
      expect(badCode).toBe(1);
      expect(JSON.parse(errOut.join('\n'))).toMatchObject({ ok: false, status: 401 });

      // Help flag
      const helpOut: string[] = [];
      const helpCode = await runHaloCli(['--help'], { stdout: (line) => helpOut.push(line) });
      expect(helpCode).toBe(0);
      expect(helpOut.join('\n')).toContain('Usage: halo');
    } finally {
      await server.dispose();
    }
  });

  it('parses halo serve options and delegates cleanly', async () => {
    let received: HeadlessServeCliOptions | undefined;
    const code = await runHaloCli(
      [
        'serve',
        '--host',
        '0.0.0.0',
        '--port',
        '5055',
        '--workspace',
        '/tmp/my-repo',
        '--config-dir',
        '/tmp/halo-cfg',
        '--token',
        'secret-123',
        '--tunnel',
        'relay',
        '--relay-url',
        'https://relay.example.com',
        '--relay-token',
        'rtok',
        '--scope',
        'owner',
        '--json',
      ],
      {
        runServe: async (opts) => {
          received = opts;
          return 0;
        },
      },
    );
    expect(code).toBe(0);
    expect(received).toMatchObject({
      host: '0.0.0.0',
      port: 5055,
      workspace: '/tmp/my-repo',
      configDir: '/tmp/halo-cfg',
      token: 'secret-123',
      tunnel: 'relay',
      relayUrl: 'https://relay.example.com',
      relayToken: 'rtok',
      scope: 'owner',
      json: true,
    });
  });
});

describe('serviceTemplates', () => {
  it('renders systemd user unit with quoting, restart policy, and env token', () => {
    const unit = renderSystemdUserUnit({
      nodePath: '/usr/bin/node',
      cliPath: '/opt/halo app/dist/halo-cli.mjs',
      workspace: '/home/dev/my project',
      host: '0.0.0.0',
      port: 4127,
      configDir: '/home/dev/.halo/server',
      relayUrl: 'https://relay.example.com',
      relayToken: 'tok%with$chars',
      tunnel: 'relay',
    });

    expect(unit).toContain('[Service]');
    expect(unit).toContain('Restart=on-failure');
    expect(unit).toContain('RestartSec=5');
    expect(unit).toContain('Environment=NODE_ENV=production');
    expect(unit).toContain('Environment="HALO_RELAY_TOKEN=tok%%with$$chars"');
    expect(unit).toContain('"/opt/halo app/dist/halo-cli.mjs"');
    expect(unit).toContain('"/home/dev/my project"');
    expect(unit).not.toContain('--relay-token');
    expect(unit).toContain('WantedBy=default.target');
  });

  it('renders launchd plist with com.halo.server, RunAtLoad, KeepAlive, and XML escaping', () => {
    const plist = renderLaunchdPlist({
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/Users/dev/halo-cli.mjs',
      workspace: '/Users/dev/R&D <app>',
      port: 4200,
      relayToken: 'a&b<c>',
    });

    expect(plist).toContain('<string>com.halo.server</string>');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(plist).toContain('R&amp;D &lt;app&gt;');
    expect(plist).toContain('<string>a&amp;b&lt;c&gt;</string>');
    expect(plist).toContain('<key>NODE_ENV</key>\n    <string>production</string>');
  });

  it('installs systemd/launchd files gracefully when init bus is unavailable', async () => {
    const home = await makeTempDir('halo-svc-home-');
    const failingRunner = vi.fn(async () => ({ exitCode: 1, stderr: 'bus unavailable' }));

    const sysResult = await installSystemdUserUnit(
      { cliPath: '/opt/halo-cli.mjs', workspace: '/repo' },
      { homeDir: home, runCommand: failingRunner },
    );
    expect(sysResult.ok).toBe(true);
    expect(sysResult.activated).toBe(false);
    expect(sysResult.manualCommands).toContain('systemctl --user enable --now halo-server.service');
    const sysContent = await readFile(sysResult.unitPath, 'utf8');
    expect(sysContent).toContain('Restart=on-failure');

    const macResult = await installLaunchdPlist(
      { cliPath: '/opt/halo-cli.mjs', workspace: '/repo' },
      { homeDir: home, runCommand: failingRunner },
    );
    expect(macResult.ok).toBe(true);
    expect(macResult.activated).toBe(false);
    expect(macResult.manualCommands[0]).toContain('launchctl load -w');
    const plistContent = await readFile(macResult.unitPath, 'utf8');
    expect(plistContent).toContain('com.halo.server');
  });

  it('renders deterministic compact QR block and falls back to banner on very long URLs', () => {
    const url = 'http://127.0.0.1:4127/pair#code=ABC123';
    const qr1 = renderAsciiQrHint(url);
    const qr2 = renderAsciiQrHint(url);
    expect(qr1).toBe(qr2);
    expect(qr1).toMatch(/[█▀▄]/u);

    const longUrl = `https://example.com/pair#${'x'.repeat(400)}`;
    const banner = renderAsciiQrHint(longUrl);
    expect(banner).toContain('Pair URL:');
    expect(banner).toContain(longUrl);
  });
});

describe('cliInstaller', () => {
  it('installs, reports WSL-safe PATH status, and uninstalls on Unix/WSL2', async () => {
    const home = await makeTempDir('halo-inst-home-');
    const extDir = await makeTempDir('halo-inst-ext-');
    await mkdir(join(extDir, 'dist'), { recursive: true });
    const builtCli = join(extDir, 'dist', 'halo-cli.mjs');
    await writeFile(builtCli, '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');
    await chmod(builtCli, 0o755);

    expect(resolveBuiltCliPath(extDir)).toBe(builtCli);

    const before = await getCliInstallStatus({
      extensionDir: extDir,
      homeDir: home,
      envPath: '/mnt/c/Windows/System32:/usr/local/bin',
      platform: 'linux',
      isWsl: true,
    });
    expect(before.installed).toBe(false);
    expect(before.onPath).toBe(false);
    expect(before.isWsl).toBe(true);
    expect(before.cliScriptPath).toBe(builtCli);
    expect(before.hint).toContain('.local/bin');

    const localBin = join(home, '.local', 'bin');
    const installed = await installHaloCli({
      extensionDir: extDir,
      homeDir: home,
      envPath: `/mnt/c/Users/dev/bin:${localBin}`,
      platform: 'linux',
      isWsl: true,
      version: '0.32.0',
    });
    expect(installed.installed).toBe(true);
    expect(installed.onPath).toBe(true);
    expect(installed.version).toBe('0.32.0');
    expect(installed.installPath).toBe(join(localBin, 'halo'));

    const wrapper = await readFile(installed.installPath!, 'utf8');
    expect(wrapper).toContain('#!/usr/bin/env sh');
    expect(wrapper).toContain(builtCli);

    if (process.platform !== 'win32') {
      const info = await stat(installed.installPath!);
      expect((info.mode & 0o111) !== 0).toBe(true);
    }

    // WSL2 ignores Windows /mnt/* PATH entries even if matching string form
    const wslExcluded = await getCliInstallStatus({
      extensionDir: extDir,
      homeDir: '/mnt/c/Users/dev',
      envPath: '/mnt/c/Users/dev/.local/bin',
      platform: 'linux',
      isWsl: true,
    });
    expect(wslExcluded.onPath).toBe(false);

    const removed = await uninstallHaloCli({
      extensionDir: extDir,
      homeDir: home,
      envPath: localBin,
      platform: 'linux',
      isWsl: true,
    });
    expect(removed.installed).toBe(false);
  });

  it('writes Windows halo.cmd wrapper and reports error when built CLI is missing', async () => {
    const home = await makeTempDir('halo-win-home-');
    const extDir = await makeTempDir('halo-win-ext-');
    const emptyExtDir = await makeTempDir('halo-empty-ext-');
    await mkdir(join(extDir, 'dist'), { recursive: true });
    await writeFile(join(extDir, 'dist', 'halo-cli.mjs'), 'export {};\n', 'utf8');

    const localAppData = join(home, 'LocalAppData');
    const installed = await installHaloCli({
      extensionDir: extDir,
      homeDir: home,
      localAppData,
      envPath: `${join(localAppData, 'Halo', 'bin')};C:\\Windows\\System32`,
      platform: 'win32',
    });
    expect(installed.installed).toBe(true);
    expect(installed.onPath).toBe(true);
    expect(installed.platform).toBe('win32');
    expect(installed.installPath).toBe(join(localAppData, 'Halo', 'bin', 'halo.cmd'));
    const cmdContent = await readFile(installed.installPath!, 'utf8');
    expect(cmdContent).toContain('@echo off');
    expect(cmdContent).toContain('halo-cli.mjs');

    const missing = await installHaloCli({
      extensionDir: emptyExtDir,
      homeDir: home,
      platform: 'linux',
      envPath: '/usr/bin',
    });
    expect(missing.installed).toBe(false);
    expect(missing.error).toContain('halo-cli.mjs');
  });
});
