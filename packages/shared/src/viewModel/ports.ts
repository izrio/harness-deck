/**
 * 多 Worktree 活跃开发端口聚合视图模型（F7）。
 */

export type ActivePortSource = 'terminal-scan' | 'listener-probe' | 'offset';

export interface ActivePortEntry {
  readonly port: number;
  readonly url: string;
  readonly protocol: 'http' | 'https';
  readonly host: string;
  readonly worktreePath: string;
  readonly worktreeName: string;
  readonly branch?: string;
  readonly terminalId?: string;
  readonly terminalTitle?: string;
  readonly pid?: number;
  readonly processName?: string;
  readonly source: ActivePortSource;
  readonly portOffset?: number;
  readonly detectedAt: number;
}

export interface PortsState {
  readonly items: readonly ActivePortEntry[];
  readonly updatedAt: number;
}
