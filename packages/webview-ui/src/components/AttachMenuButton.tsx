/**
 * 附件选择器按钮（组合 shadcn-ui Popover + Beautiful UI GlideMenu）：
 * - 桌面 IDE 模式：提供「选择文件」「选择文件夹」与「委派给智能体」；
 * - 移动端 Web 模式：提供「选择图片」「引用文件（@）」「斜杠命令（/）」与「委派给智能体」，
 *   让手机端单手点按即可快速调起文件补全、命令补全、图片上传与子智能体委派。
 */
import { useRef, useState } from 'react';
import type { FilePickKind } from '@harness-deck/shared';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { GlideMenu, MenuItem } from './beautifului/index.ts';
import {
  AgentIcon,
  AtSignIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  PlusIcon,
  SlashIcon,
  WorkflowIcon,
} from './icons.tsx';

export interface AttachMenuButtonProps {
  readonly mode?: 'ide' | 'mobile' | 'prompt';
  readonly onPick?: (kind: FilePickKind) => void;
  readonly onPickImage?: () => void;
  readonly onInsertTrigger?: (trigger: '@' | '/') => void;
  readonly onOpenDelegate?: () => void;
  readonly onOpenOrchestrate?: () => void;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly menuTestId?: string;
  readonly className?: string;
}

export function AttachMenuButton({
  mode = 'ide',
  onPick,
  onPickImage,
  onInsertTrigger,
  onOpenDelegate,
  onOpenOrchestrate,
  disabled = false,
  testId = 'composer-attach-btn',
  menuTestId = 'composer-attach-menu',
  className,
}: AttachMenuButtonProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  /** 切换到其他浮层或输入框聚焦时阻止 Popover 关闭动画结束后把焦点抢回 `+` 按钮（避免误触发新浮层关闭）。 */
  const suppressCloseAutoFocusRef = useRef(false);

  const select = (kind: FilePickKind) => {
    setOpen(false);
    onPick?.(kind);
  };

  const closeAndRun = (action: () => void, suppressFocusReturn = false) => {
    suppressCloseAutoFocusRef.current = suppressFocusReturn;
    setOpen(false);
    action();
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
          <PlusIcon className="size-4" strokeWidth={1.9} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        aria-label={t('composer.attach')}
        onCloseAutoFocus={(event) => {
          if (suppressCloseAutoFocusRef.current) {
            suppressCloseAutoFocusRef.current = false;
            event.preventDefault();
          }
        }}
        className="w-48 min-w-[176px] rounded-xl p-1.5 shadow-overlay"
      >
        <div role="menu" data-testid={menuTestId}>
          <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-control bg-hover">
            {mode === 'mobile' || mode === 'prompt' ? (
              <>
                {onPickImage ? (
                  <MenuItem
                    icon={<ImageIcon className="size-3.5" />}
                    data-testid={`${menuTestId}-image`}
                    onSelect={() => {
                      setOpen(false);
                      onPickImage();
                    }}
                  >
                    {t('mobile.composer.pickImage')}
                  </MenuItem>
                ) : null}
                {onInsertTrigger ? (
                  <>
                    <MenuItem
                      icon={<AtSignIcon className="size-3.5" />}
                      data-testid={`${menuTestId}-mention`}
                      onSelect={() => closeAndRun(() => onInsertTrigger('@'), true)}
                    >
                      {t('mobile.composer.mentionFile')}
                    </MenuItem>
                    <MenuItem
                      icon={<SlashIcon className="size-3.5" />}
                      data-testid={`${menuTestId}-slash`}
                      onSelect={() => closeAndRun(() => onInsertTrigger('/'), true)}
                    >
                      {t('mobile.composer.slashCommand')}
                    </MenuItem>
                  </>
                ) : null}
                {onOpenDelegate ? (
                  <MenuItem
                    icon={<AgentIcon className="size-3.5" />}
                    data-testid={`${menuTestId}-delegate`}
                    onSelect={() => closeAndRun(onOpenDelegate, true)}
                  >
                    {t('mobile.composer.delegateAgent')}
                  </MenuItem>
                ) : null}
                {onOpenOrchestrate ? (
                  <MenuItem
                    icon={<WorkflowIcon className="size-3.5" />}
                    data-testid={`${menuTestId}-orchestrate`}
                    onSelect={() => closeAndRun(onOpenOrchestrate, true)}
                  >
                    {t('composer.orchestrateAction')}
                  </MenuItem>
                ) : null}
              </>
            ) : (
              <>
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
                {onOpenDelegate ? (
                  <MenuItem
                    icon={<AgentIcon className="size-3.5" />}
                    data-testid={`${menuTestId}-delegate`}
                    onSelect={() => closeAndRun(onOpenDelegate, true)}
                  >
                    {t('composer.delegateAction')}
                  </MenuItem>
                ) : null}
                {onOpenOrchestrate ? (
                  <MenuItem
                    icon={<WorkflowIcon className="size-3.5" />}
                    data-testid={`${menuTestId}-orchestrate`}
                    onSelect={() => closeAndRun(onOpenOrchestrate, true)}
                  >
                    {t('composer.orchestrateAction')}
                  </MenuItem>
                ) : null}
              </>
            )}
          </GlideMenu>
        </div>
      </PopoverContent>
    </Popover>
  );
}
