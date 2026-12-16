/**
 * 上下文压缩能力判定与高水位阈值常量：
 * 界面只读取 `BackendCapabilities.compact`（及 ACP 动态命令），绝不按底层 `kind` 硬编码判断。
 */
import { backendCapabilities, type BackendView, type CommandView } from '@harness-deck/shared';

/** 上下文占用达到 85% 时在输入框上方触发轻量高水位压缩提醒。 */
export const HIGH_CONTEXT_WARN_THRESHOLD = 0.85;
/** 上下文回落到 78% 以下后重置该会话的高水位提醒收起状态，便于下次再超阈值时重新提醒。 */
export const HIGH_CONTEXT_RESET_THRESHOLD = 0.78;

/** 判断当前底层与会话命令列表是否支持原生上下文压缩。 */
export function canBackendCompact(
  backend: BackendView | undefined,
  commands: readonly CommandView[],
): boolean {
  if (!backend) return false;
  const cap = (backend.capabilities ?? backendCapabilities(backend)).compact;
  if (cap === 'native') return true;
  if (cap === 'dynamic') return commands.some((c) => c.name === 'compact');
  return false;
}
