import assert from 'node:assert/strict';
import { watch } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, vi } from 'vitest';
import type { AccountLoginProgress } from '@harness-deck/shared';
import {
  AccountAuthFlowManager,
  buildTerminalEnvPrefix,
  detectAuthCodePrompt,
  type AccountLoginHostDeps,
} from '../src/accounts/AccountAuthFlow.ts';
import { accountSlotSecretKey, systemAccountId } from '../src/accounts/AccountStore.ts';
import { antigravityAccountIsolationPaths, codebuddyAuthDir } from '../src/accounts/AccountIsolation.ts';
import { inspectOfficialAccount } from '../src/accounts/AccountInspector.ts';
import type { SecretStore } from '../src/host/HostPlatform.ts';

function memorySecrets(): SecretStore & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: async (key) => map.get(key),
    store: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    },
    onDidChange: () => () => undefined,
  };
}

/** 模拟 `agy acp --login`：打印授权链接后等待粘贴授权码，校验通过即写入凭据文件。 */
const FAKE_AGY = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
let geminiDir = path.join(process.env.HOME || '', '.gemini');
let appDataDir = 'antigravity-cli';
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === '--gemini-dir' && process.argv[i + 1]) {
    geminiDir = process.argv[++i];
  } else if (process.argv[i] === '--app-data-dir' && process.argv[i + 1]) {
    appDataDir = process.argv[++i];
  }
}
process.stdout.write('Open this link in a browser to log in with Google:\\n\\n  https://accounts.google.com/o/oauth2/auth?client_id=x&state=y\\n\\n');
process.stdout.write('Then paste the authorization code, or the full URL of the page you land on, and press Enter:\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const nl = buf.indexOf('\\n');
  if (nl < 0) return;
  const code = buf.slice(0, nl).trim();
  if (code !== 'good-code') {
    process.stderr.write('Error: invalid authorization code\\n');
    process.exit(1);
  }
  const file = path.join(geminiDir, appDataDir, 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"token":"fresh"}');
  process.exit(0);
});
process.stdin.on('end', () => {
  process.stderr.write('Error: login cancelled: no authorization code was entered\\n');
  process.exit(1);
});
`;

type ProgressListener = (p: AccountLoginProgress | undefined) => void;
const progressListeners = new Set<ProgressListener>();

function waitForFile(filePath: string): Promise<void> {
  return readFile(filePath, 'utf8')
    .then(() => undefined)
    .catch(
      () =>
        new Promise<void>((resolve) => {
          const dir = join(filePath, '..');
          const watcher = watch(dir, () => {
            void readFile(filePath, 'utf8')
              .then(() => {
                watcher.close();
                resolve();
              })
              .catch(() => undefined);
          });
          void readFile(filePath, 'utf8')
            .then(() => {
              watcher.close();
              resolve();
            })
            .catch(() => undefined);
        }),
    );
}

/** 等待登录流程推送满足条件的进度（事件驱动，不使用真实时间轮询）。 */
function waitForProgress(flow: AccountAuthFlowManager, predicate: (p: AccountLoginProgress | undefined) => boolean): Promise<void> {
  if (predicate(flow.progress)) return Promise.resolve();
  return new Promise((resolve) => {
    const listener: ProgressListener = (p) => {
      if (!predicate(p)) return;
      progressListeners.delete(listener);
      resolve();
    };
    progressListeners.add(listener);
  });
}

function makeDeps(root: string, secrets: SecretStore, progress: (AccountLoginProgress | undefined)[]): AccountLoginHostDeps {
  return {
    storageRoot: join(root, 'storage'),
    workspacePath: () => root,
    processEnv: () => ({ HOME: root, PATH: process.env.PATH }),
    settingsGet: <T>(_key: string, def: T) => def,
    secrets,
    openExternal: async () => true,
    runInTerminal: async () => undefined,
    log: () => undefined,
    onProgress: (p) => {
      progress.push(p);
      for (const listener of [...progressListeners]) listener(p);
    },
    onComplete: async () => undefined,
  };
}

describe('AccountAuthFlowManager', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('detects authorization-code prompts from official CLIs', () => {
    assert.equal(
      detectAuthCodePrompt('Then paste the authorization code, or the full URL of the page you land on, and press Enter:'),
      true,
    );
    assert.equal(detectAuthCodePrompt('Enter the auth code:'), true);
    assert.equal(detectAuthCodePrompt('Open this link in a browser to log in with Google:'), false);
  });

  it('clears a finished (failed) login so the dialog can be closed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-'));
    try {
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager(makeDeps(root, memorySecrets(), progress));
      await flow.startLogin({
        backendId: 'antigravity',
        backendName: 'Antigravity',
        accountId: 'acc-missing',
        acpCommand: join(root, 'missing-agy'),
      });
      assert.equal(flow.progress?.phase, 'failed');
      flow.cancel('acc-missing', { dismiss: true });
      assert.equal(flow.progress, undefined);
      assert.equal(progress.at(-1), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'asks for the authorization code and succeeds only after it is submitted',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'hd-auth-'));
      try {
        const script = join(root, 'fake-agy');
        await writeFile(script, FAKE_AGY);
        await chmod(script, 0o755);
        const sysTokenPath = join(root, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
        await mkdir(join(root, '.gemini', 'antigravity-cli'), { recursive: true });
        await writeFile(sysTokenPath, '{"token":"sys-untouched"}', 'utf8');
        const secrets = memorySecrets();
        const progress: (AccountLoginProgress | undefined)[] = [];
        const flow = new AccountAuthFlowManager(makeDeps(root, secrets, progress));
        await flow.startLogin({
          backendId: 'antigravity',
          backendName: 'Antigravity',
          accountId: 'acc-1',
          acpCommand: script,
        });

        await waitForProgress(flow, (p) => p?.needsAuthCode === true);
        assert.equal(flow.progress?.phase, 'waiting-browser');
        assert.match(flow.progress?.authUrl ?? '', /accounts\.google\.com/u);
        assert.equal(progress.some((p) => p?.phase === 'failed' || p?.phase === 'succeeded'), false);

        assert.equal(flow.submitAuthCode('other-account', 'good-code'), false);
        assert.equal(flow.submitAuthCode('acc-1', 'good-code'), true);
        await waitForProgress(flow, (p) => p?.phase === 'succeeded');

        const isolated = antigravityAccountIsolationPaths(join(root, 'storage'), 'antigravity', 'acc-1');
        assert.equal(await secrets.get(accountSlotSecretKey('acc-1')), '{"token":"fresh"}');
        assert.equal(await readFile(isolated.tokenPath, 'utf8'), '{"token":"fresh"}');
        assert.equal(await readFile(sysTokenPath, 'utf8'), '{"token":"sys-untouched"}');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')('reports failure when the submitted code is rejected', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-'));
    try {
      const script = join(root, 'fake-agy');
      await writeFile(script, FAKE_AGY);
      await chmod(script, 0o755);
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager(makeDeps(root, memorySecrets(), progress));
      await flow.startLogin({ backendId: 'antigravity', backendName: 'Antigravity', accountId: 'acc-2', acpCommand: script });
      await waitForProgress(flow, (p) => p?.needsAuthCode === true);
      assert.equal(flow.submitAuthCode('acc-2', 'bad-code'), true);
      await waitForProgress(flow, (p) => p?.phase === 'failed');
      assert.match(flow.progress?.message ?? '', /invalid authorization code/u);
      flow.cancel(undefined, { dismiss: true });
      assert.equal(flow.progress, undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'passes ZCODE_CREDENTIAL_SECRET_FILE to terminal login on headless Linux and detects v2 credentials',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'hd-auth-zcode-'));
      try {
        const fakeBin = join(root, 'fake-zcode');
        await writeFile(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
        await chmod(fakeBin, 0o755);

        vi.useFakeTimers();
        const terminalCalls: Array<{
          readonly commands: readonly string[];
          readonly env?: Readonly<Record<string, string>>;
        }> = [];
        const progress: (AccountLoginProgress | undefined)[] = [];
        const baseDeps = makeDeps(root, memorySecrets(), progress);
        const flow = new AccountAuthFlowManager({
          ...baseDeps,
          processEnv: () => ({ HOME: root, PATH: process.env.PATH }),
          settingsGet: <T>(key: string, def: T) => (key === 'zcode.path' ? (fakeBin as T) : def),
          runInTerminal: async (opts) => {
            terminalCalls.push({ commands: opts.commands, ...(opts.env ? { env: opts.env } : {}) });
          },
        });

        await flow.startLogin({
          backendId: 'zcode',
          backendName: 'ZCode',
          accountId: systemAccountId('zcode'),
        });

        const expectedSecretFile = join(root, '.zcode', 'v2', 'credential-secret');
        assert.equal(terminalCalls.length, 1);
        assert.equal(terminalCalls[0]?.env?.ZCODE_CREDENTIAL_SECRET_FILE, expectedSecretFile);
        assert.match(terminalCalls[0]?.commands[0] ?? '', /ZCODE_CREDENTIAL_SECRET_FILE=/u);
        assert.equal(flow.progress?.phase, 'waiting-terminal');

        // 模拟 ZCode 登录写入 v2/credentials.json，推进轮询间隔即可自动判定成功
        await mkdir(join(root, '.zcode', 'v2'), { recursive: true });
        await writeFile(
          join(root, '.zcode', 'v2', 'credentials.json'),
          JSON.stringify({ 'oauth:zai:access_token': 'enc:v2:env:0123456789abcdef01234567:cipher' }),
          'utf8',
        );
        const donePromise = waitForProgress(flow, (p) => p?.phase === 'succeeded');
        await vi.advanceTimersByTimeAsync(2_000);
        await donePromise;
        assert.equal(flow.progress?.phase, 'succeeded');
        flow.dispose();
      } finally {
        vi.useRealTimers();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('detects fresh CodeBuddy OAuth disk auth for a brand-new isolated account via checkNow and stores it in secrets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-new-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-sys' }, account: { email: 'sys@example.com' } }),
        'utf8',
      );

      const secrets = memorySecrets();
      const progress: (AccountLoginProgress | undefined)[] = [];
      const completed: string[] = [];
      const baseDeps = makeDeps(root, secrets, progress);
      const flow = new AccountAuthFlowManager({
        ...baseDeps,
        processEnv: () => env,
        onComplete: async (accountId) => {
          completed.push(accountId);
        },
      });

      await flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'codebuddy-new-3',
        account: { id: 'codebuddy-new-3', backendId: 'codebuddy', label: 'CodeBuddy 3', createdAt: 1 },
        previousActiveAccountId: systemAccountId('codebuddy'),
      });

      assert.equal(flow.progress?.phase, 'waiting-terminal');
      assert.equal(flow.activeCodebuddyLoginAccountId, 'codebuddy-new-3');
      // 旧账号凭据已被备份到其槽位，且磁盘已清空
      assert.match(secrets.map.get(accountSlotSecretKey(systemAccountId('codebuddy'))) ?? '', /tok-sys/u);
      assert.equal(await flow.checkNow('codebuddy-new-3'), 'pending');
      assert.equal(flow.progress?.phase, 'waiting-terminal');
      assert.equal(flow.progress?.notDetectedCount, 1);

      // 模拟用户在终端完成 CodeBuddy 登录后写入新 .info 凭据
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({
          auth: { accessToken: 'tok-new-3', domain: 'www.codebuddy.cn' },
          account: { email: 'new3@example.com' },
        }),
        'utf8',
      );

      assert.equal(await flow.checkNow('codebuddy-new-3'), 'completed');
      assert.equal(flow.progress?.phase, 'succeeded');
      assert.equal(flow.activeCodebuddyLoginAccountId, undefined);
      assert.deepEqual(completed, ['codebuddy-new-3']);
      assert.match(secrets.map.get(accountSlotSecretKey('codebuddy-new-3')) ?? '', /tok-new-3/u);

      // 常规探测可立即识别新账号为已登录且提取身份信息
      const insp = await inspectOfficialAccount({
        backendId: 'codebuddy',
        accountId: 'codebuddy-new-3',
        isActiveSlot: false,
        storageRoot: join(root, 'storage'),
        baseEnv: env,
        secrets,
      });
      assert.equal(insp.status, 'authenticated');
      assert.equal(insp.identity, 'new3@example.com');
      assert.equal(insp.plan, 'CN');
      flow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not treat stale CodeBuddy secret slot as new login when re-authenticating an isolated account', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-relogin-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      const oldSnapshot = JSON.stringify({
        files: {
          'Tencent-Cloud.coding-copilot.info': JSON.stringify({
            auth: { accessToken: 'tok-old' },
            account: { email: 'old@example.com' },
          }),
        },
      });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-old' }, account: { email: 'old@example.com' } }),
        'utf8',
      );

      const secrets = memorySecrets();
      await secrets.store(accountSlotSecretKey('codebuddy-2'), oldSnapshot);
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => env,
      });

      await flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'codebuddy-2',
        account: { id: 'codebuddy-2', backendId: 'codebuddy', label: 'CodeBuddy 2', createdAt: 1 },
        previousActiveAccountId: 'codebuddy-2',
      });

      // 尚未在终端写入新凭据前，不能误把旧 SecretStorage 槽位判成已完成
      assert.equal(await flow.checkNow('codebuddy-2'), 'pending');
      assert.equal(flow.progress?.phase, 'waiting-terminal');
      assert.equal(flow.progress?.notDetectedCount, 1);

      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-refreshed' }, account: { email: 'fresh@example.com' } }),
        'utf8',
      );

      assert.equal(await flow.checkNow('codebuddy-2'), 'completed');
      assert.equal(flow.progress?.phase, 'succeeded');
      assert.match(secrets.map.get(accountSlotSecretKey('codebuddy-2')) ?? '', /tok-refreshed/u);
      flow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('completes terminal login immediately on manual checkNow when system default account is already authenticated', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-sys-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-sys-existing' }, account: { email: 'sys@example.com' } }),
        'utf8',
      );

      const secrets = memorySecrets();
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => env,
      });

      await flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: systemAccountId('codebuddy'),
      });

      assert.equal(flow.progress?.phase, 'waiting-terminal');
      assert.equal(await flow.checkNow(systemAccountId('codebuddy')), 'completed');
      assert.equal(flow.progress?.phase, 'succeeded');
      assert.match(secrets.map.get(accountSlotSecretKey(systemAccountId('codebuddy'))) ?? '', /tok-sys-existing/u);
      flow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('builds env unset prefixes for POSIX and PowerShell while preserving injected values', () => {
    assert.equal(
      buildTerminalEnvPrefix(
        { CLAUDE_CONFIG_DIR: '/tmp/claude-a', CODEBUDDY_API_KEY: 'new-key' },
        ['ANTHROPIC_API_KEY', 'CODEBUDDY_API_KEY', 'BAD-KEY!'],
        'linux',
      ),
      'env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR=/tmp/claude-a CODEBUDDY_API_KEY=new-key ',
    );
    assert.equal(
      buildTerminalEnvPrefix(
        { CLAUDE_CONFIG_DIR: 'C:\\claude-a', CODEBUDDY_API_KEY: 'new-key' },
        ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'CODEBUDDY_API_KEY'],
        'win32',
      ),
      'Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue; Remove-Item Env:OPENAI_API_KEY -ErrorAction SilentlyContinue; ',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'strips conflicting host env vars for non-system terminal logins while keeping account secrets',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'hd-auth-env-'));
      try {
        const fakeClaude = join(root, 'fake-claude');
        await writeFile(fakeClaude, '#!/bin/sh\nexit 0\n', 'utf8');
        await chmod(fakeClaude, 0o755);

        const terminalCalls: Array<{ readonly commands: readonly string[] }> = [];
        const secrets = memorySecrets();
        const progress: (AccountLoginProgress | undefined)[] = [];
        const flow = new AccountAuthFlowManager({
          ...makeDeps(root, secrets, progress),
          processEnv: () => ({
            HOME: root,
            PATH: process.env.PATH,
            ANTHROPIC_API_KEY: 'sk-host-claude',
            ANTHROPIC_AUTH_TOKEN: 'tok-host',
            ANTHROPIC_BASE_URL: 'https://proxy.example.com',
            CLAUDE_CODE_OAUTH_TOKEN: 'oauth-host',
            OPENAI_API_KEY: 'sk-host-openai',
          }),
          settingsGet: <T>(key: string, def: T) => (key === 'claude.path' ? (fakeClaude as T) : def),
          runInTerminal: async (opts) => {
            terminalCalls.push({ commands: opts.commands });
          },
        });

        await flow.startLogin({
          backendId: 'claude',
          backendName: 'Claude Code',
          accountId: 'claude-isolated-1',
          account: { id: 'claude-isolated-1', backendId: 'claude', label: 'Isolated', createdAt: 1 },
        });

        const cmd = terminalCalls[0]?.commands[0] ?? '';
        assert.match(cmd, /^env\s+/u);
        assert.match(cmd, /-u ANTHROPIC_API_KEY\b/u);
        assert.match(cmd, /-u ANTHROPIC_AUTH_TOKEN\b/u);
        assert.match(cmd, /-u ANTHROPIC_BASE_URL\b/u);
        assert.match(cmd, /-u CLAUDE_CODE_OAUTH_TOKEN\b/u);
        assert.match(cmd, /-u OPENAI_API_KEY\b/u);
        assert.match(cmd, /CLAUDE_CONFIG_DIR=/u);
        flow.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'cancels in-flight managed OAuth login and terminates the child process',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'hd-auth-cancel-oauth-'));
      try {
        const script = join(root, 'fake-agy-cancel');
        const pidFile = join(root, 'child.pid');
        const exitFile = join(root, 'child.exited');
        await writeFile(
          script,
          `#!/usr/bin/env node
const fs = require('node:fs');
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(exitFile)}, 'sigterm');
  process.exit(0);
});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write('Open this link:\\n  https://accounts.google.com/o/oauth2/auth?client_id=cancel\\n');
setInterval(() => {}, 10000);
`,
        );
        await chmod(script, 0o755);

        const progress: (AccountLoginProgress | undefined)[] = [];
        const flow = new AccountAuthFlowManager(makeDeps(root, memorySecrets(), progress));
        await flow.startLogin({
          backendId: 'antigravity',
          backendName: 'Antigravity',
          accountId: 'acc-cancel',
          acpCommand: script,
        });
        await waitForProgress(flow, (p) => Boolean(p?.authUrl));
        const childPid = Number(await readFile(pidFile, 'utf8'));
        assert.ok(Number.isInteger(childPid) && childPid > 0);

        flow.cancel('acc-cancel');
        assert.equal(flow.progress?.phase, 'cancelled');

        await waitForFile(exitFile);
        assert.equal(await readFile(exitFile, 'utf8'), 'sigterm');
        flow.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reassembles long OAuth URLs split across stdout chunks without truncation',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'hd-auth-chunk-'));
      try {
        const script = join(root, 'fake-agy-chunk');
        const fullUrl =
          'https://accounts.google.com/o/oauth2/auth?client_id=longclient&scope=openid+email+profile&state=fullstate999';
        const mid = Math.floor(fullUrl.length / 2);
        await writeFile(
          script,
          `#!/usr/bin/env node
process.stdout.write('Open this link:\\n  ' + ${JSON.stringify(fullUrl.slice(0, mid))});
setTimeout(() => {
  process.stdout.write(${JSON.stringify(fullUrl.slice(mid))} + '\\n');
}, 20);
setTimeout(() => process.exit(1), 500);
`,
        );
        await chmod(script, 0o755);

        const openedUrls: string[] = [];
        const progress: (AccountLoginProgress | undefined)[] = [];
        const flow = new AccountAuthFlowManager({
          ...makeDeps(root, memorySecrets(), progress),
          openExternal: async (url) => {
            openedUrls.push(url);
            return true;
          },
        });
        await flow.startLogin({
          backendId: 'antigravity',
          backendName: 'Antigravity',
          accountId: 'acc-chunk',
          acpCommand: script,
        });
        await waitForProgress(flow, (p) => p?.authUrl === fullUrl);
        assert.deepEqual(openedUrls, [fullUrl]);
        flow.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reports failed instead of staying in verifying when onComplete throws in managed OAuth',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'hd-auth-complete-err-'));
      try {
        const script = join(root, 'fake-agy-ok');
        await writeFile(script, '#!/usr/bin/env node\nprocess.exit(0);\n');
        await chmod(script, 0o755);

        const progress: (AccountLoginProgress | undefined)[] = [];
        const flow = new AccountAuthFlowManager({
          ...makeDeps(root, memorySecrets(), progress),
          onComplete: async () => {
            throw new Error('persist failed');
          },
        });
        await flow.startLogin({
          backendId: 'antigravity',
          backendName: 'Antigravity',
          accountId: 'acc-err',
          acpCommand: script,
        });
        await waitForProgress(flow, (p) => p?.phase === 'failed');
        assert.match(flow.progress?.message ?? '', /persist failed/u);
        flow.dispose();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('cancels and times out terminal-guided CodeBuddy login while restoring disk backup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-timeout-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      const authFile = join(authDir, 'Tencent-Cloud.coding-copilot.info');
      const originalRaw = JSON.stringify({ auth: { accessToken: 'tok-restore' }, account: { email: 'orig@example.com' } });
      await mkdir(authDir, { recursive: true });
      await writeFile(authFile, originalRaw, 'utf8');

      vi.useFakeTimers();
      const secrets = memorySecrets();
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => env,
      });

      await flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'cb-timeout-1',
        account: { id: 'cb-timeout-1', backendId: 'codebuddy', label: 'CB Timeout', createdAt: 1 },
        previousActiveAccountId: systemAccountId('codebuddy'),
      });
      assert.equal(flow.progress?.phase, 'waiting-terminal');

      await vi.advanceTimersByTimeAsync(5 * 60_000);
      assert.equal(flow.progress?.phase, 'failed');
      assert.equal(flow.progress?.message, 'Login timed out');
      // 切换回真实定时器等待异步磁盘回滚完成
      vi.useRealTimers();
      await waitForFile(authFile);
      assert.match(await readFile(authFile, 'utf8'), /tok-restore/u);
      flow.dispose();

      // 再次启动后取消，同样会恢复磁盘备份并清理 active 状态
      const flow2 = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => env,
      });
      await flow2.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'cb-cancel-1',
        account: { id: 'cb-cancel-1', backendId: 'codebuddy', label: 'CB Cancel', createdAt: 1 },
        previousActiveAccountId: systemAccountId('codebuddy'),
      });
      flow2.cancel('cb-cancel-1');
      assert.equal(flow2.progress?.phase, 'cancelled');
      await waitForFile(authFile);
      assert.match(await readFile(authFile, 'utf8'), /tok-restore/u);
      flow2.dispose();
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes concurrent CodeBuddy startLogin(A) -> startLogin(B) without corrupting slots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-concurrent-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-sys-base' }, account: { email: 'base@example.com' } }),
        'utf8',
      );

      let releaseTerminalA!: () => void;
      const terminalAGate = new Promise<void>((resolve) => {
        releaseTerminalA = resolve;
      });
      let notifyTerminalAStarted!: () => void;
      const terminalAStarted = new Promise<void>((resolve) => {
        notifyTerminalAStarted = resolve;
      });
      let terminalCalls = 0;

      const secrets = memorySecrets();
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => env,
        runInTerminal: async () => {
          terminalCalls += 1;
          if (terminalCalls === 1) {
            notifyTerminalAStarted();
            await terminalAGate;
          }
        },
      });

      const loginA = flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'cb-a',
        account: { id: 'cb-a', backendId: 'codebuddy', label: 'A', createdAt: 1 },
        previousActiveAccountId: systemAccountId('codebuddy'),
      });
      await terminalAStarted;
      const loginB = flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'cb-b',
        account: { id: 'cb-b', backendId: 'codebuddy', label: 'B', createdAt: 2 },
        previousActiveAccountId: systemAccountId('codebuddy'),
      });
      releaseTerminalA();
      await Promise.all([loginA, loginB]);

      assert.equal(flow.activeCodebuddyLoginAccountId, 'cb-b');
      assert.equal(flow.progress?.accountId, 'cb-b');
      assert.equal(flow.progress?.phase, 'waiting-terminal');
      assert.equal(await flow.checkNow('cb-a'), 'inactive');
      assert.equal(secrets.map.get(accountSlotSecretKey('cb-a')), undefined);
      assert.equal(secrets.map.get(accountSlotSecretKey('cb-b')), undefined);
      assert.match(secrets.map.get(accountSlotSecretKey(systemAccountId('codebuddy'))) ?? '', /tok-sys-base/u);

      // B 写入新凭据后只落入 cb-b 槽位
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-b-fresh' }, account: { email: 'b@example.com' } }),
        'utf8',
      );
      assert.equal(await flow.checkNow('cb-b'), 'completed');
      assert.match(secrets.map.get(accountSlotSecretKey('cb-b')) ?? '', /tok-b-fresh/u);
      assert.equal(secrets.map.get(accountSlotSecretKey('cb-a')), undefined);
      flow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not false-succeed on unknown status or unchanged already-authenticated non-CodeBuddy account', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-checknow-guards-'));
    try {
      const secrets = memorySecrets();
      const progress: (AccountLoginProgress | undefined)[] = [];

      // 1. dsh system account with no ~/.dsh inspects as 'unknown'; manual checkNow must stay pending
      const dshFlow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => ({ HOME: root, PATH: process.env.PATH }),
      });
      await dshFlow.startLogin({
        backendId: 'dsh',
        backendName: 'DeepSeek',
        accountId: systemAccountId('dsh'),
      });
      assert.equal(await dshFlow.checkNow(systemAccountId('dsh')), 'pending');
      assert.equal(dshFlow.progress?.phase, 'waiting-terminal');
      assert.equal(dshFlow.progress?.notDetectedCount, 1);
      dshFlow.dispose();

      // 2. Claude system account already authenticated with same identity; manual checkNow must stay pending
      const claudeDir = join(root, '.claude');
      await mkdir(claudeDir, { recursive: true });
      await writeFile(
        join(claudeDir, '.credentials.json'),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: 'tok-1',
            refreshToken: 'ref-1',
            subscriptionType: 'pro',
            expiresAt: Date.now() + 3_600_000,
          },
        }),
        'utf8',
      );
      await writeFile(
        join(claudeDir, '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: 'same@example.com' } }),
        'utf8',
      );

      const claudeFlow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => ({ HOME: root, PATH: process.env.PATH }),
      });
      await claudeFlow.startLogin({
        backendId: 'claude',
        backendName: 'Claude Code',
        accountId: systemAccountId('claude'),
      });
      assert.equal(await claudeFlow.checkNow(systemAccountId('claude')), 'pending');
      assert.equal(claudeFlow.progress?.phase, 'waiting-terminal');
      assert.equal(claudeFlow.progress?.notDetectedCount, 1);

      // 身份变化后才判定重登成功
      await writeFile(
        join(claudeDir, '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: 'new@example.com' } }),
        'utf8',
      );
      assert.equal(await claudeFlow.checkNow(systemAccountId('claude')), 'completed');
      assert.equal(claudeFlow.progress?.phase, 'succeeded');
      claudeFlow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not overwrite system:codebuddy slot during polling when disk auth is unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-unchanged-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      await mkdir(authDir, { recursive: true });
      await writeFile(
        join(authDir, 'Tencent-Cloud.coding-copilot.info'),
        JSON.stringify({ auth: { accessToken: 'tok-unchanged' }, account: { email: 'sys@example.com' } }),
        'utf8',
      );

      vi.useFakeTimers();
      const storeCalls: string[] = [];
      const baseSecrets = memorySecrets();
      const trackedSecrets: SecretStore = {
        get: (k) => baseSecrets.get(k),
        store: async (k, v) => {
          storeCalls.push(k);
          await baseSecrets.store(k, v);
        },
        delete: (k) => baseSecrets.delete(k),
        onDidChange: baseSecrets.onDidChange,
      };
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager({
        ...makeDeps(root, trackedSecrets, progress),
        processEnv: () => env,
      });

      await flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: systemAccountId('codebuddy'),
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await Promise.resolve();
      await Promise.resolve();

      assert.equal(storeCalls.length, 0);
      assert.equal(flow.progress?.phase, 'waiting-terminal');
      flow.dispose();
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('increments codeRejectedCount on rejected submitAuthCode without affecting other accounts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-reject-'));
    try {
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager(makeDeps(root, memorySecrets(), progress));
      await flow.startLogin({
        backendId: 'antigravity',
        backendName: 'Antigravity',
        accountId: 'acc-reject',
        acpCommand: join(root, 'missing-agy'),
      });
      assert.equal(flow.progress?.phase, 'failed');
      // 不同 accountId 不触发当前进度更新
      assert.equal(flow.submitAuthCode('other-account', '123'), false);
      assert.equal(flow.progress?.codeRejectedCount, undefined);
      // 匹配当前 accountId 时立即递增 codeRejectedCount
      assert.equal(flow.submitAuthCode('acc-reject', '123'), false);
      assert.equal(flow.progress?.codeRejectedCount, 1);
      assert.equal(flow.submitAuthCode(undefined, '456'), false);
      assert.equal(flow.progress?.codeRejectedCount, 2);
      flow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not resurrect a deleted previousActiveAccountId when backing up CodeBuddy disk auth', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hd-auth-cb-valid-ids-'));
    try {
      const env = { HOME: root, PATH: process.env.PATH };
      const authDir = codebuddyAuthDir(env);
      const authFile = join(authDir, 'Tencent-Cloud.coding-copilot.info');
      await mkdir(authDir, { recursive: true });
      await writeFile(
        authFile,
        JSON.stringify({ auth: { accessToken: 'tok-deleted-owner' }, account: { email: 'gone@example.com' } }),
        'utf8',
      );

      const secrets = memorySecrets();
      const progress: (AccountLoginProgress | undefined)[] = [];
      const flow = new AccountAuthFlowManager({
        ...makeDeps(root, secrets, progress),
        processEnv: () => env,
      });

      await flow.startLogin({
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        accountId: 'cb-fresh',
        account: { id: 'cb-fresh', backendId: 'codebuddy', label: 'Fresh', createdAt: 1 },
        previousActiveAccountId: 'cb-deleted',
        validAccountIds: new Set(['cb-fresh']),
      });

      assert.equal(secrets.map.get(accountSlotSecretKey('cb-deleted')), undefined);
      flow.cancel('cb-fresh');
      await waitForFile(authFile);
      assert.match(await readFile(authFile, 'utf8'), /tok-deleted-owner/u);
      flow.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
