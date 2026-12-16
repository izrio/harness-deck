import type { ArtifactItem, ArtifactKind } from '@harness-deck/shared';

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ['document', 'slides', 'sheet', 'web', 'canvas'];

export function isArtifactChanged(artifact: ArtifactItem): boolean {
  return artifact.updatedAt > (artifact.seenAt ?? 0);
}

const ARTIFACT_TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 回收站产物剩余可恢复天数（向上取整，最少 0 天）。 */
export function artifactDaysLeft(deletedAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((deletedAt + ARTIFACT_TRASH_TTL_MS - now) / DAY_MS));
}

export interface ArtifactFilterOptions {
  readonly query: string;
  readonly kind: 'all' | ArtifactKind;
  readonly projectPath: string;
  readonly onlyChanged: boolean;
}

export function filterArtifacts(
  artifacts: readonly ArtifactItem[],
  options: ArtifactFilterOptions,
): readonly ArtifactItem[] {
  const q = options.query.trim().toLowerCase();
  return artifacts.filter((artifact) => {
    if (options.kind !== 'all' && artifact.kind !== options.kind) return false;
    if (options.projectPath !== 'all' && artifact.projectPath !== options.projectPath) return false;
    if (options.onlyChanged && !isArtifactChanged(artifact)) return false;
    if (!q) return true;
    return (
      artifact.title.toLowerCase().includes(q) ||
      artifact.relativePath.toLowerCase().includes(q) ||
      artifact.projectName.toLowerCase().includes(q) ||
      artifact.format.toLowerCase().includes(q)
    );
  });
}

/** 解析 CSV / TSV / 分号分隔文本为表格行（支持引号转义，限制行列数避免渲染过大文档卡顿）。 */
export function parseDelimitedPreview(
  content: string,
  maxRows = 200,
  maxCols = 40,
): { readonly delimiter: string; readonly rows: readonly (readonly string[])[]; readonly truncated: boolean } {
  const text = content.replace(/^\uFEFF/u, '');
  const firstLineEnd = text.search(/\r?\n/u);
  const firstLine = firstLineEnd >= 0 ? text.slice(0, firstLineEnd) : text;
  const delimiter = firstLine.includes('\t') ? '\t' : firstLine.includes(';') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let truncated = false;
  const pushCell = () => {
    if (row.length < maxCols) row.push(cell);
    else truncated = true;
    cell = '';
  };
  const pushRow = () => {
    pushCell();
    rows.push(row);
    row = [];
    if (rows.length >= maxRows) {
      truncated = true;
      return true;
    }
    return false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      pushCell();
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      if (pushRow()) break;
      continue;
    }
    cell += ch;
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) pushRow();
  return { delimiter, rows, truncated };
}
