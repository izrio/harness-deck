/**
 * 独立内网 Docker 云端 Bot 运行时（`halo-bot-runner` / BYO-Docker 容器入口）：
 * - 凭 `CIRCLE_BOT_TOKEN` 经 WSS 连入 `circle-hub`（严格走代理适配层 `createProxyAwareWebSocket`）
 * - 接收 `bot.run` 下发指令，执行多仓库静态巡检 / GitLab 联动分析并把结构化告警推回圈子
 */
import type { CircleBotView, CircleRadarAlertPayload } from '@harness-deck/shared';
import { createProxyAwareWebSocket } from '../../providers/proxyFetch.ts';
import { executeBotEnvelopeInContainer, type CircleBotRunEnvelope } from './botExecutor.ts';
import type { HubClientFrame, HubServerFrame } from './server.ts';

export interface CircleBotRunnerOptions {
  readonly hubWsUrl: string;
  readonly botToken: string;
  readonly workDir?: string;
  readonly onExecuteBot?: (
    bot: CircleBotView,
    envelope?: CircleBotRunEnvelope,
  ) => Promise<CircleRadarAlertPayload | string>;
  readonly log?: (line: string) => void;
}

export interface CircleBotRunnerHandle {
  readonly stop: () => void;
}

export function startCircleBotRunner(options: CircleBotRunnerOptions): CircleBotRunnerHandle {
  const log = options.log ?? ((line: string) => console.log(line));
  const createWs = createProxyAwareWebSocket(() => process.env.HTTPS_PROXY || process.env.HTTP_PROXY);
  let stopped = false;
  let ws: ReturnType<typeof createWs> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (frame: HubClientFrame) => {
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  };

  const connect = () => {
    if (stopped) return;
    ws = createWs(options.hubWsUrl);

    ws.on('open', () => {
      log(`[halo-bot-runner] connected to ${options.hubWsUrl}`);
      send({ type: 'hello', botToken: options.botToken });
    });

    ws.on('message', (raw) => {
      let frame: HubServerFrame;
      try {
        frame = JSON.parse(String(raw)) as HubServerFrame;
      } catch {
        return;
      }
      if (frame.type === 'bot.run') {
        const bot = frame.bot;
        const envelope = frame.envelope;
        log(
          `[halo-bot-runner] executing bot @${bot.handle} (backend=${bot.backendKind ?? 'auto'}, model=${bot.model ?? 'default'})`,
        );
        void (async () => {
          try {
            let outcome: CircleRadarAlertPayload | string;
            if (options.onExecuteBot) {
              outcome = await options.onExecuteBot(bot, envelope);
            } else if (envelope) {
              const executed = await executeBotEnvelopeInContainer(envelope, {
                ...(options.workDir ? { workDir: options.workDir } : {}),
                log,
              });
              outcome =
                executed?.output ??
                `[${bot.name}] 外部 Docker Bot 容器执行完成（底层：${bot.backendKind ?? 'auto'}${bot.model ? ` · 模型：${bot.model}` : ''} · 目标仓库：${bot.targetRepos.join(', ') || '全部'}）。`;
            } else {
              outcome = `[${bot.name}] 外部 Docker Bot 容器执行完成（目标仓库：${bot.targetRepos.join(', ') || '全部'}）。`;
            }
            if (typeof outcome === 'string') {
              send({
                type: 'message.send',
                channelId: bot.loopKind === 'slow' ? 'ch-evolution' : 'ch-alerts',
                content: outcome,
                senderKind: 'cloud_bot',
              });
            } else {
              send({ type: 'alert.publish', alert: outcome });
            }
          } catch (err) {
            send({
              type: 'message.send',
              channelId: 'ch-alerts',
              content: `[${bot.name}] 容器执行异常：${err instanceof Error ? err.message : String(err)}`,
              senderKind: 'cloud_bot',
            });
          }
        })();
      }
    });

    ws.on('close', () => {
      if (stopped) return;
      log('[halo-bot-runner] disconnected, retrying in 5s...');
      reconnectTimer = setTimeout(connect, 5_000);
      reconnectTimer.unref?.();
    });

    ws.on('error', (err) => {
      log(`[halo-bot-runner] ws error: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  connect();

  return {
    stop: () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    },
  };
}
