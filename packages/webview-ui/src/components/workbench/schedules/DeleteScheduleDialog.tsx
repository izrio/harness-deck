import type { ScheduleRule } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useT } from '../../../i18n.ts';
import { TrashIcon } from '../../icons.tsx';

export interface DeleteScheduleDialogProps {
  readonly target: ScheduleRule | undefined;
  readonly onClose: () => void;
  readonly onConfirm: (rule: ScheduleRule) => void;
}

export function DeleteScheduleDialog({ target, onClose, onConfirm }: DeleteScheduleDialogProps) {
  const t = useT();
  return (
    <Dialog open={target !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="schedule-delete-dialog" className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle className="text-heading-sm">{t('wb.schedules.deleteTitle')}</DialogTitle>
          <DialogDescription className="text-body-sm leading-relaxed">
            {t('wb.schedules.deleteDesc', target?.name ?? '')}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="schedule-delete-confirm"
            onClick={() => target && onConfirm(target)}
          >
            <TrashIcon className="size-3.5" />
            {t('common.delete')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
