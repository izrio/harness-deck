/**
 * 移动端文本选区浮动操作条：
 * - 在移动端 Web（或粗指针触屏）选中任意非输入框文本时悬浮展示「复制选中 / 引用回复 / 清除」，
 *   彻底解决局域网非 HTTPS 或浏览器底部“点按搜索”抽屉遮挡原生复制菜单导致无法复制的痛点；
 * - 复制走 `copyTextToClipboard`（自动降级 `execCommand('copy')`），在 `http://192.168.x.x` 下同样 100% 可用。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useT } from '../i18n.ts';
import { copyTextToClipboard } from '../lib/clipboard.ts';
import { requestPrefill, setActiveModule, useView } from '../store.ts';
import { CheckIcon, CloseIcon, CopyIcon, QuoteIcon } from './icons.tsx';

function isTouchCapableSurface(clientSurface: string): boolean {
  if (clientSurface === 'mobile-web') return true;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      return Boolean(window.matchMedia('(pointer: coarse)')?.matches);
    } catch {
      return false;
    }
  }
  return false;
}

function isSelectionInIgnoredContainer(sel: Selection): boolean {
  const nodes = [sel.anchorNode, sel.focusNode];
  for (const node of nodes) {
    const el = node instanceof Element ? node : node?.parentElement;
    if (!el) continue;
    if (el.closest('input, textarea, [contenteditable="true"], .xterm')) return true;
  }
  return false;
}

export function formatMobileQuote(raw: string): string {
  const trimmed = raw.trim().slice(0, 2_000);
  if (!trimmed) return '';
  const quotedLines = trimmed.split(/\r?\n/u).map((line) => `> ${line}`);
  return `${quotedLines.join('\n')}\n\n`;
}

export function MobileSelectionBar() {
  const t = useT();
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';
  const enabled = isTouchCapableSurface(clientSurface);

  const [selectedText, setSelectedText] = useState('');
  const [copiedNotice, setCopiedNotice] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copiedTimerRef.current), []);

  const readSelection = useCallback(() => {
    if (typeof window === 'undefined') return;
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectedText('');
      return;
    }
    if (isSelectionInIgnoredContainer(sel)) {
      setSelectedText('');
      return;
    }
    const text = sel.toString().trim();
    setSelectedText(text.length > 0 ? text : '');
  }, []);

  useEffect(() => {
    if (!enabled) {
      setSelectedText('');
      return;
    }
    let rafId = 0;
    const scheduleRead = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        readSelection();
      });
    };
    document.addEventListener('selectionchange', scheduleRead);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      document.removeEventListener('selectionchange', scheduleRead);
    };
  }, [enabled, readSelection]);

  if (!enabled || (!selectedText && !copiedNotice)) return null;

  const clearSelection = () => {
    window.getSelection?.()?.removeAllRanges();
    setSelectedText('');
  };

  const handleCopy = () => {
    const textToCopy = selectedText;
    if (!textToCopy) return;
    void copyTextToClipboard(textToCopy).then((ok) => {
      if (!ok) return;
      window.getSelection?.()?.removeAllRanges();
      setSelectedText('');
      setCopiedNotice(true);
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedNotice(false), 1_400);
    });
  };

  const handleQuote = () => {
    const formatted = formatMobileQuote(selectedText);
    if (!formatted) return;
    setActiveModule('sessions');
    requestPrefill(formatted, 'append');
    clearSelection();
  };

  return (
    <div
      data-testid="mobile-selection-bar"
      role="toolbar"
      aria-label={t('mobile.selection.copy')}
      onPointerDown={(event) => {
        // 阻止点击按钮时在 onClick 前丢失浏览器文本选区
        event.preventDefault();
      }}
      className="fixed top-[calc(env(safe-area-inset-top,0px)+3.25rem)] left-1/2 z-50 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-1 rounded-full border border-line/85 bg-surface/95 px-1.5 py-1 shadow-raised backdrop-blur-md"
    >
      {copiedNotice && !selectedText ? (
        <span
          data-testid="mobile-selection-copied"
          className="inline-flex items-center gap-1.5 px-2.5 py-0.5 text-caption font-medium text-green"
        >
          <CheckIcon className="size-3.5" strokeWidth={2.4} />
          <span>{t('mobile.selection.copied')}</span>
        </span>
      ) : (
        <>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="mobile-selection-copy-btn"
            className="rounded-full px-2.5 text-ink"
            onClick={handleCopy}
          >
            <CopyIcon className="size-3.5" />
            <span>{t('mobile.selection.copy')}</span>
          </Button>
          {!remoteReadOnly ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="mobile-selection-quote-btn"
              className="rounded-full px-2.5 text-ink"
              onClick={handleQuote}
            >
              <QuoteIcon className="size-3.5" />
              <span>{t('mobile.selection.quote')}</span>
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="mobile-selection-clear-btn"
            aria-label={t('mobile.selection.clear')}
            title={t('mobile.selection.clear')}
            className="rounded-full text-ink-3 hover:text-ink"
            onClick={clearSelection}
          >
            <CloseIcon className="size-3.5" />
          </Button>
        </>
      )}
    </div>
  );
}
