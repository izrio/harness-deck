/**
 * 官方预置插件注册表（市场 -> 插件分类）：
 * - 统一管理 Halo 官方内置、可按需启停的模块化应用插件；
 * - 启用状态保存在宿主 `globalState`，在 VS Code / Remote-WSL / JetBrains / Desktop 全端保持一致。
 */
import type { HaloPluginId, InstalledPluginView, PluginsState } from '@harness-deck/shared';
import type { KeyValueStore } from '../host/HostPlatform.ts';

const ENABLED_PLUGINS_STORAGE_KEY = 'harnessDeck.plugins.enabled';

interface OfficialPluginDefinition {
  readonly id: HaloPluginId;
  readonly name: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly taglineZh: string;
  readonly taglineEn: string;
  readonly descriptionZh: string;
  readonly descriptionEn: string;
  readonly version: string;
  readonly category: 'collab' | 'workflow' | 'quality' | 'devtools';
  readonly workbenchModule?: 'circle';
  readonly contributedMcpName?: string;
  readonly defaultEnabled: boolean;
  readonly highlightsZh: readonly string[];
  readonly highlightsEn: readonly string[];
}

export const OFFICIAL_PLUGINS: readonly OfficialPluginDefinition[] = [
  {
    id: 'halo.circle',
    name: 'Halo Circle',
    nameZh: 'Halo 团队协作圈',
    nameEn: 'Halo Circle',
    taglineZh: '面向研发项目组的双环自进化 AI 协作空间',
    taglineEn: 'Dual-loop self-evolving AI collaboration circle for dev teams',
    descriptionZh:
      '支持自托管部署（公网服务器或内网皆可）与多仓库 GitLab 协作：前后端成员与各自的本地 AI、Docker 云端定时/Webhook Bot 同处一个协作圈，支持 @队友 AI 跨仓联调、机主自控 L0~L4 激进 Worktree 预修复、确定性反假绿验证证明包，以及「夜间复盘官 Bot + 错题本不同日期三振晋升 + 每周约束 GC」自进化闭环。',
    descriptionEn:
      'Self-hostable on public cloud or intranet servers with multi-repo GitLab support: collaborate with teammates, local AIs, and Docker cloud bots in one circle. Features @peer-AI dispatch, owner-controlled L0-L4 Worktree pre-fixes with deterministic Red-to-Green verification proofs, plus nightly retrospective bots with 3-strike lesson promotion and weekly constraint GC.',
    version: '1.0.0',
    category: 'collab',
    workbenchModule: 'circle',
    contributedMcpName: 'halo-circle',
    defaultEnabled: false,
    highlightsZh: [
      '自托管 Docker Hub 数据库优先（公网 / 内网皆可），一服支持多圈子',
      '@队友 AI 跨仓协同 & 内置 halo-circle MCP 支持 AI 互 @',
      '机主自选 L0~L4 接待等级 + 宿主确定性反假绿证明包',
      '云端定时巡检 Bot + GitLab MR 跨仓影响雷达与联动 MR 组',
      '夜间复盘官 Bot 自动沉淀错题本，不同日期三振晋升业务仓硬门禁',
    ],
    highlightsEn: [
      'Self-hosted Docker Hub SQLite WAL (public cloud or intranet), multi-circle ready',
      '@peer-AI multi-repo collaboration & built-in halo-circle MCP for AI-to-AI handoffs',
      'Owner-controlled L0-L4 trust tiers with deterministic Red-to-Green verification proofs',
      'Cloud cron scanner bots + GitLab MR cross-repo impact radar & linked MR pairs',
      'Nightly retrospective bot with distinct-day 3-strike promotion to CI guardrails & weekly GC',
    ],
  },
];

export class OfficialPluginRegistry {
  private readonly store: KeyValueStore;
  private enabledMap: Record<string, boolean>;

  constructor(store: KeyValueStore) {
    this.store = store;
    const saved = store.get<Record<string, boolean>>(ENABLED_PLUGINS_STORAGE_KEY);
    this.enabledMap = {};
    for (const def of OFFICIAL_PLUGINS) {
      this.enabledMap[def.id] = typeof saved?.[def.id] === 'boolean' ? saved[def.id]! : def.defaultEnabled;
    }
  }

  isEnabled(id: HaloPluginId): boolean {
    return Boolean(this.enabledMap[id]);
  }

  async setEnabled(id: HaloPluginId, enabled: boolean): Promise<boolean> {
    const prev = this.isEnabled(id);
    if (prev === enabled) return false;
    this.enabledMap = { ...this.enabledMap, [id]: enabled };
    await this.store.update(ENABLED_PLUGINS_STORAGE_KEY, this.enabledMap);
    return true;
  }

  getState(): PluginsState {
    const items: InstalledPluginView[] = OFFICIAL_PLUGINS.map((def) => ({
      id: def.id,
      name: def.name,
      nameZh: def.nameZh,
      nameEn: def.nameEn,
      taglineZh: def.taglineZh,
      taglineEn: def.taglineEn,
      descriptionZh: def.descriptionZh,
      descriptionEn: def.descriptionEn,
      version: def.version,
      category: def.category,
      official: true,
      enabled: this.isEnabled(def.id),
      ...(def.workbenchModule ? { workbenchModule: def.workbenchModule } : {}),
      ...(def.contributedMcpName ? { contributedMcpName: def.contributedMcpName } : {}),
      highlightsZh: def.highlightsZh,
      highlightsEn: def.highlightsEn,
    }));
    return { items };
  }
}
