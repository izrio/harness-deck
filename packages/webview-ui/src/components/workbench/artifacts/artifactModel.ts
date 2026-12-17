import type { ArtifactItem, ArtifactKind, ArtifactOrigin } from '@harness-deck/shared';

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ['document', 'slides', 'sheet', 'web', 'canvas'];

export type ArtifactArrangeMode = 'recent' | 'project' | 'kind' | 'name';

export const ARTIFACT_ARRANGE_MODES: readonly ArtifactArrangeMode[] = ['recent', 'project', 'kind', 'name'];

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
  readonly origins?: readonly ArtifactOrigin[];
  readonly onlyChanged: boolean;
}

export function filterArtifacts(
  artifacts: readonly ArtifactItem[],
  options: ArtifactFilterOptions,
): readonly ArtifactItem[] {
  const q = options.query.trim().toLowerCase();
  const originSet = options.origins && options.origins.length > 0 ? new Set(options.origins) : undefined;
  return artifacts.filter((artifact) => {
    if (options.kind !== 'all' && artifact.kind !== options.kind) return false;
    if (options.projectPath !== 'all' && artifact.projectPath !== options.projectPath) return false;
    if (originSet && !originSet.has(artifact.origin)) return false;
    if (options.onlyChanged && !isArtifactChanged(artifact)) return false;
    if (!q) return true;
    return (
      artifact.title.toLowerCase().includes(q) ||
      artifact.relativePath.toLowerCase().includes(q) ||
      artifact.projectName.toLowerCase().includes(q) ||
      artifact.format.toLowerCase().includes(q) ||
      (artifact.snippet?.toLowerCase().includes(q) ?? false)
    );
  });
}

export type ArtifactGroupTarget =
  | { readonly kind: 'all' }
  | { readonly kind: 'project'; readonly projectPath: string; readonly name: string }
  | { readonly kind: 'no-project' }
  | { readonly kind: 'kind'; readonly artifactKind: ArtifactKind };

export interface ArtifactGroup {
  readonly key: string;
  readonly of: ArtifactGroupTarget;
  readonly artifacts: readonly ArtifactItem[];
}

/** 按 Kettu 排列方式排序并分组（最近 / 按项目 / 按类型 / 名称）。 */
export function arrangeArtifacts(
  artifacts: readonly ArtifactItem[],
  mode: ArtifactArrangeMode,
  collator: Intl.Collator,
): readonly ArtifactGroup[] {
  if (artifacts.length === 0) return [];
  const byUpdatedDesc = (a: ArtifactItem, b: ArtifactItem) =>
    b.updatedAt - a.updatedAt || collator.compare(a.title, b.title);
  const byNameAsc = (a: ArtifactItem, b: ArtifactItem) =>
    collator.compare(a.title, b.title) || b.updatedAt - a.updatedAt;

  if (mode === 'recent') {
    return [{ key: 'all', of: { kind: 'all' }, artifacts: [...artifacts].sort(byUpdatedDesc) }];
  }
  if (mode === 'name') {
    return [{ key: 'all', of: { kind: 'all' }, artifacts: [...artifacts].sort(byNameAsc) }];
  }
  if (mode === 'kind') {
    const groups: ArtifactGroup[] = [];
    for (const kind of ARTIFACT_KINDS) {
      const items = artifacts.filter((a) => a.kind === kind).sort(byUpdatedDesc);
      if (items.length === 0) continue;
      groups.push({ key: `kind:${kind}`, of: { kind: 'kind', artifactKind: kind }, artifacts: items });
    }
    return groups;
  }
  // mode === 'project'
  const byProject = new Map<string, { name: string; items: ArtifactItem[]; latest: number }>();
  const noProject: ArtifactItem[] = [];
  for (const artifact of artifacts) {
    if (!artifact.projectPath) {
      noProject.push(artifact);
      continue;
    }
    const existing = byProject.get(artifact.projectPath);
    if (existing) {
      existing.items.push(artifact);
      if (artifact.updatedAt > existing.latest) existing.latest = artifact.updatedAt;
    } else {
      byProject.set(artifact.projectPath, {
        name: artifact.projectName || artifact.projectPath,
        items: [artifact],
        latest: artifact.updatedAt,
      });
    }
  }
  const projectGroups: ArtifactGroup[] = [...byProject.entries()]
    .sort((a, b) => b[1].latest - a[1].latest || collator.compare(a[1].name, b[1].name))
    .map(([projectPath, entry]) => ({
      key: `project:${projectPath}`,
      of: { kind: 'project', projectPath, name: entry.name },
      artifacts: entry.items.sort(byUpdatedDesc),
    }));
  if (noProject.length > 0) {
    projectGroups.push({
      key: 'no-project',
      of: { kind: 'no-project' },
      artifacts: noProject.sort(byUpdatedDesc),
    });
  }
  return projectGroups;
}

/** 卡片标题搜索命中区间（大小写不敏感），用于 `<mark className="k-art__hit">` 高亮。 */
export function findHighlightRange(text: string, query: string): { readonly from: number; readonly to: number } | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const idx = text.toLowerCase().indexOf(needle);
  if (idx < 0) return null;
  return { from: idx, to: idx + needle.length };
}

/** 批量选择：支持单击切换与 Shift+Click 范围连选（对齐 Kettu `batch-ops.ts`）。 */
export function toggleArtifactSelection(
  selected: ReadonlySet<string>,
  orderedIds: readonly string[],
  id: string,
  anchorId: string | null,
  shiftKey: boolean,
): { readonly selected: Set<string>; readonly anchorId: string } {
  const next = new Set(selected);
  const willSelect = !selected.has(id);
  if (shiftKey && anchorId !== null) {
    const start = orderedIds.indexOf(anchorId);
    const end = orderedIds.indexOf(id);
    if (start >= 0 && end >= 0) {
      const lo = Math.min(start, end);
      const hi = Math.max(start, end);
      for (let i = lo; i <= hi; i++) {
        const itemId = orderedIds[i]!;
        if (willSelect) next.add(itemId);
        else next.delete(itemId);
      }
      return { selected: next, anchorId };
    }
  }
  if (willSelect) next.add(id);
  else next.delete(id);
  return { selected: next, anchorId: id };
}

export function toggleGroupSelection(
  selected: ReadonlySet<string>,
  groupIds: readonly string[],
): Set<string> {
  const next = new Set(selected);
  if (groupIds.length === 0) return next;
  const allSelected = groupIds.every((id) => next.has(id));
  for (const id of groupIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function getGroupSelectionState(
  groupIds: readonly string[],
  selected: ReadonlySet<string>,
): { readonly state: 'off' | 'mixed' | 'on'; readonly selectedCount: number; readonly total: number } {
  let selectedCount = 0;
  for (const id of groupIds) {
    if (selected.has(id)) selectedCount++;
  }
  const total = groupIds.length;
  return {
    state: selectedCount === 0 ? 'off' : selectedCount === total ? 'on' : 'mixed',
    selectedCount,
    total,
  };
}

export function invertArtifactSelection(
  orderedIds: readonly string[],
  selected: ReadonlySet<string>,
): Set<string> {
  const next = new Set<string>();
  for (const id of orderedIds) {
    if (!selected.has(id)) next.add(id);
  }
  return next;
}

export function pruneSelection(
  selected: ReadonlySet<string>,
  validIds: readonly string[],
): Set<string> {
  if (selected.size === 0) return new Set();
  const valid = new Set(validIds);
  const next = new Set<string>();
  for (const id of selected) {
    if (valid.has(id)) next.add(id);
  }
  return next;
}

export interface MarkdownHeading {
  readonly level: number;
  readonly text: string;
  readonly line: number;
}

/** 提取 Markdown 文档标题大纲（跳过代码块）。 */
export function extractMarkdownHeadings(content: string): readonly MarkdownHeading[] {
  const headings: MarkdownHeading[] = [];
  let inFence = false;
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/u.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,3})\s+(.+?)\s*#*$/u.exec(line);
    if (match) {
      const text = match[2]!.replace(/[`*_~]/gu, '').trim();
      if (text) headings.push({ level: match[1]!.length, text, line: i + 1 });
    }
  }
  return headings;
}

/** 解析 CSV / TSV / 分号分隔文本为表格行（支持引号转义，限制行列数避免渲染过大文档卡顿）。 */
export function parseDelimitedPreview(
  content: string,
  maxRows = 200,
  maxCols = 40,
): { readonly delimiter: string; readonly rows: readonly (readonly string[])[]; readonly truncated: boolean } {
  const text = content.replace(/^﻿/u, '');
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
