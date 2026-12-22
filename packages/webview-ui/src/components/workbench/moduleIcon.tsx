/**
 * 工作台模块图标统一映射（供左侧栏、顶栏标题与顶部多实例标签栏复用）。
 */
import type { WorkbenchModule } from '@harness-deck/shared';
import { HaloCircleGlyph } from '../HaloCircleLogo.tsx';
import {
  CalendarIcon,
  ChatIcon,
  GitBranchIcon,
  LayersIcon,
  LayoutDashboardIcon,
  StoreIcon,
  UsersIcon,
} from '../icons.tsx';

export function WorkbenchModuleIcon({
  module,
  className = 'size-3.5 shrink-0',
}: {
  readonly module: WorkbenchModule;
  readonly className?: string;
}) {
  switch (module) {
    case 'overview':
      return <LayoutDashboardIcon className={className} />;
    case 'artifacts':
      return <LayersIcon className={className} />;
    case 'changes':
      return <GitBranchIcon className={className} />;
    case 'schedules':
      return <CalendarIcon className={className} />;
    case 'marketplace':
      return <StoreIcon className={className} />;
    case 'agents':
      return <UsersIcon className={className} />;
    case 'circle':
      return <HaloCircleGlyph className={className} />;
    case 'sessions':
      return <ChatIcon className={className} />;
  }
}
