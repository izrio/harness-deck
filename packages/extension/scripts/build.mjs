// 用 esbuild 分别打包 VS Code 扩展入口（dist/extension.cjs）、无 vscode 依赖的独立守护入口（dist/sidecar.cjs）与 halo CLI（dist/halo-cli.mjs）。
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { context, build } from 'esbuild';

const watch = process.argv.includes('--watch');
const extRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(extRoot, '..', '..');

/** 若已编译 Rust `halo-daemon` 产物，自动同步到 `dist/bin/<platform>-<arch>/`。 */
function stageDaemonBinary() {
  const exe = process.platform === 'win32' ? 'halo-daemon.exe' : 'halo-daemon';
  const releaseBin = join(repoRoot, 'target', 'release', exe);
  const src = existsSync(releaseBin) ? releaseBin : undefined;
  if (!src) return;
  const targetDir = join(extRoot, 'dist', 'bin', `${process.platform}-${process.arch}`);
  mkdirSync(targetDir, { recursive: true });
  const dest = join(targetDir, exe);
  copyFileSync(src, dest);
  if (process.platform !== 'win32') {
    chmodSync(dest, 0o755);
  }
  console.log(`Staged halo-daemon -> ${dest}`);
}

/** 将 `packages/chrome-extension/` 核心文件同步到 `dist/chrome-extension/`，随 VSIX / Sidecar / 桌面端一并分发。 */
function stageChromeExtension() {
  const srcDir = join(repoRoot, 'packages', 'chrome-extension');
  if (!existsSync(srcDir)) return;
  const files = ['manifest.json', 'background.js', 'popup.html', 'popup.js', 'README.md'];
  const targetDir = join(extRoot, 'dist', 'chrome-extension');
  mkdirSync(targetDir, { recursive: true });
  let staged = 0;
  for (const file of files) {
    const src = join(srcDir, file);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(targetDir, file));
    staged += 1;
  }
  if (staged > 0) {
    console.log(`Staged chrome-extension (${staged} files) -> ${targetDir}`);
  }
}

const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  minify: !watch,
  logLevel: 'info',
};

const extensionOptions = {
  ...common,
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.cjs',
  // vscode 由 VS Code 宿主提供；node:sqlite 为 Node 22+ 原生模块；bufferutil / utf-8-validate 是 ws 的可选原生加速依赖
  external: ['vscode', 'node:sqlite', 'bufferutil', 'utf-8-validate'],
};

const sidecarOptions = {
  ...common,
  entryPoints: ['src/sidecar/entry.ts'],
  outfile: 'dist/sidecar.cjs',
  // 注意：sidecar 不包含 'vscode' external，若不慎引入 vscode 模块将在编译期立即报错拦截
  external: ['node:sqlite', 'bufferutil', 'utf-8-validate'],
};

const circleHubOptions = {
  ...common,
  target: 'node22',
  entryPoints: ['src/circle/hub/cli.ts'],
  outfile: 'dist/halo-circle-hub.cjs',
  external: ['node:sqlite', 'bufferutil', 'utf-8-validate'],
};

const circleBotRunnerOptions = {
  ...common,
  target: 'node22',
  entryPoints: ['src/circle/hub/botRunnerCli.ts'],
  outfile: 'dist/halo-circle-bot-runner.cjs',
  external: ['node:sqlite', 'bufferutil', 'utf-8-validate'],
};

const cliOutPath = join(extRoot, 'dist', 'halo-cli.mjs');

function makeCliExecutable() {
  if (process.platform === 'win32') return;
  try {
    chmodSync(cliOutPath, 0o755);
  } catch {
    // 忽略 Windows / 不支持 chmod 的文件系统
  }
}

function chmodCliPlugin() {
  return {
    name: 'chmod-halo-cli',
    setup(buildApi) {
      buildApi.onEnd((result) => {
        if (result.errors.length === 0) makeCliExecutable();
      });
    },
  };
}

const haloCliOptions = {
  ...common,
  format: 'esm',
  entryPoints: ['src/cli/haloCli.ts'],
  outfile: 'dist/halo-cli.mjs',
  external: ['vscode', 'node-pty', 'node:sqlite', 'bufferutil', 'utf-8-validate'],
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __haloCreateRequire } from 'node:module'; const require = __haloCreateRequire(import.meta.url);",
  },
  plugins: [chmodCliPlugin()],
};

if (watch) {
  const [extCtx, sidecarCtx, cliCtx] = await Promise.all([
    context(extensionOptions),
    context(sidecarOptions),
    context(haloCliOptions),
  ]);
  await Promise.all([extCtx.watch(), sidecarCtx.watch(), cliCtx.watch()]);
} else {
  await Promise.all([
    build(extensionOptions),
    build(sidecarOptions),
    build(circleHubOptions),
    build(circleBotRunnerOptions),
    build(haloCliOptions),
  ]);
  makeCliExecutable();
  stageDaemonBinary();
  stageChromeExtension();
}
