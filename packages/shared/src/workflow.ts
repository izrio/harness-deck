/**
 * 轻量声明式 YAML 多步工作流解析器与模板插值引擎（零外部依赖，Host 与 Webview 共用）。
 *
 * 支持特性：
 * - 顶层字段：`name`、`description`、`useWorktree`、`steps`
 * - 步骤字段：`id`、`name`、`kind`（`agent` | `gate`）、`backend` / `backendId`、`model`、`agentId`、`permission` / `permissionPreset`、`prompt`（支持单行与 `|` / `>` 多行块）、`gatePrompt`、`gateAfter: true`（快捷在该步骤后自动插入人工审批门禁）
 * - 变量插值：`{{task.prompt}}`、`{{prev.output}}`、`{{steps.<id>.output}}`、`{{gate.feedback}}`
 */
import type { TaskWorkflowState, TaskWorkflowStepView } from './viewModel.ts';

export interface WorkflowStepDefinition {
  readonly id: string;
  readonly name: string;
  readonly kind: 'agent' | 'gate';
  readonly backendId?: string;
  readonly model?: string;
  readonly agentId?: string;
  readonly permissionPreset?: string;
  readonly prompt?: string;
  readonly gatePrompt?: string;
}

export interface WorkflowDefinition {
  readonly name?: string;
  readonly description?: string;
  readonly useWorktree?: boolean;
  readonly steps: readonly WorkflowStepDefinition[];
}

export type ParseWorkflowResult =
  | { readonly ok: true; readonly workflow: WorkflowDefinition }
  | { readonly ok: false; readonly error: string };

export interface BuiltinWorkflowTemplate {
  readonly id: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly yaml: string;
}

export const BUILTIN_WORKFLOW_TEMPLATES: readonly BuiltinWorkflowTemplate[] = [
  {
    id: 'plan-gate-build-review',
    labelZh: '调研规划 → 人工确认 → 编码 → 审查',
    labelEn: 'Plan → Gate → Build → Review',
    yaml: `name: Plan, Build & Review
useWorktree: true
steps:
  - id: plan
    name: Research & Plan
    kind: agent
    prompt: |
      Analyze the codebase for the task below and write a concise, actionable implementation plan.
      Do not modify files yet.

      Task:
      {{task.prompt}}
  - id: plan_gate
    name: Review Plan
    kind: gate
    gatePrompt: Confirm the proposed plan before implementation begins.
  - id: build
    name: Implement
    kind: agent
    prompt: |
      Implement the approved plan below cleanly and run relevant tests.

      Approved Plan:
      {{steps.plan.output}}

      Reviewer Feedback:
      {{gate.feedback}}
  - id: review
    name: Code Review
    kind: agent
    prompt: |
      Review all changes made in this worktree for bugs, edge cases, and missing tests.
      Summary from implementation step:
      {{steps.build.output}}
`,
  },
  {
    id: 'implement-gate-test',
    labelZh: '实现 → 人工验收门禁 → 补齐测试',
    labelEn: 'Implement → Gate → Add Tests',
    yaml: `name: Implement & Verify
useWorktree: true
steps:
  - id: implement
    name: Implement Feature
    kind: agent
    prompt: |
      Implement the requested feature cleanly:
      {{task.prompt}}
    gateAfter: true
    gatePrompt: Inspect the diff before writing final verification tests.
  - id: verify
    name: Write Tests & Verify
    kind: agent
    prompt: |
      Add thorough unit tests for the implemented changes and address any feedback:
      {{gate.feedback}}

      Previous output:
      {{prev.output}}
`,
  },
  {
    id: 'bugfix-verify',
    labelZh: '根因定位 → 修复实现 → 人工验证',
    labelEn: 'Diagnose → Fix → Human Verify',
    yaml: `name: Diagnose & Fix
useWorktree: true
steps:
  - id: diagnose
    name: Root Cause Analysis
    kind: agent
    prompt: |
      Investigate the root cause of the issue below and identify exact files and lines:
      {{task.prompt}}
  - id: fix
    name: Apply Fix
    kind: agent
    prompt: |
      Fix the root cause identified below and add a regression test:
      {{steps.diagnose.output}}
    gateAfter: true
    gatePrompt: Verify the fix and regression test before marking done.
`,
  },
];

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      const inner = trimmed.slice(1, -1);
      if (trimmed.startsWith('"')) {
        return inner.replace(/\\n/gu, '\n').replace(/\\"/gu, '"').replace(/\\\\/gu, '\\');
      }
      return inner.replace(/''/gu, "'");
    }
  }
  return trimmed;
}

function parseBool(raw: string): boolean | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === 'yes') return true;
  if (lower === 'false' || lower === 'no') return false;
  return undefined;
}

function sanitizeStepId(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '_')
    .replace(/^_+|_+$/gu, '');
  return cleaned || `step_${fallbackIndex + 1}`;
}

interface RawStep {
  id?: string;
  name?: string;
  kind?: string;
  backend?: string;
  backendId?: string;
  model?: string;
  agentId?: string;
  permission?: string;
  permissionPreset?: string;
  prompt?: string;
  gatePrompt?: string;
  gateAfter?: boolean;
}

/** 解析轻量 YAML 工作流定义为结构化步骤列表。 */
export function parseWorkflowYaml(raw: string): ParseWorkflowResult {
  const source = raw.replace(/\r\n/gu, '\n');
  if (!source.trim()) {
    return { ok: false, error: 'Workflow YAML is empty' };
  }

  const lines = source.split('\n');
  let name: string | undefined;
  let description: string | undefined;
  let useWorktree: boolean | undefined;
  let inSteps = false;
  const rawSteps: RawStep[] = [];
  let current: RawStep | undefined;

  let blockField: 'prompt' | 'gatePrompt' | undefined;
  let blockMode: '|' | '>' = '|';
  let blockIndent = -1;
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (!blockField || !current) return;
    const joined =
      blockMode === '>'
        ? blockLines
            .map((l) => l.trim())
            .join(' ')
            .trim()
        : blockLines.join('\n').trimEnd();
    current[blockField] = joined;
    blockField = undefined;
    blockIndent = -1;
    blockLines = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (blockField) {
      if (trimmed === '') {
        blockLines.push('');
        continue;
      }
      if (blockIndent < 0) {
        blockIndent = indent;
      }
      if (indent >= blockIndent) {
        blockLines.push(line.slice(blockIndent));
        continue;
      }
      flushBlock();
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (indent === 0) {
      if (/^steps\s*:\s*$/u.test(trimmed)) {
        inSteps = true;
        continue;
      }
      inSteps = false;
      const topMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/u.exec(trimmed);
      if (!topMatch) {
        return { ok: false, error: `Line ${i + 1}: invalid top-level syntax` };
      }
      const key = topMatch[1]!;
      const val = topMatch[2] ?? '';
      if (key === 'name') name = unquoteYamlScalar(val);
      else if (key === 'description') description = unquoteYamlScalar(val);
      else if (key === 'useWorktree' || key === 'use_worktree') useWorktree = parseBool(val);
      continue;
    }

    if (!inSteps) {
      return { ok: false, error: `Line ${i + 1}: unexpected indentation outside steps:` };
    }

    const itemMatch = /^-\s*(.*)$/u.exec(trimmed);
    if (itemMatch) {
      current = {};
      rawSteps.push(current);
      const rest = (itemMatch[1] ?? '').trim();
      if (!rest) continue;
      const inlineKv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/u.exec(rest);
      if (!inlineKv) {
        return { ok: false, error: `Line ${i + 1}: invalid step entry` };
      }
      assignStepField(current, inlineKv[1]!, inlineKv[2] ?? '', (field, mode) => {
        blockField = field;
        blockMode = mode;
        blockIndent = -1;
        blockLines = [];
      });
      continue;
    }

    if (!current) {
      return { ok: false, error: `Line ${i + 1}: step property must follow a "- " item` };
    }
    const kvMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/u.exec(trimmed);
    if (!kvMatch) {
      return { ok: false, error: `Line ${i + 1}: invalid step property` };
    }
    assignStepField(current, kvMatch[1]!, kvMatch[2] ?? '', (field, mode) => {
      blockField = field;
      blockMode = mode;
      blockIndent = -1;
      blockLines = [];
    });
  }
  flushBlock();

  if (rawSteps.length === 0) {
    return { ok: false, error: 'Workflow must define at least one step under "steps:"' };
  }

  const steps: WorkflowStepDefinition[] = [];
  const usedIds = new Set<string>();
  const ensureUniqueId = (base: string): string => {
    let candidate = base;
    let suffix = 2;
    while (usedIds.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };

  for (let i = 0; i < rawSteps.length; i += 1) {
    const rawStep = rawSteps[i]!;
    const kindRaw = (rawStep.kind ?? 'agent').trim().toLowerCase();
    const kind: 'agent' | 'gate' = kindRaw === 'gate' || kindRaw === 'approval' ? 'gate' : 'agent';
    const id = ensureUniqueId(sanitizeStepId(rawStep.id || rawStep.name || `step_${i + 1}`, i));
    const stepName = rawStep.name?.trim() || id;

    if (kind === 'agent' && !rawStep.prompt?.trim()) {
      return { ok: false, error: `Step "${stepName}" (kind: agent) is missing a prompt` };
    }

    const backendId = (rawStep.backendId ?? rawStep.backend)?.trim() || undefined;
    const permissionPreset = (rawStep.permissionPreset ?? rawStep.permission)?.trim() || undefined;
    steps.push({
      id,
      name: stepName,
      kind,
      ...(backendId ? { backendId } : {}),
      ...(rawStep.model?.trim() ? { model: rawStep.model.trim() } : {}),
      ...(rawStep.agentId?.trim() ? { agentId: rawStep.agentId.trim() } : {}),
      ...(permissionPreset ? { permissionPreset } : {}),
      ...(rawStep.prompt?.trim() ? { prompt: rawStep.prompt.trim() } : {}),
      ...(kind === 'gate' && rawStep.gatePrompt?.trim() ? { gatePrompt: rawStep.gatePrompt.trim() } : {}),
    });

    if (kind === 'agent' && rawStep.gateAfter) {
      const gateId = ensureUniqueId(`${id}_gate`);
      steps.push({
        id: gateId,
        name: `${stepName} · Gate`,
        kind: 'gate',
        ...(rawStep.gatePrompt?.trim() ? { gatePrompt: rawStep.gatePrompt.trim() } : {}),
      });
    }
  }

  if (steps.length > 24) {
    return { ok: false, error: 'Workflow cannot exceed 24 steps' };
  }

  return {
    ok: true,
    workflow: {
      ...(name ? { name } : {}),
      ...(description ? { description } : {}),
      ...(useWorktree !== undefined ? { useWorktree } : {}),
      steps,
    },
  };
}

function assignStepField(
  target: RawStep,
  key: string,
  rawVal: string,
  onBlock: (field: 'prompt' | 'gatePrompt', mode: '|' | '>') => void,
): void {
  const val = rawVal.trim();
  const isBlock = val === '|' || val === '|-' || val === '>' || val === '>-';
  const blockMode: '|' | '>' = val.startsWith('>') ? '>' : '|';

  switch (key) {
    case 'id':
      target.id = unquoteYamlScalar(val);
      break;
    case 'name':
      target.name = unquoteYamlScalar(val);
      break;
    case 'kind':
    case 'type':
      target.kind = unquoteYamlScalar(val);
      break;
    case 'backend':
    case 'backendId':
    case 'backend_id':
      target.backendId = unquoteYamlScalar(val);
      break;
    case 'model':
      target.model = unquoteYamlScalar(val);
      break;
    case 'agent':
    case 'agentId':
    case 'agent_id':
      target.agentId = unquoteYamlScalar(val);
      break;
    case 'permission':
    case 'permissionPreset':
    case 'permission_preset':
      target.permissionPreset = unquoteYamlScalar(val);
      break;
    case 'prompt':
      if (isBlock) onBlock('prompt', blockMode);
      else target.prompt = unquoteYamlScalar(val);
      break;
    case 'gatePrompt':
    case 'gate_prompt':
      if (isBlock) onBlock('gatePrompt', blockMode);
      else target.gatePrompt = unquoteYamlScalar(val);
      break;
    case 'gateAfter':
    case 'gate_after':
      target.gateAfter = parseBool(val);
      break;
  }
}

/** 替换步骤提示词中的 `{{task.prompt}}`、`{{prev.output}}`、`{{steps.<id>.output}}`、`{{gate.feedback}}`。 */
export function interpolateWorkflowPrompt(
  template: string,
  ctx: {
    readonly taskPrompt: string;
    readonly prevOutput?: string;
    readonly stepOutputs: Readonly<Record<string, string>>;
    readonly gateFeedback?: string;
  },
): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/gu, (_match, expr: string) => {
    if (expr === 'task.prompt') return ctx.taskPrompt;
    if (expr === 'prev.output') return ctx.prevOutput ?? '';
    if (expr === 'gate.feedback') return ctx.gateFeedback ?? '';
    const stepMatch = /^steps\.([A-Za-z0-9_-]+)\.output$/u.exec(expr);
    if (stepMatch) {
      return ctx.stepOutputs[stepMatch[1]!] ?? '';
    }
    return '';
  });
}

/** 将解析后的工作流定义初始化为看板任务运行态。 */
export function createInitialTaskWorkflowState(yaml: string, parsed: WorkflowDefinition): TaskWorkflowState {
  const steps: TaskWorkflowStepView[] = parsed.steps.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    status: 'pending',
    ...(s.backendId ? { backendId: s.backendId } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.agentId ? { agentId: s.agentId } : {}),
    ...(s.permissionPreset ? { permissionPreset: s.permissionPreset } : {}),
    ...(s.prompt ? { prompt: s.prompt } : {}),
    ...(s.gatePrompt ? { gatePrompt: s.gatePrompt } : {}),
  }));
  return {
    yaml,
    ...(parsed.name ? { name: parsed.name } : {}),
    currentStepIndex: 0,
    steps,
  };
}
