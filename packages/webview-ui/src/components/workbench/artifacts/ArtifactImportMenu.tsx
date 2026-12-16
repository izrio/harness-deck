import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useT } from '../../../i18n.ts';
import { postToHost } from '../../../vscode.ts';
import { UploadIcon } from '../../icons.tsx';

/** 导入菜单：文件与文件夹分别走宿主原生文件选择器（兼容 Windows/Linux 单选类型限制）。 */
export function ArtifactImportMenu({
  triggerTestId,
  disabled,
  label,
  align = 'end',
}: {
  readonly triggerTestId: string;
  readonly disabled: boolean;
  readonly label: string;
  readonly align?: 'start' | 'end';
}) {
  const t = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid={triggerTestId}
          disabled={disabled}
          className="k-arts__import-btn"
        >
          <UploadIcon className="size-3.5" />
          <span>{label}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-44">
        <DropdownMenuItem
          className="gap-2 text-body-sm"
          data-testid="artifacts-import-file-item"
          onSelect={() => postToHost({ type: 'importArtifacts', payload: { kind: 'file' } })}
        >
          <UploadIcon className="size-3.5 text-ink-2" />
          <span>{t('wb.artifacts.importPickFile')}</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          className="gap-2 text-body-sm"
          data-testid="artifacts-import-folder-item"
          onSelect={() => postToHost({ type: 'importArtifacts', payload: { kind: 'folder' } })}
        >
          <UploadIcon className="size-3.5 text-ink-2" />
          <span>{t('wb.artifacts.importPickFolder')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
