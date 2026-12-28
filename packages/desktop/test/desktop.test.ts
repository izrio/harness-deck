import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DARK_BG,
  DEFAULT_GLOBAL_SHORTCUT,
  DEFAULT_LIGHT_BG,
  DEFAULT_WINDOW_BOUNDS,
  parsePairingUrlFromLog,
  renderDesktopShellHtml,
  resolveDesktopConfig,
  resolveDesktopInitialProject,
  resolveSafeWebviewAssetPath,
  sanitizeDesktopWindowState,
  sanitizeWindowBounds,
} from '../src/config.ts';
import {
  buildTerminalScript,
  DesktopSecretStore,
  launchSystemTerminal,
  searchLocalProjectFiles,
} from '../src/sidecarBridge.ts';

describe('Desktop Electron Shell Config & Standalone Runtime (P3-11)', () => {
  it('resolves CLI args and env overrides with sane defaults', () => {
    const cfg = resolveDesktopConfig(['/tmp/my-repo'], {
      HARNESS_DECK_CONFIG_ROOT: '/tmp/hd-cfg',
      HARNESS_DECK_DESKTOP_PORT: '41234',
    });
    expect(cfg.configRoot).toBe('/tmp/hd-cfg');
    expect(cfg.projectPath).toContain('my-repo');
    expect(cfg.explicitProject).toBe(true);
    expect(cfg.port).toBe(41234);
    expect(cfg.globalShortcut).toBe(DEFAULT_GLOBAL_SHORTCUT);
    expect(cfg.sidecarEntry).toContain('sidecar.cjs');
  });

  it('clamps invalid or out-of-range persisted window bounds', () => {
    expect(sanitizeWindowBounds(null)).toEqual(DEFAULT_WINDOW_BOUNDS);
    expect(sanitizeWindowBounds({ width: 200, height: 99999, x: 10, y: 20 })).toEqual({
      width: 720,
      height: 2160,
      x: 10,
      y: 20,
    });
  });

  it('sanitizes persisted desktop window state and stays backward-compatible with legacy bounds JSON', () => {
    expect(sanitizeDesktopWindowState(null)).toEqual({
      bounds: DEFAULT_WINDOW_BOUNDS,
      maximized: false,
      isDark: true,
      backgroundColor: DEFAULT_DARK_BG,
    });

    // 兼容旧版只存 { width, height, x, y } 的格式
    expect(sanitizeDesktopWindowState({ width: 1400, height: 900, x: 40, y: 50 })).toEqual({
      bounds: { width: 1400, height: 900, x: 40, y: 50 },
      maximized: false,
      isDark: true,
      backgroundColor: DEFAULT_DARK_BG,
    });

    expect(
      sanitizeDesktopWindowState({
        bounds: { width: 1600, height: 1000 },
        maximized: true,
        isDark: false,
        backgroundColor: 'not-a-hex',
        lastProjectPath: '  /work/demo  ',
      }),
    ).toEqual({
      bounds: { width: 1600, height: 1000 },
      maximized: true,
      isDark: false,
      backgroundColor: DEFAULT_LIGHT_BG,
      lastProjectPath: '/work/demo',
    });
  });

  it('prefers explicit project arg, then existing saved project, then homeDir when packaged', () => {
    const implicitCfg = resolveDesktopConfig([], {});
    expect(implicitCfg.explicitProject).toBe(false);

    expect(
      resolveDesktopInitialProject({
        config: implicitCfg,
        savedLastProjectPath: '/work/saved-repo',
        isPackaged: true,
        dirExists: (p) => p === '/work/saved-repo',
        homeDir: '/home/tester',
      }),
    ).toBe('/work/saved-repo');

    // 上次目录不存在且处于打包态时，不落回安装目录而是回退到用户主目录
    expect(
      resolveDesktopInitialProject({
        config: implicitCfg,
        savedLastProjectPath: '/work/deleted-repo',
        isPackaged: true,
        dirExists: () => false,
        homeDir: '/home/tester',
      }),
    ).toBe('/home/tester');

    const explicitCfg = resolveDesktopConfig(['/work/cli-repo'], {});
    expect(
      resolveDesktopInitialProject({
        config: explicitCfg,
        savedLastProjectPath: '/work/saved-repo',
        isPackaged: true,
        dirExists: () => true,
        homeDir: '/home/tester',
      }),
    ).toContain('cli-repo');
  });

  it('safely resolves offline webview assets and blocks directory traversal', () => {
    const root = '/opt/halo/resources/webview';
    expect(resolveSafeWebviewAssetPath(root, '/index.js')).toBe('/opt/halo/resources/webview/index.js');
    expect(resolveSafeWebviewAssetPath(root, '/chunks/foo.js')).toBe('/opt/halo/resources/webview/chunks/foo.js');
    expect(resolveSafeWebviewAssetPath(root, '/')).toBeUndefined();
    expect(resolveSafeWebviewAssetPath(root, '/../../etc/passwd')).toBeUndefined();
    expect(resolveSafeWebviewAssetPath(root, '/%2e%2e/secret.json')).toBeUndefined();
  });

  it('renders offline desktop HTML shell with dark/light anti-flash styles and ide surface', () => {
    const darkHtml = renderDesktopShellHtml({
      locale: 'zh',
      isDark: true,
      backgroundColor: '#1c1e26',
      platform: 'win32',
    });
    expect(darkHtml).toContain('class="dark"');
    expect(darkHtml).toContain('data-desktop-platform="win32"');
    expect(darkHtml).toContain("window.__HARNESS_DECK_CLIENT_SURFACE__ = 'ide'");
    expect(darkHtml).toContain('background-color:#1c1e26');

    const lightHtml = renderDesktopShellHtml({
      locale: 'en',
      isDark: false,
      backgroundColor: '#f5f5f7',
      platform: 'darwin',
    });
    expect(lightHtml).not.toContain('class="dark"');
    expect(lightHtml).toContain('class="ide-light"');
    expect(lightHtml).toContain('background-color:#f5f5f7');
  });

  it('extracts pairing URL from headless server log line', () => {
    expect(parsePairingUrlFromLog('pairing URL: http://127.0.0.1:37890/pair?code=abc')).toBe(
      'http://127.0.0.1:37890/pair?code=abc',
    );
    expect(parsePairingUrlFromLog('other log line')).toBeUndefined();
  });

  it('encrypts, persists, reads and deletes secrets via DesktopSecretStore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'halo-desktop-secrets-'));
    try {
      const file = join(dir, 'secrets.json');
      const fakeCrypto = {
        isEncryptionAvailable: () => true,
        encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
        decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/u, ''),
      };
      const store1 = new DesktopSecretStore(file, fakeCrypto);
      await store1.store('api.key', 'sk-secret-123');
      expect(await store1.get('api.key')).toBe('sk-secret-123');

      // 重新实例化验证落盘持久化
      const store2 = new DesktopSecretStore(file, fakeCrypto);
      expect(await store2.get('api.key')).toBe('sk-secret-123');

      await store2.delete('api.key');
      expect(await store2.get('api.key')).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent DesktopSecretStore operations from wiping existing secrets during initial load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'halo-desktop-secrets-race-'));
    try {
      const file = join(dir, 'secrets.json');
      await writeFile(
        file,
        JSON.stringify({
          existing: { enc: false, value: 'keep-me' },
        }),
        'utf8',
      );
      const store = new DesktopSecretStore(file, {
        isEncryptionAvailable: () => false,
        encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
        decryptString: (buf: Buffer) => buf.toString('utf8'),
      });
      await Promise.all([
        store.store('k1', 'v1'),
        store.store('k2', 'v2'),
        store.get('existing'),
      ]);
      expect(await store.get('existing')).toBe('keep-me');
      expect(await store.get('k1')).toBe('v1');
      expect(await store.get('k2')).toBe('v2');

      // 重新读取确认三个键都持久化落盘，没有相互覆盖
      const reloaded = new DesktopSecretStore(file);
      expect(await reloaded.get('existing')).toBe('keep-me');
      expect(await reloaded.get('k1')).toBe('v1');
      expect(await reloaded.get('k2')).toBe('v2');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('escapes PowerShell ASCII and Unicode smart single quotes and strips control characters', () => {
    const ps = buildTerminalScript({
      platform: 'win32',
      scriptDir: 'C:\\tmp\\halo-smart',
      name: 'Halo',
      cwd: 'C:\\work',
      env: {
        SMART_VAL: "a'b\u2018c\u2019d\u201Ae\u201Bf\0\r\ng",
        'BAD;KEY': 'drop-me',
      },
      commands: ['echo ok'],
    });
    expect(ps.content).toContain("$env:SMART_VAL = 'a''b''c''d''e''fg'");
    expect(ps.content).not.toContain('BAD;KEY');
    expect(ps.content).not.toContain('\0');
  });

  it('searches local project files while skipping node_modules and dotfiles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'halo-desktop-files-'));
    try {
      await mkdir(join(dir, 'src'), { recursive: true });
      await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
      await mkdir(join(dir, '.git'), { recursive: true });
      await writeFile(join(dir, 'src', 'index.ts'), 'export const a = 1;\n', 'utf8');
      await writeFile(join(dir, 'node_modules', 'pkg', 'index.js'), '', 'utf8');
      await writeFile(join(dir, '.git', 'HEAD'), '', 'utf8');

      const matched = await searchLocalProjectFiles(dir, 'index', 20);
      expect(matched.map((item) => item.relativePath)).toEqual(['src/index.ts']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('builds safe PowerShell and POSIX terminal scripts with secret cleanup and escaping', () => {
    const ps = buildTerminalScript({
      platform: 'win32',
      scriptDir: "C:\\tmp\\halo'term",
      name: "Halo\r\nTitle '1'",
      cwd: "C:\\work\\it's\nrepo",
      env: {
        VALID_KEY: "val'ue$1",
        'BAD-KEY': 'ignored',
      },
      commands: ['Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue; claude login'],
    });
    expect(ps.fileName).toBe('run.ps1');
    expect(ps.mode).toBe(0o600);
    expect(ps.content).toContain("Set-Location -LiteralPath 'C:\\work\\it''srepo'");
    expect(ps.content).toContain("$Host.UI.RawUI.WindowTitle = 'Halo Title ''1'''");
    expect(ps.content).toContain("$env:VALID_KEY = 'val''ue$1'");
    expect(ps.content).not.toContain('BAD-KEY');
    expect(ps.content).toContain('Remove-Item -LiteralPath $__haloScriptDir -Recurse -Force');
    expect(ps.content).toContain('finally');

    const sh = buildTerminalScript({
      platform: 'linux',
      scriptDir: "/tmp/halo'term",
      name: 'Halo',
      cwd: "/repo/it's",
      env: {
        API_KEY: "s'e$(cr)et",
        'INVALID KEY': 'nope',
      },
      commands: ['echo ok'],
    });
    expect(sh.fileName).toBe('run.sh');
    expect(sh.mode).toBe(0o700);
    expect(sh.content).toContain(`__HALO_SCRIPT_DIR='/tmp/halo'\\''term'`);
    expect(sh.content).toContain(`trap 'rm -rf "$__HALO_SCRIPT_DIR"' EXIT INT TERM`);
    expect(sh.content).toContain(`export API_KEY='s'\\''e$(cr)et'`);
    expect(sh.content).not.toContain('INVALID KEY');
    expect(sh.content).toContain('rm -rf "$__HALO_SCRIPT_DIR"\ntrap - EXIT INT TERM\nexec "${SHELL:-/bin/sh}"');
  });

  it('cleans up temporary terminal script directories on headless error, candidate failure, and Windows spawn failure', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'halo-term-test-'));
    try {
      // Headless Linux without DISPLAY/WAYLAND_DISPLAY
      await expect(
        launchSystemTerminal(
          { name: 'Halo', cwd: tmpRoot, commands: ['echo hi'], env: { SECRET: 'tok' } },
          { platform: 'linux', env: {}, tmpRoot },
        ),
      ).rejects.toThrow(/headless/iu);
      expect(await readdir(tmpRoot)).toEqual([]);

      // All Linux candidates failing to spawn
      await expect(
        launchSystemTerminal(
          { name: 'Halo', cwd: tmpRoot, commands: ['echo hi'], env: { SECRET: 'tok' } },
          {
            platform: 'linux',
            env: { DISPLAY: ':0' },
            tmpRoot,
            spawnCheck: async () => {
              throw new Error('ENOENT');
            },
          },
        ),
      ).rejects.toThrow(/ENOENT/u);
      expect(await readdir(tmpRoot)).toEqual([]);

      // Windows launches powershell.exe with -NoExit -ExecutionPolicy Bypass -File <run.ps1> and cleans up on failure
      const calls: { command: string; args: readonly string[] }[] = [];
      await expect(
        launchSystemTerminal(
          { name: 'Halo Login', cwd: tmpRoot, commands: ['claude login'], env: { TOKEN: "a'b" } },
          {
            platform: 'win32',
            tmpRoot,
            spawnCheck: async (command, args) => {
              calls.push({ command, args });
              throw new Error('spawn failed');
            },
          },
        ),
      ).rejects.toThrow(/spawn failed/u);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.command).toBe('powershell.exe');
      expect(calls[0]!.args.slice(0, 4)).toEqual(['-NoExit', '-ExecutionPolicy', 'Bypass', '-File']);
      expect(calls[0]!.args[4]).toMatch(/run\.ps1$/u);
      expect(await readdir(tmpRoot)).toEqual([]);
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('uses a non-Halo Windows executableName in electron-builder.yml to avoid GameDVR ms-gamingoverlay popup', async () => {
    const builderYml = await readFile(join(import.meta.dirname, '..', 'electron-builder.yml'), 'utf8');
    const winSection = builderYml.match(/^win:\r?\n((?:[ \t]+.*\r?\n?)*)/mu)?.[1] ?? '';
    const exeName = winSection.match(/^\s+executableName:\s*(\S+)/mu)?.[1];
    expect(exeName).toBe('HaloDesktop');
    expect(exeName?.toLowerCase()).not.toBe('halo');
  });
});
