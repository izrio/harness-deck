/**
 * 独立自托管 Circle Hub 纯服务 Docker 入口（由 esbuild 打包为 `dist/halo-circle-hub.cjs`）。
 *
 * 不限内外网（支持公网云服务器与内网服务器部署）；后端只需部署纯服务，无需在部署期硬编码任何圈子或 GitLab 参数；
 * 团队成员可在 Halo 客户端 UI 中动态「新建圈子」并按圈子配置邀请码与 GitLab 参数。
 *
 * 服务级可选环境变量：
 * - `CIRCLE_HOST`（默认 `0.0.0.0`）
 * - `CIRCLE_PORT`（默认 `8788`）
 * - `CIRCLE_DB_PATH`（默认 `/data/circle-hub.sqlite`）
 * - `CIRCLE_CREATE_SECRET`（可选：公网部署推荐设置建圈口令，防止匿名陌生人随意新建圈子）
 * - `CIRCLE_HIDE_DIRECTORY`（可选：`true` 时隐藏 `/api/circles` 公开目录，仅允许凭邀请码加入）
 */
import { createProxyAwareFetch } from '../../providers/proxyFetch.ts';
import { startCircleHubServer } from './server.ts';

async function main(): Promise<void> {
  const host = process.env.CIRCLE_HOST?.trim() || '0.0.0.0';
  const port = Number(process.env.CIRCLE_PORT || 8788);
  const dbPath = process.env.CIRCLE_DB_PATH?.trim() || '/data/circle-hub.sqlite';
  const createSecret = process.env.CIRCLE_CREATE_SECRET?.trim();
  const hideDirectory = /^(?:1|true|yes)$/iu.test(process.env.CIRCLE_HIDE_DIRECTORY?.trim() ?? '');

  // 兼容可选的环境变量预引导（均非必填；留空时作为纯粹多圈子服务启动）
  const circleName = process.env.CIRCLE_NAME?.trim();
  const inviteCode = process.env.CIRCLE_INVITE_CODE?.trim();
  const gitlabBaseUrl = process.env.GITLAB_BASE_URL?.trim();
  const gitlabToken = process.env.GITLAB_TOKEN?.trim();
  const gitlabWebhookSecret = process.env.GITLAB_WEBHOOK_SECRET?.trim();

  const handle = await startCircleHubServer({
    host,
    port,
    dbPath,
    ...(circleName ? { circleName } : {}),
    ...(inviteCode ? { inviteCode } : {}),
    ...(gitlabBaseUrl ? { gitlabBaseUrl } : {}),
    ...(gitlabToken ? { gitlabToken } : {}),
    ...(gitlabWebhookSecret ? { gitlabWebhookSecret } : {}),
    ...(createSecret ? { createSecret } : {}),
    ...(hideDirectory ? { hideDirectory } : {}),
    fetchImpl: createProxyAwareFetch(() => process.env.HTTPS_PROXY || process.env.HTTP_PROXY),
    log: (line) => console.log(line),
  });

  console.log(
    `[halo-circle-hub] multi-circle service listening on ${host}:${handle.port} (engine=${handle.registry.storageEngine}, db=${dbPath}, circles=${handle.registry.size})`,
  );

  const shutdown = () => {
    console.log('[halo-circle-hub] shutting down...');
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void main();
