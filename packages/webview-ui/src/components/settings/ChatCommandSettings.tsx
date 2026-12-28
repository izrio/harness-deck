/**
 * 设置 -> 会话 -> 聊天命令：
 * 去线留白：移除行间横线与冗余「提示词」胶囊，支持 Prompt Apps 参数化模板字段编辑。
 */
import { useMemo, useRef, useState } from 'react';
import {
  extractPromptPlaceholders,
  type ChatCommand,
  type ChatCommandField,
  type ChatCommandFieldOption,
  type ChatCommandFieldType,
} from '@harness-deck/shared';
import { SettingsSection } from './SettingsSection.tsx';
import { useT } from '../../i18n.ts';
import { closeSettingsPage, requestOpenPromptApp, requestPrefill, setPreferencesLocal, useView } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  MoreIcon,
  PencilIcon,
  PlusIcon,
  SendIcon,
  SlashIcon,
  TrashIcon,
} from '../icons.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

const FIELD_TYPES: readonly ChatCommandFieldType[] = [
  'text',
  'textarea',
  'select',
  'checkbox',
  'number',
  'date',
  'file',
  'image',
];

interface FieldDraft {
  readonly id: string;
  readonly key: string;
  readonly label: string;
  readonly type: ChatCommandFieldType;
  readonly required: boolean;
  readonly defaultValue: string;
  readonly optionsText: string;
  readonly placeholder: string;
  readonly extra?: Pick<ChatCommandField, 'description' | 'min' | 'max' | 'step' | 'accept' | 'multiple'>;
}

interface CommandFormState {
  readonly editingName?: string;
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly fields: readonly FieldDraft[];
  readonly model: string;
  readonly reasoningEffort: string;
  readonly shortcut: string;
}

function parseOptionsText(raw: string): ChatCommandFieldOption[] {
  const seen = new Set<string>();
  const out: ChatCommandFieldOption[] = [];
  for (const part of raw.split(/[,，\n]/u)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push({ label: clean, value: clean });
  }
  return out;
}

function formatOptionsText(options?: readonly ChatCommandFieldOption[]): string {
  if (!options || options.length === 0) return '';
  return options.map((opt) => opt.value).join(', ');
}

function emptyForm(): CommandFormState {
  return {
    name: '',
    description: '',
    prompt: '',
    fields: [],
    model: '',
    reasoningEffort: '',
    shortcut: '',
  };
}

function fieldDraftFromField(field: ChatCommandField, id: string): FieldDraft {
  return {
    id,
    key: field.key,
    label: field.label,
    type: field.type,
    required: field.required === true,
    defaultValue: field.defaultValue === undefined ? '' : String(field.defaultValue),
    optionsText: formatOptionsText(field.options),
    placeholder: field.placeholder ?? '',
    extra: {
      ...(field.description !== undefined ? { description: field.description } : {}),
      ...(field.min !== undefined ? { min: field.min } : {}),
      ...(field.max !== undefined ? { max: field.max } : {}),
      ...(field.step !== undefined ? { step: field.step } : {}),
      ...(field.accept !== undefined ? { accept: field.accept } : {}),
      ...(field.multiple !== undefined ? { multiple: field.multiple } : {}),
    },
  };
}

function serializeField(draft: FieldDraft): ChatCommandField | undefined {
  const key = draft.key.trim();
  if (!key) return undefined;
  const label = draft.label.trim() || key;
  const rawDefault = draft.defaultValue.trim();
  let defaultValue: ChatCommandField['defaultValue'];
  if (rawDefault) {
    if (draft.type === 'checkbox') {
      defaultValue = rawDefault === 'true' || rawDefault === '1';
    } else if (draft.type === 'number') {
      const parsed = Number(rawDefault);
      if (Number.isFinite(parsed)) defaultValue = parsed;
    } else {
      defaultValue = draft.defaultValue;
    }
  }
  const options = draft.type === 'select' ? parseOptionsText(draft.optionsText) : [];
  const placeholder = draft.placeholder.trim();

  return {
    key,
    label,
    type: draft.type,
    ...(draft.required ? { required: true } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(draft.extra ?? {}),
  };
}

export function ChatCommandSettings() {
  const t = useT();
  const preferences = useView((s) => s.preferences);
  const chatCommands = preferences.chatCommands ?? [];

  const [form, setForm] = useState<CommandFormState | undefined>();
  const [formError, setFormError] = useState<string | undefined>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const fieldIdSeqRef = useRef(0);

  const nextFieldId = () => {
    fieldIdSeqRef.current += 1;
    return `field-${fieldIdSeqRef.current}`;
  };

  const formFromCommand = (cmd: ChatCommand): CommandFormState => ({
    editingName: cmd.name,
    name: cmd.name,
    description: cmd.description ?? '',
    prompt: cmd.prompt,
    fields: (cmd.fields ?? []).map((f) => fieldDraftFromField(f, nextFieldId())),
    model: cmd.model ?? '',
    reasoningEffort: cmd.reasoningEffort ?? '',
    shortcut: cmd.shortcut ?? '',
  });

  const fieldTypeLabel = (type: ChatCommandFieldType): string => {
    switch (type) {
      case 'text':
        return t('settings.commands.fields.type.text');
      case 'textarea':
        return t('settings.commands.fields.type.textarea');
      case 'select':
        return t('settings.commands.fields.type.select');
      case 'checkbox':
        return t('settings.commands.fields.type.boolean');
      case 'file':
        return t('settings.commands.fields.type.file');
      case 'image':
        return t('settings.commands.fields.type.image');
      case 'number':
        return t('settings.commands.fields.type.number');
      case 'date':
        return t('settings.commands.fields.type.date');
    }
  };

  const detectedPlaceholders = useMemo(
    () => (form ? extractPromptPlaceholders(form.prompt) : []),
    [form],
  );

  const unconfiguredPlaceholders = useMemo(() => {
    if (!form) return [];
    const existing = new Set(form.fields.map((f) => f.key.trim()).filter(Boolean));
    return detectedPlaceholders.filter((key) => !existing.has(key));
  }, [detectedPlaceholders, form]);

  const commitCommands = (next: readonly ChatCommand[]) => {
    setPreferencesLocal({ ...preferences, chatCommands: next });
    postToHost({ type: 'setPreferences', payload: { chatCommands: [...next] } });
  };

  const openAdd = () => {
    setFormError(undefined);
    setAdvancedOpen(false);
    setForm(emptyForm());
  };

  const openEdit = (cmd: ChatCommand) => {
    setFormError(undefined);
    setAdvancedOpen(Boolean(cmd.model || cmd.reasoningEffort || cmd.shortcut));
    setForm(formFromCommand(cmd));
  };

  const closeForm = () => {
    setForm(undefined);
    setFormError(undefined);
  };

  const addField = (presetKey = '') => {
    if (!form) return;
    const draft: FieldDraft = {
      id: nextFieldId(),
      key: presetKey,
      label: presetKey,
      type: 'text',
      required: false,
      defaultValue: '',
      optionsText: '',
      placeholder: '',
    };
    setForm({ ...form, fields: [...form.fields, draft] });
  };

  const updateField = (id: string, patch: Partial<FieldDraft>) => {
    if (!form) return;
    setForm({
      ...form,
      fields: form.fields.map((f) => (f.id === id ? { ...f, ...patch } : f)),
    });
  };

  const removeField = (id: string) => {
    if (!form) return;
    setForm({
      ...form,
      fields: form.fields.filter((f) => f.id !== id),
    });
  };

  const submitForm = () => {
    if (!form) return;
    const cleanName = form.name.trim().replace(/^\/+/u, '');
    const cleanDesc = form.description.trim();
    const prompt = form.prompt;
    if (!cleanName || /\s/u.test(cleanName) || !prompt.trim()) {
      setFormError(t('settings.commands.form.validation'));
      return;
    }

    const fields = form.fields
      .map(serializeField)
      .filter((f): f is ChatCommandField => f !== undefined);
    const model = form.model.trim();
    const reasoningEffort = form.reasoningEffort.trim();
    const shortcut = form.shortcut.trim();

    const nextCmd: ChatCommand = {
      name: cleanName,
      prompt,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      ...(fields.length > 0 ? { fields } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(shortcut ? { shortcut } : {}),
    };

    const editingKey = form.editingName?.toLowerCase();
    const nextKey = cleanName.toLowerCase();
    const nextList: ChatCommand[] = [];
    let replaced = false;

    for (const item of chatCommands) {
      const itemKey = item.name.toLowerCase();
      if (editingKey !== undefined && itemKey === editingKey) {
        if (!replaced) {
          nextList.push(nextCmd);
          replaced = true;
        }
        continue;
      }
      if (itemKey === nextKey) {
        if (!replaced) {
          nextList.push(nextCmd);
          replaced = true;
        }
        continue;
      }
      nextList.push(item);
    }

    if (!replaced) {
      nextList.push(nextCmd);
    }

    commitCommands(nextList);
    setForm(undefined);
    setFormError(undefined);
  };

  const deleteCommand = (name: string) => {
    const target = name.toLowerCase();
    commitCommands(chatCommands.filter((item) => item.name.toLowerCase() !== target));
    if (form?.editingName?.toLowerCase() === target) {
      setForm(undefined);
      setFormError(undefined);
    }
  };

  const triggerCommand = (cmd: ChatCommand) => {
    if (cmd.fields && cmd.fields.length > 0) {
      closeSettingsPage();
      requestOpenPromptApp(cmd);
      return;
    }
    requestPrefill(cmd.prompt, 'replace');
    closeSettingsPage();
  };

  return (
    <div className="flex flex-col gap-8" data-testid="settings-chat-commands">
      <SettingsSection
        title={t('settings.commands.title')}
        actions={
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="chat-command-add-btn"
            onClick={openAdd}
          >
            <PlusIcon className="size-3.5" />
            <span>{t('settings.commands.add')}</span>
          </Button>
        }
      >
        {chatCommands.length === 0 ? (
          <div
            className="px-4 py-10 text-center text-body-sm text-ink-3"
            data-testid="chat-commands-empty"
          >
            {t('settings.commands.empty')}
          </div>
        ) : (
          <div className="flex flex-col divide-y divide-line/55 px-4">
            {chatCommands.map((cmd) => (
              <div
                key={cmd.name}
                className="flex items-start justify-between gap-4 py-3.5"
                data-testid={`chat-command-item-${cmd.name}`}
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-mono text-body font-semibold text-ink">/{cmd.name}</span>
                    {cmd.description ? (
                      <span className="truncate text-body-sm text-ink-2">{cmd.description}</span>
                    ) : null}
                    {cmd.fields && cmd.fields.length > 0 ? (
                      <Badge variant="secondary" className="tabular-nums" data-testid={`chat-command-fields-badge-${cmd.name}`}>
                        {cmd.fields.length} {t('settings.commands.fields.title')}
                      </Badge>
                    ) : null}
                    {cmd.model ? (
                      <Badge variant="outline" className="font-mono" data-testid={`chat-command-model-badge-${cmd.name}`}>
                        {cmd.model}
                      </Badge>
                    ) : null}
                    {cmd.shortcut ? (
                      <Badge variant="outline" className="font-mono" data-testid={`chat-command-shortcut-badge-${cmd.name}`}>
                        {cmd.shortcut}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="m-0 line-clamp-2 font-mono text-caption leading-relaxed whitespace-pre-wrap text-ink-3">
                    {cmd.prompt}
                  </p>
                </div>

                <div className="shrink-0">
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="shrink-0 text-ink-2 hover:text-ink"
                        data-testid={`chat-command-actions-${cmd.name}`}
                        aria-label={t('common.moreActions')}
                        title={t('common.moreActions')}
                      >
                        <MoreIcon className="size-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-40">
                      <DropdownMenuItem
                        className="gap-2 text-body-sm"
                        data-testid={`use-chat-command-${cmd.name}`}
                        onSelect={() => triggerCommand(cmd)}
                      >
                        <SendIcon className="size-3.5 text-ink-2" />
                        <span>{t('settings.commands.use')}</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        className="gap-2 text-body-sm"
                        data-testid={`edit-chat-command-${cmd.name}`}
                        onSelect={() => openEdit(cmd)}
                      >
                        <PencilIcon className="size-3.5 text-ink-2" />
                        <span>{t('common.edit')}</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        variant="destructive"
                        className="gap-2 text-body-sm"
                        data-testid={`delete-chat-command-${cmd.name}`}
                        onSelect={() => deleteCommand(cmd.name)}
                      >
                        <TrashIcon className="size-3.5" />
                        <span>{t('common.delete')}</span>
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      <Dialog open={Boolean(form)} onOpenChange={(open) => !open && closeForm()}>
        {form ? (
          <DialogContent data-testid="chat-command-form" aria-modal="true" className="sm:max-w-[640px]">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-heading-sm">
                <SlashIcon className="size-4 text-accent-ink" />
                <span>
                  {form.editingName
                    ? t('settings.commands.form.editTitle', form.editingName)
                    : t('settings.commands.form.addTitle')}
                </span>
              </DialogTitle>
              <DialogDescription className="sr-only">{t('settings.commands.desc')}</DialogDescription>
            </DialogHeader>

            <div className="flex max-h-[70vh] flex-col gap-4 overflow-y-auto pr-1">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.commands.form.name')}</span>
                  <Input
                    size="sm"
                    data-testid="chat-command-form-name"
                    className="font-mono text-body-sm"
                    value={form.name}
                    placeholder={t('settings.commands.form.namePlaceholder')}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.commands.form.desc')}</span>
                  <Input
                    size="sm"
                    data-testid="chat-command-form-desc"
                    className="text-body-sm"
                    value={form.description}
                    placeholder={t('settings.commands.form.descPlaceholder')}
                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                  />
                </label>
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-body-sm font-medium text-ink-2">{t('settings.commands.form.prompt')}</span>
                <Textarea
                  data-testid="chat-command-form-prompt"
                  rows={4}
                  className="text-body-sm leading-relaxed"
                  value={form.prompt}
                  placeholder={t('settings.commands.form.promptPlaceholder')}
                  onChange={(e) => setForm({ ...form, prompt: e.target.value })}
                />
              </label>

              {/* 自动识别未配置占位符 */}
              {unconfiguredPlaceholders.length > 0 ? (
                <div
                  className="flex flex-wrap items-center gap-1.5"
                  data-testid="chat-command-detected-placeholders"
                >
                  <span className="text-caption text-ink-3">
                    {t('settings.commands.fields.detectedPlaceholders', unconfiguredPlaceholders.join(', '))}
                  </span>
                  {unconfiguredPlaceholders.map((key) => (
                    <Button
                      key={key}
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid={`chat-command-add-placeholder-${key}`}
                      onClick={() => addField(key)}
                    >
                      <PlusIcon className="size-3" />
                      <span className="font-mono">{`{{${key}}}`}</span>
                      <span>{t('settings.commands.fields.add')}</span>
                    </Button>
                  ))}
                </div>
              ) : null}

              {/* 参数字段编辑器 */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-body-sm font-medium text-ink-2">{t('settings.commands.fields.title')}</span>
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    data-testid="chat-command-add-field-btn"
                    onClick={() => addField()}
                  >
                    <PlusIcon className="size-3" />
                    <span>{t('settings.commands.fields.add')}</span>
                  </Button>
                </div>

                {form.fields.length === 0 ? (
                  <div className="rounded-xl bg-field/55 px-3 py-3 text-caption text-ink-3 dark:bg-surface/65">
                    {t('settings.commands.fields.empty')}
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {form.fields.map((field) => (
                      <div
                        key={field.id}
                        data-testid={`chat-command-field-row-${field.key || field.id}`}
                        className="flex flex-col gap-2 rounded-xl bg-field/55 p-3 dark:bg-surface/65"
                      >
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,140px)_auto] sm:items-end">
                          <label className="flex flex-col gap-1">
                            <span className="text-caption text-ink-3">{t('settings.commands.fields.name')}</span>
                            <Input
                              size="sm"
                              className="font-mono"
                              value={field.key}
                              placeholder={t('settings.commands.fields.namePlaceholder')}
                              onChange={(e) => updateField(field.id, { key: e.target.value })}
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-caption text-ink-3">{t('settings.commands.fields.label')}</span>
                            <Input
                              size="sm"
                              value={field.label}
                              placeholder={t('settings.commands.fields.labelPlaceholder')}
                              onChange={(e) => updateField(field.id, { label: e.target.value })}
                            />
                          </label>
                          <label className="flex flex-col gap-1">
                            <span className="text-caption text-ink-3">{t('settings.commands.fields.type')}</span>
                            <Select
                              value={field.type}
                              onValueChange={(next) =>
                                updateField(field.id, { type: next as ChatCommandFieldType })
                              }
                            >
                              <SelectTrigger size="sm" className="w-full">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {FIELD_TYPES.map((ft) => (
                                  <SelectItem key={ft} value={ft}>
                                    {fieldTypeLabel(ft)}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </label>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t('settings.commands.fields.remove')}
                            title={t('settings.commands.fields.remove')}
                            className="text-ink-3 hover:text-err"
                            onClick={() => removeField(field.id)}
                          >
                            <TrashIcon className="size-3.5" />
                          </Button>
                        </div>

                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:items-center">
                          <Input
                            size="sm"
                            value={field.defaultValue}
                            placeholder={t('settings.commands.fields.defaultValue')}
                            onChange={(e) => updateField(field.id, { defaultValue: e.target.value })}
                          />
                          {field.type === 'select' ? (
                            <Input
                              size="sm"
                              value={field.optionsText}
                              placeholder={t('settings.commands.fields.optionsPlaceholder')}
                              onChange={(e) => updateField(field.id, { optionsText: e.target.value })}
                            />
                          ) : (
                            <Input
                              size="sm"
                              value={field.placeholder}
                              placeholder={t('settings.commands.fields.placeholder')}
                              onChange={(e) => updateField(field.id, { placeholder: e.target.value })}
                            />
                          )}
                        </div>

                        <label className="inline-flex w-fit cursor-pointer items-center gap-2 text-caption text-ink-2">
                          <Checkbox
                            checked={field.required}
                            onCheckedChange={(checked) => updateField(field.id, { required: checked === true })}
                          />
                          <span>{t('settings.commands.fields.required')}</span>
                        </label>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 可选折叠：绑定模型 / 推理强度 / 快捷键 */}
              <div className="flex flex-col gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="w-fit text-ink-2 hover:text-ink"
                  data-testid="chat-command-advanced-toggle"
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                >
                  {advancedOpen ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
                  <span>{t('settings.commands.fields.advanced')}</span>
                </Button>

                {advancedOpen ? (
                  <div className="grid grid-cols-1 gap-2.5 rounded-xl bg-field/55 p-3 sm:grid-cols-3 dark:bg-surface/65">
                    <label className="flex flex-col gap-1">
                      <span className="text-caption text-ink-3">{t('model.default')}</span>
                      <Input
                        size="sm"
                        className="font-mono"
                        data-testid="chat-command-form-model"
                        value={form.model}
                        placeholder="claude-sonnet-4"
                        onChange={(e) => setForm({ ...form, model: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-caption text-ink-3">{t('model.effort')}</span>
                      <Input
                        size="sm"
                        className="font-mono"
                        data-testid="chat-command-form-effort"
                        value={form.reasoningEffort}
                        placeholder="medium"
                        onChange={(e) => setForm({ ...form, reasoningEffort: e.target.value })}
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-caption text-ink-3">{t('settings.commands.fields.shortcut')}</span>
                      <Input
                        size="sm"
                        className="font-mono"
                        data-testid="chat-command-form-shortcut"
                        value={form.shortcut}
                        placeholder={t('settings.commands.fields.shortcutPlaceholder')}
                        onChange={(e) => setForm({ ...form, shortcut: e.target.value })}
                      />
                    </label>
                  </div>
                ) : null}
              </div>

              {formError ? (
                <div className="text-caption text-red" role="alert">
                  {formError}
                </div>
              ) : null}
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" data-testid="chat-command-form-cancel" onClick={closeForm}>
                {t('common.cancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="chat-command-form-save"
                onClick={submitForm}
              >
                {t('settings.commands.form.save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </div>
  );
}
