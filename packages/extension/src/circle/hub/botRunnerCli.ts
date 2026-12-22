/**
 * 独立 Docker 云端 Bot 容器 CLI 入口（由 esbuild 打包为 `dist/halo-circle-bot-runner.cjs`）。
 */
import { startCircleBotRunner } from './botRunner.ts';

const hubWsUrl = process.env.CIRCLE_HUB_WS_URL?.trim() || 'ws://circle-hub:8788/ws';
const botToken = process.env.CIRCLE_BOT_TOKEN?.trim();

if (!botToken) {
  console.error('[halo-bot-runner] Missing required env CIRCLE_BOT_TOKEN');
  process.exit(1);
}

const handle = startCircleBotRunner({ hubWsUrl, botToken });
const shutdown = () => {
  handle.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
