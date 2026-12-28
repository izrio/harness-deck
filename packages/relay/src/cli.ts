#!/usr/bin/env node
/**
 * Halo 自部署中转服务 CLI 入口（支持环境变量与命令行参数）。
 *
 * 环境变量：
 * - `PORT`：监听端口（默认 8787）
 * - `HOST`：监听地址（默认 0.0.0.0）
 * - `RELAY_TOKEN`：开发机接入密钥（强烈建议设置）
 * - `RELAY_PUBLIC_URL`：对外访问的公网根地址（例如 https://halo.example.com）
 * - `RELAY_BASE_DOMAIN`：可选多开发机子域名根域名（例如 halo.example.com）
 * - `RELAY_REQUEST_TIMEOUT_MS`：单次 HTTP 代理超时（默认 30000）
 */
import { createRelayServer } from './server.ts';

function readPort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : fallback;
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

async function main(): Promise<void> {
  const port = readPort(process.env.PORT, 8787);
  const host = process.env.HOST?.trim() || '0.0.0.0';
  const token = process.env.RELAY_TOKEN?.trim() || undefined;
  const publicUrl = process.env.RELAY_PUBLIC_URL?.trim() || undefined;
  const baseDomain = process.env.RELAY_BASE_DOMAIN?.trim() || undefined;
  const requestTimeoutMs = readPositiveInt(process.env.RELAY_REQUEST_TIMEOUT_MS, 30_000);

  if (!token) {
    const isLoopbackHost = host === '127.0.0.1' || host === '::1' || host === 'localhost';
    const allowInsecure = process.env.RELAY_ALLOW_INSECURE_NO_TOKEN === '1';
    if (!isLoopbackHost && !allowInsecure) {
      console.error(
        `[halo-relay] ERROR: RELAY_TOKEN is required when binding non-loopback host "${host}". ` +
          'Set RELAY_TOKEN, bind HOST=127.0.0.1, or set RELAY_ALLOW_INSECURE_NO_TOKEN=1 to explicitly allow an unauthenticated tunnel.',
      );
      process.exit(1);
    }
    console.warn('[halo-relay] WARNING: RELAY_TOKEN is not set. Anyone who can reach this server can register a tunnel.');
  }

  const handle = await createRelayServer({
    host,
    port,
    ...(token ? { token } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(baseDomain ? { baseDomain } : {}),
    requestTimeoutMs,
    log: (line) => console.log(`[halo-relay] ${line}`),
  });

  const shutdown = (signal: string) => {
    console.log(`[halo-relay] Received ${signal}, shutting down...`);
    void handle.close().finally(() => process.exit(0));
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

void main().catch((err) => {
  console.error('[halo-relay] Fatal startup error:', err);
  process.exit(1);
});
