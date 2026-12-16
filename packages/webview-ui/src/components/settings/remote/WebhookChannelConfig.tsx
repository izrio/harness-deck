import type { RemoteWebhookPreset } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT, type MessageKey } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { QuestionIcon } from '../../icons.tsx';
import { WebhookChannelLogo } from '../WebhookChannelLogo.tsx';
import { webhookUrlPlaceholder } from './remoteUtils.ts';

/** 按所选 Webhook 渠道渲染专属配置表单字段（方案 A：单活渠道 + 专属表单）。 */
export function WebhookChannelFields({
  preset,
  url,
  secret,
  chatId,
  group,
  savedUrl,
  savedSecret,
  savedChatId,
  savedGroup,
  onUrlChange,
  onSecretChange,
  onChatIdChange,
  onGroupChange,
}: {
  readonly preset: RemoteWebhookPreset;
  readonly url: string;
  readonly secret: string;
  readonly chatId: string;
  readonly group: string;
  readonly savedUrl: string;
  readonly savedSecret: string;
  readonly savedChatId: string;
  readonly savedGroup: string;
  readonly onUrlChange: (v: string) => void;
  readonly onSecretChange: (v: string) => void;
  readonly onChatIdChange: (v: string) => void;
  readonly onGroupChange: (v: string) => void;
}) {
  const t = useT();

  const commitField = (field: 'url' | 'secret' | 'chatId' | 'group', next: string, saved: string) => {
    const trimmed = next.trim();
    if (trimmed === saved) return;
    postToHost({ type: 'setRemotePushConfig', payload: { webhook: { [field]: trimmed } } });
  };

  if (preset === 'telegram') {
    return (
      <div className="flex flex-col gap-2.5" data-testid="remote-webhook-fields-telegram">
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <span className="text-caption leading-4 font-medium text-ink-2">
              {t('remote.webhookField.telegramToken')}
            </span>
            <Input
              size="sm"
              type="password"
              aria-label={t('remote.webhookField.telegramToken')}
              data-testid="remote-webhook-secret"
              className="font-mono"
              value={secret}
              placeholder={t('remote.webhookField.telegramTokenPlaceholder')}
              onChange={(e) => onSecretChange(e.target.value)}
              onBlur={() => commitField('secret', secret, savedSecret)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitField('secret', secret, savedSecret);
              }}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-caption leading-4 font-medium text-ink-2">
              {t('remote.webhookTelegramChatId')}
            </span>
            <Input
              size="sm"
              type="text"
              aria-label={t('remote.webhookTelegramChatId')}
              data-testid="remote-webhook-chat-id"
              className="font-mono"
              value={chatId}
              placeholder={t('remote.webhookTelegramChatIdPlaceholder')}
              onChange={(e) => onChatIdChange(e.target.value)}
              onBlur={() => commitField('chatId', chatId, savedChatId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitField('chatId', chatId, savedChatId);
              }}
            />
          </div>
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-caption leading-4 font-medium text-ink-2">
            {t('remote.webhookField.telegramApiBase')}
          </span>
          <Input
            size="sm"
            aria-label={t('remote.webhookField.telegramApiBase')}
            data-testid="remote-webhook-url"
            className="font-mono"
            value={url}
            placeholder={t('remote.webhookField.telegramApiBasePlaceholder')}
            onChange={(e) => onUrlChange(e.target.value)}
            onBlur={() => commitField('url', url, savedUrl)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitField('url', url, savedUrl);
            }}
          />
        </div>
      </div>
    );
  }

  if (preset === 'bark') {
    return (
      <div
        className="grid grid-cols-1 gap-2.5 sm:grid-cols-[minmax(0,1fr)_168px]"
        data-testid="remote-webhook-fields-bark"
      >
        <div className="flex flex-col gap-1.5">
          <span className="text-caption leading-4 font-medium text-ink-2">{t('remote.webhookField.barkUrl')}</span>
          <Input
            size="sm"
            aria-label={t('remote.webhookField.barkUrl')}
            data-testid="remote-webhook-url"
            className="font-mono"
            value={url}
            placeholder={t('remote.webhookField.barkUrlPlaceholder')}
            onChange={(e) => onUrlChange(e.target.value)}
            onBlur={() => commitField('url', url, savedUrl)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitField('url', url, savedUrl);
            }}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="text-caption leading-4 font-medium text-ink-2">{t('remote.webhookField.barkGroup')}</span>
          <Input
            size="sm"
            aria-label={t('remote.webhookField.barkGroup')}
            data-testid="remote-webhook-group"
            value={group}
            placeholder={t('remote.webhookField.barkGroupPlaceholder')}
            onChange={(e) => onGroupChange(e.target.value)}
            onBlur={() => commitField('group', group, savedGroup)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitField('group', group, savedGroup);
            }}
          />
        </div>
      </div>
    );
  }

  const urlLabelKey: Record<Exclude<RemoteWebhookPreset, 'telegram' | 'bark'>, MessageKey> = {
    ntfy: 'remote.webhookField.ntfyUrl',
    feishu: 'remote.webhookField.feishuUrl',
    wecom: 'remote.webhookField.wecomUrl',
    dingtalk: 'remote.webhookField.dingtalkUrl',
    slack: 'remote.webhookField.slackUrl',
    discord: 'remote.webhookField.discordUrl',
    custom: 'remote.webhookField.customUrl',
  };

  const secretMeta: Partial<
    Record<
      Exclude<RemoteWebhookPreset, 'telegram' | 'bark'>,
      { readonly label: MessageKey; readonly placeholder: MessageKey }
    >
  > = {
    ntfy: { label: 'remote.webhookField.ntfyToken', placeholder: 'remote.webhookField.ntfyTokenPlaceholder' },
    feishu: { label: 'remote.webhookField.feishuSecret', placeholder: 'remote.webhookField.feishuSecretPlaceholder' },
    dingtalk: {
      label: 'remote.webhookField.dingtalkSecret',
      placeholder: 'remote.webhookField.dingtalkSecretPlaceholder',
    },
    custom: { label: 'remote.webhookField.customToken', placeholder: 'remote.webhookField.customTokenPlaceholder' },
  };

  const sec = secretMeta[preset];

  return (
    <div className="flex flex-col gap-2.5" data-testid={`remote-webhook-fields-${preset}`}>
      <div className="flex flex-col gap-1.5">
        <span className="text-caption leading-4 font-medium text-ink-2">{t(urlLabelKey[preset])}</span>
        <Input
          size="sm"
          aria-label={t(urlLabelKey[preset])}
          data-testid="remote-webhook-url"
          className="font-mono"
          value={url}
          placeholder={webhookUrlPlaceholder(preset, t('remote.webhookUrlPlaceholder'))}
          onChange={(e) => onUrlChange(e.target.value)}
          onBlur={() => commitField('url', url, savedUrl)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitField('url', url, savedUrl);
          }}
        />
      </div>
      {sec ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-caption leading-4 font-medium text-ink-2">{t(sec.label)}</span>
          <Input
            size="sm"
            type="password"
            aria-label={t(sec.label)}
            data-testid="remote-webhook-secret"
            className="font-mono"
            value={secret}
            placeholder={t(sec.placeholder)}
            onChange={(e) => onSecretChange(e.target.value)}
            onBlur={() => commitField('secret', secret, savedSecret)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitField('secret', secret, savedSecret);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

/** 轻量问号帮助浮窗（复用 shadcn Popover + Button + 离线 QuestionIcon）。 */
export function PushHelpPopover({
  title,
  detail,
  note,
  testId,
}: {
  readonly title: string;
  readonly detail: string;
  readonly note?: string;
  readonly testId: string;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={title}
          title={title}
          data-testid={testId}
          className="shrink-0 text-ink-3 hover:text-ink"
        >
          <QuestionIcon className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-80 p-3.5" data-testid={`${testId}-popover`}>
        <div className="flex flex-col gap-2">
          <div className="text-body-sm leading-4 font-semibold text-ink">{title}</div>
          <p className="m-0 text-body-sm leading-relaxed text-ink-2">{detail}</p>
          {note ? (
            <p className="m-0 rounded-lg bg-field/70 px-2.5 py-2 text-caption leading-relaxed text-ink-2">{note}</p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** 当前所选 Webhook 渠道的使用指南浮窗：展示渠道厂商图标、配置步骤、示例地址与附加说明。 */
export function WebhookChannelGuidePopover({ preset }: { readonly preset: RemoteWebhookPreset }) {
  const t = useT();
  const channelName = t(`remote.webhookPreset.${preset}` as MessageKey);
  const summary = t(`remote.webhookGuide.${preset}.summary` as MessageKey);
  const steps = t(`remote.webhookGuide.${preset}.steps` as MessageKey)
    .split('\n')
    .filter(Boolean);
  const note = t(`remote.webhookGuide.${preset}.note` as MessageKey);
  const exampleUrl = webhookUrlPlaceholder(preset, t('remote.webhookUrlPlaceholder'));

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t('remote.webhookChannelHelpAria')}
          title={`${channelName} · ${t('remote.webhookGuideBadge')}`}
          data-testid="remote-webhook-channel-help"
          className="shrink-0 text-ink-3 hover:text-ink"
        >
          <QuestionIcon className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        className="w-84 max-w-[calc(100vw-2rem)] p-3.5"
        data-testid="remote-webhook-channel-help-popover"
      >
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <WebhookChannelLogo preset={preset} className="size-4 shrink-0" />
            <span className="truncate text-body leading-4 font-semibold text-ink">{channelName}</span>
            <span className="ml-auto shrink-0 rounded-md bg-field px-1.5 py-0.5 text-micro leading-none font-medium text-ink-3">
              {t('remote.webhookGuideBadge')}
            </span>
          </div>

          <p className="m-0 text-body-sm leading-relaxed text-ink-2">{summary}</p>

          <ol className="m-0 flex list-none flex-col gap-1.5 p-0 text-caption leading-relaxed text-ink">
            {steps.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ol>

          <div className="flex flex-col gap-1">
            <span className="text-caption leading-4 font-medium text-ink-3">{t('remote.webhookGuideExample')}</span>
            <code className="block rounded-lg bg-field/80 px-2.5 py-1.5 font-mono text-caption break-all text-ink-2">
              {exampleUrl}
            </code>
          </div>

          <p className="m-0 border-t border-line pt-2 text-caption leading-relaxed text-ink-3">{note}</p>
        </div>
      </PopoverContent>
    </Popover>
  );
}
