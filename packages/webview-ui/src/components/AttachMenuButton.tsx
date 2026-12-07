/**
 * 附件选择器按钮（组合 shadcn-ui Popover + Beautiful UI GlideMenu）：
 * Windows / Linux 原生系统对话框不支持同时选择文件与文件夹，因此提供「选择文件」与「选择文件夹」两个独立入口。
 */
import { useState } from 'react';
import type { FilePickKind } from '@harness-deck/shared';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { GlideMenu, MenuItem } from './beautifului/index.ts';
import { FileIcon, FolderIcon, PaperclipIcon } from './icons.tsx';

export interface AttachMenuButtonProps {
  readonly onPick: (kind: FilePickKind) => void;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly menuTestId?: string;
  readonly className?: string;
}

export function AttachMenuButton({
  onPick,
  disabled = false,
  testId = 'composer-attach-btn',
  menuTestId = 'composer-attach-menu',
  className,
}: AttachMenuButtonProps) {
  const t = useT();
  const [open, setOpen] = useState(false);

  const select = (kind: FilePickKind) => {
    setOpen(false);
    onPick(kind);
  };

  return (
    <Popover open={!disabled && open} onOpenChange={(next) => !disabled && setOpen(next)}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          disabled={disabled}
          aria-label={t('composer.attach')}
          title={t('composer.attach')}
          className={cn(
            'flex size-ctl-xs shrink-0 items-center justify-center rounded-control text-ink-2 transition-colors duration-100 hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-40',
            open && !disabled && 'bg-field text-ink shadow-hairline',
            className,
          )}
        >
          <PaperclipIcon className="size-4" strokeWidth={1.75} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        aria-label={t('composer.attach')}
        className="w-44 min-w-[168px] rounded-xl p-1.5 shadow-overlay"
      >
        <div role="menu" data-testid={menuTestId}>
          <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-control bg-hover">
            <MenuItem
              icon={<FileIcon className="size-3.5" />}
              data-testid={`${menuTestId}-files`}
              onSelect={() => select('files')}
            >
              {t('composer.attachFiles')}
            </MenuItem>
            <MenuItem
              icon={<FolderIcon className="size-3.5" />}
              data-testid={`${menuTestId}-folders`}
              onSelect={() => select('folders')}
            >
              {t('composer.attachFolders')}
            </MenuItem>
          </GlideMenu>
        </div>
      </PopoverContent>
    </Popover>
  );
}
