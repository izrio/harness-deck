/**
 * 会话加载占位视图：
 * - 顶部居中悬浮玻璃状态胶囊（LoaderGrid + Shimmer + 可选会话标题），与 Thread 重连态保持同一设计语言；
 * - 主体还原真实对话布局（右对齐用户气泡 + 左对齐思考轨迹/正文/代码卡片 + 次轮渐隐与底部过渡遮罩），
 *   避免冷硬的纯灰条闪烁；
 * - 内置 80ms 温和淡入（.animate-session-loading），快速本地切换时不产生骨架闪烁，慢速加载时平滑呈现。
 */
import { Skeleton } from '@/components/ui/skeleton';
import { useT } from '../i18n.ts';
import { cn } from '../lib/utils.ts';
import { LoaderGrid, Shimmer } from './beautifului/index.ts';

const GENERIC_SESSION_TITLES = new Set(['新对话', 'New chat', 'Untitled session']);

function resolveDisplayTitle(title: string | undefined, fallbackNewLabel: string): string | undefined {
  const trimmed = title?.trim();
  if (!trimmed) return undefined;
  if (trimmed === fallbackNewLabel || GENERIC_SESSION_TITLES.has(trimmed)) return undefined;
  return trimmed;
}

export function SessionLoading({
  title,
  compact = false,
  className,
}: {
  readonly title?: string;
  readonly compact?: boolean;
  readonly className?: string;
}) {
  const t = useT();
  const displayTitle = resolveDisplayTitle(title, t('header.new'));

  if (compact) {
    return (
      <div
        className={cn(
          'animate-session-loading relative flex min-h-0 flex-1 flex-col gap-4 overflow-hidden py-3 select-none',
          className,
        )}
        role="status"
        aria-label={t('thread.opening')}
        data-testid="session-loading"
      >
        <div className="flex justify-center">
          <div className="surface-glass inline-flex max-w-full items-center gap-2 rounded-full border border-line/70 px-3 py-1 text-caption shadow-card">
            <LoaderGrid variant="Dots" size="sm" dotClassName="bg-accent-ink" />
            <Shimmer className="shrink-0">{t('thread.opening')}</Shimmer>
          </div>
        </div>
        <div className="flex flex-col gap-3.5" aria-hidden="true">
          <div className="flex justify-end pl-[14%]">
            <div className="flex w-[64%] max-w-[240px] flex-col gap-1.5 rounded-2xl border border-line/45 bg-field/65 px-3 py-2">
              <Skeleton className="skeleton h-2.5 w-full rounded-full" />
              <Skeleton className="skeleton h-2.5 w-[62%] rounded-full" />
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <Skeleton className="skeleton h-2.5 w-[88%] rounded-full" />
            <Skeleton className="skeleton h-2.5 w-[74%] rounded-full" />
            <Skeleton className="skeleton h-2.5 w-[48%] rounded-full" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'animate-session-loading relative flex min-h-0 flex-1 flex-col overflow-hidden select-none',
        className,
      )}
      role="status"
      aria-label={t('thread.opening')}
      data-testid="session-loading"
    >
      <div className="content-column flex min-h-0 flex-1 flex-col gap-5 py-4 max-sm:gap-4 max-sm:py-3">
        {/* 顶部居中状态胶囊：与 Thread 重连提示条统一使用 surface-glass 语义材质 */}
        <div className="flex justify-center pt-0.5">
          <div className="surface-glass inline-flex max-w-full items-center gap-2 rounded-full border border-line/70 px-3.5 py-1.5 text-body-sm shadow-card">
            <LoaderGrid variant="Dots" size="sm" dotClassName="bg-accent-ink" />
            <Shimmer className="shrink-0">{t('thread.opening')}</Shimmer>
            {displayTitle ? (
              <>
                <span aria-hidden="true" className="h-3 w-px shrink-0 bg-line/80" />
                <span
                  className="max-w-48 truncate text-caption text-ink-3 max-sm:max-w-32"
                  data-testid="session-loading-title"
                >
                  {displayTitle}
                </span>
              </>
            ) : null}
          </div>
        </div>

        {/* 拟真对话骨架：还原右对齐用户气泡 + 左对齐思考轨迹/正文/代码卡片的阅读节奏 */}
        <div className="flex min-h-0 flex-1 flex-col gap-6" aria-hidden="true">
          {/* 第 1 轮对话 */}
          <div className="flex flex-col gap-4">
            <div className="flex justify-end pl-[14%] max-sm:pl-[8%]">
              <div className="flex w-[52%] max-w-[360px] min-w-[160px] flex-col gap-2 rounded-2xl border border-line/45 bg-field/65 px-3.5 py-2.5">
                <Skeleton className="skeleton h-3 w-full rounded-full" />
                <Skeleton className="skeleton h-3 w-[68%] rounded-full" />
              </div>
            </div>

            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <Skeleton className="skeleton size-3.5 shrink-0 rounded-full" />
                <Skeleton className="skeleton h-3 w-28 rounded-full" />
              </div>
              <div className="flex flex-col gap-2.5">
                <Skeleton className="skeleton h-3 w-[94%] rounded-full" />
                <Skeleton className="skeleton h-3 w-[84%] rounded-full" />
                <Skeleton className="skeleton h-3 w-[58%] rounded-full" />
              </div>
              <div className="flex flex-col gap-2.5 rounded-xl border border-line/45 bg-surface/55 p-3.5">
                <div className="flex items-center justify-between gap-2 pb-1">
                  <Skeleton className="skeleton h-2.5 w-24 rounded-full" />
                  <Skeleton className="skeleton h-2.5 w-10 rounded-full" />
                </div>
                <Skeleton className="skeleton h-2.5 w-[72%] rounded-full" />
                <Skeleton className="skeleton h-2.5 w-[56%] rounded-full" />
                <Skeleton className="skeleton h-2.5 w-[40%] rounded-full" />
              </div>
            </div>
          </div>

          {/* 第 2 轮对话（渐隐承接底部输入框） */}
          <div className="flex flex-col gap-4 opacity-55">
            <div className="flex justify-end pl-[14%] max-sm:pl-[8%]">
              <div className="flex w-[38%] max-w-[260px] min-w-[120px] flex-col rounded-2xl border border-line/40 bg-field/55 px-3.5 py-2.5">
                <Skeleton className="skeleton h-3 w-[82%] rounded-full" />
              </div>
            </div>

            <div className="flex flex-col gap-2.5">
              <Skeleton className="skeleton h-3 w-[80%] rounded-full" />
              <Skeleton className="skeleton h-3 w-[46%] rounded-full" />
            </div>
          </div>
        </div>
      </div>

      {/* 底部渐隐遮罩，与 Thread 底部过渡保持一致 */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-[1] h-20 bg-gradient-to-t from-canvas via-canvas/85 to-transparent"
      />
    </div>
  );
}
