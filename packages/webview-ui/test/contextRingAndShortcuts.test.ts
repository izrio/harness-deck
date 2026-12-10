// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { splitFiveDimensions } from '../src/components/ContextRing.tsx';
import {
  resolveApprovalShortcut,
  shouldIgnoreApprovalShortcutTarget,
} from '../src/components/Interactions.tsx';

describe('splitFiveDimensions', () => {
  it('splits output into pure text output and reasoning without double counting', () => {
    const dims = splitFiveDimensions({
      input: 1_200,
      cacheRead: 8_000,
      cacheWrite: 500,
      output: 1_000,
      reasoning: 400,
    });
    expect(dims).toEqual({
      cacheRead: 8_000,
      cacheWrite: 500,
      input: 1_200,
      output: 600,
      reasoning: 400,
    });
    expect(dims.cacheRead + dims.cacheWrite + dims.input + dims.output + dims.reasoning).toBe(10_700);
  });

  it('clamps reasoning to output when backend reports reasoning > output', () => {
    const dims = splitFiveDimensions({
      input: 100,
      cacheRead: 0,
      cacheWrite: 0,
      output: 200,
      reasoning: 300,
    });
    expect(dims.output).toBe(0);
    expect(dims.reasoning).toBe(200);
  });
});

describe('resolveApprovalShortcut', () => {
  const baseEvent = {
    defaultPrevented: false,
    isComposing: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
  };
  const baseOpts = {
    blocked: false,
    remoteReadOnly: false,
    allowAlways: true,
    previewable: true,
  };

  it('maps Enter/Y, A, Escape/N, P cleanly', () => {
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Enter' }, baseOpts)).toBe('allow');
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'y' }, baseOpts)).toBe('allow');
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'A' }, baseOpts)).toBe('allowAlways');
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Escape' }, baseOpts)).toBe('reject');
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'n' }, baseOpts)).toBe('reject');
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'p' }, baseOpts)).toBe('preview');
  });

  it('respects blocked, modifier keys, IME composing, and remoteReadOnly guards', () => {
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Enter' }, { ...baseOpts, blocked: true })).toBeUndefined();
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Escape' }, { ...baseOpts, blocked: true })).toBe('reject');
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Enter', metaKey: true }, baseOpts)).toBeUndefined();
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Enter', isComposing: true }, baseOpts)).toBeUndefined();
    expect(resolveApprovalShortcut({ ...baseEvent, key: 'Escape' }, { ...baseOpts, remoteReadOnly: true })).toBeUndefined();
  });

  it('ignores Enter when an interactive control (such as a Reject button) has focus', () => {
    const button = document.createElement('button');
    const spanInsideButton = document.createElement('span');
    button.appendChild(spanInsideButton);
    const input = document.createElement('input');
    const div = document.createElement('div');

    expect(shouldIgnoreApprovalShortcutTarget(button, 'Enter')).toBe(true);
    expect(shouldIgnoreApprovalShortcutTarget(spanInsideButton, 'Enter')).toBe(true);
    expect(shouldIgnoreApprovalShortcutTarget(button, 'Escape')).toBe(false);
    expect(shouldIgnoreApprovalShortcutTarget(button, 'y')).toBe(false);
    expect(shouldIgnoreApprovalShortcutTarget(input, 'y')).toBe(true);
    expect(shouldIgnoreApprovalShortcutTarget(input, 'Enter')).toBe(true);
    expect(shouldIgnoreApprovalShortcutTarget(div, 'Enter')).toBe(false);
  });
});
