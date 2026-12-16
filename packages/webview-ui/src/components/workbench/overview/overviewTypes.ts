import type {
  OverviewTodoItem,
  OverviewUnreadItem,
  OverviewWaitingItem,
  ScheduleRule,
  ScheduleRunRecord,
} from '@harness-deck/shared';
import type { MessageKey } from '../../../i18n.ts';
import { setActiveModule, type OverviewDoneEntry } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';

export type OpenOverviewRow =
  | { readonly kind: 'waiting'; readonly id: string; readonly item: OverviewWaitingItem }
  | { readonly kind: 'unread'; readonly id: string; readonly item: OverviewUnreadItem };

export interface OverviewContextData {
  readonly matchedRule: ScheduleRule | undefined;
  readonly matchedRun: ScheduleRunRecord | undefined;
  readonly matchedTodos: readonly OverviewTodoItem[];
  readonly isBlockingSelected: boolean;
  readonly isRunningRelated: boolean;
  readonly relatedDecided: readonly OverviewDoneEntry[];
  readonly projectName: string | undefined;
}

export function isSafeBatchApproval(item: OverviewWaitingItem): boolean {
  return item.kind === 'interaction' && item.interaction?.kind === 'approval' && item.risk === 'safe';
}

export function openSessionTarget(projectPath?: string, sessionId?: string, backendId?: string): void {
  setActiveModule('sessions');
  if (sessionId && projectPath) {
    postToHost({
      type: 'openProjectSession',
      payload: { projectPath, sessionId, ...(backendId ? { backendId } : {}) },
    });
  } else if (sessionId) {
    postToHost({ type: 'switchSession', payload: { sessionId } });
  }
}

export function waitingTagOf(
  item: OverviewWaitingItem,
  t: (key: MessageKey) => string,
): { readonly label: string; readonly tone: 'warn' | 'err' | 'accent' } {
  if (item.risk === 'destructive') return { label: t('wb.overview.tagDanger'), tone: 'err' };
  if (item.interaction?.kind === 'question') {
    const isPlan = item.interaction.questions[0]?.intent?.kind === 'plan-review';
    return { label: isPlan ? t('wb.overview.tagPlan') : t('wb.overview.tagQuestion'), tone: 'warn' };
  }
  return { label: t('wb.overview.tagApproval'), tone: 'warn' };
}

export function unreadTagOf(
  item: OverviewUnreadItem,
  t: (key: MessageKey) => string,
): { readonly label: string; readonly tone: 'accent' | 'ok' } {
  if (item.kind === 'schedule-run') return { label: t('wb.overview.tagSchedule'), tone: 'accent' };
  return { label: t('wb.overview.tagSession'), tone: 'ok' };
}
