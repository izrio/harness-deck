import { describe, expect, it } from 'vitest';
import type { SceneProfilesState } from '@harness-deck/shared';
import {
  MAX_SCENE_PROFILES,
  SCENE_PROFILES_STORAGE_KEY,
  deleteSceneProfile,
  markActiveSceneProfile,
  parseSceneProfilesState,
  pruneDeletedReferencesFromProfiles,
  upsertSceneProfile,
} from '../src/accounts/SceneProfileStore.ts';

describe('SceneProfileStore constants & parseSceneProfilesState', () => {
  it('exports expected storage key and cap', () => {
    expect(SCENE_PROFILES_STORAGE_KEY).toBe('harnessDeck.sceneProfiles');
    expect(MAX_SCENE_PROFILES).toBe(24);
  });

  it('returns clean empty state for invalid inputs', () => {
    expect(parseSceneProfilesState(null)).toEqual({ items: [] });
    expect(parseSceneProfilesState('invalid')).toEqual({ items: [] });
    expect(parseSceneProfilesState([])).toEqual({ items: [] });
  });

  it('validates items, icons, entries, deduplicates ids, and clears dangling active/previous ids', () => {
    const parsed = parseSceneProfilesState({
      activeProfileId: 'missing-id',
      previousProfileId: 'also-missing',
      items: [
        {
          id: '  Work Mode  ',
          name: '  Work Mode  ',
          description: '  Daily coding setup  ',
          icon: 'bolt',
          privacyMaskingEnabled: true,
          createdAt: 1000,
          updatedAt: 2000,
          entries: [
            {
              backendId: 'claude',
              channel: { mode: 'provider', providerId: 'openrouter' },
              model: 'claude-sonnet-4-5',
              reasoningEffort: 'high',
            },
            {
              backendId: 'claude', // duplicate backendId ignored
              channel: { mode: 'official' },
            },
            {
              backendId: 'codex',
              channel: { mode: 'official', accountId: 'acc-work' },
            },
            {
              backendId: 'bad-provider',
              channel: { mode: 'provider', providerId: '   ' }, // invalid empty providerId
            },
          ],
        },
        {
          id: 'work-mode', // duplicate normalized id ignored
          name: 'Duplicate',
          entries: [],
        },
        {
          id: 'budget',
          name: 'Budget Mode',
          icon: 'not-an-icon', // invalid icon dropped
          privacyMaskingEnabled: 'yes', // non-boolean dropped
          entries: [{ backendId: 'pi', channel: { mode: 'official' } }],
          createdAt: 3000,
          updatedAt: 3500,
        },
      ],
    });

    expect(parsed.activeProfileId).toBeUndefined();
    expect(parsed.previousProfileId).toBeUndefined();
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toEqual({
      id: 'work-mode',
      name: 'Work Mode',
      description: 'Daily coding setup',
      icon: 'bolt',
      privacyMaskingEnabled: true,
      createdAt: 1000,
      updatedAt: 2000,
      entries: [
        {
          backendId: 'claude',
          channel: { mode: 'provider', providerId: 'openrouter' },
          model: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
        },
        {
          backendId: 'codex',
          channel: { mode: 'official', accountId: 'acc-work' },
        },
      ],
    });
    expect(parsed.items[1]).toEqual({
      id: 'budget',
      name: 'Budget Mode',
      entries: [{ backendId: 'pi', channel: { mode: 'official' } }],
      createdAt: 3000,
      updatedAt: 3500,
    });
  });

  it('clears previousProfileId when it matches activeProfileId and caps items at MAX_SCENE_PROFILES', () => {
    const manyItems = Array.from({ length: 30 }, (_, i) => ({
      id: `profile-${i}`,
      name: `Profile ${i}`,
      entries: [],
      createdAt: 100 + i,
      updatedAt: 100 + i,
    }));

    const parsed = parseSceneProfilesState({
      items: manyItems,
      activeProfileId: 'profile-1',
      previousProfileId: 'profile-1',
    });

    expect(parsed.items).toHaveLength(MAX_SCENE_PROFILES);
    expect(parsed.activeProfileId).toBe('profile-1');
    expect(parsed.previousProfileId).toBeUndefined();
  });
});

describe('upsertSceneProfile', () => {
  it('generates unique slugs on create, preserves createdAt on update, and handles privacyMaskingEnabled null', () => {
    const empty: SceneProfilesState = { items: [] };

    const first = upsertSceneProfile(
      empty,
      {
        name: 'Deep Work',
        description: 'High reasoning',
        icon: 'sparkles',
        privacyMaskingEnabled: true,
        entries: [
          {
            backendId: 'claude',
            channel: { mode: 'provider', providerId: 'anthropic-pro' },
            model: 'claude-opus-4-1',
            reasoningEffort: 'max',
          },
        ],
      },
      10_000,
    );

    expect(first.profile.id).toBe('deep-work');
    expect(first.profile.createdAt).toBe(10_000);
    expect(first.profile.updatedAt).toBe(10_000);
    expect(first.profile.privacyMaskingEnabled).toBe(true);

    // Creating another profile with the same name gets unique suffix
    const duplicateName = upsertSceneProfile(
      first.state,
      {
        name: 'Deep Work',
        entries: [{ backendId: 'codex', channel: { mode: 'official' } }],
      },
      11_000,
    );
    expect(duplicateName.profile.id).toBe('deep-work-2');

    // Updating existing profile preserves createdAt and keeps privacyMaskingEnabled when omitted
    const updatedPreserve = upsertSceneProfile(
      duplicateName.state,
      {
        id: 'deep-work',
        name: 'Deep Work v2',
        entries: first.profile.entries,
      },
      12_000,
    );
    expect(updatedPreserve.profile.id).toBe('deep-work');
    expect(updatedPreserve.profile.createdAt).toBe(10_000);
    expect(updatedPreserve.profile.updatedAt).toBe(12_000);
    expect(updatedPreserve.profile.privacyMaskingEnabled).toBe(true);
    expect(updatedPreserve.profile.icon).toBe('sparkles');

    // Passing privacyMaskingEnabled: null explicitly clears the field to undefined
    const clearedPrivacy = upsertSceneProfile(
      updatedPreserve.state,
      {
        id: 'deep-work',
        name: 'Deep Work v3',
        privacyMaskingEnabled: null,
        entries: first.profile.entries,
      },
      13_000,
    );
    expect(clearedPrivacy.profile.privacyMaskingEnabled).toBeUndefined();
    expect('privacyMaskingEnabled' in clearedPrivacy.profile).toBe(false);
    expect(clearedPrivacy.profile.createdAt).toBe(10_000);
    expect(clearedPrivacy.profile.updatedAt).toBe(13_000);
  });

  it('enforces non-empty name and MAX_SCENE_PROFILES limit on new creations while allowing updates', () => {
    expect(() =>
      upsertSceneProfile({ items: [] }, { name: '   ', entries: [] }, 1000),
    ).toThrow(/name is required/iu);

    let state: SceneProfilesState = { items: [] };
    for (let i = 0; i < MAX_SCENE_PROFILES; i += 1) {
      state = upsertSceneProfile(state, { name: `Scene ${i}`, entries: [] }, 1000 + i).state;
    }
    expect(state.items).toHaveLength(MAX_SCENE_PROFILES);

    expect(() =>
      upsertSceneProfile(state, { name: 'Overflow Scene', entries: [] }, 2000),
    ).toThrow(/Maximum number of scene profiles/iu);

    // Updating an existing profile at max capacity still works
    const updated = upsertSceneProfile(
      state,
      { id: state.items[0]!.id, name: 'Updated Scene 0', entries: [] },
      3000,
    );
    expect(updated.profile.name).toBe('Updated Scene 0');
    expect(updated.state.items).toHaveLength(MAX_SCENE_PROFILES);
  });
});

describe('markActiveSceneProfile & deleteSceneProfile', () => {
  it('tracks previousProfileId for one-click undo and cleans up pointers on delete', () => {
    let state: SceneProfilesState = { items: [] };
    state = upsertSceneProfile(state, { id: 'fast', name: 'Fast', icon: 'bolt', entries: [] }, 100).state;
    state = upsertSceneProfile(state, { id: 'cheap', name: 'Cheap', icon: 'wallet', entries: [] }, 200).state;
    state = upsertSceneProfile(state, { id: 'safe', name: 'Safe', icon: 'shield', entries: [] }, 300).state;

    // Unknown id is ignored
    expect(markActiveSceneProfile(state, 'nonexistent')).toBe(state);

    // Activate 'fast'
    state = markActiveSceneProfile(state, 'fast');
    expect(state.activeProfileId).toBe('fast');
    expect(state.previousProfileId).toBeUndefined();

    // Switch to 'cheap' -> 'fast' becomes previousProfileId
    state = markActiveSceneProfile(state, 'cheap');
    expect(state.activeProfileId).toBe('cheap');
    expect(state.previousProfileId).toBe('fast');

    // Re-applying 'cheap' preserves previousProfileId
    const same = markActiveSceneProfile(state, 'cheap');
    expect(same).toBe(state);
    expect(same.previousProfileId).toBe('fast');

    // Undo back to 'fast' -> 'cheap' becomes previousProfileId
    state = markActiveSceneProfile(state, 'fast');
    expect(state.activeProfileId).toBe('fast');
    expect(state.previousProfileId).toBe('cheap');

    // Deleting previous profile clears previousProfileId but keeps activeProfileId
    state = deleteSceneProfile(state, 'cheap');
    expect(state.items.map((p) => p.id)).toEqual(['fast', 'safe']);
    expect(state.activeProfileId).toBe('fast');
    expect(state.previousProfileId).toBeUndefined();

    // Deleting active profile clears activeProfileId
    state = deleteSceneProfile(state, 'fast');
    expect(state.items.map((p) => p.id)).toEqual(['safe']);
    expect(state.activeProfileId).toBeUndefined();
    expect(state.previousProfileId).toBeUndefined();
  });
});

describe('pruneDeletedReferencesFromProfiles', () => {
  it('switches deleted provider and account references cleanly back to official default channel', () => {
    let state: SceneProfilesState = { items: [] };
    state = upsertSceneProfile(
      state,
      {
        id: 'mixed',
        name: 'Mixed',
        icon: 'layers',
        entries: [
          {
            backendId: 'claude',
            channel: { mode: 'provider', providerId: 'prov-a' },
            model: 'claude-sonnet-4-5',
          },
          {
            backendId: 'codex',
            channel: { mode: 'provider', providerId: 'prov-b' },
            model: 'gpt-5',
          },
          {
            backendId: 'pi',
            channel: { mode: 'official', accountId: 'acc-1' },
          },
          {
            backendId: 'zcode',
            channel: { mode: 'official', accountId: 'acc-2' },
          },
        ],
      },
      1000,
    ).state;
    state = markActiveSceneProfile(state, 'mixed');

    // No matching reference -> returns same state reference
    const unchanged = pruneDeletedReferencesFromProfiles(state, {
      deletedProviderId: 'prov-nonexistent',
      deletedAccountId: 'acc-nonexistent',
    });
    expect(unchanged).toBe(state);

    // Prune deleted provider 'prov-a' and deleted account 'acc-1'
    const pruned = pruneDeletedReferencesFromProfiles(state, {
      deletedProviderId: 'prov-a',
      deletedAccountId: 'acc-1',
    });

    expect(pruned.activeProfileId).toBe('mixed');
    expect(pruned.items[0]?.entries).toEqual([
      {
        backendId: 'claude',
        channel: { mode: 'official' },
        model: 'claude-sonnet-4-5',
      },
      {
        backendId: 'codex',
        channel: { mode: 'provider', providerId: 'prov-b' },
        model: 'gpt-5',
      },
      {
        backendId: 'pi',
        channel: { mode: 'official' },
      },
      {
        backendId: 'zcode',
        channel: { mode: 'official', accountId: 'acc-2' },
      },
    ]);
  });
});
