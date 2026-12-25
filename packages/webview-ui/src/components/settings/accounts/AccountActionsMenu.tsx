import { backendCapabilities, type AccountView, type BackendView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import {
  BanIcon,
  CalendarCheckIcon,
  CheckIcon,
  LogInIcon,
  LogOutIcon,
  MoreIcon,
  PencilIcon,
  TrashIcon,
} from '../../icons.tsx';

export function AccountActionsMenu({
  backend,
  account,
  isCurrent,
  onUse,
  onEdit,
  onLogout,
  onDelete,
}: {
  readonly backend: BackendView;
  readonly account: AccountView;
  readonly isCurrent: boolean;
  readonly onUse: () => void;
  readonly onEdit: () => void;
  readonly onLogout: () => void;
  readonly onDelete: () => void;
}) {
  const t = useT();
  const caps = backend.capabilities ?? backendCapabilities(backend);
  const accountCap = caps.account;

  const showUse = !isCurrent && !account.disabled;
  const showCheckin =
    accountCap?.supportsCheckin === true &&
    !account.disabled &&
    account.status !== 'unauthenticated';
  const showLogin = accountCap?.loginKind !== 'api-key' || account.isSystemDefault;
  const showLogout = account.status === 'authenticated' || account.status === 'expired';
  const showDelete = true;
  const showDisable = !account.isSystemDefault;
  const hasSecondary = showLogout || showDelete || showDisable;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-ink-3 hover:text-ink"
          data-testid={`account-actions-${account.id}`}
          aria-label={t('common.moreActions')}
          title={t('common.moreActions')}
        >
          <MoreIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        {showUse ? (
          <DropdownMenuItem
            className="gap-2 text-body-sm"
            data-testid={`account-use-${account.id}`}
            onSelect={onUse}
          >
            <CheckIcon className="size-3.5 text-ink-2" />
            <span>{t('settings.accounts.use')}</span>
          </DropdownMenuItem>
        ) : null}
        {showCheckin ? (
          <DropdownMenuItem
            className="gap-2 text-body-sm"
            data-testid={`account-menu-checkin-${account.id}`}
            onSelect={() =>
              postToHost({
                type: 'checkinAccount',
                payload: { id: account.id, backendId: account.backendId },
              })
            }
          >
            <CalendarCheckIcon className="size-3.5 text-ink-2" />
            <span>{t('settings.accounts.checkin.one')}</span>
          </DropdownMenuItem>
        ) : null}
        {showLogin ? (
          <DropdownMenuItem
            className="gap-2 text-body-sm"
            data-testid={`account-login-${account.id}`}
            onSelect={() =>
              postToHost({ type: 'loginAccount', payload: { id: account.id, backendId: account.backendId } })
            }
          >
            <LogInIcon className="size-3.5 text-ink-2" />
            <span>
              {account.status === 'authenticated'
                ? t('settings.accounts.relogin')
                : t('settings.accounts.login')}
            </span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          className="gap-2 text-body-sm"
          data-testid={`account-edit-${account.id}`}
          onSelect={onEdit}
        >
          <PencilIcon className="size-3.5 text-ink-2" />
          <span>{t('settings.accounts.edit')}</span>
        </DropdownMenuItem>
        {hasSecondary ? <DropdownMenuSeparator /> : null}
        {showDisable ? (
          <DropdownMenuItem
            className="gap-2 text-body-sm"
            data-testid={`account-toggle-disabled-${account.id}`}
            onSelect={() =>
              postToHost({
                type: 'toggleAccountDisabled',
                payload: { id: account.id, disabled: !account.disabled },
              })
            }
          >
            <BanIcon className="size-3.5 text-ink-2" />
            <span>
              {account.disabled ? t('settings.accounts.enable') : t('settings.accounts.disable')}
            </span>
          </DropdownMenuItem>
        ) : null}
        {showLogout ? (
          <DropdownMenuItem
            className="gap-2 text-body-sm"
            data-testid={`account-logout-${account.id}`}
            onSelect={onLogout}
          >
            <LogOutIcon className="size-3.5 text-ink-2" />
            <span>{t('settings.accounts.logout')}</span>
          </DropdownMenuItem>
        ) : null}
        {showDelete ? (
          <DropdownMenuItem
            variant="destructive"
            className="gap-2 text-body-sm"
            data-testid={`account-delete-${account.id}`}
            onSelect={onDelete}
          >
            <TrashIcon className="size-3.5" />
            <span>{t('settings.accounts.delete')}</span>
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
