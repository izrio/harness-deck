import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  normalizeSessionExpirationDays,
  type AdvancedPreferences,
  type AppearanceState,
  type ChatCommand,
  type ChatCommandField,
  type ChatCommandFieldOption,
  type ChatCommandFieldType,
  type MotionMode,
  type NotificationPreferences,
  type OrchestrationExecutionMode,
  type OrchestrationFormation,
  type OrchestrationPreferences,
  type PreferencesState,
  type StandingOrders,
  type SubSessionPermissionPreset,
  type ThemePreset,
  type WebviewToHost,
  type WorkflowRecipe,
  type WorkflowStepSpec,
} from '@harness-deck/shared';
import type { SchedulePermissionPreset } from '../../hub/UnattendedRunner.ts';
import { safeProfile } from '../../runtime/launch.ts';
import type { HostPlatform } from '../HostPlatform.ts';

export interface PreferencesModuleDeps {
  readonly platform: HostPlatform;
  readonly onQuotaDisabled: () => void;
}

export interface PreferencesModule {
  readonly writeSetting: (sub: string | undefined, key: string, value: unknown) => Promise<void>;
  readonly readSchedulePermission: () => SchedulePermissionPreset;
  readonly readOrchestrationPreferences: () => OrchestrationPreferences;
  readonly readNotificationPreferences: () => NotificationPreferences;
  readonly readAdvancedPreferences: () => AdvancedPreferences;
  readonly readChatCommands: () => ChatCommand[];
  readonly isQuotaFetchEnabled: () => boolean;
  readonly readSessionExpirationDays: () => number;
  readonly readKeepAwakeWhileRunning: () => boolean;
  readonly readPreferences: () => PreferencesState;
  readonly readAppearance: () => AppearanceState;
  readonly applyAppearancePatch: (
    patch: Extract<WebviewToHost, { type: 'setAppearance' }>['payload'],
  ) => Promise<void>;
  readonly applyPreferencesPatch: (
    patch: Extract<WebviewToHost, { type: 'setPreferences' }>['payload'],
  ) => Promise<void>;
}

const MAX_WORKFLOW_RECIPES = 60;
const MAX_WORKFLOW_STEPS = 12;
const MAX_CHAT_COMMAND_FIELDS = 40;
const MAX_TARGET_PATHS = 64;
const MAX_OBJECTIVES = 32;

const CHAT_COMMAND_FIELD_TYPES: ReadonlySet<ChatCommandFieldType> = new Set([
  'text',
  'textarea',
  'select',
  'checkbox',
  'number',
  'date',
  'file',
  'image',
]);

function isOrchestrationFormation(value: unknown): value is OrchestrationFormation {
  return value === 'relay' || value === 'pincer' || value === 'race' || value === 'cover';
}

function sanitizeTargetPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= MAX_TARGET_PATHS) break;
    const cleaned = trimOptionalString(item, 1_024);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function sanitizeStandingOrders(raw: unknown): StandingOrders | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const rawBudget = obj.maxBudgetUsd;
  const maxBudgetUsd =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget)
      ? Math.min(500, Math.max(0.5, rawBudget))
      : undefined;
  const rawDuration = obj.maxDurationMinutes;
  const maxDurationMinutes =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration)
      ? Math.min(240, Math.max(1, Math.round(rawDuration)))
      : undefined;
  const isolatedWorktreePerMember = obj.isolatedWorktreePerMember !== false;
  const forbidPushToMain = obj.forbidPushToMain !== false;
  const objectives: string[] = [];
  if (Array.isArray(obj.objectives)) {
    const seen = new Set<string>();
    for (const entry of obj.objectives) {
      if (objectives.length >= MAX_OBJECTIVES) break;
      const trimmed = trimOptionalString(entry, 500);
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      objectives.push(trimmed);
    }
  }
  return {
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(maxDurationMinutes !== undefined ? { maxDurationMinutes } : {}),
    isolatedWorktreePerMember,
    forbidPushToMain,
    objectives,
  };
}

function sanitizeChatCommandFields(raw: unknown): ChatCommandField[] {
  if (!Array.isArray(raw)) return [];
  const fields: ChatCommandField[] = [];
  const seenKeys = new Set<string>();
  for (const item of raw) {
    if (fields.length >= MAX_CHAT_COMMAND_FIELDS) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const key = trimOptionalString(obj.key, 80);
    const label = trimOptionalString(obj.label, 120);
    const type = typeof obj.type === 'string' && CHAT_COMMAND_FIELD_TYPES.has(obj.type as ChatCommandFieldType)
      ? (obj.type as ChatCommandFieldType)
      : undefined;
    if (!key || !label || !type || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const placeholder = trimOptionalString(obj.placeholder, 300);
    const description = trimOptionalString(obj.description, 500);
    const required = obj.required === true;
    const defaultValue =
      typeof obj.defaultValue === 'string'
        ? obj.defaultValue.slice(0, 4_000)
        : typeof obj.defaultValue === 'number' && Number.isFinite(obj.defaultValue)
          ? obj.defaultValue
          : typeof obj.defaultValue === 'boolean'
            ? obj.defaultValue
            : undefined;
    let options: ChatCommandFieldOption[] | undefined;
    if (Array.isArray(obj.options)) {
      const parsedOptions: ChatCommandFieldOption[] = [];
      for (const opt of obj.options) {
        if (parsedOptions.length >= 100) break;
        if (!opt || typeof opt !== 'object') continue;
        const o = opt as Record<string, unknown>;
        const optLabel = trimOptionalString(o.label, 120);
        const optValue = typeof o.value === 'string' ? o.value.trim().slice(0, 300) : '';
        if (!optLabel || !optValue) continue;
        parsedOptions.push({ label: optLabel, value: optValue });
      }
      if (parsedOptions.length > 0) options = parsedOptions;
    }
    const min = typeof obj.min === 'number' && Number.isFinite(obj.min) ? obj.min : undefined;
    const max = typeof obj.max === 'number' && Number.isFinite(obj.max) ? obj.max : undefined;
    const step = typeof obj.step === 'number' && Number.isFinite(obj.step) && obj.step > 0 ? obj.step : undefined;
    const accept = trimOptionalString(obj.accept, 200);
    const multiple = obj.multiple === true;

    fields.push({
      key,
      label,
      type,
      ...(placeholder ? { placeholder } : {}),
      ...(description ? { description } : {}),
      ...(required ? { required: true } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(options ? { options } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(step !== undefined ? { step } : {}),
      ...(accept ? { accept } : {}),
      ...(multiple ? { multiple: true } : {}),
    });
  }
  return fields;
}

function sanitizeChatCommands(raw: unknown): ChatCommand[] {
  if (!Array.isArray(raw)) return [];
  const result: ChatCommand[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= 200) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawName = typeof obj.name === 'string' ? obj.name.trim().replace(/^\/+/u, '') : '';
    const rawPrompt = typeof obj.prompt === 'string' ? obj.prompt : '';
    const rawDesc = typeof obj.description === 'string' ? obj.description.trim() : '';
    if (!rawName || /\s/u.test(rawName) || !rawPrompt.trim()) continue;
    const key = rawName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const fields = sanitizeChatCommandFields(obj.fields);
    const model = trimOptionalString(obj.model, 200);
    const reasoningEffort = trimOptionalString(obj.reasoningEffort, 100);
    const shortcut = trimOptionalString(obj.shortcut, 80);
    result.push({
      name: rawName,
      prompt: rawPrompt,
      ...(rawDesc ? { description: rawDesc } : {}),
      ...(fields.length > 0 ? { fields } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(shortcut ? { shortcut } : {}),
    });
  }
  return result;
}

function isSubSessionPermissionPreset(value: unknown): value is SubSessionPermissionPreset {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access';
}

function trimOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function sanitizeWorkflowRecipes(raw: unknown): WorkflowRecipe[] {
  if (!Array.isArray(raw)) return [];
  const recipes: WorkflowRecipe[] = [];
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (recipes.length >= MAX_WORKFLOW_RECIPES) break;
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const id = trimOptionalString(obj.id, 100);
    const rawName = typeof obj.name === 'string' ? obj.name.trim().replace(/^\/+/u, '') : '';
    const title = trimOptionalString(obj.title, 120);
    if (!id || !rawName || rawName.length > 64 || /\s/u.test(rawName) || !title) continue;
    const nameKey = rawName.toLowerCase();
    if (seenNames.has(nameKey)) continue;
    if (!Array.isArray(obj.steps)) continue;

    const rawSteps: WorkflowStepSpec[] = [];
    const seenStepIds = new Set<string>();
    for (const stepItem of obj.steps) {
      if (rawSteps.length >= MAX_WORKFLOW_STEPS) break;
      if (!stepItem || typeof stepItem !== 'object') continue;
      const s = stepItem as Record<string, unknown>;
      const stepId = trimOptionalString(s.id, 64);
      const label = trimOptionalString(s.label, 120);
      const backendId = trimOptionalString(s.backendId, 100);
      if (!stepId || !label || !backendId || seenStepIds.has(stepId)) continue;
      seenStepIds.add(stepId);
      const agentId = trimOptionalString(s.agentId, 100);
      const model = trimOptionalString(s.model, 200);
      const reasoningEffort = trimOptionalString(s.reasoningEffort, 100);
      const permission = isSubSessionPermissionPreset(s.permission) ? s.permission : undefined;
      const rolePrompt = trimOptionalString(s.rolePrompt, 8_000);
      const rawAfter = Array.isArray(s.after)
        ? s.after
            .map((dep) => trimOptionalString(dep, 64))
            .filter((dep): dep is string => Boolean(dep) && dep !== stepId)
        : [];
      const targetPaths = sanitizeTargetPaths(s.targetPaths);
      rawSteps.push({
        id: stepId,
        label,
        backendId,
        ...(agentId ? { agentId } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(permission ? { permission } : {}),
        ...(rolePrompt ? { rolePrompt } : {}),
        ...(rawAfter.length > 0 ? { after: rawAfter } : {}),
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
      });
    }

    if (rawSteps.length === 0) continue;

    const steps: WorkflowStepSpec[] = rawSteps.map((step) => {
      if (!step.after || step.after.length === 0) return step;
      const seenDeps = new Set<string>();
      const validAfter: string[] = [];
      for (const dep of step.after) {
        if (validAfter.length >= MAX_WORKFLOW_STEPS) break;
        if (dep === step.id || !seenStepIds.has(dep) || seenDeps.has(dep)) continue;
        seenDeps.add(dep);
        validAfter.push(dep);
      }
      if (validAfter.length > 0) {
        return { ...step, after: validAfter };
      }
      const { after: _ignored, ...rest } = step;
      return rest;
    });

    const description = trimOptionalString(obj.description, 400);
    const mode: OrchestrationExecutionMode = obj.mode === 'direct' ? 'direct' : 'guided';
    const formation = isOrchestrationFormation(obj.formation) ? obj.formation : undefined;
    const standingOrders = sanitizeStandingOrders(obj.standingOrders);
    seenNames.add(nameKey);
    recipes.push({
      id,
      name: rawName,
      title,
      ...(description ? { description } : {}),
      mode,
      steps,
      ...(obj.builtin === true ? { builtin: true } : {}),
      ...(formation ? { formation } : {}),
      ...(standingOrders ? { standingOrders } : {}),
    });
  }
  return recipes;
}

export function createPreferencesModule(deps: PreferencesModuleDeps): PreferencesModule {
  const { platform } = deps;

  const writeSetting = async (sub: string | undefined, key: string, value: unknown): Promise<void> => {
    const fullKey = sub ? `${sub}.${key}` : key;
    await platform.settings.update(fullKey, value);
  };

  const readSchedulePermission = (): SchedulePermissionPreset => {
    const raw = platform.settings.get<string>('schedules.permission', 'danger-full-access');
    return raw === 'workspace-write' || raw === 'read-only' ? raw : 'danger-full-access';
  };

  const readOrchestrationPreferences = (): OrchestrationPreferences => {
    const enabled = platform.settings.get<boolean>('orchestration.enabled', true) !== false;
    const rawPolicy = platform.settings.get<string>('orchestration.permissionPolicy', 'inherit-capped');
    const permissionPolicy: OrchestrationPreferences['permissionPolicy'] =
      rawPolicy === 'inherit-full' || rawPolicy === 'read-only' || rawPolicy === 'workspace-write'
        ? rawPolicy
        : 'inherit-capped';
    const rawConcurrency = platform.settings.get<number>('orchestration.maxConcurrency', 4);
    const maxConcurrency = Number.isFinite(rawConcurrency)
      ? Math.max(1, Math.min(8, Math.round(rawConcurrency)))
      : 4;
    const recipes = sanitizeWorkflowRecipes(platform.settings.get<unknown>('orchestration.recipes', []));
    const defaultStandingOrders = sanitizeStandingOrders(
      platform.settings.get<unknown>('orchestration.defaultStandingOrders', undefined),
    );
    return {
      enabled,
      permissionPolicy,
      maxConcurrency,
      ...(recipes.length > 0 ? { recipes } : {}),
      ...(defaultStandingOrders ? { defaultStandingOrders } : {}),
    };
  };

  const readNotificationPreferences = (): NotificationPreferences => ({
    enabled: platform.settings.get<boolean>('notifications.enabled', true),
    onlyWhenUnfocused: platform.settings.get<boolean>('notifications.onlyWhenUnfocused', true),
    onAttention: platform.settings.get<boolean>('notifications.onAttention', true),
    onTurnComplete: platform.settings.get<boolean>('notifications.onTurnComplete', true),
    onUnexpectedExit: platform.settings.get<boolean>('notifications.onUnexpectedExit', true),
    onScheduledComplete: platform.settings.get<boolean>('notifications.onScheduledComplete', true),
  });

  const readAdvancedPreferences = (): AdvancedPreferences => ({
    dshPath: platform.settings.get<string>('dsh.path', ''),
    dshProfile: safeProfile(platform.settings.get<string>('dsh.profile', 'web') || 'web'),
    zcodePath: platform.settings.get<string>('zcode.path', ''),
    claudePath: platform.settings.get<string>('claude.path', ''),
    piPath: platform.settings.get<string>('pi.path', ''),
    codexPath: platform.settings.get<string>('codex.path', ''),
    codebuddyPath: platform.settings.get<string>('codebuddy.path', ''),
    backendTrace: platform.settings.get<boolean>('backendTrace', false),
  });

  const readChatCommands = (): ChatCommand[] =>
    sanitizeChatCommands(platform.settings.get<unknown>('chatCommands', []));

  const isQuotaFetchEnabled = (): boolean => platform.settings.get<boolean>('quota.enabled', true);

  const readKeepAwakeWhileRunning = (): boolean =>
    platform.settings.get<boolean>('power.keepAwakeWhileRunning', true) !== false;

  const readSessionExpirationDays = (): number =>
    normalizeSessionExpirationDays(
      platform.settings.get<number>('sessions.expirationDays', DEFAULT_SESSION_EXPIRATION_DAYS),
    );

  const readPreferences = (): PreferencesState => {
    const rawLang = platform.settings.get<string>('ui.language', 'auto');
    const language: PreferencesState['language'] = rawLang === 'zh' || rawLang === 'en' ? rawLang : 'auto';
    return {
      language,
      includeActiveEditor: platform.settings.get<boolean>('context.includeActiveEditor', true),
      showTurnChanges: platform.settings.get<boolean>('ui.showTurnChanges', false),
      fetchQuota: isQuotaFetchEnabled(),
      keepAwakeWhileRunning: readKeepAwakeWhileRunning(),
      sessionExpirationDays: readSessionExpirationDays(),
      schedulePermission: readSchedulePermission(),
      orchestration: readOrchestrationPreferences(),
      notifications: readNotificationPreferences(),
      advanced: readAdvancedPreferences(),
      chatCommands: readChatCommands(),
    };
  };

  const readAppearance = (): AppearanceState => {
    const rawTheme = platform.settings.get<string>('ui.theme', 'dark');
    const theme = rawTheme === 'light' || rawTheme === 'dark' || rawTheme === 'system' ? rawTheme : 'dark';
    const rawPreset = platform.settings.get<string>('ui.preset', 'default');
    const preset: ThemePreset | undefined =
      rawPreset === 'grove' || rawPreset === 'ocean' || rawPreset === 'ember' || rawPreset === 'iris'
        ? rawPreset
        : undefined;
    const highContrast = platform.settings.get<boolean>('ui.highContrast', false);
    const rawMotion = platform.settings.get<string>('ui.motion', 'system');
    const motion: MotionMode | undefined = rawMotion === 'on' || rawMotion === 'reduced' ? rawMotion : undefined;
    const size = platform.settings.get<number>('ui.fontSize', 0);
    const family = platform.settings.get<string>('ui.fontFamily', '').trim();
    const lineHeight = platform.settings.get<number>('ui.lineHeight', 0);
    const paragraphSpacing = platform.settings.get<number>('ui.paragraphSpacing', -1);
    const contentWidth = platform.settings.get<number>('ui.contentWidth', 0);
    const code = platform.settings.get<string>('ui.codeFontFamily', '').trim();
    const terminalFontSize = platform.settings.get<number>('ui.terminalFontSize', 0);
    const terminalLineHeight = platform.settings.get<number>('ui.terminalLineHeight', 0);
    return {
      ...(theme ? { theme } : {}),
      ...(preset ? { preset } : {}),
      ...(highContrast ? { highContrast: true } : {}),
      ...(motion ? { motion } : {}),
      ...(Number.isFinite(size) && size > 0 ? { fontSize: Math.min(32, Math.max(8, Math.round(size))) } : {}),
      ...(family ? { fontFamily: family } : {}),
      ...(Number.isFinite(lineHeight) && lineHeight > 0
        ? { lineHeight: Math.min(2.4, Math.max(1.2, Number(lineHeight.toFixed(2)))) }
        : {}),
      ...(Number.isFinite(paragraphSpacing) && paragraphSpacing >= 0
        ? { paragraphSpacing: Math.min(32, Math.max(0, Math.round(paragraphSpacing))) }
        : {}),
      ...(Number.isFinite(contentWidth) && contentWidth > 0
        ? { contentWidth: Math.min(1600, Math.max(520, Math.round(contentWidth))) }
        : {}),
      ...(code ? { codeFontFamily: code } : {}),
      ...(Number.isFinite(terminalFontSize) && terminalFontSize > 0
        ? { terminalFontSize: Math.min(24, Math.max(9, Math.round(terminalFontSize))) }
        : {}),
      ...(Number.isFinite(terminalLineHeight) && terminalLineHeight > 0
        ? { terminalLineHeight: Math.min(2.4, Math.max(1.1, Number(terminalLineHeight.toFixed(2)))) }
        : {}),
    };
  };

  const applyAppearancePatch = async (
    patch: Extract<WebviewToHost, { type: 'setAppearance' }>['payload'],
  ): Promise<void> => {
    for (const [key, value] of Object.entries(patch) as [string, number | string | boolean | null | undefined][]) {
      if (value === undefined) continue;
      const cleared =
        value === null ||
        value === '' ||
        (key === 'theme' && value === 'dark') ||
        (key === 'preset' && value === 'default') ||
        (key === 'highContrast' && value === false) ||
        (key === 'motion' && value === 'system') ||
        (key === 'paragraphSpacing' && typeof value === 'number' && value < 0) ||
        (key !== 'paragraphSpacing' && typeof value === 'number' && value <= 0);
      await writeSetting('ui', key, cleared ? undefined : value);
    }
  };

  const applyPreferencesPatch = async (
    patch: Extract<WebviewToHost, { type: 'setPreferences' }>['payload'],
  ): Promise<void> => {
    if (patch.language !== undefined) {
      await writeSetting('ui', 'language', patch.language === 'auto' ? undefined : patch.language);
    }
    if (patch.includeActiveEditor !== undefined) {
      await writeSetting('context', 'includeActiveEditor', patch.includeActiveEditor);
    }
    if (patch.showTurnChanges !== undefined) {
      await writeSetting('ui', 'showTurnChanges', patch.showTurnChanges);
    }
    if (patch.fetchQuota !== undefined) {
      await writeSetting('quota', 'enabled', patch.fetchQuota);
      if (!patch.fetchQuota) {
        deps.onQuotaDisabled();
      }
    }
    if (patch.sessionExpirationDays !== undefined) {
      const normalized = normalizeSessionExpirationDays(patch.sessionExpirationDays);
      await writeSetting(
        'sessions',
        'expirationDays',
        normalized === DEFAULT_SESSION_EXPIRATION_DAYS ? undefined : normalized,
      );
    }
    if (patch.schedulePermission !== undefined) {
      await writeSetting(
        'schedules',
        'permission',
        patch.schedulePermission === 'danger-full-access' ? undefined : patch.schedulePermission,
      );
    }
    if (patch.orchestration) {
      if (patch.orchestration.enabled !== undefined) {
        await writeSetting('orchestration', 'enabled', patch.orchestration.enabled ? undefined : false);
      }
      if (patch.orchestration.permissionPolicy !== undefined) {
        await writeSetting(
          'orchestration',
          'permissionPolicy',
          patch.orchestration.permissionPolicy === 'inherit-capped' ? undefined : patch.orchestration.permissionPolicy,
        );
      }
      if (patch.orchestration.maxConcurrency !== undefined) {
        const clamped = Math.max(1, Math.min(8, Math.round(patch.orchestration.maxConcurrency)));
        await writeSetting('orchestration', 'maxConcurrency', clamped === 4 ? undefined : clamped);
      }
      if (patch.orchestration.recipes !== undefined) {
        const sanitized = sanitizeWorkflowRecipes(patch.orchestration.recipes);
        await writeSetting('orchestration', 'recipes', sanitized.length > 0 ? sanitized : undefined);
      }
      if (patch.orchestration.defaultStandingOrders !== undefined) {
        const sanitized = sanitizeStandingOrders(patch.orchestration.defaultStandingOrders);
        await writeSetting('orchestration', 'defaultStandingOrders', sanitized);
      }
    }
    if (patch.notifications) {
      for (const [key, value] of Object.entries(patch.notifications)) {
        if (value !== undefined) await writeSetting('notifications', key, value);
      }
    }
    if (patch.advanced) {
      if (patch.advanced.dshPath !== undefined) {
        await writeSetting('dsh', 'path', patch.advanced.dshPath.trim() || undefined);
      }
      if (patch.advanced.dshProfile !== undefined) {
        const trimmed = patch.advanced.dshProfile.trim();
        const normalized = trimmed ? safeProfile(trimmed) : 'web';
        await writeSetting('dsh', 'profile', normalized === 'web' ? undefined : normalized);
      }
      if (patch.advanced.zcodePath !== undefined) {
        await writeSetting('zcode', 'path', patch.advanced.zcodePath.trim() || undefined);
      }
      if (patch.advanced.claudePath !== undefined) {
        await writeSetting('claude', 'path', patch.advanced.claudePath.trim() || undefined);
      }
      if (patch.advanced.piPath !== undefined) {
        await writeSetting('pi', 'path', patch.advanced.piPath.trim() || undefined);
      }
      if (patch.advanced.codexPath !== undefined) {
        await writeSetting('codex', 'path', patch.advanced.codexPath.trim() || undefined);
      }
      if (patch.advanced.codebuddyPath !== undefined) {
        await writeSetting('codebuddy', 'path', patch.advanced.codebuddyPath.trim() || undefined);
      }
      if (patch.advanced.backendTrace !== undefined) {
        await writeSetting(undefined, 'backendTrace', patch.advanced.backendTrace);
      }
    }
    if (patch.chatCommands !== undefined) {
      const sanitized = sanitizeChatCommands(patch.chatCommands);
      await writeSetting(undefined, 'chatCommands', sanitized.length > 0 ? sanitized : undefined);
    }
    if (patch.keepAwakeWhileRunning !== undefined) {
      await writeSetting('power', 'keepAwakeWhileRunning', patch.keepAwakeWhileRunning ? undefined : false);
    }
  };

  return {
    writeSetting,
    readSchedulePermission,
    readOrchestrationPreferences,
    readNotificationPreferences,
    readAdvancedPreferences,
    readChatCommands,
    isQuotaFetchEnabled,
    readSessionExpirationDays,
    readKeepAwakeWhileRunning,
    readPreferences,
    readAppearance,
    applyAppearancePatch,
    applyPreferencesPatch,
  };
}
