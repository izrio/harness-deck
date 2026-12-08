/**
 * ZCode 反向交互请求管理：
 * - `session/requestRuntimePreferences`：立即应答运行时偏好，防止会话握手挂起（-32022）；
 * - `interaction/requestPermission`：工具执行审批（支持未保存文件拦截、「始终允许」、以及重复广播合并）；
 * - `interaction/requestUserInput`：提问卡片与计划审阅（`AskUserQuestion` / `ExitPlanMode`）。
 */
import { isAbsolute, resolve } from 'node:path';
import type { PendingInteraction, QuestionView } from '@harness-deck/shared';
import { inputFilePath } from '../acp/projection.ts';
import { t } from '../i18n.ts';
import { displayPath } from '../vm/paths.ts';
import { canonicalTool } from '../vm/toolNames.ts';
import { parseArguments, toolVariant } from '../vm/toolRows.ts';
import type { ZcodeToolState } from './projection.ts';

export type ModelContextBudgetStrategy = 'legacy' | 'preflight-v1';

export const ZCODE_DELIVERY_KIND = 'desktop-continuous' as const;

export interface RuntimePreferencesResponse {
  readonly nativeSearchEnhancementsEnabled: boolean;
  readonly memoryEnabled: boolean;
  readonly askUserQuestionAutoResolutionEnabled: boolean;
  readonly modelContextBudgetStrategy: ModelContextBudgetStrategy;
}

export function defaultRuntimePreferences(unattended = false): RuntimePreferencesResponse {
  return {
    nativeSearchEnhancementsEnabled: true,
    memoryEnabled: true,
    askUserQuestionAutoResolutionEnabled: unattended,
    modelContextBudgetStrategy: 'preflight-v1',
  };
}

/** 从 `session/create` 返回值中提取会话 ID（兼容扁平与 ZCode Protocol v1 快照结构）。 */
export function extractZcodeSessionId(created: unknown): string | undefined {
  if (!created || typeof created !== 'object') return undefined;
  const obj = created as Record<string, unknown>;
  if (typeof obj.sessionId === 'string' && obj.sessionId) return obj.sessionId;
  if (typeof obj.id === 'string' && obj.id) return obj.id;
  const nested = obj.session;
  if (nested && typeof nested === 'object') {
    const rec = nested as Record<string, unknown>;
    if (typeof rec.sessionId === 'string' && rec.sessionId) return rec.sessionId;
    if (typeof rec.id === 'string' && rec.id) return rec.id;
  }
  return undefined;
}

export type QuestionAnswerPayload =
  | { readonly id: string; readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[] }
  | { readonly id: string; readonly cancelled: true };

interface PendingApprovalEntry {
  readonly kind: 'approval';
  readonly id: string;
  readonly dedupeKey?: string;
  readonly sessionId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly reason: string;
  readonly permissionUpdates?: unknown;
  readonly resolvers: ((result: unknown) => void)[];
}

interface PendingQuestionEntry {
  readonly kind: 'question';
  readonly id: string;
  readonly dedupeKey?: string;
  readonly sessionId: string;
  readonly questions: readonly QuestionView[];
  /** ZCode 原始问题文本列表（与 questions 按下标对应），用于回传 `answers[questionText]` 与 `answer_${i}`。 */
  readonly rawQuestionKeys: readonly string[];
  /** 是否为 `ExitPlanMode` 计划审批请求；批准时必须回传 ZCode 约定的选项值（默认 `"approve"`）。 */
  readonly planApproval?: {
    readonly approveLabel: string;
    readonly approveValue: string;
    readonly questionKey: string;
  };
  readonly resolvers: ((result: unknown) => void)[];
}

type PendingEntry = PendingApprovalEntry | PendingQuestionEntry;

export class ZcodeInteractionManager {
  private readonly entries = new Map<string, PendingEntry>();
  private counter = 0;

  constructor(
    private readonly getWorkspacePath: () => string,
    private readonly getDirtyFiles: () => readonly string[],
    private readonly getKnownTool: (sessionId: string, callId: string) => ZcodeToolState | undefined,
    private readonly onChange: () => void,
  ) {}

  clear(sessionId?: string): void {
    for (const [id, entry] of this.entries) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      const cancelResult =
        entry.kind === 'approval' ? { decision: 'deny', reason: 'cancelled' } : { action: 'cancel' };
      for (const resolveFn of entry.resolvers) resolveFn(cancelResult);
      this.entries.delete(id);
    }
  }

  sessionsWaiting(): Set<string> {
    return new Set([...this.entries.values()].map((e) => e.sessionId));
  }

  viewsFor(sessionId: string | undefined): PendingInteraction[] {
    if (!sessionId) return [];
    const workspacePath = this.getWorkspacePath();
    const result: PendingInteraction[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (entry.kind === 'approval') {
        result.push(this.approvalView(entry, workspacePath));
      } else {
        result.push({ kind: 'question', id: entry.id, questions: entry.questions });
      }
    }
    return result;
  }

  requestPermission(rawParams: unknown, fallbackSessionId: string | undefined): Promise<unknown> {
    const params = rawParams && typeof rawParams === 'object' ? (rawParams as Record<string, unknown>) : {};
    const sessionId = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : (fallbackSessionId ?? '');
    if (!sessionId) return Promise.resolve({ decision: 'deny' });

    const callId =
      typeof params.toolCallId === 'string'
        ? params.toolCallId
        : typeof params.callId === 'string'
          ? params.callId
          : typeof params.requestId === 'string'
            ? params.requestId
            : undefined;
    const dedupeKey = callId ? `perm:${sessionId}:${callId}` : undefined;
    if (dedupeKey) {
      const existing = [...this.entries.values()].find((e) => e.dedupeKey === dedupeKey);
      if (existing) {
        return new Promise((res) => {
          existing.resolvers.push(res);
        });
      }
    }

    const known = callId ? this.getKnownTool(sessionId, callId) : undefined;
    const toolName =
      typeof params.toolName === 'string'
        ? params.toolName
        : typeof params.tool === 'string'
          ? params.tool
          : (known?.toolName ?? 'tool');
    const parsedInput = parseArguments(params.input ?? params.arguments ?? params.args);
    const input = Object.keys(parsedInput).length > 0 ? parsedInput : (known?.input ?? {});
    const reason =
      typeof params.reason === 'string'
        ? params.reason
        : typeof params.description === 'string'
          ? params.description
          : typeof params.message === 'string'
            ? params.message
            : '';

    const permissionUpdates = extractPermissionUpdates(params);

    return new Promise((resolvePermission) => {
      const id = `zc-perm-${++this.counter}`;
      this.entries.set(id, {
        kind: 'approval',
        id,
        ...(dedupeKey ? { dedupeKey } : {}),
        sessionId,
        toolName,
        input,
        reason,
        ...(permissionUpdates ? { permissionUpdates } : {}),
        resolvers: [resolvePermission],
      });
      this.onChange();
    });
  }

  requestUserInput(rawParams: unknown, fallbackSessionId: string | undefined): Promise<unknown> {
    const params = rawParams && typeof rawParams === 'object' ? (rawParams as Record<string, unknown>) : {};
    const sessionId = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : (fallbackSessionId ?? '');
    if (!sessionId) return Promise.resolve({ action: 'cancel' });

    const reqId = typeof params.requestId === 'string' ? params.requestId : typeof params.toolCallId === 'string' ? params.toolCallId : undefined;
    const dedupeKey = reqId ? `q:${sessionId}:${reqId}` : undefined;
    if (dedupeKey) {
      const existing = [...this.entries.values()].find((e) => e.dedupeKey === dedupeKey);
      if (existing) {
        return new Promise((res) => {
          existing.resolvers.push(res);
        });
      }
    }

    const callId = typeof params.toolCallId === 'string' ? params.toolCallId : typeof params.callId === 'string' ? params.callId : undefined;
    const known = callId ? this.getKnownTool(sessionId, callId) : undefined;
    const parsed = parseUserInputRequest(params, known);
    if (parsed.questions.length === 0) {
      return Promise.resolve({ action: 'cancel' });
    }

    return new Promise((resolveQuestion) => {
      const id = `zc-q-${++this.counter}`;
      this.entries.set(id, {
        kind: 'question',
        id,
        ...(dedupeKey ? { dedupeKey } : {}),
        sessionId,
        questions: parsed.questions,
        rawQuestionKeys: parsed.rawQuestionKeys,
        ...(parsed.planApproval ? { planApproval: parsed.planApproval } : {}),
        resolvers: [resolveQuestion],
      });
      this.onChange();
    });
  }

  respondApproval(id: string, decision: 'allow' | 'allowAlways' | 'reject'): { readonly ok: boolean; readonly error?: string } {
    const entry = this.entries.get(id);
    if (!entry || entry.kind !== 'approval') return { ok: false, error: t('request.ended') };
    if (decision !== 'reject') {
      const dirty = this.dirtyTargetsFor(entry, this.getWorkspacePath());
      if (dirty.length > 0) return { ok: false, error: t('approval.dirty') };
    }
    this.entries.delete(id);
    const payload =
      decision === 'reject'
        ? { decision: 'deny' }
        : decision === 'allowAlways'
          ? {
              decision: 'allow',
              ...(Array.isArray(entry.permissionUpdates) && entry.permissionUpdates.length > 0
                ? { permissionUpdates: entry.permissionUpdates }
                : {}),
            }
          : { decision: 'allow' };
    for (const resolveFn of entry.resolvers) resolveFn(payload);
    this.onChange();
    return { ok: true };
  }

  answerQuestion(payload: QuestionAnswerPayload): boolean {
    const entry = this.entries.get(payload.id);
    if (!entry || entry.kind !== 'question') return false;
    this.entries.delete(payload.id);
    if ('cancelled' in payload) {
      for (const resolveFn of entry.resolvers) resolveFn({ action: 'cancel' });
    } else if (entry.planApproval) {
      // ZCode ExitPlanMode 协议约定：content 中提取的答案必须严格等于 approveValue（默认 "approve"）才放行；
      // 任意其它非空字符串会被当作 plan_approval_feedback 驳回并退回计划模式。
      const { approveLabel, approveValue, questionKey } = entry.planApproval;
      const first = payload.answers[0];
      const customNote = first?.custom?.trim();
      const approved = Boolean(first?.selected.includes(approveLabel)) && !customNote;
      const response = approved
        ? {
            action: 'accept',
            content: {
              answer: approveValue,
              answer_0: approveValue,
              answers: { [questionKey]: approveValue },
            },
          }
        : customNote
          ? {
              action: 'accept',
              content: {
                answer: customNote,
                answer_0: customNote,
                answers: { [questionKey]: customNote },
              },
            }
          : { action: 'decline' };
      for (const resolveFn of entry.resolvers) resolveFn(response);
    } else {
      // ZCode AskUserQuestion / MCP Elicitation 按 answers[questionText]、answer_${idx}、answer 依次读取答案
      const answerMap: Record<string, string> = {};
      const indexed: Record<string, string> = {};
      let firstAnswer = '';
      for (let idx = 0; idx < entry.questions.length; idx++) {
        const q = entry.questions[idx]!;
        const matched = payload.answers.find((a) => a.id === q.id);
        if (!matched) continue;
        const parts = [...matched.selected, ...(matched.custom?.trim() ? [matched.custom.trim()] : [])];
        const text = parts.join(', ');
        if (!firstAnswer && text) firstAnswer = text;
        const rawQuestionKey = entry.rawQuestionKeys[idx] || q.question;
        if (rawQuestionKey) answerMap[rawQuestionKey] = text;
        if (q.id && q.id !== rawQuestionKey) answerMap[q.id] = text;
        indexed[`answer_${idx}`] = text;
      }
      for (const a of payload.answers) {
        if (a.id in answerMap) continue;
        const parts = [...a.selected, ...(a.custom?.trim() ? [a.custom.trim()] : [])];
        const text = parts.join(', ');
        if (!firstAnswer && text) firstAnswer = text;
        answerMap[a.id] = text;
      }
      const response = {
        action: 'accept',
        content: {
          answer: firstAnswer,
          ...indexed,
          answers: answerMap,
        },
      };
      for (const resolveFn of entry.resolvers) resolveFn(response);
    }
    this.onChange();
    return true;
  }

  private dirtyTargetsFor(entry: PendingApprovalEntry, workspacePath: string): string[] {
    if (toolVariant(entry.toolName) !== 'edit') return [];
    const target = inputFilePath(entry.input);
    if (!target) return [];
    const abs = isAbsolute(target) ? target : resolve(workspacePath, target);
    return this.getDirtyFiles().includes(abs) ? [displayPath(abs, workspacePath)] : [];
  }

  private approvalView(entry: PendingApprovalEntry, workspacePath: string): PendingInteraction {
    const cmd = typeof entry.input.command === 'string' && entry.input.command.trim() ? entry.input.command.trim() : undefined;
    const file = inputFilePath(entry.input);
    const subject = cmd
      ? { subject: cmd, subjectKind: 'command' as const }
      : file
        ? { subject: displayPath(isAbsolute(file) ? file : resolve(workspacePath, file), workspacePath), subjectKind: 'file' as const }
        : undefined;
    return {
      kind: 'approval',
      id: entry.id,
      toolName: entry.toolName,
      reason: entry.reason,
      ...(subject ?? {}),
      previewable: false,
      dirtyFiles: this.dirtyTargetsFor(entry, workspacePath),
      allowAlways: t('acp.allowAlways'),
    };
  }
}

const DEFAULT_PLAN_QUESTION_KEY = 'Review this implementation plan.';
const DEFAULT_PLAN_APPROVE_VALUE = 'approve';

function extractPermissionUpdates(params: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(params.permissionUpdates) && params.permissionUpdates.length > 0) {
    return params.permissionUpdates;
  }
  if (Array.isArray(params.suggestedPermissionUpdates) && params.suggestedPermissionUpdates.length > 0) {
    return params.suggestedPermissionUpdates;
  }
  if (Array.isArray(params.options)) {
    for (const rawOpt of params.options) {
      if (!rawOpt || typeof rawOpt !== 'object') continue;
      const opt = rawOpt as { kind?: unknown; optionId?: unknown; response?: unknown };
      if (opt.kind !== 'allow_always' && opt.optionId !== 'allow_project' && opt.optionId !== 'allowAlways') continue;
      const resp = opt.response && typeof opt.response === 'object' ? (opt.response as { permissionUpdates?: unknown }) : undefined;
      if (Array.isArray(resp?.permissionUpdates) && resp.permissionUpdates.length > 0) {
        return resp.permissionUpdates;
      }
    }
  }
  return undefined;
}

interface ParsedUserInputRequest {
  readonly questions: readonly QuestionView[];
  readonly rawQuestionKeys: readonly string[];
  readonly planApproval?: PendingQuestionEntry['planApproval'];
}

function parseUserInputRequest(params: Record<string, unknown>, known?: ZcodeToolState): ParsedUserInputRequest {
  const schema = params.schema && typeof params.schema === 'object' ? (params.schema as Record<string, unknown>) : undefined;
  const rawToolName =
    typeof params.toolName === 'string'
      ? params.toolName
      : typeof schema?.toolName === 'string'
        ? schema.toolName
        : (known?.toolName ?? '');
  const toolName = rawToolName ? canonicalTool(rawToolName) : '';
  const isPlanApproval =
    toolName === 'exit_plan_mode' ||
    schema?.interaction === 'plan_approval' ||
    typeof params.plan === 'string';

  if (isPlanApproval) {
    const parsedInput = parseArguments(params.input);
    const planText =
      typeof params.plan === 'string' && params.plan.trim()
        ? params.plan
        : typeof parsedInput.plan === 'string' && parsedInput.plan.trim()
          ? parsedInput.plan
          : typeof known?.input?.plan === 'string'
            ? known.input.plan
            : '';
    const firstRawQuestion =
      Array.isArray(params.questions) && params.questions[0] && typeof params.questions[0] === 'object'
        ? (params.questions[0] as Record<string, unknown>)
        : undefined;
    const questionKey =
      typeof firstRawQuestion?.question === 'string' && firstRawQuestion.question.trim()
        ? firstRawQuestion.question
        : DEFAULT_PLAN_QUESTION_KEY;
    const firstRawOption =
      Array.isArray(firstRawQuestion?.options) && firstRawQuestion.options[0] && typeof firstRawQuestion.options[0] === 'object'
        ? (firstRawQuestion.options[0] as { value?: unknown })
        : undefined;
    const approveValue =
      typeof firstRawOption?.value === 'string' && firstRawOption.value.trim()
        ? firstRawOption.value.trim()
        : DEFAULT_PLAN_APPROVE_VALUE;
    const approveLabel = t('plan.approved');
    const keepLabel = t('plan.keepPlanning');
    return {
      questions: [
        {
          id: 'plan',
          header: t('plan.label'),
          question: t('plan.untitled'),
          detail: planText,
          options: [{ label: approveLabel }, { label: keepLabel }],
          multiSelect: false,
          intent: { kind: 'plan-review', approve: approveLabel, keepPlanning: keepLabel },
        },
      ],
      rawQuestionKeys: [questionKey],
      planApproval: { approveLabel, approveValue, questionKey },
    };
  }

  const rawInput = params.input && typeof params.input === 'object' ? (params.input as Record<string, unknown>) : params;
  const rawList = Array.isArray(params.questions)
    ? params.questions
    : Array.isArray(rawInput.questions)
      ? rawInput.questions
      : typeof params.question === 'string' || typeof params.prompt === 'string'
        ? [params]
        : [];

  const questions: QuestionView[] = [];
  const rawQuestionKeys: string[] = [];
  for (let idx = 0; idx < (rawList as Record<string, unknown>[]).length; idx++) {
    const q = (rawList as Record<string, unknown>[])[idx];
    const question =
      typeof q?.question === 'string'
        ? q.question
        : typeof q?.prompt === 'string'
          ? q.prompt
          : typeof q?.title === 'string'
            ? q.title
            : '';
    if (!question.trim()) continue;
    const optionsRaw = Array.isArray(q?.options) ? (q.options as Record<string, unknown>[]) : [];
    const options = optionsRaw.flatMap((opt) => {
      if (typeof opt === 'string') return [{ label: opt }];
      const label = typeof opt?.label === 'string' ? opt.label : typeof opt?.value === 'string' ? opt.value : '';
      if (!label) return [];
      return [{ label, ...(typeof opt?.description === 'string' ? { description: opt.description } : {}) }];
    });
    questions.push({
      id: typeof q?.id === 'string' && q.id ? q.id : `q${idx + 1}`,
      ...(typeof q?.header === 'string' && q.header ? { header: q.header } : {}),
      question,
      ...(typeof q?.detail === 'string' && q.detail ? { detail: q.detail } : {}),
      options,
      multiSelect: q?.multiSelect === true || q?.multi_select === true,
    });
    rawQuestionKeys.push(question);
  }
  return { questions, rawQuestionKeys };
}
