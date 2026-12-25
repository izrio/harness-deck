import { useState } from 'react';
import type { RemoteDeviceView, RemoteScope } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { useT } from '../../../i18n.ts';
import { relativeTime } from '../../../lib/time.ts';
import { cn } from '../../../lib/utils.ts';
import { postToHost } from '../../../vscode.ts';
import { ValuePill } from '../../beautifului/index.ts';
import { MoreIcon, PencilIcon, ShieldIcon, TrashIcon } from '../../icons.tsx';
import { SettingsSection } from '../SettingsSection.tsx';
import { formatScopeLabel } from './remoteUtils.ts';

export function RemoteDevicesSection({ devices }: { readonly devices: readonly RemoteDeviceView[] }) {
  const t = useT();
  const [renamingDevice, setRenamingDevice] = useState<RemoteDeviceView | undefined>();
  const [renameDraft, setRenameDraft] = useState('');

  const submitDeviceRename = () => {
    if (!renamingDevice || !renameDraft.trim()) return;
    postToHost({
      type: 'updateRemoteDevice',
      payload: { deviceId: renamingDevice.id, name: renameDraft.trim() },
    });
    setRenamingDevice(undefined);
  };

  return (
    <>
      <SettingsSection title={t('remote.devicesTitle', devices.length)} testId="remote-devices-section">
        {devices.length === 0 ? (
          <div className="px-4 py-8 text-center text-body-sm text-ink-3">{t('remote.devicesEmpty')}</div>
        ) : (
          <div className="flex flex-col divide-y divide-line/55 px-4">
            {devices.map((dev) => {
              const nextScope: RemoteScope = dev.scope === 'operate' ? 'read-only' : 'operate';
              return (
                <div
                  key={dev.id}
                  data-testid={`remote-device-${dev.id}`}
                  className="flex items-center justify-between gap-3 py-3.5"
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span
                        className={cn('size-2 shrink-0 rounded-full', dev.connected ? 'bg-green' : 'bg-ink-4')}
                      />
                      <span className="truncate text-body leading-5 font-medium text-ink">{dev.name}</span>
                      <ValuePill tone={dev.scope === 'operate' ? 'accent' : 'neutral'} className="px-1.5 py-0 text-micro">
                        {formatScopeLabel(dev.scope, t)}
                      </ValuePill>
                      {dev.pushSubscribed ? (
                        <ValuePill tone="green" className="px-1.5 py-0 text-micro">
                          {t('remote.devicePushOn')}
                        </ValuePill>
                      ) : null}
                    </div>
                    <span className="pl-4 text-caption text-ink-3">
                      {dev.connected ? t('remote.deviceOnline') : t('remote.deviceOffline')} ·{' '}
                      {t('remote.deviceLastSeen', relativeTime(dev.lastSeenAt, t))}
                    </span>
                  </div>
                  <div className="shrink-0">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="shrink-0 text-ink-2 hover:text-ink"
                          data-testid={`remote-device-actions-${dev.id}`}
                          aria-label={t('common.moreActions')}
                          title={t('common.moreActions')}
                        >
                          <MoreIcon className="size-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="min-w-40">
                        <DropdownMenuItem
                          className="gap-2 text-body-sm"
                          data-testid={`remote-toggle-scope-${dev.id}`}
                          onSelect={() =>
                            postToHost({
                              type: 'updateRemoteDevice',
                              payload: { deviceId: dev.id, scope: nextScope },
                            })
                          }
                        >
                          <ShieldIcon className="size-3.5 text-ink-2" />
                          <span>
                            {nextScope === 'read-only'
                              ? t('remote.deviceSwitchToReadOnly')
                              : t('remote.deviceSwitchToOperate')}
                          </span>
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="gap-2 text-body-sm"
                          data-testid={`remote-rename-${dev.id}`}
                          onSelect={() => {
                            setRenamingDevice(dev);
                            setRenameDraft(dev.name);
                          }}
                        >
                          <PencilIcon className="size-3.5 text-ink-2" />
                          <span>{t('remote.deviceRename')}</span>
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          className="gap-2 text-body-sm"
                          data-testid={`remote-revoke-${dev.id}`}
                          onSelect={() => postToHost({ type: 'revokeRemoteDevice', payload: { deviceId: dev.id } })}
                        >
                          <TrashIcon className="size-3.5" />
                          <span>{t('remote.revokeDevice')}</span>
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      {/* 重命名远程设备弹窗 */}
      <Dialog open={Boolean(renamingDevice)} onOpenChange={(open) => !open && setRenamingDevice(undefined)}>
        <DialogContent className="sm:max-w-sm" data-testid="remote-device-rename-dialog">
          <DialogHeader>
            <DialogTitle>{t('remote.deviceRenameTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('remote.deviceRenamePlaceholder')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            autoFocus
            data-testid="remote-device-rename-input"
            value={renameDraft}
            placeholder={t('remote.deviceRenamePlaceholder')}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitDeviceRename();
            }}
          />
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setRenamingDevice(undefined)}>
              {t('common.cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="remote-device-rename-confirm"
              disabled={!renameDraft.trim()}
              onClick={submitDeviceRename}
            >
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
