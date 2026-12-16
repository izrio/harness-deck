import { useEffect, useState } from 'react';
import type { AccountLoginProgress } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useT } from '../../../i18n.ts';
import { copyTextToClipboard } from '../../../lib/clipboard.ts';
import { postToHost } from '../../../vscode.ts';
import {
  CheckIcon,
  CopyIcon,
  ErrorIcon,
  GlobeIcon,
  LogInIcon,
  RefreshIcon,
  SpinnerIcon,
  TerminalIcon,
} from '../../icons.tsx';

export function AccountLoginDialog({
  loginProgress,
  fetchQuotaEnabled,
}: {
  readonly loginProgress: AccountLoginProgress | undefined;
  readonly fetchQuotaEnabled: boolean;
}) {
  const t = useT();
  const [dismissedProgress, setDismissedProgress] = useState<AccountLoginProgress | undefined>();
  const [authCode, setAuthCode] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | undefined>();

  const loginOpen = Boolean(loginProgress) && loginProgress !== dismissedProgress;
  const loginFinished =
    loginProgress?.phase === 'succeeded' || loginProgress?.phase === 'failed' || loginProgress?.phase === 'cancelled';
  const needsAuthCode = loginProgress?.phase === 'waiting-browser' && loginProgress.needsAuthCode === true;

  useEffect(() => {
    if (!needsAuthCode) setAuthCode('');
  }, [needsAuthCode, loginProgress?.accountId]);

  const copyText = (key: string, text: string) => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((cur) => (cur === key ? undefined : cur)), 1_500);
    });
  };

  const dismissLogin = () => {
    setDismissedProgress(loginProgress);
    postToHost({
      type: 'cancelAccountLogin',
      payload: { ...(loginProgress ? { id: loginProgress.accountId } : {}), dismiss: true },
    });
    if (loginFinished) {
      postToHost({ type: 'refreshAccounts', payload: { includeQuota: false } });
    }
  };

  const submitAuthCode = () => {
    const code = authCode.trim();
    if (!code || !loginProgress) return;
    postToHost({ type: 'submitAccountLoginCode', payload: { id: loginProgress.accountId, code } });
    setAuthCode('');
  };

  return (
    <Dialog
      open={loginOpen}
      onOpenChange={(open) => {
        if (!open) dismissLogin();
      }}
    >
      <DialogContent className="sm:max-w-md" data-testid="account-login-dialog">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {loginProgress?.phase === 'succeeded' ? (
              <CheckIcon className="size-4 text-green" />
            ) : loginProgress?.phase === 'failed' ? (
              <ErrorIcon className="size-4 text-red" />
            ) : !loginFinished ? (
              <SpinnerIcon className="size-4 text-accent-ink" />
            ) : null}
            <span>{t('settings.accounts.loginModal.title')}</span>
          </DialogTitle>
          <DialogDescription>
            {loginProgress?.phase === 'starting'
              ? t('settings.accounts.loginModal.starting')
              : loginProgress?.phase === 'waiting-browser'
                ? needsAuthCode
                  ? t('settings.accounts.loginModal.waitingAuthCode')
                  : t('settings.accounts.loginModal.waitingBrowser')
                : loginProgress?.phase === 'waiting-terminal'
                  ? t('settings.accounts.loginModal.waitingTerminal')
                  : loginProgress?.phase === 'verifying'
                    ? t('settings.accounts.loginModal.verifying')
                    : loginProgress?.phase === 'succeeded'
                      ? t('settings.accounts.loginModal.succeeded')
                      : loginProgress?.phase === 'failed'
                        ? t('settings.accounts.loginModal.failed', loginProgress.message ?? '')
                        : t('settings.accounts.loginModal.cancelled')}
          </DialogDescription>
        </DialogHeader>

        {loginProgress ? (
          <div className="flex min-w-0 flex-col gap-2.5">
            {loginProgress.deviceCode ? (
              <div className="flex min-w-0 items-center justify-between gap-2 rounded-xl bg-field/70 px-3 py-2.5">
                <div className="min-w-0">
                  <div className="text-caption text-ink-3">{t('settings.accounts.loginModal.deviceCode')}</div>
                  <div className="font-mono text-heading font-semibold tracking-wider text-ink">
                    {loginProgress.deviceCode}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => copyText('code', loginProgress.deviceCode!)}
                >
                  {copiedKey === 'code' ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                  <span>{t('settings.accounts.loginModal.copyLink')}</span>
                </Button>
              </div>
            ) : null}

            {loginProgress.authUrl ? (
              <div className="flex min-w-0 flex-col gap-2 rounded-xl bg-field/60 p-3">
                <div className="min-w-0 truncate font-mono text-caption text-ink-2" title={loginProgress.authUrl}>
                  {loginProgress.authUrl}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="default"
                    size="xs"
                    onClick={() => postToHost({ type: 'openExternal', payload: { url: loginProgress.authUrl! } })}
                  >
                    <GlobeIcon className="size-3" />
                    <span>{t('settings.accounts.loginModal.openBrowser')}</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => copyText('url', loginProgress.authUrl!)}
                  >
                    {copiedKey === 'url' ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                    <span>{t('settings.accounts.loginModal.copyLink')}</span>
                  </Button>
                </div>
              </div>
            ) : null}

            {needsAuthCode ? (
              <form
                className="flex min-w-0 flex-col gap-1.5"
                data-testid="account-login-code-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitAuthCode();
                }}
              >
                <Label htmlFor="account-login-code" className="text-caption text-ink-3">
                  {t('settings.accounts.loginModal.authCodeLabel')}
                </Label>
                <div className="flex min-w-0 items-center gap-1.5">
                  <Input
                    id="account-login-code"
                    size="sm"
                    autoFocus
                    autoComplete="off"
                    spellCheck={false}
                    className="min-w-0 flex-1 font-mono"
                    data-testid="account-login-code-input"
                    placeholder={t('settings.accounts.loginModal.authCodePlaceholder')}
                    value={authCode}
                    onChange={(event) => setAuthCode(event.target.value)}
                  />
                  <Button
                    type="submit"
                    variant="default"
                    size="sm"
                    disabled={!authCode.trim()}
                    data-testid="account-login-code-submit"
                  >
                    <LogInIcon className="size-3.5" />
                    <span>{t('settings.accounts.loginModal.submitCode')}</span>
                  </Button>
                </div>
              </form>
            ) : null}

            {loginProgress.command ? (
              <div className="flex min-w-0 flex-col gap-1.5 rounded-xl bg-field/60 p-3">
                <div className="flex items-center gap-1.5 text-caption text-ink-3">
                  <TerminalIcon className="size-3" />
                  <span>{t('settings.accounts.loginModal.command')}</span>
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-caption text-ink" title={loginProgress.command}>
                    {loginProgress.command}
                  </code>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    onClick={() => copyText('cmd', loginProgress.command!)}
                  >
                    {copiedKey === 'cmd' ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        <DialogFooter className="gap-1.5">
          {loginProgress?.phase === 'waiting-terminal' ? (
            <Button
              type="button"
              variant="default"
              size="sm"
              onClick={() => {
                postToHost({
                  type: 'refreshAccounts',
                  payload: { backendId: loginProgress.backendId, includeQuota: fetchQuotaEnabled },
                });
              }}
            >
              <RefreshIcon className="size-3.5" />
              <span>{t('settings.accounts.loginModal.checkNow')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant={loginFinished ? 'default' : 'outline'}
            size="sm"
            onClick={() => {
              if (loginFinished) {
                dismissLogin();
                return;
              }
              postToHost({
                type: 'cancelAccountLogin',
                payload: { ...(loginProgress ? { id: loginProgress.accountId } : {}) },
              });
            }}
          >
            {loginFinished ? t('settings.accounts.loginModal.close') : t('settings.accounts.loginModal.cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
