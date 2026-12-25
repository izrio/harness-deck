import {
  isProviderReadyForBackend,
  type AccountsState,
  type BackendChannelBinding,
  type HostToWebview,
  type ProviderConfig,
  type WebviewToHost,
  type WorkbenchModule,
} from '@harness-deck/shared';
import { systemAccountId } from '../../accounts/AccountStore.ts';
import type { BackendProfile, RunningBackend } from '../../backend/types.ts';
import { t } from '../../i18n.ts';
import type { RemoteBridgeServer } from '../../remote/RemoteBridgeServer.ts';
import type { HostCommandId, HostPlatform } from '../HostPlatform.ts';

export interface HostCommandsDeps {
  readonly platform: HostPlatform;
  readonly post: (message: HostToWebview) => void;
  readonly setPendingModule: (mod: WorkbenchModule) => void;
  readonly startIfNeeded: () => void;
  readonly focusModule: (mod: WorkbenchModule) => Promise<void>;
  readonly openNewTabInActive: () => Promise<void>;
  readonly getCurrentBackend: () => RunningBackend | undefined;
  readonly getActiveBackendId: () => string | undefined;
  readonly getDefaultBackendId: () => string;
  readonly getProfiles: () => readonly BackendProfile[];
  readonly selectBackendForCurrentTab: (id: string, forceReload?: boolean) => Promise<void>;
  readonly getAccountsState: () => AccountsState;
  readonly channelFor: (backendId: string) => BackendChannelBinding;
  readonly readProtocolGatewayEnabled: () => boolean;
  readonly readProviders: () => readonly ProviderConfig[];
  readonly dispatchWebviewMessage: (message: WebviewToHost) => void;
  readonly selectFolderCommand: () => Promise<void>;
  readonly getRemoteBridge: () => RemoteBridgeServer;
}

export function createHostCommandExecutor(deps: HostCommandsDeps): (cmd: HostCommandId) => Promise<void> {
  const { platform, post } = deps;

  return async (cmd: HostCommandId): Promise<void> => {
    switch (cmd) {
      case 'openWorkbench':
        deps.setPendingModule('overview');
        platform.openWorkbenchPanel(t('workbench.title'));
        post({ type: 'switchWorkbenchModule', payload: { module: 'overview' } });
        deps.startIfNeeded();
        return;
      case 'openChat':
        await deps.focusModule('sessions');
        return;
      case 'newSession':
        await deps.focusModule('sessions');
        await deps.openNewTabInActive();
        return;
      case 'compactSession':
        await deps.focusModule('sessions');
        await deps.getCurrentBackend()?.controller.handle({ type: 'compactSession', payload: {} });
        return;
      case 'interrupt':
        await deps.getCurrentBackend()?.controller.handle({ type: 'interrupt', payload: {} });
        return;
      case 'selectBackend': {
        const activeId = deps.getActiveBackendId();
        const picked = await platform.pickQuickItem(
          deps.getProfiles().map((p) => ({
            id: p.id,
            label: p.name,
            description:
              p.kind === 'dsh'
                ? 'dsh'
                : p.kind === 'claude'
                  ? 'claude -p'
                  : p.kind === 'pi'
                    ? 'pi --mode rpc'
                    : p.kind === 'zcode'
                      ? 'zcode app-server'
                      : p.kind === 'codex'
                        ? 'codex app-server'
                        : p.kind === 'codebuddy'
                          ? 'codebuddy -p'
                          : `ACP · ${p.command}`,
            picked: p.id === activeId,
          })),
          { placeHolder: t('ext.selectBackend') },
        );
        if (!picked) return;
        await deps.selectBackendForCurrentTab(picked.id, true);
        return;
      }
      case 'selectChannel': {
        const backendId = deps.getActiveBackendId() ?? deps.getDefaultBackendId();
        const profile = deps.getProfiles().find((p) => p.id === backendId);
        if (!profile) return;
        const state = deps.getAccountsState();
        const curBinding = state.channels[backendId] ?? deps.channelFor(backendId);
        const officialItems = state.items
          .filter((a) => a.backendId === backendId)
          .map((acc) => ({
            id: `official:${acc.id}`,
            label: `${t('account.officialPrefix')} · ${acc.label}`,
            description: [acc.identity, acc.plan].filter(Boolean).join(' · ') || acc.status,
            picked:
              curBinding.mode === 'official' &&
              (curBinding.accountId ?? systemAccountId(backendId)) === acc.id,
            mode: 'official' as const,
            accountId: acc.id,
          }));
        const gatewayOn = deps.readProtocolGatewayEnabled();
        const providerItems = deps
          .readProviders()
          .filter((p) => isProviderReadyForBackend(p, profile, { protocolGatewayEnabled: gatewayOn }))
          .map((p) => ({
            id: `provider:${p.id}`,
            label: `${t('account.providerPrefix')} · ${p.name}`,
            description: p.defaultModel || p.models[0]?.id || '',
            picked: curBinding.mode === 'provider' && curBinding.providerId === p.id,
            mode: 'provider' as const,
            providerId: p.id,
          }));
        const allOptions = [...officialItems, ...providerItems];
        const picked = await platform.pickQuickItem(allOptions, {
          placeHolder: t('ext.selectChannel', profile.name),
        });
        if (!picked) return;
        deps.dispatchWebviewMessage({
          type: 'setBackendChannel',
          payload:
            picked.mode === 'provider'
              ? { backendId, mode: 'provider', providerId: picked.providerId }
              : { backendId, mode: 'official', accountId: picked.accountId },
        });
        return;
      }
      case 'switchSceneProfile': {
        const profilesState = deps.getAccountsState().profiles;
        const items = profilesState?.items ?? [];
        if (items.length === 0) {
          void platform.showMessage('info', t('ext.noSceneProfiles'));
          return;
        }
        const picked = await platform.pickQuickItem(
          items.map((profile) => ({
            id: profile.id,
            label: profile.name,
            ...(profile.description ? { description: profile.description } : {}),
            picked: profile.id === profilesState?.activeProfileId,
          })),
          { placeHolder: t('ext.switchSceneProfile') },
        );
        if (!picked) return;
        deps.dispatchWebviewMessage({
          type: 'applySceneProfile',
          payload: { id: picked.id },
        });
        return;
      }
      case 'loginAccount': {
        const state = deps.getAccountsState();
        const backendId = deps.getActiveBackendId() ?? deps.getDefaultBackendId();
        const profileMap = new Map(deps.getProfiles().map((p) => [p.id, p]));
        const candidates = state.items
          .slice()
          .sort((a, b) => (a.backendId === backendId ? -1 : b.backendId === backendId ? 1 : 0))
          .map((acc) => ({
            id: acc.id,
            label: `${profileMap.get(acc.backendId)?.name ?? acc.backendId} · ${acc.label}`,
            description: [acc.identity, acc.status].filter(Boolean).join(' · '),
            backendId: acc.backendId,
          }));
        const picked = await platform.pickQuickItem(candidates, {
          placeHolder: t('ext.loginAccount'),
        });
        if (!picked) return;
        deps.dispatchWebviewMessage({
          type: 'loginAccount',
          payload: { id: picked.id, backendId: picked.backendId },
        });
        return;
      }
      case 'checkinAccounts': {
        deps.dispatchWebviewMessage({
          type: 'checkinAccount',
          payload: {},
        });
        return;
      }
      case 'selectModel': {
        const chat = deps.getCurrentBackend()?.controller;
        if (!chat) return;
        const models = chat.modelState();
        if (models.options.length === 0) {
          void platform.showMessage('info', t('ext.noModels'));
          return;
        }
        const candidates = models.options.flatMap((option) =>
          (option.efforts.length > 1 ? option.efforts : [undefined]).map((effort, idx) => {
            const description = [option.group, effort?.name].filter(Boolean).join(' · ');
            return {
              id: `${option.provider ?? ''}:${option.model}:${effort?.id ?? idx}`,
              label: option.name,
              ...(description ? { description } : {}),
              ...(option.description ? { detail: option.description } : {}),
              picked: option.provider === models.current?.provider && option.model === models.current?.model,
              option,
              effort: effort?.id ?? option.efforts[0]?.id,
            };
          }),
        );
        const picked = await platform.pickQuickItem(candidates, { placeHolder: t('ext.selectModel') });
        if (picked) {
          await chat.handle({
            type: 'selectModel',
            payload: {
              provider: picked.option.provider,
              model: picked.option.model,
              ...(picked.effort ? { reasoningEffort: picked.effort } : {}),
            },
          });
        }
        return;
      }
      case 'explainSelection': {
        const sending = deps.getCurrentBackend()?.controller.askAboutSelection('explain');
        await deps.focusModule('sessions');
        await sending;
        return;
      }
      case 'fixSelection': {
        const sending = deps.getCurrentBackend()?.controller.askAboutSelection('fix');
        await deps.focusModule('sessions');
        await sending;
        return;
      }
      case 'testSelection': {
        const sending = deps.getCurrentBackend()?.controller.askAboutSelection('test');
        await deps.focusModule('sessions');
        await sending;
        return;
      }
      case 'addToChat':
        deps.getCurrentBackend()?.controller.pinActiveEditor();
        await deps.focusModule('sessions');
        return;
      case 'configureApiKey':
        await deps.getCurrentBackend()?.controller.configureApiKey();
        return;
      case 'renameSession':
        await deps.getCurrentBackend()?.controller.renameSession();
        return;
      case 'selectFolder':
        await deps.selectFolderCommand();
        return;
      case 'restartRuntime':
        deps.getCurrentBackend()?.restart();
        return;
      case 'openWebUI':
        await deps.getCurrentBackend()?.controller.handle({ type: 'openWebUI', payload: {} });
        return;
      case 'showLogs':
        platform.showLogs();
        return;
      case 'toggleRemoteBridge': {
        const remoteBridge = deps.getRemoteBridge();
        const nextEnabled = !remoteBridge.isEnabled;
        const state = await remoteBridge.setEnabled(nextEnabled);
        void platform.showMessage(
          state.error ? 'error' : 'info',
          state.error
            ? t('remote.startFailed', state.error)
            : nextEnabled
              ? t('remote.enabledNotice', state.selectedHost ?? '127.0.0.1', String(state.port ?? 0))
              : t('remote.disabledNotice'),
        );
        return;
      }
      case 'generateRemotePairing': {
        const state = await deps.getRemoteBridge().generatePairing();
        if (state.pairing) {
          await platform.writeClipboard(state.pairing.url);
          void platform.showMessage('info', t('remote.pairingCopied', state.pairing.url));
        }
        return;
      }
      case 'showRemoteDevices': {
        const state = deps.getRemoteBridge().getState();
        void platform.showMessage(
          'info',
          t('remote.devicesSummary', state.devices.length, state.connectedClients),
        );
        return;
      }
    }
  };
}
