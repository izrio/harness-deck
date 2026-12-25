import { backendCapabilities } from '@harness-deck/shared';
import type {
  AccountsState,
  AgentProfile,
  ArtifactItem,
  BackendsState,
  CommandView,
  ExtensionsState,
  FileCandidate,
  Item,
  ModelState,
  PendingInteraction,
  PermissionState,
  PreferencesState,
  ProjectsState,
  ProvidersState,
  ScheduleRule,
  SessionHeader,
  SessionListItem,
  SubSessionsState,
  WorkbenchState,
} from '@harness-deck/shared';

export interface PreviewSessionData {
  readonly header: SessionHeader;
  readonly items: readonly Item[];
  readonly interactions: readonly PendingInteraction[];
  readonly olderPages?: readonly (readonly Item[])[];
}

const now = Date.now();
const min = 60_000;
const hour = 60 * min;
const day = 24 * hour;

export const PREVIEW_WORKSPACE_PATH = '/workspace/harness-deck';

export const PREVIEW_FILES: readonly FileCandidate[] = [
  { path: 'packages/webview-ui/src/App.tsx', kind: 'file' },
  { path: 'packages/webview-ui/src/store.ts', kind: 'file' },
  { path: 'packages/webview-ui/src/vscode.ts', kind: 'file' },
  { path: 'packages/webview-ui/src/components/Header.tsx', kind: 'file' },
  { path: 'packages/webview-ui/src/components/Composer.tsx', kind: 'file' },
  { path: 'packages/webview-ui/src/components/Thread.tsx', kind: 'file' },
  { path: 'packages/webview-ui/src/components/SettingsPage.tsx', kind: 'file' },
  { path: 'packages/webview-ui/src/styles/beautifului-foundation.css', kind: 'file' },
  { path: 'packages/extension/src/host/HarnessHostRuntime.ts', kind: 'file' },
  { path: 'packages/shared/src/viewModel.ts', kind: 'file' },
  { path: 'packages/shared/src/bridge.ts', kind: 'file' },
  { path: 'README.md', kind: 'file' },
];

export const PREVIEW_BACKENDS: BackendsState = {
  active: 'claude',
  defaultBackend: 'claude',
  workspace: 'harness-deck',
  nodeEnv: { checked: true, hasNode: true, hasNpm: true, nodeVersion: 'v22.14.0', npmVersion: '10.9.2' },
  items: [
    { id: 'claude', name: 'Claude Code', kind: 'claude', capabilities: backendCapabilities({ id: 'claude', kind: 'claude' }), builtin: true, available: true, alive: true, version: '1.0.32', npmPackage: '@anthropic-ai/claude-code' },
    { id: 'codex', name: 'Codex', kind: 'codex', capabilities: backendCapabilities({ id: 'codex', kind: 'codex' }), builtin: true, available: true, version: '0.125.0', npmPackage: '@openai/codex' },
    { id: 'dsh', name: 'DeepSeek', kind: 'dsh', capabilities: { ...backendCapabilities({ id: 'dsh', kind: 'dsh' }), quota: 'claude' }, builtin: true, available: true, alive: true, running: true, version: '0.9.4', npmPackage: '@deepseek-ai/dsh' },
    { id: 'pi', name: 'Pi', kind: 'pi', capabilities: backendCapabilities({ id: 'pi', kind: 'pi' }), builtin: true, available: true, version: '0.6.1', npmPackage: '@earendil-works/pi-coding-agent' },
    { id: 'codebuddy', name: 'CodeBuddy', kind: 'codebuddy', capabilities: backendCapabilities({ id: 'codebuddy', kind: 'codebuddy' }), builtin: true, available: true, version: '2.185.0', npmPackage: '@tencent-ai/codebuddy-code' },
    { id: 'opencode', name: 'OpenCode', kind: 'acp', capabilities: backendCapabilities({ id: 'opencode', kind: 'acp', command: 'opencode acp' }), builtin: true, available: true, version: '0.4.8', command: 'opencode acp' },
    { id: 'antigravity', name: 'Antigravity', kind: 'acp', capabilities: backendCapabilities({ id: 'antigravity', kind: 'acp', command: 'agy acp' }), builtin: true, available: true, alive: true, version: '1.5.12', command: 'agy acp' },
    { id: 'zcode', name: 'ZCode', kind: 'zcode', capabilities: backendCapabilities({ id: 'zcode', kind: 'zcode' }), builtin: true, available: false, installHint: 'npm install -g zcode-app-cli' },
  ],
};

export const PREVIEW_MODELS: ModelState = {
  current: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
  options: [
    {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      name: 'DeepSeek Reasoner',
      group: 'DeepSeek',
      description: '深度推理与复杂工程重构',
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'high',
    },
    {
      provider: 'deepseek',
      model: 'deepseek-chat',
      name: 'DeepSeek Chat',
      group: 'DeepSeek',
      description: '快速日常编码与问答',
      efforts: [],
    },
    {
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      name: 'Claude Sonnet 4',
      group: 'Anthropic',
      description: '均衡速度与代码质量',
      efforts: [
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
      ],
      defaultEffort: 'medium',
    },
  ],
};

export const PREVIEW_PERMISSIONS: PermissionState = {
  options: ['read-only', 'workspace-write', 'danger-full-access'],
  current: 'workspace-write',
};

export const PREVIEW_COMMANDS: readonly CommandView[] = [
  { name: 'plan', description: '进入只读计划模式，先梳理方案再动手', source: 'plugin' },
  { name: 'review', description: '审查当前工作区改动与潜在边界问题', source: 'agent' },
  { name: 'explain', description: '解释选中代码或当前模块的设计结构', hint: '<symbol>', source: 'skill' },
  { name: 'verify', description: '运行 typecheck、lint 与单测并汇报结果', source: 'custom', prompt: '请依次运行 pnpm typecheck、pnpm lint 和 pnpm test，并汇总结果。' },
];

export const PREVIEW_PROVIDERS: ProvidersState = {
  protocolGatewayEnabled: true,
  protocolGatewayOrigin: 'http://127.0.0.1:43210',
  streamContinuationEnabled: true,
  items: [
    {
      id: 'prov-deepseek',
      name: 'DeepSeek Official',
      presetId: 'deepseek',
      openaiChatUrl: 'https://api.deepseek.com/v1/chat/completions',
      hasApiKey: true,
      proxyMode: 'direct',
      priceRate: 0.5,
      keyRotation: 'rotate',
      keyPool: [
        { id: 'ds-main', label: '主力 Key', maskedPreview: 'sk-ds...1024' },
        { id: 'ds-bak', label: '备用 Key', maskedPreview: 'sk-ds...8899' },
      ],
      keyPoolViews: [
        { id: 'ds-main', label: '主力 Key', maskedPreview: 'sk-ds...1024', hasSecret: true },
        { id: 'ds-bak', label: '备用 Key', maskedPreview: 'sk-ds...8899', hasSecret: true },
      ],
      activeKeyCount: 2,
      modelMapping: [
        { pattern: 'claude-opus-*', target: 'deepseek-reasoner' },
        { pattern: 'claude-sonnet-*', target: 'deepseek-chat' },
      ],
      defaultModel: 'deepseek-reasoner',
      smallModel: 'deepseek-chat',
      boundBackendIds: ['dsh', 'opencode'],
      boundAgentIds: ['builtin-builder'],
      models: [
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', contextWindow: '128k', maxOutputTokens: '64k', efforts: ['low', 'medium', 'high'] },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: '128k', maxOutputTokens: '8k' },
      ],
    },
    {
      id: 'prov-volc',
      name: '火山方舟 Coding',
      presetId: 'volcengine',
      anthropicUrl: 'https://ark.cn-beijing.volces.com/api/coding',
      hasApiKey: true,
      proxyMode: 'direct',
      priceRate: 0.75,
      defaultModel: 'ark-code-latest',
      smallModel: 'ark-code-latest',
      boundBackendIds: ['claude'],
      models: [{ id: 'ark-code-latest', name: 'Ark Code Latest', contextWindow: '256k' }],
    },
  ],
  routingGroups: [
    {
      id: 'coding-fast',
      name: '主力编程',
      strategy: 'smart',
      cacheSticky: true,
      virtualModelId: 'group/coding-fast',
      description: '火山方舟与 DeepSeek 混合高可用代码池',
      members: [
        { id: 'm-volc', providerId: 'prov-volc', model: 'ark-code-latest', weight: 2 },
        { id: 'm-ds', providerId: 'prov-deepseek', model: 'deepseek-reasoner', weight: 1 },
      ],
      lastDecision: {
        id: 'preview-dec-1',
        timestamp: now - 2 * min,
        groupId: 'coding-fast',
        groupName: '主力编程',
        strategy: 'smart',
        selectedProviderId: 'prov-volc',
        selectedProviderName: '火山方舟 Coding',
        selectedModel: 'ark-code-latest',
        reason: 'smart latency (210ms)',
        cacheStickyHit: true,
        latencyMs: 210,
        status: 200,
      },
      memberStats: [
        {
          memberId: 'm-volc',
          providerId: 'prov-volc',
          model: 'ark-code-latest',
          healthy: true,
          latencyMs: 210,
          recentRequests: 18,
          active: true,
        },
        {
          memberId: 'm-ds',
          providerId: 'prov-deepseek',
          model: 'deepseek-reasoner',
          healthy: true,
          latencyMs: 390,
          recentRequests: 6,
        },
      ],
    },
  ],
  recentRoutingDecisions: [
    {
      id: 'preview-dec-1',
      timestamp: now - 2 * min,
      groupId: 'coding-fast',
      groupName: '主力编程',
      strategy: 'smart',
      selectedProviderId: 'prov-volc',
      selectedProviderName: '火山方舟 Coding',
      selectedModel: 'ark-code-latest',
      reason: 'smart latency (210ms)',
      cacheStickyHit: true,
      latencyMs: 210,
      status: 200,
    },
  ],
  privacyMasking: {
    enabled: true,
    maskSecrets: true,
    maskEmails: true,
    maskIps: false,
    actions: {
      secrets: 'block',
      emails: 'mask',
      ips: 'warn',
      custom: 'mask',
    },
    customTerms: ['prod-db.corp.local'],
    neverMask: ['docs@example.com'],
  },
  privacyAudit: [
    {
      id: 'preview-aud-1',
      timestamp: now - 4 * min,
      action: 'masked',
      categories: ['emails'],
      matchCount: 2,
      previewHints: ['a***@corp.io (12 chars)'],
      providerId: 'prov-volc',
      providerName: '火山方舟 Coding',
      backendId: 'claude',
      model: 'ark-code-latest',
    },
    {
      id: 'preview-aud-2',
      timestamp: now - 11 * min,
      action: 'blocked',
      categories: ['secrets'],
      matchCount: 1,
      previewHints: ['sk-p*** (34 chars)'],
      providerId: 'prov-deepseek',
      providerName: 'DeepSeek Official',
      backendId: 'dsh',
      model: 'deepseek-reasoner',
    },
  ],
};

export const PREVIEW_ACCOUNTS: AccountsState = {
  items: [
    {
      id: 'system:claude',
      backendId: 'claude',
      label: '本机默认',
      isSystemDefault: true,
      status: 'authenticated',
      identity: 'alice@example.com',
      plan: 'Max 5x',
    },
    {
      id: 'system:codex',
      backendId: 'codex',
      label: '本机默认',
      isSystemDefault: true,
      status: 'authenticated',
      identity: 'alice@example.com',
      plan: 'Pro',
    },
    {
      id: 'system:dsh',
      backendId: 'dsh',
      label: '本机默认',
      isSystemDefault: true,
      status: 'authenticated',
    },
  ],
  channels: {
    claude: { mode: 'provider', providerId: 'prov-volc' },
    codex: { mode: 'official', accountId: 'system:codex' },
    dsh: { mode: 'provider', providerId: 'prov-deepseek' },
  },
  profiles: {
    activeProfileId: 'sprint',
    previousProfileId: 'budget',
    items: [
      {
        id: 'sprint',
        name: '主力冲刺',
        description: 'Claude 走路由组 + Codex 官方主力',
        icon: 'bolt',
        privacyMaskingEnabled: false,
        entries: [
          { backendId: 'claude', channel: { mode: 'provider', providerId: 'prov-volc' }, model: 'group/coding-fast' },
          { backendId: 'codex', channel: { mode: 'official', accountId: 'system:codex' }, reasoningEffort: 'high' },
        ],
        createdAt: now - 2 * day,
        updatedAt: now - 1 * hour,
      },
      {
        id: 'budget',
        name: '省钱日常',
        description: '全员切 DeepSeek 低倍率渠道 + 开启脱敏',
        icon: 'wallet',
        privacyMaskingEnabled: true,
        entries: [
          { backendId: 'claude', channel: { mode: 'provider', providerId: 'prov-deepseek' }, model: 'deepseek-chat' },
          { backendId: 'dsh', channel: { mode: 'provider', providerId: 'prov-deepseek' }, model: 'deepseek-chat' },
        ],
        createdAt: now - 3 * day,
        updatedAt: now - 6 * hour,
      },
    ],
  },
};

export const PREVIEW_EXTENSIONS: ExtensionsState = {
  skills: {
    items: [
      {
        id: 'code-review-checklist',
        name: 'code-review-checklist',
        description: '按团队规范检查 TypeScript 类型、空值边界与单测覆盖率',
        repoUrl: 'https://github.com/example/agent-skills',
        ref: 'main',
        commit: 'a1b2c3d',
        skillMdPath: '/workspace/harness-deck/.dsh/skills/code-review-checklist/SKILL.md',
        enabled: true,
        installedAt: now - 3 * 24 * hour,
        updatedAt: now - 12 * hour,
      },
    ],
  },
  mcp: {
    servers: [
      {
        id: 'mcp-context7',
        name: 'context7',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        enabled: true,
        agents: ['dsh', 'claude'],
        importedFrom: 'Claude Code',
      },
      {
        id: 'mcp-github',
        name: 'github',
        transport: 'http',
        url: 'https://api.githubcopilot.com/mcp/',
        enabled: false,
        agents: ['dsh'],
      },
    ],
  },
};

export const PREVIEW_PROJECTS: ProjectsState = {
  currentPath: PREVIEW_WORKSPACE_PATH,
  recent: [
    { path: PREVIEW_WORKSPACE_PATH, name: 'harness-deck', lastOpenedAt: now - 5 * min, isCurrent: true },
    { path: '/workspace/beautiful-ui', name: 'beautiful-ui', lastOpenedAt: now - 6 * hour },
  ],
  configs: {
    [PREVIEW_WORKSPACE_PATH]: {
      copyFiles: ['.env.local'],
      setupCommands: ['pnpm install --frozen-lockfile'],
      verifyCommands: ['pnpm typecheck', 'pnpm lint', 'pnpm test'],
    },
  },
};

export const PREVIEW_PREFERENCES: PreferencesState = {
  language: 'auto',
  includeActiveEditor: true,
  showTurnChanges: true,
  fetchQuota: true,
  sessionExpirationDays: 7,
  schedulePermission: 'danger-full-access',
  notifications: {
    enabled: true,
    onlyWhenUnfocused: true,
    onAttention: true,
    onTurnComplete: true,
    onUnexpectedExit: true,
    onScheduledComplete: true,
  },
  advanced: {
    dshPath: '',
    dshProfile: 'web',
    backendTrace: false,
  },
  chatCommands: [
    {
      name: 'verify',
      description: '运行 typecheck、lint 与单测并汇报结果',
      prompt: '请依次运行 pnpm typecheck、pnpm lint 和 pnpm test，并汇总结果。',
    },
  ],
};

export function createInitialSessions(): Record<string, PreviewSessionData> {
  return {
    'session-preview-main': {
      header: {
        id: 'session-preview-main',
        title: '浏览器本地预览模式调试',
        running: false,
        hasOlder: false,
        loadingOlder: false,
        sync: 'live',
        contextUsage: 0.28,
        contextTokens: { used: 36_400, window: 128_000 },
        contextDetail: {
          lastRequest: { input: 1_840, output: 6_200, cacheRead: 24_800, cacheWrite: 3_560, reasoning: 2_400 },
          session: { input: 9_620, output: 21_400, cacheRead: 118_000, cacheWrite: 12_900, reasoning: 8_300 },
          requests: 14,
          cost: { amount: 1.284, currency: 'USD' },
          performance: { ttftMs: 1_240, tokensPerSec: 68.4, durationMs: 4_820 },
        },
        folder: 'harness-deck',
        todos: [
          { content: '梳理 webview-ui 通信入口与主题变量', status: 'completed' },
          { content: '实现浏览器本地预览 Mock Host', status: 'in_progress' },
          { content: '在浏览器中验证各模块交互与样式', status: 'pending' },
        ],
        changes: {
          additions: 118,
          deletions: 6,
          files: [
            { path: 'packages/webview-ui/index.html', additions: 12, deletions: 0, created: true, ref: { kind: 'session', path: 'packages/webview-ui/index.html' } },
            { path: 'packages/webview-ui/src/preview/mockHost.ts', additions: 84, deletions: 0, created: true, ref: { kind: 'session', path: 'packages/webview-ui/src/preview/mockHost.ts' } },
            { path: 'packages/webview-ui/package.json', additions: 22, deletions: 6, ref: { kind: 'session', path: 'packages/webview-ui/package.json' } },
          ],
        },
      },
      interactions: [],
      items: [
        {
          kind: 'user',
          id: 'u-1',
          text: '帮我看一下 webview-ui 能不能直接在浏览器预览，并演示一轮带工具调用和代码修改的回复效果。',
          attachments: [{ kind: 'file', path: 'packages/webview-ui/src/vscode.ts' }],
        },
        {
          kind: 'explore',
          id: 'exp-1',
          summary: '浏览了 3 个文件',
          status: 'ok',
          entries: [
            { id: 'e-1', label: 'read packages/webview-ui/vite.config.ts', status: 'ok', path: 'packages/webview-ui/vite.config.ts' },
            { id: 'e-2', label: 'read packages/webview-ui/src/vscode.ts', status: 'ok', path: 'packages/webview-ui/src/vscode.ts' },
            { id: 'e-3', label: 'grep acquireVsCodeApi packages/webview-ui', status: 'ok' },
          ],
        },
        {
          kind: 'activity',
          id: 'act-edit-1',
          tool: 'edit',
          variant: 'edit',
          label: 'packages/webview-ui/index.html',
          status: 'ok',
          created: true,
          stats: { additions: 12, deletions: 0 },
          diff: { kind: 'tool', callId: 'act-edit-1' },
        },
        {
          kind: 'activity',
          id: 'act-cmd-1',
          tool: 'bash',
          variant: 'command',
          label: 'bash pnpm --filter @harness-deck/webview-ui run typecheck',
          status: 'ok',
          output: '> @harness-deck/webview-ui@0.0.0 typecheck\n> tsc -p tsconfig.json\n\nDone in 1.4s (0 errors)',
        },
        {
          kind: 'assistant',
          id: 'a-1',
          streaming: false,
          reasoning: '已确认生产构建只以 src/main.tsx 为入口，因此可以在 packages/webview-ui 下独立提供 index.html 和 src/preview/mockHost.ts，不影响 VS Code 扩展包产物。',
          markdown: [
            '已经为 `@harness-deck/webview-ui` 接好了**浏览器本地预览模式**（带热更新与交互式 Mock Host）。\n\n',
            '### 已包含的演示能力\n\n',
            '- **实时流式对话**：在下方输入框直接发消息，会模拟推理流（Thinking）、工具执行与 Markdown 代码块流式输出。\n',
            '- **主题实时切换**：点右上角设置 → 外观，可切换浅色 / 深色 / 跟随系统主题。\n',
            '- **工作台五大模块**：顶部可切换 **总览 / 定时 / 智能体 / 任务 / 会话**，支持新建任务、拖拽流转状态、编辑规则。\n\n',
            '```ts\n',
            'export function installPreviewBridge(): void {\n',
            '  window.acquireVsCodeApi = () => ({ postMessage, getState, setState });\n',
            '}\n',
            '```\n\n',
            '| 模块 | 状态 | 说明 |\n| --- | --- | --- |\n| 会话流 | 就绪 | 支持 `@` 补全、`/` 命令与流式回复 |\n| 审批与提问 | 就绪 | 可切换到「待确认」会话体验交互卡片 |\n',
          ].join(''),
        },
        {
          kind: 'changes',
          id: 'chg-1',
          turn: 1,
          source: 'turn',
          total: 2,
          files: [
            { path: 'packages/webview-ui/index.html', additions: 12, deletions: 0, created: true, ref: { kind: 'turn', seq: 1, index: 0 } },
            { path: 'packages/webview-ui/src/preview/mockHost.ts', additions: 84, deletions: 0, created: true, ref: { kind: 'turn', seq: 1, index: 1 } },
          ],
        },
        {
          kind: 'turnDone',
          id: 'td-1',
          durationMs: 4280,
          completed: true,
        },
      ],
    },
    'session-preview-approval': {
      header: {
        id: 'session-preview-approval',
        title: '待确认：验证生产包构建与清理',
        running: false,
        hasOlder: false,
        loadingOlder: false,
        sync: 'live',
        contextUsage: 0.14,
        contextTokens: { used: 18_200, window: 128_000 },
        folder: 'harness-deck',
      },
      items: [
        { kind: 'user', id: 'u-app-1', text: '帮我清理旧构建产物并重新跑一次完整验证。' },
        {
          kind: 'assistant',
          id: 'a-app-1',
          streaming: false,
          markdown: '在执行清理与全量构建命令前，需要先得到你的确认：',
        },
      ],
      interactions: [
        {
          kind: 'approval',
          id: 'apr-preview-1',
          toolName: 'bash',
          reason: '命令请求在完全访问权限下清理并重建工作区产物',
          subject: 'rm -rf packages/*/dist && pnpm run build',
          subjectKind: 'command',
          previewable: false,
          dirtyFiles: [],
          allowAlways: '本会话始终允许此类命令',
        },
      ],
    },
    'session-preview-question': {
      header: {
        id: 'session-preview-question',
        title: '重构计划审阅：Mock Bridge',
        running: false,
        hasOlder: false,
        loadingOlder: false,
        sync: 'live',
        contextUsage: 0.19,
        contextTokens: { used: 24_300, window: 128_000 },
        folder: 'harness-deck',
        planMode: true,
      },
      items: [
        { kind: 'user', id: 'u-q-1', text: '/plan 为浏览器预览模式设计数据结构' },
      ],
      interactions: [
        {
          kind: 'question',
          id: 'q-preview-1',
          questions: [
            {
              id: 'preview-scope',
              header: '预览方案',
              question: '希望浏览器预览默认启动哪种数据模式？',
              detail: '### 预览启动计划\n\n1. 保留 `vite.config.ts` 原有构建入口，零侵入扩展产物。\n2. 通过 `index.html` 加载 `src/preview/main.tsx` 提供浏览器桥接。',
              multiSelect: false,
              options: [
                { label: '内置交互式 Mock（推荐）', description: '零外部依赖，立即可看全部 UI 效果与流式输出' },
                { label: '继续补充计划细节', description: '先讨论与真实后端的 WebSocket 联调方案' },
              ],
              intent: { kind: 'plan-review', approve: '内置交互式 Mock（推荐）', keepPlanning: '继续补充计划细节' },
            },
          ],
        },
      ],
    },
  };
}

export function createInitialSessionList(sessions: Readonly<Record<string, PreviewSessionData>>): SessionListItem[] {
  return Object.entries(sessions).map(([id, data], idx) => ({
    id,
    title: data.header.title,
    updatedAt: now - idx * 15 * min,
    running: data.header.running,
    needsAttention: data.interactions.length > 0,
  }));
}

export function createInitialWorkbench(): WorkbenchState {
  const agents: AgentProfile[] = [
    {
      id: 'builtin-builder',
      name: '全栈构建者',
      specialty: 'TypeScript / React UI 与 Node.js 扩展工程实现',
      instructions: '遵循项目组件库规范，优先复用 shadcn-ui 与 beautifului 原语，修改后验证 typecheck 与测试。',
      backendId: 'dsh',
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
      builtin: true,
      updatedAt: now - 2 * hour,
      tools: { permissionPreset: 'workspace-write', readSearch: true, editWrite: true, bashCommand: true, webFetch: false, mcpTools: true },
    },
    {
      id: 'builtin-reviewer',
      name: '代码审查员',
      specialty: '只读静态审查、边界条件与安全检查',
      instructions: '重点排查竞态、未处理异常与类型缩窄问题，输出可执行修改建议。',
      backendId: 'claude',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      builtin: true,
      updatedAt: now - 5 * hour,
      tools: { permissionPreset: 'read-only', readSearch: true, editWrite: false, bashCommand: false, webFetch: false, mcpTools: false },
    },
  ];

  const schedules: ScheduleRule[] = [
    {
      id: 'sched-nightly',
      name: '每日构建与单测巡检',
      prompt: '运行 pnpm typecheck && pnpm lint && pnpm test，若有失败则总结原因。',
      frequency: { kind: 'daily', time: '09:30' },
      backendId: 'dsh',
      projectPath: PREVIEW_WORKSPACE_PATH,
      enabled: true,
      createdAt: now - 5 * 24 * hour,
      nextRunAt: now + 35 * min,
      lastRunAt: now - 18 * hour,
      lastStatus: 'succeeded',
      runs: [
        {
          id: 'run-1',
          ruleId: 'sched-nightly',
          startedAt: now - 18 * hour,
          endedAt: now - 18 * hour + 42_000,
          status: 'succeeded',
          backendId: 'dsh',
          projectPath: PREVIEW_WORKSPACE_PATH,
          output: 'typecheck、lint 与全部单元测试均已通过。',
        },
      ],
    },
  ];

  const artifacts: ArtifactItem[] = [
    {
      id: 'artifact-preview-report',
      title: '产品需求说明',
      kind: 'document',
      format: 'md',
      path: `${PREVIEW_WORKSPACE_PATH}/docs/artifacts/requirements.md`,
      relativePath: 'docs/artifacts/requirements.md',
      projectPath: PREVIEW_WORKSPACE_PATH,
      projectName: 'harness-deck',
      origin: 'workspace',
      size: 4820,
      version: 2,
      createdAt: now - 2 * day,
      updatedAt: now - 25 * min,
      seenAt: now - 3 * hour,
    },
    {
      id: 'artifact-preview-deck',
      title: '季度发布演示',
      kind: 'slides',
      format: 'pptx',
      path: `${PREVIEW_WORKSPACE_PATH}/docs/artifacts/release-deck.pptx`,
      relativePath: 'docs/artifacts/release-deck.pptx',
      projectPath: PREVIEW_WORKSPACE_PATH,
      projectName: 'harness-deck',
      origin: 'imported',
      size: 1_240_000,
      version: 1,
      createdAt: now - 4 * hour,
      updatedAt: now - 4 * hour,
      seenAt: now - 4 * hour,
    },
    {
      id: 'artifact-preview-sheet',
      title: '发布检查清单',
      kind: 'sheet',
      format: 'csv',
      path: `${PREVIEW_WORKSPACE_PATH}/docs/artifacts/release-checklist.csv`,
      relativePath: 'docs/artifacts/release-checklist.csv',
      projectPath: PREVIEW_WORKSPACE_PATH,
      projectName: 'harness-deck',
      origin: 'workspace',
      size: 960,
      version: 1,
      createdAt: now - 30 * hour,
      updatedAt: now - 30 * hour,
      seenAt: now - 30 * hour,
    },
    {
      id: 'artifact-preview-web',
      title: '落地页原型',
      kind: 'web',
      format: 'html',
      path: `${PREVIEW_WORKSPACE_PATH}/docs/artifacts/landing.html`,
      relativePath: 'docs/artifacts/landing.html',
      projectPath: PREVIEW_WORKSPACE_PATH,
      projectName: 'harness-deck',
      origin: 'workspace',
      size: 5320,
      version: 3,
      createdAt: now - 3 * day,
      updatedAt: now - 2 * hour,
      seenAt: now - 5 * hour,
    },
  ];
  const deletedArtifacts: ArtifactItem[] = [
    {
      id: 'artifact-preview-old',
      title: '旧版规格草稿',
      kind: 'document',
      format: 'md',
      path: `${PREVIEW_WORKSPACE_PATH}/docs/artifacts/old-spec.md`,
      relativePath: 'docs/artifacts/old-spec.md',
      projectPath: PREVIEW_WORKSPACE_PATH,
      projectName: 'harness-deck',
      origin: 'workspace',
      size: 2100,
      version: 1,
      createdAt: now - 9 * day,
      updatedAt: now - 8 * day,
      seenAt: now - 8 * day,
      deletedAt: now - 2 * day,
    },
  ];

  return {
    agents,
    artifacts,
    deletedArtifacts,
    schedules,
    sessionGroups: [
      {
        projectPath: PREVIEW_WORKSPACE_PATH,
        projectName: 'harness-deck',
        isCurrent: true,
        sessions: [
          { id: 'session-preview-main', title: '浏览器本地预览模式调试', projectPath: PREVIEW_WORKSPACE_PATH, backendId: 'dsh', backendName: 'DeepSeek', updatedAt: now - 2 * min, running: false, model: 'DeepSeek Reasoner' },
          { id: 'session-preview-approval', title: '待确认：验证生产包构建与清理', projectPath: PREVIEW_WORKSPACE_PATH, backendId: 'dsh', backendName: 'DeepSeek', updatedAt: now - 15 * min, running: false, needsAttention: true, model: 'DeepSeek Chat' },
          { id: 'session-preview-question', title: '重构计划审阅：Mock Bridge', projectPath: PREVIEW_WORKSPACE_PATH, backendId: 'claude', backendName: 'Claude Code', updatedAt: now - 32 * min, running: false, needsAttention: true, model: 'Claude Sonnet 4' },
        ],
      },
    ],
    sourceControl: {
      available: true,
      root: PREVIEW_WORKSPACE_PATH,
      branch: 'feat/preview',
      remote: 'git@github.com:acme/harness-deck.git',
      files: [
        { path: 'packages/webview-ui/src/App.tsx', status: 'modified', staged: false, additions: 12, deletions: 3 },
        { path: 'packages/shared/src/viewModel.ts', status: 'modified', staged: true, additions: 30, deletions: 2 },
        { path: 'docs/PLAN.md', status: 'untracked', staged: false },
      ],
      additions: 42,
      deletions: 5,
      updatedAt: now,
    },
    overview: {
      waiting: [
        {
          id: 'w-1',
          kind: 'interaction',
          title: '待确认：验证生产包构建与清理',
          subtitle: 'bash: rm -rf packages/*/dist && pnpm run build',
          projectName: 'harness-deck',
          backendName: 'DeepSeek',
          sessionId: 'session-preview-approval',
          projectPath: PREVIEW_WORKSPACE_PATH,
          backendId: 'dsh',
        },
      ],
      todos: [
        { id: 'todo-1', kind: 'agent-todo', content: '实现浏览器本地预览 Mock Host', status: 'in_progress', contextLabel: '浏览器本地预览模式调试', sessionId: 'session-preview-main', projectPath: PREVIEW_WORKSPACE_PATH, backendId: 'dsh' },
      ],
      running: [],
      upcoming: [
        { id: 'up-1', kind: 'schedule', title: '每日构建与单测巡检', backendName: 'DeepSeek', projectName: 'harness-deck', nextRunAt: now + 35 * min, ruleId: 'sched-nightly' },
      ],
      unread: [
        { id: 'un-1', kind: 'schedule-run', title: '每日构建与单测巡检', summary: 'typecheck、lint 与全部单元测试均已通过。', timestamp: now - 5 * min, projectPath: PREVIEW_WORKSPACE_PATH, backendId: 'dsh', ruleId: 'sched-nightly', runId: 'run-1' },
      ],
    },
  };
}

export function createInitialSubSessions(): SubSessionsState {
  return {
    items: [
      {
        id: 'sub-preview-1',
        parentKey: 'dsh:session-preview-main',
        parentBackendId: 'dsh',
        parentSessionId: 'session-preview-main',
        parentTabKey: 'tab-main',
        backendId: 'codebuddy',
        backendName: 'CodeBuddy',
        model: 'hy-4.1-flash',
        title: '解释内置浏览器实现',
        prompt: '请梳理内置浏览器模块（BrowserView 与桌面 WebContentsView）的渲染架构与 IPC 桥接实现，重点说明事件同步和截图链路。',
        projectPath: PREVIEW_WORKSPACE_PATH,
        permission: 'read-only',
        origin: 'agent-mcp',
        status: 'running',
        createdAt: now - 72_000,
        startedAt: now - 70_000,
        currentActivity: '读取 BrowserView.tsx',
        output: '## 1. BrowserView 渲染架构\n\n通过 `WebContentsView` 挂载独立浏览器会话并暴露 IPC 控制桥接，支持实时帧同步、元素标注与 DevTools 面板联动。',
      },
      {
        id: 'sub-preview-2',
        parentKey: 'dsh:session-preview-main',
        parentBackendId: 'dsh',
        parentSessionId: 'session-preview-main',
        parentTabKey: 'tab-main',
        backendId: 'claude',
        backendName: 'Claude Code',
        agentId: 'reviewer',
        agentName: '代码评审专家',
        model: 'sonnet-4.5',
        title: '梳理浏览器 MCP 工具链路',
        prompt: '分析内置浏览器 MCP Server 的注册方式与工具清单，整理调用链路。',
        projectPath: PREVIEW_WORKSPACE_PATH,
        permission: 'read-only',
        origin: 'agent-mcp',
        status: 'succeeded',
        reportedToParent: true,
        createdAt: now - 4 * min,
        startedAt: now - 4 * min + 500,
        endedAt: now - 3 * min,
        output: '已完成浏览器 MCP 工具链路梳理：共注册 15 个工具（navigate / click / type / snapshot / screenshot / evaluate 等），统一经宿主代理安全转发。'.repeat(16),
      },
      {
        id: 'sub-preview-3',
        parentKey: 'dsh:session-preview-main',
        parentBackendId: 'dsh',
        parentSessionId: 'session-preview-main',
        parentTabKey: 'tab-main',
        backendId: 'codex',
        backendName: 'Codex',
        title: '汇总架构图与优化建议',
        prompt: '结合上游浏览器渲染架构和 MCP 工具链路结论，输出整体架构图与性能优化建议。',
        projectPath: PREVIEW_WORKSPACE_PATH,
        permission: 'read-only',
        origin: 'agent-mcp',
        status: 'queued',
        after: ['sub-preview-1'],
        autoReport: true,
        createdAt: now - 60_000,
      },
    ],
  };
}
