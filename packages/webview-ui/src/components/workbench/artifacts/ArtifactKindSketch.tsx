import type { ArtifactKind } from '@harness-deck/shared';
import { parseDelimitedPreview } from './artifactModel.ts';

function cleanExcerptLine(raw: string): string {
  return raw
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 产物示意图：对齐 Kettu `sketch.tsx` 与缩略图展示逻辑：
 * - 有内联缩略图（如 SVG 画布）时居中完整呈现真实图形；
 * - 有摘要文本时在文档/表格/网页微缩页里呈现真实首行与表头，避免大量卡片千篇一律；
 * - 补齐 `sheet` 专属电子表格微缩网格，不再退化为文档骨架。
 */
export function ArtifactKindSketch({
  kind,
  title,
  snippet,
  thumbnailDataUrl,
}: {
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly snippet?: string;
  readonly thumbnailDataUrl?: string;
}) {
  if (thumbnailDataUrl) {
    return (
      <span className="k-th k-th--image" data-canvas={kind === 'canvas' || undefined}>
        <img src={thumbnailDataUrl} alt="" draggable={false} />
      </span>
    );
  }

  if (kind === 'slides') {
    return (
      <span className="k-th k-th--slide">
        <span className="k-th__slide">
          <i className="k-th__kicker" />
          <b>{title}</b>
          <span className="k-th__bars">
            <i style={{ height: '40%' }} />
            <i style={{ height: '65%' }} />
            <i style={{ height: '52%' }} />
            <i style={{ height: '88%' }} />
          </span>
        </span>
      </span>
    );
  }

  if (kind === 'sheet') {
    const parsed = snippet ? parseDelimitedPreview(snippet, 4, 3).rows : [];
    const hasRows = parsed.length > 0 && parsed[0]!.length > 0;
    const cols = hasRows ? Math.min(3, Math.max(2, parsed[0]!.length)) : 3;
    return (
      <span className="k-th k-th--sheet">
        <span className="k-th__sheet-card">
          <span className="k-th__sheet-bar">
            <i className="k-th__sheet-fx" />
            <span>{title}</span>
          </span>
          <span className="k-th__sheet-grid" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
            {hasRows
              ? parsed.slice(0, 4).flatMap((row, rowIdx) =>
                  Array.from({ length: cols }, (_, colIdx) => (
                    <span
                      key={`${rowIdx}-${colIdx}`}
                      className={rowIdx === 0 ? 'k-th__sheet-cell k-th__sheet-cell--head' : 'k-th__sheet-cell'}
                    >
                      {row[colIdx] ?? ''}
                    </span>
                  )),
                )
              : Array.from({ length: 12 }, (_, idx) => (
                  <span
                    key={idx}
                    className={idx < 3 ? 'k-th__sheet-cell k-th__sheet-cell--head' : 'k-th__sheet-cell'}
                  >
                    <i className="k-th__line" style={{ width: idx % 3 === 0 ? '72%' : idx % 3 === 1 ? '56%' : '64%' }} />
                  </span>
                ))}
          </span>
        </span>
      </span>
    );
  }

  if (kind === 'web') {
    const lines = snippet ? snippet.split('\n').map(cleanExcerptLine).filter(Boolean) : [];
    const heroTitle = lines[0] || title;
    const heroSub = lines[1];
    return (
      <span className="k-th k-th--page">
        <span className="k-th__window">
          <span className="k-th__nav">
            <i />
            <i />
            <i />
          </span>
          <span className="k-th__hero">
            <b>{heroTitle}</b>
            {heroSub ? (
              <span className="k-th__subline">{heroSub}</span>
            ) : (
              <i className="k-th__line" style={{ width: '70%' }} />
            )}
            <i className="k-th__btn" />
          </span>
          <span className="k-th__cards">
            <i />
            <i />
            <i />
          </span>
        </span>
      </span>
    );
  }

  if (kind === 'canvas') {
    return (
      <span className="k-th k-th--canvas">
        <i className="k-th__frame" style={{ left: '8%', top: '18%' }} />
        <i className="k-th__frame" style={{ left: '38%', top: '30%' }} />
        <i className="k-th__frame" style={{ left: '68%', top: '14%' }} />
        <svg className="k-th__wire" viewBox="0 0 100 60" preserveAspectRatio="none" aria-hidden="true">
          <path d="M26 34 C 32 34, 34 46, 40 46 M56 46 C 62 46, 64 30, 70 30" />
        </svg>
      </span>
    );
  }

  const excerptLines = snippet
    ? snippet
        .split('\n')
        .map(cleanExcerptLine)
        .filter((line) => line && line.toLowerCase() !== title.toLowerCase() && !/^[-=|•·\s]+$/u.test(line))
        .slice(0, 4)
    : [];

  return (
    <span className="k-th k-th--doc">
      <span className="k-th__page">
        <b>{title}</b>
        {excerptLines.length > 0 ? (
          <span className="k-th__excerpt">
            {excerptLines.map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </span>
        ) : (
          [92, 100, 84, 0, 96, 70].map((width, i) =>
            width ? (
              <i key={i} className="k-th__line" style={{ width: `${width}%` }} />
            ) : (
              <i key={i} className="k-th__gap" />
            ),
          )
        )}
      </span>
    </span>
  );
}
