import type { RemotePushConfig, RemoteWebhookPreset } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Switch } from '@/components/ui/switch';
import { useT, type MessageKey } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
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

  const selectWebhookPreset = (nextPreset: RemoteWebhookPreset) => {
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
  };

  return (
    <div className="flex flex-col gap-6">
      {/* 推送策略（前台静默 + 测试推送） */}
      <SettingsSection
        title={t('remote.push.policyTitle')}
        testId="remote-push-policy-section"
        actions={
          <Button
            type="button"
            variant="outline"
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
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-body leading-5 text-ink">{t('remote.suppressFocused')}</span>
                <PushHelpPopover
                  title={t('remote.suppressFocusedHelpTitle')}
                  detail={t('remote.suppressFocusedHelpDetail')}
                  testId="remote-suppress-focused-help"
                />
              </div>
              <span className="text-caption leading-4 text-ink-3">{t('remote.suppressFocusedHint')}</span>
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

      {/* 浏览器原生推送（Web Push） */}
      <SettingsSection title={t('remote.push.webPushSectionTitle')} testId="remote-push-section">
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <div className="flex items-center justify-between gap-6 py-3.5">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <span className="mt-0.5 inline-flex shrink-0 text-ink-2">
                <BellIcon className="size-4" />
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-body leading-5 text-ink">{t('remote.webPushEnabled')}</span>
                  <ValuePill
                    tone={pushSubscribedDevices > 0 ? 'green' : 'neutral'}
                    className="px-1.5 py-0 text-micro tabular-nums"
                  >
                    {pushSubscribedDevices > 0
                      ? t('remote.push.subscribedDevices', pushSubscribedDevices)
                      : t('remote.push.needsHttpsTag')}
                  </ValuePill>
                  <PushHelpPopover
                    title={t('remote.webPushHelpTitle')}
                    detail={t('remote.webPushHelpDetail')}
                    note={t('remote.webPushHelpNote')}
                    testId="remote-webpush-help"
                  />
                </div>
                <span className="text-caption leading-4 text-ink-3">{t('remote.webPushHint')}</span>
              </div>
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
        </div>
      </SettingsSection>

      {/* 第三方 Webhook 渠道（3×3 品牌图标可视化选择器 + 专属表单） */}
      <Card
        data-testid="remote-webhook-section"
        className="gap-0 overflow-hidden rounded-2xl border border-line/75 bg-surface p-4 shadow-none dark:bg-surface/85 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]"
      >
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="m-0 text-body font-semibold tracking-tight text-ink">
                {t('remote.push.webhookSectionTitle')}
              </h3>
              <PushHelpPopover
                title={t('remote.webhookHelpTitle')}
                detail={t('remote.webhookHelpDetail')}
                note={t('remote.webhookHelpNote')}
                testId="remote-webhook-help"
              />
              {!push.webhook.enabled && activeWebhookConfigured ? (
                <ValuePill tone="neutral" className="gap-1.5 px-2 py-0.5 text-micro">
                  <WebhookChannelLogo preset={push.webhook.preset} className="size-3.5 shrink-0" />
                  <span>{t(`remote.webhookPreset.${push.webhook.preset}` as MessageKey)}</span>
                </ValuePill>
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
            <div className="flex flex-col gap-3.5">
              {/* 3×3 品牌图标可视化渠道选择器 */}
              <div
                role="radiogroup"
                aria-label={t('remote.webhookPreset')}
                data-testid="remote-webhook-preset"
                className="grid grid-cols-2 gap-2 sm:grid-cols-3"
              >
                {WEBHOOK_PRESETS.map((preset) => {
                  const active = preset === push.webhook.preset;
                  const saved = active
                    ? {
                        url: webhookDraft.url,
                        secret: webhookDraft.secret || undefined,
                        chatId: webhookDraft.chatId || undefined,
                        group: webhookDraft.group || undefined,
                      }
                    : push.webhook.channels?.[preset];
                  const configured = isWebhookChannelConfigured(preset, saved);
                  return (
                    <button
                      key={preset}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-testid={`remote-webhook-preset-item-${preset}`}
                      onClick={() => selectWebhookPreset(preset)}
                      className={cn(
                        'flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition-colors',
                        active
                          ? 'border-brand/60 bg-accent-tint/20 ring-1 ring-brand/25 dark:bg-accent-tint/15'
                          : 'border-line/70 bg-field/35 hover:bg-field/70 dark:bg-page/35 dark:hover:bg-page/60',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <WebhookChannelLogo preset={preset} className="size-4 shrink-0" />
                        <span className="truncate text-body-sm leading-4 font-medium text-ink">
                          {t(`remote.webhookPreset.${preset}` as MessageKey)}
                        </span>
                      </span>
                      {configured ? (
                        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-green" />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {/* 选中渠道的专属配置表单 */}
              <div className="flex flex-col gap-3 rounded-xl bg-field/55 p-3.5 dark:bg-page/55">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <WebhookChannelLogo preset={push.webhook.preset} className="size-4 shrink-0" />
                    <span className="truncate text-body-sm font-semibold text-ink">
                      {t(`remote.webhookPreset.${push.webhook.preset}` as MessageKey)}
                    </span>
                    {activeWebhookConfigured ? (
                      <ValuePill tone="green" className="px-1.5 py-0 text-micro">
                        {t('remote.webhookChannelConfigured')}
                      </ValuePill>
                    ) : null}
                  </div>
                  <WebhookChannelGuidePopover preset={push.webhook.preset} />
                </div>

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
            </div>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
