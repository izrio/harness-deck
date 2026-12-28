import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildRemoteBootstrapCommand,
  buildSshBaseArgs,
  buildSshTarget,
  parseRemoteBootstrapOutput,
} from '../src/remote/SshRemoteTunnelManager.ts';

describe('SshRemoteTunnelManager helpers', () => {
  it('builds SSH target and base args with optional port and identityFile', () => {
    expect(buildSshTarget({ host: 'dev.example.com', user: 'alice', remotePath: '~/repo' })).toBe('alice@dev.example.com');
    expect(buildSshTarget({ host: 'bob@dev.example.com', user: 'alice', remotePath: '~/repo' })).toBe('bob@dev.example.com');

    const args = buildSshBaseArgs({
      host: 'dev.example.com',
      port: 2222,
      identityFile: '~/.ssh/id_ed25519',
      remotePath: '~/repo',
    });
    expect(args).toContain('-p');
    expect(args).toContain('2222');
    expect(args).toContain('-i');
    expect(args).toContain('~/.ssh/id_ed25519');
    expect(args).toContain('BatchMode=yes');
  });

  it('builds valid POSIX/bash bootstrap script without eval and with --bind 127.0.0.1', () => {
    const cmd = buildRemoteBootstrapCommand({
      host: 'gpu',
      remotePath: "~/my 'proj' $(whoami)",
      remotePort: 38900,
    });
    expect(cmd).toContain('--headless-server');
    expect(cmd).toContain('--bind 127.0.0.1');
    expect(cmd).not.toContain('--bind-host');
    expect(cmd).not.toContain('eval ');
    expect(cmd).toContain('PORT=38900');
    expect(cmd).toContain("my '\\''proj'\\'' $(whoami)");

    if (process.platform !== 'win32') {
      const shCheck = spawnSync('sh', ['-n'], { input: cmd, encoding: 'utf8' });
      expect(shCheck.status).toBe(0);
      const bashCheck = spawnSync('bash', ['-n'], { input: cmd, encoding: 'utf8' });
      expect(bashCheck.status).toBe(0);
    }

    const ok = parseRemoteBootstrapOutput(
      '{"port":38901,"pairingUrl":"http://127.0.0.1:38901/pair#code=abc_123"}',
      37890,
    );
    expect(ok).toEqual({ port: 38901, pairingCode: 'abc_123' });

    const err = parseRemoteBootstrapOutput('HALO_SSH_ERR:SIDECAR_MISSING:/home/u/.halo-ssh/sidecar.cjs', 37890);
    expect(err.error).toBe('SIDECAR_MISSING:/home/u/.halo-ssh/sidecar.cjs');
  });

  it('rejects SSH host or user starting with "-" or containing whitespace/control chars', () => {
    expect(() => buildSshTarget({ host: '-oProxyCommand=id', remotePath: '~/repo' })).toThrow();
    expect(() => buildSshTarget({ host: 'dev.example.com', user: '-oProxyCommand=id', remotePath: '~/repo' })).toThrow();
    expect(() => buildSshTarget({ host: 'dev.example.com extra', remotePath: '~/repo' })).toThrow();
    expect(() => buildSshTarget({ host: 'dev\n.example.com', remotePath: '~/repo' })).toThrow();
  });
});
