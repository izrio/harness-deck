import type { RemotePushConfig, RemoteWebhookPreset } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { BellIcon, ErrorIcon } from '../../icons.tsx';
import { SettingsSection } from '../SettingsSection.tsx';
import { WebhookChannelLogo } from '../WebhookChannelLogo.tsx';
import { isWebhookChannelConfigured, validateWebhookDraft } from '../webhookChannels.ts';
import { WEBHOOK_PRESETS } from './remoteUtils.ts';
import { PushHelpPopover, WebhookChannelFields, WebhookChannelGuidePopover } from './WebhookChannelConfig.tsx';

export interface WebhookDraftState {
  readonly url: string;
  readonly secret: string;
  readonly chatId: string;
  readonly group: string;
}

export function RemotePushTab({
  push,
  pushSubscribedDevices,
  activeWebhookConfigured,
  webhookDraft,
  webhookConfigExpanded,
  onWebhookDraftChange,
  onToggleWebhookConfigExpanded,
}: {
  readonly push: RemotePushConfig;
  readonly pushSubscribedDevices: number;
  readonly activeWebhookConfigured: boolean;
  readonly webhookDraft: WebhookDraftState;
  readonly webhookConfigExpanded: boolean;
  readonly onWebhookDraftChange: (next: WebhookDraftState) => void;
  readonly onToggleWebhookConfigExpanded: () => void;
}) {
  const t = useT();
  const warnKey = validateWebhookDraft(push.webhook.preset, {
    url: webhookDraft.url,
    secret: webhookDraft.secret,
    chatId: webhookDraft.chatId,
    group: webhookDraft.group,
  });

  return (
    <>
      {/* 推送策略（全局静默 + 测试） */}
      <SettingsSection
        title={t('remote.push.policyTitle')}
        testId="remote-push-policy-section"
        actions={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-ink-2 hover:text-ink"
            data-testid="remote-test-push-btn"
            onClick={() => postToHost({ type: 'testRemotePush', payload: {} })}
          >
            <BellIcon className="size-3" />
            <span>{t('remote.testPush')}</span>
          </Button>
        }
      >
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <div className="flex items-center justify-between gap-6 py-3.5">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className="truncate text-body leading-5 text-ink">{t('remote.suppressFocused')}</span>
              <PushHelpPopover
                title={t('remote.suppressFocusedHelpTitle')}
                detail={t('remote.suppressFocusedHelpDetail')}
                testId="remote-suppress-focused-help"
              />
            </div>
            <Switch
              data-testid="remote-suppress-focused-switch"
              aria-label={t('remote.suppressFocused')}
              checked={push.suppressWhenFocused}
              onCheckedChange={(checked) =>
                postToHost({ type: 'setRemotePushConfig', payload: { suppressWhenFocused: checked } })
              }
            />
          </div>
        </div>
      </SettingsSection>

      {/* 推送渠道（Web Push + Webhook） */}
      <SettingsSection title={t('remote.push.channelsTitle')} testId="remote-push-section">
        <div className="flex flex-col divide-y divide-line/55 px-4">
          {/* 浏览器原生 VAPID Web Push */}
          <div className="flex items-center justify-between gap-6 py-3.5">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
              <div className="flex items-center gap-1.5">
                <span className="text-body leading-5 text-ink">{t('remote.webPushEnabled')}</span>
                <PushHelpPopover
                  title={t('remote.webPushHelpTitle')}
                  detail={t('remote.webPushHelpDetail')}
                  note={t('remote.webPushHelpNote')}
                  testId="remote-webpush-help"
                />
              </div>
              <span
                className={cn(
                  'text-caption leading-4 tabular-nums',
                  pushSubscribedDevices > 0 ? 'text-green' : 'text-ink-3',
                )}
              >
                {pushSubscribedDevices > 0
                  ? t('remote.push.subscribedDevices', pushSubscribedDevices)
                  : t('remote.push.needsHttpsTag')}
              </span>
            </div>
            <Switch
              data-testid="remote-webpush-switch"
              aria-label={t('remote.webPushEnabled')}
              checked={push.webPushEnabled}
              onCheckedChange={(checked) =>
                postToHost({ type: 'setRemotePushConfig', payload: { webPushEnabled: checked } })
              }
            />
          </div>

          {/* 第三方 Webhook 兜底推送 */}
          <div className="flex flex-col gap-3.5 py-4">
            <div className="flex items-center justify-between gap-4">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-body leading-5 text-ink">{t('remote.webhookEnabled')}</span>
                  <PushHelpPopover
                    title={t('remote.webhookHelpTitle')}
                    detail={t('remote.webhookHelpDetail')}
                    note={t('remote.webhookHelpNote')}
                    testId="remote-webhook-help"
                  />
                </div>
                {!push.webhook.enabled && activeWebhookConfigured ? (
                  <span className="inline-flex items-center gap-1.5 text-caption leading-4 text-ink-2">
                    <WebhookChannelLogo preset={push.webhook.preset} className="size-3.5 shrink-0" />
                    <span>{t(`remote.webhookPreset.${push.webhook.preset}` as MessageKey)}</span>
                  </span>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {!push.webhook.enabled ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-ink-2 hover:text-ink"
                    data-testid="remote-webhook-toggle-config-btn"
                    onClick={onToggleWebhookConfigExpanded}
                  >
                    <span>
                      {webhookConfigExpanded ? t('remote.push.hideWebhook') : t('remote.push.configureWebhook')}
                    </span>
                  </Button>
                ) : null}
                <Switch
                  data-testid="remote-webhook-switch"
                  aria-label={t('remote.webhookEnabled')}
                  checked={push.webhook.enabled}
                  onCheckedChange={(checked) =>
                    postToHost({ type: 'setRemotePushConfig', payload: { webhook: { enabled: checked } } })
                  }
                />
              </div>
            </div>

            {push.webhook.enabled || webhookConfigExpanded ? (
              <div className="flex flex-col gap-3 rounded-xl bg-canvas/70 p-3.5 dark:bg-page/50">
                {/* 渠道选择行 + 配置指南问号 */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Select
                      value={push.webhook.preset}
                      onValueChange={(value) => {
                        const nextPreset = value as RemoteWebhookPreset;
                        const saved = push.webhook.channels?.[nextPreset];
                        onWebhookDraftChange({
                          url: saved?.url ?? '',
                          secret: saved?.secret ?? '',
                          chatId: saved?.chatId ?? '',
                          group: saved?.group ?? '',
                        });
                        postToHost({
                          type: 'setRemotePushConfig',
                          payload: { webhook: { preset: nextPreset } },
                        });
                      }}
                    >
                      <SelectTrigger
                        size="sm"
                        className="w-full max-w-[220px]"
                        aria-label={t('remote.webhookPreset')}
                        data-testid="remote-webhook-preset"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {WEBHOOK_PRESETS.map((preset) => {
                          const saved =
                            preset === push.webhook.preset
                              ? {
                                  url: webhookDraft.url,
                                  secret: webhookDraft.secret || undefined,
                                  chatId: webhookDraft.chatId || undefined,
                                  group: webhookDraft.group || undefined,
                                }
                              : push.webhook.channels?.[preset];
                          const configured = isWebhookChannelConfigured(preset, saved);
                          return (
                            <SelectItem
                              key={preset}
                              value={preset}
                              data-testid={`remote-webhook-preset-item-${preset}`}
                            >
                              <WebhookChannelLogo preset={preset} className="size-4 shrink-0" />
                              <span>{t(`remote.webhookPreset.${preset}` as MessageKey)}</span>
                              {configured ? (
                                <span
                                  aria-hidden="true"
                                  className="ml-1 inline-block size-1.5 shrink-0 rounded-full bg-green"
                                />
                              ) : null}
                            </SelectItem>
                          );
                        })}
                      </SelectContent>
                    </Select>
                    {activeWebhookConfigured ? (
                      <span className="hidden items-center gap-1 text-caption leading-4 text-green sm:inline-flex">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-green" />
                        <span>{t('remote.webhookChannelConfigured')}</span>
                      </span>
                    ) : null}
                  </div>
                  <WebhookChannelGuidePopover preset={push.webhook.preset} />
                </div>

                {/* 渠道专属配置表单 */}
                <WebhookChannelFields
                  preset={push.webhook.preset}
                  url={webhookDraft.url}
                  secret={webhookDraft.secret}
                  chatId={webhookDraft.chatId}
                  group={webhookDraft.group}
                  savedUrl={push.webhook.url}
                  savedSecret={push.webhook.secret ?? ''}
                  savedChatId={push.webhook.chatId ?? ''}
                  savedGroup={push.webhook.group ?? ''}
                  onUrlChange={(url) => onWebhookDraftChange({ ...webhookDraft, url })}
                  onSecretChange={(secret) => onWebhookDraftChange({ ...webhookDraft, secret })}
                  onChatIdChange={(chatId) => onWebhookDraftChange({ ...webhookDraft, chatId })}
                  onGroupChange={(group) => onWebhookDraftChange({ ...webhookDraft, group })}
                />

                {warnKey ? (
                  <div
                    role="status"
                    data-testid="remote-webhook-validation-warning"
                    className="flex items-start gap-1.5 rounded-lg bg-orange-tint/65 px-2.5 py-2 text-caption leading-4 text-orange"
                  >
                    <ErrorIcon className="mt-0.5 size-3.5 shrink-0" />
                    <span>{t(warnKey)}</span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </SettingsSection>
    </>
  );
}
