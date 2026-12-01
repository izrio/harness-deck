/**
 * 设置 -> 界面 -> 通知：
 * macOS 设置风格：无外框浅底圆角卡片，卡片内行与行以极细内缩横线分隔，保持宽松行距与呼吸感。
 */
import type { NotificationPreferences } from '@harness-deck/shared';
import { useT } from '../../i18n.ts';
import { setPreferencesLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { Switch } from '@/components/ui/switch';
import { SettingsSection } from './SettingsSection.tsx';

const DEFAULT_NOTIFICATIONS: NotificationPreferences = {
  enabled: true,
  onlyWhenUnfocused: true,
  onAttention: true,
  onTurnComplete: true,
  onUnexpectedExit: true,
  onScheduledComplete: true,
};

export function NotificationSettings() {
  const t = useT();
  const preferences = useView((s) => s.preferences);
  const notifications = preferences.notifications ?? DEFAULT_NOTIFICATIONS;

  const update = (patch: Partial<NotificationPreferences>) => {
    const nextNotifications: NotificationPreferences = { ...notifications, ...patch };
    setPreferencesLocal({ ...preferences, notifications: nextNotifications });
    postToHost({ type: 'setPreferences', payload: { notifications: patch } });
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-notifications">
      <SettingsSection title={t('settings.notifications.title')}>
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <SwitchRow
            testId="notif-enabled"
            label={t('settings.notifications.enabled')}
            hint={t('settings.notifications.enabledHint')}
            checked={notifications.enabled}
            onChange={(enabled) => update({ enabled })}
          />
          <SwitchRow
            testId="notif-only-unfocused"
            label={t('settings.notifications.onlyUnfocused')}
            hint={t('settings.notifications.onlyUnfocusedHint')}
            checked={notifications.onlyWhenUnfocused}
            disabled={!notifications.enabled}
            onChange={(onlyWhenUnfocused) => update({ onlyWhenUnfocused })}
          />
        </div>
      </SettingsSection>

      <SettingsSection title={t('settings.notifications.triggers')}>
        <div className="flex flex-col divide-y divide-line/55 px-4">
          <SwitchRow
            testId="notif-attention"
            label={t('settings.notifications.onAttention')}
            hint={t('settings.notifications.onAttentionHint')}
            checked={notifications.onAttention}
            disabled={!notifications.enabled}
            onChange={(onAttention) => update({ onAttention })}
          />
          <SwitchRow
            testId="notif-turn-complete"
            label={t('settings.notifications.onTurnComplete')}
            hint={t('settings.notifications.onTurnCompleteHint')}
            checked={notifications.onTurnComplete}
            disabled={!notifications.enabled}
            onChange={(onTurnComplete) => update({ onTurnComplete })}
          />
          <SwitchRow
            testId="notif-unexpected-exit"
            label={t('settings.notifications.onUnexpectedExit')}
            hint={t('settings.notifications.onUnexpectedExitHint')}
            checked={notifications.onUnexpectedExit}
            disabled={!notifications.enabled}
            onChange={(onUnexpectedExit) => update({ onUnexpectedExit })}
          />
          <SwitchRow
            testId="notif-scheduled-complete"
            label={t('settings.notifications.onScheduledComplete')}
            hint={t('settings.notifications.onScheduledCompleteHint')}
            checked={notifications.onScheduledComplete}
            disabled={!notifications.enabled}
            onChange={(onScheduledComplete) => update({ onScheduledComplete })}
          />
        </div>
      </SettingsSection>
    </div>
  );
}

function SwitchRow({
  testId,
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  readonly testId: string;
  readonly label: string;
  readonly hint: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <div
      className="flex items-center justify-between gap-6 py-3.5 transition-opacity aria-disabled:opacity-45"
      aria-disabled={disabled}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] leading-5 text-ink">{label}</div>
        <div className="mt-1 text-[12px] leading-relaxed text-ink-3">{hint}</div>
      </div>
      <Switch
        data-testid={testId}
        aria-label={label}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}
