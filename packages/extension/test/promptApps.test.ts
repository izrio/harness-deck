import { describe, expect, it } from 'vitest';
import {
  buildDefaultFieldValues,
  extractPromptPlaceholders,
  renderPromptAppTemplate,
  validatePromptAppValues,
  type ChatCommandField,
} from '@harness-deck/shared';
import { parseWebviewMessage } from '@harness-deck/shared/bridge-schema';

describe('promptApps', () => {
  describe('extractPromptPlaceholders', () => {
    it('extracts unique placeholders in first-seen order and trims whitespace', () => {
      const template = 'Review {{ file }} on {{branch}} vs {{ file }} for {{reviewer_1}} ({{ target-env }}).';
      expect(extractPromptPlaceholders(template)).toEqual(['file', 'branch', 'reviewer_1', 'target-env']);
    });

    it('supports CJK/unicode keys and ignores empty braces', () => {
      const template = '检查 {{文件名}} 的变更，忽略 {{}} 与 {{   }}，再次引用 {{文件名}} 与 {{版本.号}}。';
      expect(extractPromptPlaceholders(template)).toEqual(['文件名', '版本.号']);
    });

    it('returns empty array for empty or placeholder-free templates', () => {
      expect(extractPromptPlaceholders('')).toEqual([]);
      expect(extractPromptPlaceholders('No placeholders here.')).toEqual([]);
    });
  });

  describe('renderPromptAppTemplate', () => {
    it('replaces provided values including strings, numbers, booleans, and arrays', () => {
      const template = 'Target: {{target}}\nCount: {{count}}\nStrict: {{strict}}\nTags: {{tags}}';
      expect(
        renderPromptAppTemplate(template, {
          target: 'packages/shared',
          count: 3,
          strict: true,
          tags: ['p2', 'ui'],
        }),
      ).toBe('Target: packages/shared\nCount: 3\nStrict: true\nTags: p2, ui');
    });

    it('performs single-pass replacement and prevents double expansion of user values', () => {
      const template = 'Input: {{a}}, Second: {{b}}';
      const rendered = renderPromptAppTemplate(template, {
        a: '{{b}}',
        b: 'EXPANDED_SECRET',
      });
      expect(rendered).toBe('Input: {{b}}, Second: EXPANDED_SECRET');

      const selfRef = renderPromptAppTemplate('Echo: {{x}}', { x: '{{x}} {{y}}', y: 'boom' });
      expect(selfRef).toBe('Echo: {{x}} {{y}}');
    });

    it('preserves missing/undefined placeholders and ignores prototype properties', () => {
      const template = 'Keep {{missing}} and {{undef}} and {{toString}} and {{constructor}}.';
      expect(renderPromptAppTemplate(template, { undef: undefined })).toBe(
        'Keep {{missing}} and {{undef}} and {{toString}} and {{constructor}}.',
      );
    });

    it('replaces explicitly empty string values and handles non-finite numbers', () => {
      expect(renderPromptAppTemplate('A=[{{a}}] N=[{{n}}]', { a: '', n: Number.NaN })).toBe('A=[] N=[]');
    });
  });

  describe('buildDefaultFieldValues', () => {
    it('populates defaults by explicit defaultValue or field type', () => {
      const fields: readonly ChatCommandField[] = [
        { key: 'title', label: 'Title', type: 'text', defaultValue: 'Fix bug' },
        { key: 'notes', label: 'Notes', type: 'textarea' },
        { key: 'count', label: 'Count', type: 'number', defaultValue: 5 },
        { key: 'strict', label: 'Strict', type: 'checkbox' },
        { key: 'includeTests', label: 'Include Tests', type: 'checkbox', defaultValue: true },
        { key: 'due', label: 'Due', type: 'date' },
      ];
      expect(buildDefaultFieldValues(fields)).toEqual({
        title: 'Fix bug',
        notes: '',
        count: '5',
        strict: 'false',
        includeTests: 'true',
        due: '',
      });
    });
  });

  describe('validatePromptAppValues', () => {
    const fields: readonly ChatCommandField[] = [
      { key: 'target', label: 'Target', type: 'text', required: true },
      { key: 'retries', label: 'Retries', type: 'number', min: 1, max: 5 },
      {
        key: 'mode',
        label: 'Mode',
        type: 'select',
        required: true,
        options: [
          { label: 'Fast', value: 'fast' },
          { label: 'Deep', value: 'deep' },
        ],
      },
      { key: 'date', label: 'Date', type: 'date' },
      { key: 'confirm', label: 'Confirm', type: 'checkbox', required: true },
      { key: 'files', label: 'Files', type: 'file', required: true },
    ];

    it('passes when all constraints are satisfied', () => {
      const res = validatePromptAppValues(fields, {
        target: 'src/index.ts',
        retries: '3',
        mode: 'deep',
        date: '2026-12-28',
        confirm: 'true',
        files: ['a.ts'],
      });
      expect(res).toEqual({ valid: true, errors: {} });
    });

    it('reports required, numeric range, select option, date, and checkbox errors', () => {
      const res = validatePromptAppValues(fields, {
        target: '   ',
        retries: 10,
        mode: 'invalid',
        date: '2026-02-30',
        confirm: 'false',
        files: [],
      });
      expect(res.valid).toBe(false);
      expect(Object.keys(res.errors).sort()).toEqual(['confirm', 'date', 'files', 'mode', 'retries', 'target']);
    });

    it('rejects non-numeric strings, below-min numbers, and invalid checkbox values', () => {
      const res = validatePromptAppValues(
        [
          { key: 'num', label: 'Num', type: 'number', min: 2 },
          { key: 'flag', label: 'Flag', type: 'checkbox' },
        ],
        { num: 'abc', flag: 'maybe' },
      );
      expect(res.valid).toBe(false);
      expect(res.errors.num).toMatch(/valid number/i);
      expect(res.errors.flag).toMatch(/true or false/i);

      const minRes = validatePromptAppValues([{ key: 'num', label: 'Num', type: 'number', min: 2 }], { num: 1 });
      expect(minRes.valid).toBe(false);
      expect(minRes.errors.num).toMatch(/at least 2/i);
    });
  });

  describe('shared bridge schema compatibility', () => {
    it('parses new Wave 3-A bridge messages cleanly', () => {
      expect(
        parseWebviewMessage({ type: 'setPreferences', payload: { keepAwakeWhileRunning: true } })?.type,
      ).toBe('setPreferences');
      expect(
        parseWebviewMessage({ type: 'setChromeRelayEnabled', payload: { enabled: true } })?.type,
      ).toBe('setChromeRelayEnabled');
      expect(
        parseWebviewMessage({ type: 'regenerateChromeRelayToken', payload: {} })?.type,
      ).toBe('regenerateChromeRelayToken');
      expect(
        parseWebviewMessage({ type: 'openChromeExtensionFolder', payload: {} })?.type,
      ).toBe('openChromeExtensionFolder');
      expect(
        parseWebviewMessage({ type: 'setSessionIncognito', payload: { incognito: true } })?.type,
      ).toBe('setSessionIncognito');
      expect(
        parseWebviewMessage({
          type: 'memoryAdd',
          payload: { content: 'Use pnpm', scope: 'global', durability: 'permanent', importance: 0.9, tags: ['tooling'] },
        })?.type,
      ).toBe('memoryAdd');
      expect(
        parseWebviewMessage({
          type: 'prepareOrchestrationBriefing',
          payload: {
            goal: 'Refactor shared types',
            formation: 'pincer',
            steps: [{ id: 's1', label: 'Shared', backendId: 'codex', targetPaths: ['packages/shared'] }],
            standingOrders: {
              maxBudgetUsd: 10,
              maxDurationMinutes: 30,
              isolatedWorktreePerMember: true,
              forbidPushToMain: true,
              objectives: ['pnpm typecheck'],
            },
          },
        })?.type,
      ).toBe('prepareOrchestrationBriefing');
      expect(
        parseWebviewMessage({
          type: 'confirmOrchestrationBriefing',
          payload: {
            briefingId: 'brief-1',
            resolutions: [{ type: 'serialize', path: 'packages/shared', stepIds: ['s1', 's2'] }],
            executeMode: 'guided',
          },
        })?.type,
      ).toBe('confirmOrchestrationBriefing');
      expect(
        parseWebviewMessage({ type: 'dismissOrchestrationBriefing', payload: {} })?.type,
      ).toBe('dismissOrchestrationBriefing');
      expect(
        parseWebviewMessage({
          type: 'setPreferences',
          payload: {
            chatCommands: [
              {
                name: 'review',
                prompt: 'Review {{target}}',
                fields: [{ key: 'target', label: 'Target', type: 'text', required: true }],
                model: 'claude-sonnet-4-5',
                shortcut: 'mod+shift+r',
              },
            ],
          },
        })?.type,
      ).toBe('setPreferences');
    });
  });
});
