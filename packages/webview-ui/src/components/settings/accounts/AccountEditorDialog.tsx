import { backendCapabilities, type AccountRegion, type BackendView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../../i18n.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { ErrorIcon, LogInIcon } from '../../icons.tsx';
import { REGION_DEFAULT_VALUE, type AccountEditorState } from './accountUtils.ts';

export function AccountEditorDialog({
  editor,
  backends,
  multiAccountBackends,
  formError,
  onChange,
  onClearError,
  onClose,
  onSubmit,
}: {
  readonly editor: AccountEditorState | undefined;
  readonly backends: readonly BackendView[];
  readonly multiAccountBackends: readonly BackendView[];
  readonly formError: string | undefined;
  readonly onChange: (next: AccountEditorState) => void;
  readonly onClearError: () => void;
  readonly onClose: () => void;
  readonly onSubmit: (andLogin: boolean) => void;
}) {
  const t = useT();
  const editorBackend = editor ? backends.find((b) => b.id === editor.backendId) : undefined;
  const editorAccountCap = editorBackend
    ? (editorBackend.capabilities ?? backendCapabilities(editorBackend)).account
    : undefined;

  return (
    <Dialog open={Boolean(editor)} onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="sm:max-w-md" data-testid="account-editor-dialog">
        <DialogHeader>
          <DialogTitle>
            {editor?.isNew
              ? t('settings.accounts.form.addTitle')
              : t('settings.accounts.form.editTitle', editor?.label ?? '')}
          </DialogTitle>
          <DialogDescription className="sr-only">{t('settings.accounts.desc')}</DialogDescription>
        </DialogHeader>

        {editor ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-body-sm font-medium text-ink-2">{t('settings.accounts.form.backend')}</span>
              <Select
                disabled={!editor.isNew}
                value={editor.backendId}
                onValueChange={(value) => onChange({ ...editor, backendId: value })}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full"
                  data-testid="account-form-backend"
                  aria-label={t('settings.accounts.form.backend')}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(editor.isNew ? multiAccountBackends : backends).map((b) => (
                    <SelectItem key={b.id} value={b.id} textValue={b.name}>
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <BackendLogo backend={b} size="sm" />
                        <span className="truncate">{b.name}</span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-body-sm font-medium text-ink-2">{t('settings.accounts.form.label')}</span>
              <Input
                size="sm"
                data-testid="account-form-label"
                value={editor.label}
                placeholder={t('settings.accounts.form.labelPlaceholder')}
                onChange={(e) => {
                  onClearError();
                  onChange({ ...editor, label: e.target.value });
                }}
              />
            </label>

            {!editor.isSystemDefault ? (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.accounts.form.tags')}</span>
                  <Input
                    size="sm"
                    data-testid="account-form-tags"
                    value={editor.tagsText}
                    placeholder={t('settings.accounts.form.tagsPlaceholder')}
                    onChange={(e) => onChange({ ...editor, tagsText: e.target.value })}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.accounts.form.notes')}</span>
                  <Input
                    size="sm"
                    data-testid="account-form-notes"
                    value={editor.notes}
                    placeholder={t('settings.accounts.form.notesPlaceholder')}
                    onChange={(e) => onChange({ ...editor, notes: e.target.value })}
                  />
                </label>
              </div>
            ) : null}

            {editorAccountCap?.supportsRegion && !editor.isSystemDefault ? (
              <div className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.accounts.form.region')}</span>
                <Select
                  value={editor.region || REGION_DEFAULT_VALUE}
                  onValueChange={(value) =>
                    onChange({ ...editor, region: (value === REGION_DEFAULT_VALUE ? '' : value) as AccountRegion | '' })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    className="w-full"
                    data-testid="account-form-region"
                    aria-label={t('settings.accounts.form.region')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={REGION_DEFAULT_VALUE}>{t('settings.accounts.form.regionDefault')}</SelectItem>
                    <SelectItem value="cn">{t('settings.accounts.form.regionCn')}</SelectItem>
                    <SelectItem value="ai">{t('settings.accounts.form.regionAi')}</SelectItem>
                    <SelectItem value="internal">{t('settings.accounts.form.regionInternal')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            ) : null}

            {(editorAccountCap?.loginKind === 'api-key' || editorAccountCap?.supportsRegion) &&
            !editor.isSystemDefault ? (
              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">
                  {editorAccountCap?.supportsRegion
                    ? t('settings.accounts.form.codebuddyApiKey')
                    : t('settings.accounts.form.apiKey')}
                </span>
                <Input
                  size="sm"
                  type="password"
                  data-testid="account-form-apikey"
                  value={editor.apiKey}
                  placeholder={
                    editor.hasSecret
                      ? t('settings.accounts.form.apiKeyKeep')
                      : editorAccountCap?.supportsRegion
                        ? t('settings.accounts.form.codebuddyApiKeyPlaceholder')
                        : t('settings.accounts.form.apiKeyPlaceholder')
                  }
                  onChange={(e) => onChange({ ...editor, apiKey: e.target.value })}
                />
              </label>
            ) : null}

            {editorAccountCap?.supportsRegion ? (
              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.accounts.form.usageCookie')}</span>
                <Input
                  size="sm"
                  type="password"
                  data-testid="account-form-cookie"
                  value={editor.usageCookie}
                  placeholder={
                    editor.hasUsageCookie
                      ? t('settings.accounts.form.usageCookieKeep')
                      : t('settings.accounts.form.usageCookiePlaceholder')
                  }
                  onChange={(e) => onChange({ ...editor, usageCookie: e.target.value })}
                />
              </label>
            ) : null}

            {editorAccountCap?.supportsSessionIsolation && !editor.isSystemDefault ? (
              <div className="flex items-center justify-between gap-3 rounded-xl bg-field/60 px-3 py-2.5">
                <span className="text-body-sm font-medium text-ink">
                  {t('settings.accounts.form.isolateSessions')}
                </span>
                <Switch
                  checked={editor.isolateSessions}
                  onCheckedChange={(checked) => onChange({ ...editor, isolateSessions: checked })}
                />
              </div>
            ) : null}

            {editor.isNew ? (
              <div className="flex items-center justify-between gap-3 px-0.5">
                <span className="text-body-sm text-ink-2">{t('settings.accounts.form.setActive')}</span>
                <Switch
                  checked={editor.setActive}
                  onCheckedChange={(checked) => onChange({ ...editor, setActive: checked })}
                />
              </div>
            ) : null}

            {formError ? (
              <div className="flex items-center gap-1.5 text-body-sm text-red">
                <ErrorIcon className="size-3.5 shrink-0" />
                <span>{formError}</span>
              </div>
            ) : null}
          </div>
        ) : null}

        <DialogFooter className="gap-1.5">
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('settings.accounts.form.cancel')}
          </Button>
          {editor && editor.isNew && editorAccountCap?.loginKind !== 'api-key' && !editor.apiKey.trim() ? (
            <>
              <Button type="button" variant="secondary" size="sm" onClick={() => onSubmit(false)}>
                {t('settings.accounts.form.save')}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                data-testid="account-form-save-login"
                onClick={() => onSubmit(true)}
              >
                <LogInIcon className="size-3.5" />
                <span>{t('settings.accounts.form.saveAndLogin')}</span>
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="account-form-save"
              onClick={() => onSubmit(false)}
            >
              {t('settings.accounts.form.save')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
