/**
 * Elements 检查器 Computed 标签页：
 * 标准 Chrome 四层盒模型（margin / border / padding / content）与可搜索计算样式列表。
 */
import { useState } from 'react';
import type { BrowserDomElement } from '@harness-deck/shared';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useT } from '../../../i18n.ts';
import { CssValueWithSwatch } from './StylesInspectorPane.tsx';

function boxNum(n: number): string {
  return n === 0 ? '‒' : String(n);
}

function ChromeBoxModel({
  margin,
  border,
  padding,
  rowGap,
  columnGap,
  width,
  height,
}: {
  readonly margin: readonly [number, number, number, number];
  readonly border: readonly [number, number, number, number];
  readonly padding: readonly [number, number, number, number];
  readonly rowGap?: number;
  readonly columnGap?: number;
  readonly width: number;
  readonly height: number;
}) {
  const hasGap = (rowGap ?? 0) > 0 || (columnGap ?? 0) > 0;
  const gapLabel =
    (rowGap ?? 0) > 0 && (columnGap ?? 0) > 0
      ? rowGap === columnGap
        ? `${rowGap}px`
        : `${rowGap}px ${columnGap}px`
      : (rowGap ?? 0) > 0
        ? `row ${rowGap}px`
        : `col ${columnGap}px`;

  return (
    <div
      data-testid="devtools-box-model"
      className="mx-auto max-w-[280px] rounded border border-dashed border-orange/55 bg-orange-tint/35 px-1.5 py-1 text-center font-mono text-micro leading-tight text-ink-2 tabular-nums select-none"
    >
      <div className="grid grid-cols-[34px_1fr_34px] items-center">
        <span className="text-left text-label text-ink-3">margin</span>
        <span>{boxNum(margin[0])}</span>
        <span />
      </div>
      <div className="my-0.5 grid grid-cols-[20px_1fr_20px] items-center gap-0.5">
        <span>{boxNum(margin[3])}</span>
        <div className="rounded border border-dom-box-border/65 bg-dom-box-border-tint/80 px-1.5 py-1">
          <div className="grid grid-cols-[34px_1fr_34px] items-center">
            <span className="text-left text-label text-ink-3">border</span>
            <span>{boxNum(border[0])}</span>
            <span />
          </div>
          <div className="my-0.5 grid grid-cols-[18px_1fr_18px] items-center gap-0.5">
            <span>{boxNum(border[3])}</span>
            <div className="rounded border border-green/55 bg-green-tint/35 px-1.5 py-1">
              <div className="grid grid-cols-[38px_1fr_38px] items-center">
                <span className="text-left text-label text-ink-3">padding</span>
                <span>{boxNum(padding[0])}</span>
                <span />
              </div>
              <div className="my-0.5 grid grid-cols-[18px_1fr_18px] items-center gap-0.5">
                <span>{boxNum(padding[3])}</span>
                <div className="rounded border border-accent/55 bg-accent-tint/65 px-2 py-1 font-medium text-accent-ink">
                  {width} × {height}
                </div>
                <span>{boxNum(padding[1])}</span>
              </div>
              <div>{boxNum(padding[2])}</div>
            </div>
            <span>{boxNum(border[1])}</span>
          </div>
          <div>{boxNum(border[2])}</div>
        </div>
        <span>{boxNum(margin[1])}</span>
      </div>
      <div>{boxNum(margin[2])}</div>
      {hasGap ? (
        <div className="mt-1 flex items-center justify-center gap-1.5 rounded border border-dashed border-dom-box-gap/55 bg-dom-box-gap-tint px-2 py-0.5 text-label text-dom-box-gap">
          <span className="size-1.5 rounded-[2px] bg-dom-box-gap" />
          <span>gap</span>
          <span className="font-medium text-ink">{gapLabel}</span>
        </div>
      ) : null}
    </div>
  );
}

export interface ComputedStylesPaneProps {
  readonly element: BrowserDomElement;
  readonly onPickPropertyForEdit: (prop: string, value: string) => void;
}

export function ComputedStylesPane({
  element,
  onPickPropertyForEdit,
}: ComputedStylesPaneProps) {
  const t = useT();
  const [computedFilter, setComputedFilter] = useState('');
  const [showAllComputed, setShowAllComputed] = useState(false);

  const computedSource =
    (showAllComputed || computedFilter.trim().length > 0) && element.allComputedStyles
      ? element.allComputedStyles
      : element.computedStyles;
  const computedQuery = computedFilter.trim().toLowerCase();
  const computedEntries = Object.entries(computedSource)
    .filter(([k, v]) => {
      if (!computedQuery) return true;
      return k.toLowerCase().includes(computedQuery) || v.toLowerCase().includes(computedQuery);
    })
    .sort(([a], [b]) => a.localeCompare(b));

  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="space-y-2 p-2">
        {/* 4 层盒模型：margin -> border -> padding -> content */}
        {element.boxModel ? (
          <ChromeBoxModel
            margin={element.boxModel.margin}
            border={element.boxModel.border}
            padding={element.boxModel.padding}
            rowGap={element.boxModel.rowGap}
            columnGap={element.boxModel.columnGap}
            width={element.rect.width}
            height={element.rect.height}
          />
        ) : null}

        {/* 计算样式过滤栏 + Show all */}
        <div className="flex items-center gap-2">
          <Input
            size="xs"
            data-testid="devtools-computed-filter"
            value={computedFilter}
            onChange={(e) => setComputedFilter(e.target.value)}
            placeholder={t('wb.browser.elements.filterStyles')}
            aria-label={t('wb.browser.elements.filterStyles')}
            className="min-w-0 flex-1 bg-surface/80 font-mono text-micro"
          />
          {element.allComputedStyles ? (
            <label className="flex shrink-0 cursor-pointer items-center gap-1 text-micro text-ink-2 select-none">
              <Checkbox
                checked={showAllComputed}
                onCheckedChange={(v) => setShowAllComputed(Boolean(v))}
                className="size-3.5"
              />
              <span>{t('wb.browser.elements.showAll')}</span>
            </label>
          ) : null}
        </div>

        {/* 计算样式列表 */}
        <div
          className="divide-y divide-line/40 overflow-hidden rounded-md border border-line/60 bg-surface/60 font-mono text-micro"
          data-testid="devtools-computed-list"
        >
          {computedEntries.map(([prop, val]) => (
            <button
              key={prop}
              type="button"
              onClick={() => onPickPropertyForEdit(prop, val)}
              className="flex w-full items-center justify-between gap-2 px-2 py-0.5 text-left transition-colors hover:bg-hover"
            >
              <span className="shrink-0 text-dom-attr-name">{prop}</span>
              <span className="min-w-0 truncate text-ink">
                <CssValueWithSwatch value={val} />
              </span>
            </button>
          ))}
        </div>
      </div>
    </ScrollArea>
  );
}
