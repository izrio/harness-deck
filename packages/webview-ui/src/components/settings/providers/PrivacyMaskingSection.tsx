/**
 * 设置 -> Agent -> 服务商：端侧可逆隐私脱敏网关配置面板。
 */
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../../i18n.ts';
import { useView } from '../../../store.ts';
import { postToHost } from '../../../vscode.ts';
import { CheckIcon, ShieldCheckIcon } from '../../icons.tsx';
import { SettingsSection } from '../SettingsSection.tsx';

function parseLines(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function PrivacyMaskingSection() {
  const t = useT();
  const config = useView((s) => s.providers.privacyMasking);

  const [enabled, setEnabled] = useState(config?.enabled ?? false);
  const [maskSecrets, setMaskSecrets] = useState(config?.maskSecrets ?? true);
  const [maskEmails, setMaskEmails] = useState(config?.maskEmails ?? true);
  const [maskIps, setMaskIps] = useState(config?.maskIps ?? true);
  const [customTermsText, setCustomTermsText] = useState((config?.customTerms ?? []).join('\n'));
  const [neverMaskText, setNeverMaskText] = useState((config?.neverMask ?? []).join('\n'));
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!config) return;
    setEnabled(config.enabled);
    setMaskSecrets(config.maskSecrets);
    setMaskEmails(config.maskEmails);
    setMaskIps(config.maskIps);
    setCustomTermsText(config.customTerms.join('\n'));
    setNeverMaskText(config.neverMask.join('\n'));
  }, [config]);

  const handleSave = () => {
    postToHost({
      type: 'setPrivacyMasking',
      payload: {
        enabled,
        maskSecrets,
        maskEmails,
        maskIps,
        customTerms: parseLines(customTermsText),
        neverMask: parseLines(neverMaskText),
      },
    });
    setSaved(true);
  };

  return (
    <SettingsSection title={t('settings.privacy.title')} testId="settings-privacy-masking">
      <div className="flex flex-col divide-y divide-line/55 px-4">
        {/* 总开关 + 简要说明 */}
        <div className="flex items-center justify-between gap-6 py-3.5">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand/15 text-brand"
            >
              <ShieldCheckIcon className="size-4" />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-body leading-5 font-medium text-ink">{t('settings.privacy.enable')}</span>
              <span className="text-caption leading-4 text-ink-3">{t('settings.privacy.desc')}</span>
            </div>
          </div>
          <Switch
            data-testid="privacy-masking-enable"
            aria-label={t('settings.privacy.enable')}
            checked={enabled}
            onCheckedChange={(checked) => {
              setEnabled(checked);
              setSaved(false);
            }}
          />
        </div>

        {/* 脱敏密钥与令牌 */}
        <div className="flex items-center justify-between gap-6 py-3.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-body leading-5 text-ink">{t('settings.privacy.maskSecrets')}</span>
            <span className="text-caption leading-4 text-ink-3">{t('settings.privacy.maskSecretsHint')}</span>
          </div>
          <Switch
            data-testid="privacy-masking-secrets"
            aria-label={t('settings.privacy.maskSecrets')}
            checked={maskSecrets}
            onCheckedChange={(checked) => {
              setMaskSecrets(checked);
              setSaved(false);
            }}
          />
        </div>

        {/* 脱敏邮箱地址 */}
        <div className="flex items-center justify-between gap-6 py-3.5">
          <span className="text-body leading-5 text-ink">{t('settings.privacy.maskEmails')}</span>
          <Switch
            data-testid="privacy-masking-emails"
            aria-label={t('settings.privacy.maskEmails')}
            checked={maskEmails}
            onCheckedChange={(checked) => {
              setMaskEmails(checked);
              setSaved(false);
            }}
          />
        </div>

        {/* 脱敏 IPv4 地址 */}
        <div className="flex items-center justify-between gap-6 py-3.5">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-body leading-5 text-ink">{t('settings.privacy.maskIps')}</span>
            <span className="text-caption leading-4 text-ink-3">{t('settings.privacy.maskIpsHint')}</span>
          </div>
          <Switch
            data-testid="privacy-masking-ips"
            aria-label={t('settings.privacy.maskIps')}
            checked={maskIps}
            onCheckedChange={(checked) => {
              setMaskIps(checked);
              setSaved(false);
            }}
          />
        </div>

        {/* 自定义敏感词 & 永不脱敏白名单 */}
        <div className="grid grid-cols-1 gap-4 py-4 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">{t('settings.privacy.customTerms')}</span>
            <Textarea
              data-testid="privacy-masking-custom"
              rows={3}
              className="min-h-20 bg-canvas/70 font-mono text-body-sm dark:bg-page/50"
              placeholder={t('settings.privacy.customTermsPlaceholder')}
              value={customTermsText}
              onChange={(e) => {
                setCustomTermsText(e.target.value);
                setSaved(false);
              }}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-caption font-medium text-ink-2">{t('settings.privacy.neverMask')}</span>
            <Textarea
              data-testid="privacy-masking-never"
              rows={3}
              className="min-h-20 bg-canvas/70 font-mono text-body-sm dark:bg-page/50"
              placeholder={t('settings.privacy.neverMaskPlaceholder')}
              value={neverMaskText}
              onChange={(e) => {
                setNeverMaskText(e.target.value);
                setSaved(false);
              }}
            />
          </label>
        </div>

        {/* 底部保存操作 */}
        <div className="flex items-center justify-end gap-3 py-3.5">
          {saved ? (
            <span
              data-testid="privacy-masking-saved"
              className="inline-flex items-center gap-1 text-caption leading-none font-medium text-green"
            >
              <CheckIcon className="size-3.5" />
              <span>{t('settings.privacy.saved')}</span>
            </span>
          ) : null}
          <Button
            type="button"
            size="sm"
            data-testid="privacy-masking-save"
            onClick={handleSave}
          >
            {t('settings.privacy.save')}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}
