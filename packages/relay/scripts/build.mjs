// 将自部署中转服务打包为单文件零依赖产物 dist/halo-relay.cjs（仅需 Node >= 20 运行）。
import { build } from 'esbuild';

await build({
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/halo-relay.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: true,
  minify: true,
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: 'info',
});
