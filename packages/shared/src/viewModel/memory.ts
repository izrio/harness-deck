/** 跨底层共享的本地长期记忆视图模型（P1-5）。 */

export type MemoryScope = 'global' | 'project';
export type MemoryDurability = 'permanent' | 'temporary';
export type MemorySource = 'manual' | 'chat' | 'auto';

export interface MemoryEntryView {
  readonly id: string;
  readonly content: string;
  readonly scope: MemoryScope;
  readonly projectPath?: string;
  readonly importance: number;
  readonly durability: MemoryDurability;
  readonly tags: readonly string[];
  readonly source: MemorySource;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastAccessedAt?: number;
  readonly accessCount: number;
}

export interface MemoryConfigView {
  readonly enabled: boolean;
  readonly autoRetrieve: boolean;
  readonly maxRetrieved: number;
  readonly minScore: number;
}

export interface MemoryStatsView {
  readonly total: number;
  readonly globalCount: number;
  readonly projectCount: number;
  readonly permanentCount: number;
  readonly temporaryCount: number;
  readonly projectCounts?: Readonly<Record<string, number>>;
  readonly filePath?: string;
  readonly maxMemories?: number;
}

export interface MemoryState {
  readonly enabled: boolean;
  readonly incognito: boolean;
  readonly config: MemoryConfigView;
  readonly items: readonly MemoryEntryView[];
  readonly stats: MemoryStatsView;
  readonly query?: string;
  readonly lastTidyAt?: number;
  readonly error?: string;
}
