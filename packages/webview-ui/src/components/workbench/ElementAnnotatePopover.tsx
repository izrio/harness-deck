/**
 * 浏览器元素批注浮层：基于 shadcn-ui Popover，允许针对当前选中的 DOM 元素填写修改意见，
 * 可选同步截取该元素的裁剪 PNG 截图，并一键追加到对话输入框。
 */
import { useState, type ReactNode } from 'react';
import type { BrowserDomElement, PromptImage } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../i18n.ts';
import { browserElementToAnnotation } from '../../lib/browserAnnotations.ts';
import { injectAnnotationToComposer, subscribeBrowserElementScreenshot } from '../../store.ts';
import { postToHost } from '../../vscode.ts';
import { ValuePill } from '../beautifului/index.ts';
import { ImageIcon, PencilIcon, SendIcon, SpinnerIcon } from '../icons.tsx';

let nextScreenshotReqId = 1;

function requestElementScreenshot(rect: BrowserDomElement['rect']): Promise<PromptImage | undefined> {
  if (rect.width <= 0 || rect.height <= 0) return Promise.resolve(undefined);
  const requestId = `el-shot-${Date.now()}-${++nextScreenshotReqId}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (img: PromptImage | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(img);
    };
    const unsubscribe = subscribeBrowserElementScreenshot((event) => {
      if (event.requestId !== requestId) return;
      if (event.data && event.mediaType) {
        finish({
          localId: `browser-el-${requestId}`,
          mediaType: event.mediaType,
          data: event.data,
        });
      } else {
        finish(undefined);
      }
    });
    const timer = setTimeout(() => finish(undefined), 2_500);
    postToHost({
      type: 'browserCaptureElementScreenshot',
      payload: {
        requestId,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      },
    });
  });
}

export interface ElementAnnotatePopoverProps {
  readonly element: BrowserDomElement;
  readonly pageUrl?: string;
  readonly pageTitle?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly running: boolean;
  readonly disabled?: boolean;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly trigger?: ReactNode;
}

export function ElementAnnotatePopover({
  element,
  pageUrl,
  pageTitle,
  viewport,
  running,
  disabled,
  open: controlledOpen,
  onOpenChange,
  trigger,
}: ElementAnnotatePopoverProps) {
  const t = useT();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [note, setNote] = useState('');
  const [includeScreenshot, setIncludeScreenshot] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const annotation = browserElementToAnnotation({
        element,
        pageUrl: pageUrl || '',
        ...(pageTitle ? { pageTitle } : {}),
        viewport: viewport ?? { width: 1280, height: 800 },
      });
      const image = includeScreenshot && running ? await requestElementScreenshot(element.rect) : undefined;
      injectAnnotationToComposer({ text: note.trim(), image, annotation });
      setNote('');
      setOpen(false);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {trigger ?? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={disabled}
            data-testid="browser-annotate-element-btn"
            aria-label={t('wb.browser.annotateElement')}
            title={t('wb.browser.annotateElement')}
            className="text-ink-3 hover:text-ink"
          >
            <PencilIcon className="size-3" />
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-2.5 p-3">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-semibold text-ink">{t('wb.browser.annotateTitle')}</span>
            <ValuePill className="max-w-40 truncate font-mono text-micro">{element.label || element.tag}</ValuePill>
          </div>
          <p className="truncate font-mono text-micro text-ink-3" title={element.stableSelector || element.selector}>
            {element.stableSelector || element.selector}
          </p>
        </div>

        <Textarea
          rows={3}
          autoFocus
          value={note}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={t('wb.browser.annotatePlaceholder')}
          aria-label={t('wb.browser.annotatePlaceholder')}
          data-testid="browser-annotate-input"
          className="resize-none text-body-sm"
        />

        <div className="flex items-center justify-between gap-2">
          <Label className="flex cursor-pointer items-center gap-1.5 text-caption font-normal text-ink-2">
            <Checkbox
              checked={includeScreenshot && running}
              disabled={!running}
              onCheckedChange={(checked) => setIncludeScreenshot(Boolean(checked))}
              data-testid="browser-annotate-screenshot-toggle"
            />
            <ImageIcon className="size-3.5 text-ink-3" />
            <span>{t('wb.browser.annotateIncludeScreenshot')}</span>
          </Label>
          <Button
            type="button"
            size="sm"
            disabled={submitting}
            data-testid="browser-annotate-submit"
            onClick={() => void handleSubmit()}
          >
            {submitting ? <SpinnerIcon className="size-3.5" /> : <SendIcon className="size-3.5" />}
            <span>{t('wb.browser.annotateSubmit')}</span>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
