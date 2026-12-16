/**
 * Claude Code 原生控制器（`claude -p`）：
 * 基于 `StreamJsonController` 提供 Claude Code 专属的模型列表、权限档位、斜杠命令收集、
 * `custom-title` 磁盘重命名记录以及 `can_use_tool` 放行协议（`{ behavior: 'allow', updatedInput }`）。
 */
import { appendFile } from 'node:fs/promises';
import type { CommandView, ModelOption } from '@harness-deck/shared';
import {
  StreamJsonController,
  type StreamJsonControllerBaseOptions,
  type StreamJsonModeSpec,
  type StreamJsonPreferredModel,
  type StreamJsonProjection,
  type StreamJsonSpawnSessionParams,
} from '../backend/streamJsonController.ts';
import { t } from '../i18n.ts';
import type { ClaudeLink } from './connection.ts';
import { ClaudeInteractionManager } from './interactions.ts';
import { ClaudeSessionProjection } from './projection.ts';
import {
  findClaudeSessionFile,
  readClaudeSessionEvents,
  scanClaudeSessions,
} from './sessions.ts';

export type ClaudePreferredModel = StreamJsonPreferredModel;
export type ClaudeSpawnSessionParams = StreamJsonSpawnSessionParams;
export type ClaudeSessionSpawner = (params: ClaudeSpawnSessionParams) => Promise<ClaudeLink>;

export interface ClaudeControllerOptions extends StreamJsonControllerBaseOptions {
  readonly claudeConfigDir?: (sessionId?: string) => string | undefined;
}

const CLAUDE_EFFORTS = [
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
] as const;

const BUILTIN_CLAUDE_MODELS: readonly ModelOption[] = [
  {
    provider: 'anthropic',
    model: 'sonnet',
    name: 'Claude Sonnet (Default)',
    group: 'Anthropic',
    efforts: CLAUDE_EFFORTS,
    defaultEffort: 'medium',
  },
  {
    provider: 'anthropic',
    model: 'opus',
    name: 'Claude Opus',
    group: 'Anthropic',
    efforts: CLAUDE_EFFORTS,
    defaultEffort: 'high',
  },
  {
    provider: 'anthropic',
    model: 'haiku',
    name: 'Claude Haiku',
    group: 'Anthropic',
    efforts: [],
  },
];

const CLAUDE_MODES: readonly StreamJsonModeSpec[] = [
  { id: 'default', zh: '默认（需要时询问）', en: 'Default (Ask when needed)' },
  { id: 'acceptEdits', zh: '自动接受文件修改', en: 'Accept Edits' },
  { id: 'plan', zh: '计划模式（Plan）', en: 'Plan Mode' },
  { id: 'bypassPermissions', zh: '跳过所有确认（全放行）', en: 'Bypass Permissions' },
];

export class ClaudeController extends StreamJsonController {
  private discoveredSlashCommands: string[] = [];

  constructor(options: ClaudeControllerOptions) {
    super(options, {
      backendId: 'claude',
      displayName: 'Claude Code',
      tabKeyPrefix: 'claude-tab',
      nativeProvider: 'anthropic',
      nativeGroup: 'Anthropic',
      efforts: CLAUDE_EFFORTS,
      fallbackModels: BUILTIN_CLAUDE_MODELS,
      modes: CLAUDE_MODES,
      defaultMode: 'default',
      defaultApiKeyHint: () => t('acp.claudeSignIn'),
      authErrorPattern: /auth|credential|api[-_ ]?key|unauthoriz|not logged|login|invalid x-api-key/iu,
      respawnOnModelChangeWhenIdle: true,
      configDir: (sessionId) => options.claudeConfigDir?.(sessionId),
      findSessionFile: findClaudeSessionFile,
      readSessionEvents: readClaudeSessionEvents,
      scanSessions: scanClaudeSessions,
      createProjection: (workspacePath) => new ClaudeSessionProjection(workspacePath),
      createInteractions: (getWorkspacePath, getDirtyFiles, onChange) =>
        new ClaudeInteractionManager(getWorkspacePath, getDirtyFiles, onChange),
      tryBypassControlRequest: (request) => {
        if (request.tool_name === 'AskUserQuestion' || request.tool_name === 'ExitPlanMode') {
          return undefined;
        }
        const input =
          request.input && typeof request.input === 'object' && !Array.isArray(request.input)
            ? (request.input as Record<string, unknown>)
            : {};
        return { behavior: 'allow', updatedInput: input };
      },
      onRenamePersistedSession: async (sessionId, title, cwd) => {
        const filePath = await findClaudeSessionFile(sessionId, cwd, options.claudeConfigDir?.(sessionId));
        if (filePath) {
          const record = JSON.stringify({ type: 'custom-title', sessionId, customTitle: title });
          await appendFile(filePath, `${record}\n`, 'utf8').catch(() => undefined);
        }
      },
    });
  }

  override setSpawner(spawner: ClaudeSessionSpawner | undefined): void {
    super.setSpawner(spawner);
  }

  protected override onWorkspaceReset(): void {
    this.discoveredSlashCommands = [];
  }

  protected override onProjectionEvent(projection: StreamJsonProjection): void {
    if (projection.slashCommands?.length) {
      this.discoveredSlashCommands = [...new Set([...this.discoveredSlashCommands, ...projection.slashCommands])];
    }
  }

  protected override getAgentCommands(): readonly CommandView[] {
    return this.discoveredSlashCommands
      .map((c) => c.replace(/^\/+/u, '').trim())
      .filter((c) => c.length > 0 && c !== 'new' && c !== 'plan')
      .map((name) => ({ name, description: 'Claude Code command', source: 'agent' as const }));
  }
}
