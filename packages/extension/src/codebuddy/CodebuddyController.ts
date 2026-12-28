/**
 * CodeBuddy 原生控制器（`codebuddy -p`）：
 * 基于 `StreamJsonController` 提供 CodeBuddy 专属的模型列表发现（`initialize` / `get_available_models`）、
 * 计费倍率解析、`auto` 默认权限模式与 `can_use_tool` 放行协议（`{ allowed: true, updatedInput }`）。
 */
import type { CommandView, ModelOption } from '@harness-deck/shared';
import {
  StreamJsonController,
  type StreamJsonControllerBaseOptions,
  type StreamJsonLink,
  type StreamJsonModeSpec,
  type StreamJsonPreferredModel,
  type StreamJsonSpawnSessionParams,
} from '../backend/streamJsonController.ts';
import { t } from '../i18n.ts';
import { canonicalTool } from '../vm/toolNames.ts';
import type { CodebuddyLink } from './connection.ts';
import { CodebuddyInteractionManager } from './interactions.ts';
import { CodebuddySessionProjection } from './projection.ts';
import {
  findCodebuddySessionFile,
  readCodebuddySessionEvents,
  scanCodebuddySessions,
} from './sessions.ts';

export type CodebuddyPreferredModel = StreamJsonPreferredModel;
export type CodebuddySpawnSessionParams = StreamJsonSpawnSessionParams;
export type CodebuddySessionSpawner = (params: CodebuddySpawnSessionParams) => Promise<CodebuddyLink>;

export interface CodebuddyInitMetadata {
  readonly models?: readonly { readonly id: string; readonly name?: string }[];
  readonly currentModelId?: string;
  readonly commands?: readonly { readonly name: string; readonly description?: string }[];
}

export interface CodebuddyAvailableModel {
  readonly id: string;
  readonly name?: string;
  /** 计费倍率，形如 `x0.29 credits` / `0.29x`；解析取首个数字。 */
  readonly credits?: string;
}

export interface CodebuddyAvailableModelsMetadata {
  readonly rawModels?: readonly CodebuddyAvailableModel[];
}

/** 从 CodeBuddy 的 `credits` 字段解析计费倍率；缺失或无法解析时返回 undefined。 */
export function parseCreditsMultiplier(credits: unknown): number | undefined {
  if (typeof credits !== 'string') return undefined;
  const match = /-?\d+(?:\.\d+)?/u.exec(credits);
  if (!match) return undefined;
  const value = Number(match[0]);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

export interface CodebuddyControllerOptions extends StreamJsonControllerBaseOptions {
  readonly codebuddyConfigDir?: (sessionId?: string) => string | undefined;
  readonly onAuthError?: (sessionKey: string, errorText: string) => void;
}

const CODEBUDDY_EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
  { id: 'max', name: 'Max' },
] as const;

const FALLBACK_CODEBUDDY_MODELS: readonly ModelOption[] = [
  {
    provider: 'codebuddy',
    model: 'default-model',
    name: 'Auto',
    group: 'CodeBuddy',
    efforts: CODEBUDDY_EFFORTS,
    defaultEffort: 'medium',
  },
  {
    provider: 'codebuddy',
    model: 'fast-model',
    name: 'Fast',
    group: 'CodeBuddy',
    efforts: CODEBUDDY_EFFORTS,
    defaultEffort: 'medium',
  },
  {
    provider: 'codebuddy',
    model: 'balanced-model',
    name: 'Balanced',
    group: 'CodeBuddy',
    efforts: CODEBUDDY_EFFORTS,
    defaultEffort: 'medium',
  },
  {
    provider: 'codebuddy',
    model: 'primary-model',
    name: 'Primary',
    group: 'CodeBuddy',
    efforts: CODEBUDDY_EFFORTS,
    defaultEffort: 'medium',
  },
  {
    provider: 'codebuddy',
    model: 'deep-model',
    name: 'Deep',
    group: 'CodeBuddy',
    efforts: CODEBUDDY_EFFORTS,
    defaultEffort: 'high',
  },
];

const CODEBUDDY_MODES: readonly StreamJsonModeSpec[] = [
  { id: 'default', zh: '默认（需要时询问）', en: 'Default (Ask when needed)' },
  { id: 'acceptEdits', zh: '自动接受文件修改', en: 'Accept Edits' },
  { id: 'auto', zh: '智能放行（Auto）', en: 'Auto' },
  { id: 'plan', zh: '计划模式（Plan）', en: 'Plan Mode' },
  { id: 'bypassPermissions', zh: '跳过所有确认（全放行）', en: 'Bypass Permissions' },
];

export class CodebuddyController extends StreamJsonController {
  private discoveredModels: ModelOption[] = [];
  private discoveredDefaultModelId: string | undefined;
  private readonly modelMultipliers = new Map<string, number>();
  private discoveredCommands: { readonly name: string; readonly description: string }[] = [];
  private readonly onAuthErrorCallback: ((sessionKey: string, errorText: string) => void) | undefined;

  constructor(options: CodebuddyControllerOptions) {
    super(options, {
      backendId: 'codebuddy',
      displayName: 'CodeBuddy',
      tabKeyPrefix: 'codebuddy-tab',
      nativeProvider: 'codebuddy',
      acceptLegacyProviders: ['acp'],
      nativeGroup: 'CodeBuddy',
      efforts: CODEBUDDY_EFFORTS,
      fallbackModels: FALLBACK_CODEBUDDY_MODELS,
      modes: CODEBUDDY_MODES,
      defaultMode: 'default',
      defaultApiKeyHint: () => t('codebuddy.apiKey'),
      authErrorPattern: /auth|credential|api[-_ ]?key|unauthoriz|not logged|login|\b401\b/iu,
      respawnOnModelChangeWhenIdle: false,
      configDir: (sessionId) => options.codebuddyConfigDir?.(sessionId),
      findSessionFile: findCodebuddySessionFile,
      readSessionEvents: readCodebuddySessionEvents,
      scanSessions: scanCodebuddySessions,
      createProjection: (workspacePath) => new CodebuddySessionProjection(workspacePath),
      createInteractions: (getWorkspacePath, getDirtyFiles, onChange) =>
        new CodebuddyInteractionManager(getWorkspacePath, getDirtyFiles, onChange),
      tryBypassControlRequest: (request) => {
        const toolName =
          typeof request.tool_name === 'string'
            ? request.tool_name
            : typeof request.toolName === 'string'
              ? request.toolName
              : typeof request.tool === 'string'
                ? request.tool
                : '';
        const canon = toolName ? canonicalTool(toolName) : '';
        if (canon === 'ask_user_question' || canon === 'exit_plan_mode') {
          return undefined;
        }
        const input =
          request.input && typeof request.input === 'object' && !Array.isArray(request.input)
            ? (request.input as Record<string, unknown>)
            : {};
        return { allowed: true, updatedInput: input };
      },
    });
    this.onAuthErrorCallback = options.onAuthError;
  }

  override setSpawner(spawner: CodebuddySessionSpawner | undefined): void {
    super.setSpawner(spawner);
  }

  /** 应用来自 `initialize` 控制应答的模型列表与斜杠命令。 */
  applyInitMetadata(meta: CodebuddyInitMetadata): void {
    let changed = false;
    if (Array.isArray(meta.models) && meta.models.length > 0) {
      this.discoveredModels = meta.models
        .filter((m) => typeof m?.id === 'string' && m.id.trim().length > 0)
        .map((m) => {
          const id = m.id.trim();
          const multiplier = this.modelMultipliers.get(id);
          return {
            provider: 'codebuddy',
            model: id,
            name: (typeof m.name === 'string' && m.name.trim()) || id,
            group: 'CodeBuddy',
            ...(multiplier !== undefined ? { multiplier } : {}),
            efforts: CODEBUDDY_EFFORTS,
            defaultEffort: 'medium',
          };
        });
      changed = true;
    }
    if (typeof meta.currentModelId === 'string' && meta.currentModelId.trim()) {
      this.discoveredDefaultModelId = meta.currentModelId.trim();
      changed = true;
    }
    if (Array.isArray(meta.commands) && meta.commands.length > 0) {
      this.discoveredCommands = meta.commands
        .filter((c) => typeof c?.name === 'string' && c.name.trim().length > 0)
        .map((c) => ({
          name: c.name.replace(/^\/+/u, '').trim(),
          description: (typeof c.description === 'string' && c.description.trim()) || 'CodeBuddy command',
        }))
        .filter((c) => c.name.length > 0);
      changed = true;
    }
    if (changed) this.scheduleRender();
  }

  /** 应用 `get_available_models` 的完整模型配置，补充模型列表里缺失的计费倍率。 */
  applyAvailableModels(meta: CodebuddyAvailableModelsMetadata): void {
    let changed = false;
    for (const raw of meta.rawModels ?? []) {
      if (typeof raw?.id !== 'string') continue;
      const id = raw.id.trim();
      if (!id) continue;
      const multiplier = parseCreditsMultiplier(raw.credits);
      if (multiplier === undefined || this.modelMultipliers.get(id) === multiplier) continue;
      this.modelMultipliers.set(id, multiplier);
      changed = true;
    }
    if (!changed) return;
    this.discoveredModels = this.discoveredModels.map((model) => {
      const multiplier = this.modelMultipliers.get(model.model);
      return multiplier === undefined ? model : { ...model, multiplier };
    });
    this.scheduleRender();
  }

  protected override getNativeModelOptions(): readonly ModelOption[] {
    return this.discoveredModels.length > 0 ? this.discoveredModels : FALLBACK_CODEBUDDY_MODELS;
  }

  protected override getDiscoveredDefaultModelId(): string | undefined {
    return this.discoveredDefaultModelId;
  }

  protected override getAgentCommands(): readonly CommandView[] {
    return this.discoveredCommands
      .filter((c) => c.name !== 'new' && c.name !== 'plan')
      .map((c) => ({ name: c.name, description: c.description, source: 'agent' as const }));
  }

  protected override onWorkspaceReset(): void {
    this.discoveredCommands = [];
  }

  protected override onTurnResultError(sessionKey: string, errorText: string): void {
    if (!/auth|credential|api[-_ ]?key|unauthoriz|not logged|login|\b401\b/iu.test(errorText)) {
      return;
    }
    this.onAuthErrorCallback?.(sessionKey, errorText);
    // 释放可能持有过期内存快照的常驻进程，确保下次发送时重新拉取最新/单飞续期后的凭据
    this.disposeLink(sessionKey);
  }

  protected override async onAfterSpawn(link: StreamJsonLink): Promise<void> {
    // 发送 initialize 获取最新模型和命令列表（不阻塞错误）
    const initResp = await link
      .sendControlRequest<CodebuddyInitMetadata>({ subtype: 'initialize' }, 10_000)
      .catch(() => undefined);
    if (initResp) this.applyInitMetadata(initResp);
    // 计费倍率是补充信息，异步补齐即可，不阻塞首条消息发送
    void link
      .sendControlRequest<CodebuddyAvailableModelsMetadata>({ subtype: 'get_available_models' }, 5_000)
      .then((available) => {
        if (available) this.applyAvailableModels(available);
      })
      .catch(() => undefined);
  }
}
