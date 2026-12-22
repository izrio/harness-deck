// 用 esbuild 分别打包 VS Code 扩展入口（dist/extension.cjs）与无 vscode 依赖的独立守护入口（dist/sidecar.cjs）。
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

if (watch) {
  const [extCtx, sidecarCtx] = await Promise.all([context(extensionOptions), context(sidecarOptions)]);
  await Promise.all([extCtx.watch(), sidecarCtx.watch()]);
} else {
  await Promise.all([
    build(extensionOptions),
    build(sidecarOptions),
    build(circleHubOptions),
    build(circleBotRunnerOptions),
  ]);
  stageDaemonBinary();
}
