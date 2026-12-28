/**
 * Prompt Apps 参数化聊天命令执行弹窗（P2-8）：
 * 依据 `command.fields` 渲染等高 `size="sm"` 表单控件，复用 `@harness-deck/shared` 的
 * 默认值构造、校验与单遍模板渲染，并支持「填入输入框」或「立即发送」。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildDefaultFieldValues,
  renderPromptAppTemplate,
  validatePromptAppValues,
  type ChatCommand,
  type ChatCommandField,
} from '@harness-deck/shared';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { ChevronDownIcon, ChevronRightIcon, PaperclipIcon, SendIcon } from './icons.tsx';

const EMPTY_SELECT_VALUE = '__none__';

export interface PromptAppRunnerDialogProps {
  readonly open: boolean;
  readonly command: ChatCommand | undefined;
  readonly onOpenChange: (open: boolean) => void;
  readonly onFill: (renderedPrompt: string) => void;
  readonly onSend: (renderedPrompt: string, command: ChatCommand) => void;
}

function FileFieldInput({
  id,
  field,
  value,
  invalid,
  onChange,
}: {
  readonly id: string;
  readonly field: ChatCommandField;
  readonly value: string;
  readonly invalid: boolean;
  readonly onChange: (next: string) => void;
}) {
  const t = useT();
  const fileInputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        size="sm"
        type="text"
        value={value}
        aria-invalid={invalid || undefined}
        placeholder={field.placeholder ?? t('promptApp.runner.pickFile')}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 font-mono text-caption"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => fileInputRef.current?.click()}
        className="shrink-0"
      >
        <PaperclipIcon className="size-3.5 text-ink-3" />
        <span>{t('promptApp.runner.pickFile')}</span>
      </Button>
      <input
        ref={fileInputRef}
        type="file"
        className="hidden"
        accept={field.accept ?? (field.type === 'image' ? 'image/*' : undefined)}
        multiple={field.multiple}
        onChange={(e) => {
          const files = e.target.files ? [...e.target.files] : [];
          e.target.value = '';
          if (files.length === 0) return;
          const names = files.map((file) => {
            const path = (file as File & { readonly path?: string }).path;
            return path && path.trim() ? path : file.name;
          });
          onChange(names.join(', '));
        }}
      />
    </div>
  );
}

export function PromptAppRunnerDialog({
  open,
  command,
  onOpenChange,
  onFill,
  onSend,
}: PromptAppRunnerDialogProps) {
  const t = useT();
  const fields = command?.fields ?? [];
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const initKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open || !command) {
      initKeyRef.current = undefined;
      return;
    }
    if (initKeyRef.current === command.name) return;
    initKeyRef.current = command.name;
    setValues(buildDefaultFieldValues(command.fields ?? []));
    setSubmitted(false);
    setPreviewOpen(false);
  }, [open, command]);

  const validation = useMemo(
    () => validatePromptAppValues(fields, values),
    [fields, values],
  );

  const renderedPrompt = useMemo(
    () => (command ? renderPromptAppTemplate(command.prompt, values) : ''),
    [command, values],
  );

  if (!command) return null;

  const commandName = command.name.replace(/^\/+/u, '');
  const setFieldValue = (key: string, next: string) => {
    setValues((prev) => ({ ...prev, [key]: next }));
  };

  const handleAction = (mode: 'fill' | 'send') => {
    setSubmitted(true);
    if (!validation.valid) return;
    if (mode === 'fill') {
      onFill(renderedPrompt);
    } else {
      onSend(renderedPrompt, command);
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        data-testid="prompt-app-runner-dialog"
      >
        <DialogHeader className="border-b border-line/60 px-5 pt-4 pb-3">
          <div className="flex flex-wrap items-center gap-2 pr-6">
            <DialogTitle className="font-mono text-body font-semibold text-ink">
              {t('promptApp.runner.title', commandName)}
            </DialogTitle>
            {command.model ? (
              <Badge variant="secondary" className="font-mono text-micro">
                {command.reasoningEffort
                  ? `${command.model} · ${command.reasoningEffort}`
                  : command.model}
              </Badge>
            ) : null}
          </div>
          <DialogDescription className={command.description ? 'text-caption text-ink-3' : 'sr-only'}>
            {command.description || t('promptApp.runner.title', commandName)}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[55dvh] min-h-0 flex-1">
          <form
            id="prompt-app-runner-form"
            className="flex flex-col gap-3.5 px-5 py-4"
            onSubmit={(e) => {
              e.preventDefault();
              handleAction('send');
            }}
          >
            {fields.length === 0 ? (
              <p className="m-0 text-caption text-ink-3">{t('promptApp.runner.empty')}</p>
            ) : (
              fields.map((field) => {
                const inputId = `prompt-app-field-${field.key}`;
                const value = values[field.key] ?? '';
                const rawError = submitted ? validation.errors[field.key] : undefined;
                const invalid = Boolean(rawError);
                const labelText = field.label || field.key;

                if (field.type === 'checkbox') {
                  const checked = value === 'true';
                  return (
                    <div key={field.key} className="flex flex-col gap-1">
                      <div className="flex items-center gap-2">
                        <Checkbox
                          id={inputId}
                          checked={checked}
                          aria-invalid={invalid || undefined}
                          onCheckedChange={(next) => setFieldValue(field.key, next === true ? 'true' : 'false')}
                        />
                        <Label htmlFor={inputId} className="cursor-pointer text-body-sm font-medium text-ink">
                          {labelText}
                          {field.required ? <span className="ml-0.5 text-red">*</span> : null}
                        </Label>
                      </div>
                      {rawError ? (
                        <span className="text-caption text-red" role="alert">
                          {field.required && !checked
                            ? t('promptApp.runner.requiredError', labelText)
                            : rawError}
                        </span>
                      ) : null}
                    </div>
                  );
                }

                return (
                  <div key={field.key} className="flex flex-col gap-1.5">
                    <Label htmlFor={inputId} className="text-body-sm font-medium text-ink">
                      {labelText}
                      {field.required ? <span className="ml-0.5 text-red">*</span> : null}
                    </Label>
                    {field.type === 'textarea' ? (
                      <Textarea
                        id={inputId}
                        rows={3}
                        value={value}
                        aria-invalid={invalid || undefined}
                        placeholder={field.placeholder}
                        onChange={(e) => setFieldValue(field.key, e.target.value)}
                        className="min-h-20 resize-y text-body-sm"
                      />
                    ) : field.type === 'select' ? (
                      (() => {
                        const opts = field.options ?? [];
                        const hasEmptyOption = opts.some((opt) => opt.value === '');
                        const selectValue =
                          value === ''
                            ? hasEmptyOption
                              ? EMPTY_SELECT_VALUE
                              : ''
                            : value;
                        return (
                          <Select
                            value={selectValue}
                            onValueChange={(next) =>
                              setFieldValue(field.key, next === EMPTY_SELECT_VALUE ? '' : next)
                            }
                          >
                            <SelectTrigger
                              id={inputId}
                              size="sm"
                              aria-invalid={invalid || undefined}
                              className="w-full"
                            >
                              <SelectValue placeholder={field.placeholder ?? ''} />
                            </SelectTrigger>
                            <SelectContent>
                              {!hasEmptyOption ? (
                                <SelectItem value={EMPTY_SELECT_VALUE}>
                                  {field.placeholder || '—'}
                                </SelectItem>
                              ) : null}
                              {opts.map((opt) => {
                                const itemValue = opt.value === '' ? EMPTY_SELECT_VALUE : opt.value;
                                return (
                                  <SelectItem key={itemValue} value={itemValue}>
                                    {opt.label}
                                  </SelectItem>
                                );
                              })}
                            </SelectContent>
                          </Select>
                        );
                      })()
                    ) : field.type === 'file' || field.type === 'image' ? (
                      <FileFieldInput
                        id={inputId}
                        field={field}
                        value={value}
                        invalid={invalid}
                        onChange={(next) => setFieldValue(field.key, next)}
                      />
                    ) : (
                      <Input
                        id={inputId}
                        size="sm"
                        type={field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'}
                        value={value}
                        min={field.min}
                        max={field.max}
                        step={field.step}
                        aria-invalid={invalid || undefined}
                        placeholder={field.placeholder}
                        onChange={(e) => setFieldValue(field.key, e.target.value)}
                        className="w-full"
                      />
                    )}
                    {rawError ? (
                      <span className="text-caption text-red" role="alert">
                        {field.required && !value.trim()
                          ? t('promptApp.runner.requiredError', labelText)
                          : rawError}
                      </span>
                    ) : null}
                  </div>
                );
              })
            )}

            <div className="mt-1 flex flex-col gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="prompt-app-preview-toggle"
                aria-expanded={previewOpen}
                onClick={() => setPreviewOpen((prev) => !prev)}
                className="w-fit px-1.5 text-ink-2 hover:text-ink"
              >
                {previewOpen ? (
                  <ChevronDownIcon className="size-3.5 text-ink-3" />
                ) : (
                  <ChevronRightIcon className="size-3.5 text-ink-3" />
                )}
                <span>{t('promptApp.runner.preview')}</span>
              </Button>
              {previewOpen ? (
                <div
                  data-testid="prompt-app-preview-box"
                  className={cn(
                    'max-h-36 overflow-y-auto rounded-xl bg-canvas/70 px-3 py-2 font-mono text-caption leading-relaxed whitespace-pre-wrap break-words text-ink-2 ring-1 ring-inset ring-line/55 dark:bg-page/50',
                  )}
                >
                  {renderedPrompt}
                </div>
              ) : null}
            </div>
          </form>
        </ScrollArea>

        <DialogFooter className="border-t border-line/60 px-5 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="prompt-app-fill-btn"
            onClick={() => handleAction('fill')}
          >
            {t('promptApp.runner.fillOnly')}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="prompt-app-submit-btn"
            onClick={() => handleAction('send')}
          >
            <SendIcon className="size-3.5" />
            <span>{t('promptApp.runner.submit')}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
