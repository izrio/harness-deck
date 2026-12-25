import { useEffect, useMemo, useState } from 'react';
import { backendCapabilities, type AccountRegion, type BackendView } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { setSettingsTab } from '../../../store.ts';
import { BackendLogo } from '../../BackendLogo.tsx';
import { CheckIcon, ErrorIcon, LockIcon, LogInIcon, PlusIcon, SearchIcon } from '../../icons.tsx';
import {
  formatBackendPickerSubtitle,
  REGION_DEFAULT_VALUE,
  type AccountEditorState,
} from './accountUtils.ts';

function BackendPickerCard({
  backend,
  selected,
  existingCount,
  subtitle,
  onSelect,
}: {
  readonly backend: BackendView;
  readonly selected: boolean;
  readonly existingCount: number;
  readonly subtitle: string;
  readonly onSelect: () => void;
}) {
  const t = useT();
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid={`account-picker-card-${backend.id}`}
      onClick={onSelect}
      className={cn(
        'relative flex min-w-0 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50',
        selected
          ? 'border-brand bg-accent-tint/45 ring-1 ring-inset ring-brand/25 dark:bg-accent-tint/25'
          : 'border-line/75 bg-surface hover:border-line-strong hover:bg-hover/40 dark:bg-surface/75 dark:hover:bg-hover/35',
      )}
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-field/85 dark:bg-page/60">
        <BackendLogo backend={backend} size="sm" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center justify-between gap-1.5">
          <span className="truncate text-body-sm font-semibold text-ink">{backend.name}</span>
          {existingCount > 0 ? (
            <span className="shrink-0 font-mono text-micro text-ink-3 tabular-nums">
              {t('settings.accounts.picker.existingCount', existingCount)}
            </span>
          ) : null}
        </div>
        <span className="truncate text-micro text-ink-3">{subtitle}</span>
      </div>
      {selected ? (
        <span
          aria-hidden="true"
          className="absolute -top-1.5 -right-1.5 flex size-4 items-center justify-center rounded-full bg-brand text-brand-foreground shadow-xs"
        >
          <CheckIcon className="size-2.5" />
        </span>
      ) : null}
    </button>
  );
}

export function AccountEditorDialog({
  editor,
  backends,
  multiAccountBackends,
  accountCountsByBackend,
  formError,
  onChange,
  onClearError,
  onOpenImport,
  onClose,
  onSubmit,
}: {
  readonly editor: AccountEditorState | undefined;
  readonly backends: readonly BackendView[];
  readonly multiAccountBackends: readonly BackendView[];
  readonly accountCountsByBackend: ReadonlyMap<string, number>;
  readonly formError: string | undefined;
  readonly onChange: (next: AccountEditorState) => void;
  readonly onClearError: () => void;
  readonly onOpenImport: () => void;
  readonly onClose: () => void;
  readonly onSubmit: (andLogin: boolean) => void;
}) {
  const t = useT();
  const [pickerQuery, setPickerQuery] = useState('');

  useEffect(() => {
    if (!editor) setPickerQuery('');
  }, [editor]);

  const editorBackend = editor ? backends.find((b) => b.id === editor.backendId) : undefined;
  const editorAccountCap = editorBackend
    ? (editorBackend.capabilities ?? backendCapabilities(editorBackend)).account
    : undefined;
  const showsInlineApiKey = Boolean(
    editor &&
      !editor.isSystemDefault &&
      (editorAccountCap?.loginKind === 'api-key' || editorAccountCap?.supportsRegion),
  );
  const hasInlineApiKey = Boolean(showsInlineApiKey && !editor?.clearApiKey && editor?.apiKey.trim());

  const selectBackend = (nextBackendId: string) => {
    if (!editor || nextBackendId === editor.backendId) return;
    onClearError();
    onChange({
      ...editor,
      backendId: nextBackendId,
      apiKey: '',
      usageCookie: '',
      region: '',
      isolateSessions: false,
      clearApiKey: false,
      clearUsageCookie: false,
    });
  };

  const pickerBackends = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    const list = multiAccountBackends.length > 0 ? multiAccountBackends : backends;
    if (!q) return list;
    return list.filter(
      (b) => b.name.toLowerCase().includes(q) || b.id.toLowerCase().includes(q),
    );
  }, [backends, multiAccountBackends, pickerQuery]);

  const subscriptionBackends = useMemo(
    () =>
      pickerBackends.filter((b) => {
        const cap = (b.capabilities ?? backendCapabilities(b)).account;
        return cap?.loginKind !== 'api-key';
      }),
    [pickerBackends],
  );

  const apiKeyBackends = useMemo(
    () =>
      pickerBackends.filter((b) => {
        const cap = (b.capabilities ?? backendCapabilities(b)).account;
        return cap?.loginKind === 'api-key';
      }),
    [pickerBackends],
  );

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      setPickerQuery('');
      onClose();
    }
  };

  const isAddMode = editor?.isNew === true;

  return (
    <Dialog open={Boolean(editor)} onOpenChange={handleOpenChange}>
      <DialogContent
        className={isAddMode ? 'sm:max-w-2xl' : 'sm:max-w-md'}
        data-testid="account-editor-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-start justify-between gap-3 pr-6">
            <div className="flex min-w-0 flex-col gap-1">
              <DialogTitle>
                {isAddMode
                  ? t('settings.accounts.form.addTitle')
                  : t('settings.accounts.form.editTitle', editor?.label ?? '')}
              </DialogTitle>
              <DialogDescription>
                {isAddMode
                  ? t('settings.accounts.picker.subtitle')
                  : t('settings.accounts.desc')}
              </DialogDescription>
            </div>

            {isAddMode ? (
              <div className="flex shrink-0 items-center gap-1.5">
                <div className="relative w-40">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                  <Input
                    size="sm"
                    className="pl-8"
                    data-testid="account-picker-search"
                    value={pickerQuery}
                    placeholder={t('settings.accounts.picker.searchPlaceholder')}
                    onChange={(e) => setPickerQuery(e.target.value)}
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-ink-2 hover:text-ink"
                  data-testid="account-picker-import"
                  onClick={() => {
                    setPickerQuery('');
                    onClose();
                    onOpenImport();
                  }}
                >
                  <span>{t('settings.accounts.picker.importJson')}</span>
                </Button>
              </div>
            ) : null}
          </div>
        </DialogHeader>

        {editor ? (
          <div className="flex flex-col gap-4">
            {/* 新增模式：Magpie 风格分类网格选择器；编辑模式：锁定智能体展示条 */}
            {isAddMode ? (
              <div
                className="flex flex-col gap-3"
                role="radiogroup"
                aria-label={t('settings.accounts.form.backend')}
              >
                {subscriptionBackends.length > 0 ? (
                  <div className="flex flex-col gap-2">
                    <span className="text-caption font-medium text-ink-3">
                      {t('settings.accounts.picker.sectionSubscription')}
                    </span>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                      {subscriptionBackends.map((b) => {
                        const cap = (b.capabilities ?? backendCapabilities(b)).account;
                        return (
                          <BackendPickerCard
                            key={b.id}
                            backend={b}
                            selected={editor.backendId === b.id}
                            existingCount={accountCountsByBackend.get(b.id) ?? 0}
                            subtitle={formatBackendPickerSubtitle(cap, t)}
                            onSelect={() => selectBackend(b.id)}
                          />
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {apiKeyBackends.length > 0 || !pickerQuery.trim() ? (
                  <div className="flex flex-col gap-2">
                    <span
                      className="text-caption font-medium text-ink-3"
                      data-testid="account-picker-section-apikey"
                    >
                      {t('settings.accounts.picker.sectionApiKey')}
                    </span>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3">
                      {apiKeyBackends.map((b) => {
                        const cap = (b.capabilities ?? backendCapabilities(b)).account;
                        return (
                          <BackendPickerCard
                            key={b.id}
                            backend={b}
                            selected={editor.backendId === b.id}
                            existingCount={accountCountsByBackend.get(b.id) ?? 0}
                            subtitle={formatBackendPickerSubtitle(cap, t)}
                            onSelect={() => selectBackend(b.id)}
                          />
                        );
                      })}

                      <button
                        type="button"
                        data-testid="account-picker-goto-providers"
                        onClick={() => {
                          setPickerQuery('');
                          onClose();
                          setSettingsTab('providers');
                        }}
                        className="flex min-w-0 items-center gap-2.5 rounded-xl border border-dashed border-line-strong/80 bg-field/35 px-3 py-2.5 text-left transition-colors hover:border-brand/60 hover:bg-hover/45 dark:bg-page/35"
                      >
                        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-canvas text-ink-3 dark:bg-surface">
                          <PlusIcon className="size-4" />
                        </div>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate text-body-sm font-medium text-ink">
                            {t('settings.accounts.picker.bindProviderTitle')}
                          </span>
                          <span className="truncate text-micro text-ink-3">
                            {t('settings.accounts.picker.bindProviderDesc')}
                          </span>
                        </div>
                      </button>
                    </div>
                  </div>
                ) : null}

                {pickerQuery.trim() && subscriptionBackends.length === 0 && apiKeyBackends.length === 0 ? (
                  <div className="rounded-xl bg-field/40 px-3 py-4 text-center text-caption text-ink-3">
                    {t('settings.accounts.table.empty')}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 底部快捷配置区（新增时柔和内嵌底盒，编辑时直出表单） */}
            <div
              className={cn(
                'flex flex-col gap-3',
                isAddMode && 'rounded-xl border border-line/65 bg-field/45 p-3.5 dark:bg-page/40',
              )}
            >
              {editorBackend ? (
                <div
                  data-testid="account-form-backend"
                  className={cn(
                    'flex items-center gap-2',
                    isAddMode ? 'text-caption text-ink-2' : 'rounded-lg bg-field/65 px-3 py-2 text-body-sm text-ink',
                  )}
                >
                  <BackendLogo backend={editorBackend} size="sm" />
                  <span className="font-medium text-ink">{editorBackend.name}</span>
                  <span className="text-micro text-ink-3">
                    {formatBackendPickerSubtitle(editorAccountCap, t)}
                  </span>
                </div>
              ) : null}

              <div className={cn('grid grid-cols-1 gap-3', isAddMode && !editor.isSystemDefault && 'sm:grid-cols-2')}>
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">
                    {t('settings.accounts.form.label')}
                  </span>
                  <Input
                    size="sm"
                    data-testid="account-form-label"
                    maxLength={120}
                    value={editor.label}
                    placeholder={t('settings.accounts.form.labelPlaceholder')}
                    onChange={(e) => {
                      onClearError();
                      onChange({ ...editor, label: e.target.value });
                    }}
                  />
                </label>

                {!editor.isSystemDefault ? (
                  <label className="flex flex-col gap-1">
                    <span className="text-body-sm font-medium text-ink-2">
                      {t('settings.accounts.form.tags')}
                    </span>
                    <Input
                      size="sm"
                      data-testid="account-form-tags"
                      value={editor.tagsText}
                      placeholder={t('settings.accounts.form.tagsPlaceholder')}
                      onChange={(e) => {
                        onClearError();
                        onChange({ ...editor, tagsText: e.target.value });
                      }}
                    />
                  </label>
                ) : null}
              </div>

              {!editor.isSystemDefault ? (
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">
                    {t('settings.accounts.form.notes')}
                  </span>
                  <Input
                    size="sm"
                    data-testid="account-form-notes"
                    maxLength={300}
                    value={editor.notes}
                    placeholder={t('settings.accounts.form.notesPlaceholder')}
                    onChange={(e) => {
                      onClearError();
                      onChange({ ...editor, notes: e.target.value });
                    }}
                  />
                </label>
              ) : null}

              {editorAccountCap?.supportsRegion && !editor.isSystemDefault ? (
                <div className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">
                    {t('settings.accounts.form.region')}
                  </span>
                  <Select
                    value={editor.region || REGION_DEFAULT_VALUE}
                    onValueChange={(value) =>
                      onChange({
                        ...editor,
                        region: (value === REGION_DEFAULT_VALUE ? '' : value) as AccountRegion | '',
                      })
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
                      <SelectItem value={REGION_DEFAULT_VALUE}>
                        {t('settings.accounts.form.regionDefault')}
                      </SelectItem>
                      <SelectItem value="cn">{t('settings.accounts.form.regionCn')}</SelectItem>
                      <SelectItem value="ai">{t('settings.accounts.form.regionAi')}</SelectItem>
                      <SelectItem value="internal">
                        {t('settings.accounts.form.regionInternal')}
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              {showsInlineApiKey ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="account-form-apikey-input"
                      className="text-body-sm font-medium text-ink-2"
                    >
                      {editorAccountCap?.supportsRegion
                        ? t('settings.accounts.form.codebuddyApiKey')
                        : t('settings.accounts.form.apiKey')}
                    </label>
                    {!editor.isNew && editor.hasSecret ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className={cn(
                          editor.clearApiKey
                            ? 'text-ink-2 hover:text-ink'
                            : 'text-destructive hover:bg-red-tint hover:text-destructive',
                        )}
                        data-testid="account-form-clear-apikey"
                        onClick={() => {
                          onClearError();
                          onChange({
                            ...editor,
                            apiKey: '',
                            clearApiKey: !editor.clearApiKey,
                          });
                        }}
                      >
                        {editor.clearApiKey
                          ? t('settings.accounts.form.keepSecret')
                          : t('settings.accounts.form.clearSecret')}
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    id="account-form-apikey-input"
                    size="sm"
                    type="password"
                    maxLength={4000}
                    disabled={editor.clearApiKey}
                    data-testid="account-form-apikey"
                    value={editor.apiKey}
                    placeholder={
                      editor.clearApiKey
                        ? t('settings.accounts.form.apiKeyWillClear')
                        : editor.hasSecret
                          ? t('settings.accounts.form.apiKeyKeep')
                          : editorAccountCap?.supportsRegion
                            ? t('settings.accounts.form.codebuddyApiKeyPlaceholder')
                            : t('settings.accounts.form.apiKeyPlaceholder')
                    }
                    onChange={(e) => {
                      onClearError();
                      onChange({ ...editor, apiKey: e.target.value, clearApiKey: false });
                    }}
                  />
                </div>
              ) : null}

              {editorAccountCap?.supportsRegion ? (
                <div className="flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="account-form-cookie-input"
                      className="text-body-sm font-medium text-ink-2"
                    >
                      {t('settings.accounts.form.usageCookie')}
                    </label>
                    {!editor.isNew && editor.hasUsageCookie ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className={cn(
                          editor.clearUsageCookie
                            ? 'text-ink-2 hover:text-ink'
                            : 'text-destructive hover:bg-red-tint hover:text-destructive',
                        )}
                        data-testid="account-form-clear-cookie"
                        onClick={() => {
                          onClearError();
                          onChange({
                            ...editor,
                            usageCookie: '',
                            clearUsageCookie: !editor.clearUsageCookie,
                          });
                        }}
                      >
                        {editor.clearUsageCookie
                          ? t('settings.accounts.form.keepCookie')
                          : t('settings.accounts.form.clearCookie')}
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    id="account-form-cookie-input"
                    size="sm"
                    type="password"
                    maxLength={8000}
                    disabled={editor.clearUsageCookie}
                    data-testid="account-form-cookie"
                    value={editor.usageCookie}
                    placeholder={
                      editor.clearUsageCookie
                        ? t('settings.accounts.form.usageCookieWillClear')
                        : editor.hasUsageCookie
                          ? t('settings.accounts.form.usageCookieKeep')
                          : t('settings.accounts.form.usageCookiePlaceholder')
                    }
                    onChange={(e) => {
                      onClearError();
                      onChange({ ...editor, usageCookie: e.target.value, clearUsageCookie: false });
                    }}
                  />
                </div>
              ) : null}

              {editor.isNew || (editorAccountCap?.supportsSessionIsolation && !editor.isSystemDefault) ? (
                <div className="flex flex-wrap items-center gap-x-6 gap-y-2 pt-0.5">
                  {editor.isNew ? (
                    <label className="inline-flex cursor-pointer items-center gap-2.5 text-body-sm text-ink">
                      <Switch
                        checked={editor.setActive}
                        onCheckedChange={(checked) => onChange({ ...editor, setActive: checked })}
                      />
                      <span>{t('settings.accounts.form.setActive')}</span>
                    </label>
                  ) : null}

                  {editorAccountCap?.supportsSessionIsolation && !editor.isSystemDefault ? (
                    <label
                      className="inline-flex cursor-pointer items-center gap-2.5 text-body-sm text-ink-2"
                      title={t('settings.accounts.form.isolateSessionsHint')}
                    >
                      <Switch
                        checked={editor.isolateSessions}
                        onCheckedChange={(checked) =>
                          onChange({ ...editor, isolateSessions: checked })
                        }
                      />
                      <span>{t('settings.accounts.form.isolateSessions')}</span>
                    </label>
                  ) : null}
                </div>
              ) : null}

              {formError ? (
                <div
                  role="alert"
                  data-testid="account-form-error"
                  className="flex items-center gap-1.5 text-body-sm text-red"
                >
                  <ErrorIcon className="size-3.5 shrink-0" />
                  <span>{formError}</span>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <DialogFooter className="flex-wrap items-center gap-2 sm:justify-between">
          {isAddMode ? (
            <span className="inline-flex items-center gap-1.5 text-micro text-ink-3">
              <LockIcon className="size-3 shrink-0" />
              <span>{t('settings.accounts.picker.localSecurityHint')}</span>
            </span>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-1.5">
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              {t('settings.accounts.form.cancel')}
            </Button>
            {editor && isAddMode && editorAccountCap?.loginKind !== 'api-key' && !hasInlineApiKey ? (
              <>
                <Button type="button" variant="secondary" size="sm" onClick={() => onSubmit(false)}>
                  {t('settings.accounts.picker.saveOnly')}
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
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
