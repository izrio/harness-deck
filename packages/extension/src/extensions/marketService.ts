/**
 * 在线扩展市场服务聚合入口（MCP 市场 + Agent 技能市场）：
 * - 离线精选种子目录：`marketBuiltins.ts`
 * - MCP 在线市场与详情：`mcpMarketService.ts`
 * - 技能在线市场与详情：`skillMarketService.ts`
 */
import { clearMcpMarketCacheForTests } from './mcpMarketService.ts';
import { clearSkillMarketCacheForTests } from './skillMarketService.ts';

export { BUILTIN_MCP_MARKET, BUILTIN_SKILL_MARKET } from './marketBuiltins.ts';
export {
  KETTU_MCP_CATALOG_IDS,
  KETTU_MCP_LISTINGS,
  MCP_REGISTRY_BASE_URL,
  extractMcpConfigFromReadme,
  fetchMcpMarketDetail,
  fetchOnlineMcpMarket,
  inferMcpCategory,
  parseMcpMarketDetailHtml,
  parseMcpMarketHtml,
  parseMcpRegistryPage,
  parseMcpRegistryPayload,
  parseMcpRegistrySingleEntry,
  type CuratedMcpListing,
  type FetchMcpMarketDetailOptions,
} from './mcpMarketService.ts';
export {
  KETTU_SKILL_REPOSITORIES,
  extractSkillsShPageContent,
  fetchOnlineSkillMarket,
  fetchSkillMarketDetail,
  inferSkillCategory,
  parseSkillsShLeaderboardPayload,
  parseSkillsShPayload,
  type FetchSkillMarketDetailOptions,
  type SkillRepoSource,
} from './skillMarketService.ts';

export function clearMarketCacheForTests(): void {
  clearMcpMarketCacheForTests();
  clearSkillMarketCacheForTests();
}
