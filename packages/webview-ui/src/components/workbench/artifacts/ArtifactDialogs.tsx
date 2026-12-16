import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useT } from '../../../i18n.ts';

export function RenameArtifactDialog({
  open,
  value,
  onValueChange,
  onClose,
  onSubmit,
}: {
  readonly open: boolean;
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}) {
  const t = useT();
  const trimmed = value.trim();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-[380px]" data-testid="artifact-rename-dialog">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed) onSubmit();
          }}
          className="flex flex-col gap-4"
        >
          <DialogHeader>
            <DialogTitle className="text-heading-sm">{t('wb.artifacts.renameTitle')}</DialogTitle>
            <DialogDescription className="sr-only">{t('wb.artifacts.renameLabel')}</DialogDescription>
          </DialogHeader>
          <Input
            size="sm"
            autoFocus
            data-testid="artifact-rename-input"
            aria-label={t('wb.artifacts.renameLabel')}
            value={value}
            placeholder={t('wb.artifacts.renamePlaceholder')}
            onChange={(event) => onValueChange(event.target.value)}
          />
          <DialogFooter className="gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={!trimmed} data-testid="artifact-rename-confirm">
              {t('common.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ConfirmArtifactDialog({
  open,
  title,
  description,
  confirmLabel,
  destructive = false,
  testId,
  confirmTestId,
  onClose,
  onConfirm,
}: {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly destructive?: boolean;
  readonly testId: string;
  readonly confirmTestId: string;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-[420px]" data-testid={testId}>
        <DialogHeader>
          <DialogTitle className="text-heading-sm">{title}</DialogTitle>
          <DialogDescription className="text-body-sm leading-relaxed">{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            size="sm"
            data-testid={confirmTestId}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
