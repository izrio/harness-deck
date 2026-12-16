import type { ReactNode } from 'react';
import type { RemoteFileEntry, SourceControlFileView } from '@harness-deck/shared';

/** 达到该宽度时右侧文件列表与文件阅读区并排停靠；低于该宽度时切换为右侧抽屉（参考 Kettu）。 */
export const WIDE_WORKSPACE_PX = 600;
export const MIN_RAIL_WIDTH = 180;
export const DEFAULT_RAIL_WIDTH = 236;
export const MAX_RAIL_WIDTH = 380;

export function clampRailWidth(raw: number): number {
  return Math.max(MIN_RAIL_WIDTH, Math.min(MAX_RAIL_WIDTH, Math.round(raw)));
}

export function normalizeRelPath(raw: string): string {
  return raw.replace(/\\/gu, '/').replace(/^\/+|\/+$/gu, '');
}

export function entryBaseName(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/');
  return slash >= 0 ? normalizedPath.slice(slash + 1) : normalizedPath;
}

export function entryParentDir(normalizedPath: string): string {
  const slash = normalizedPath.lastIndexOf('/');
  return slash >= 0 ? normalizedPath.slice(0, slash) : '';
}

export function formatFileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export async function readBrowserFileBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function isValidEntryName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  if (trimmed === '.' || trimmed === '..' || trimmed === '.git') return false;
  return !/[\\/]/u.test(trimmed);
}

export function renderHighlightedText(text: string, query: string): ReactNode {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx >= 0) {
    return (
      <>
        {text.slice(0, idx)}
        <mark className="rounded-xs bg-accent-tint px-0.5 text-ink">{text.slice(idx, idx + needle.length)}</mark>
        {text.slice(idx + needle.length)}
      </>
    );
  }
  return text;
}

export const STATUS_BADGE_MAP: Record<
  SourceControlFileView['status'],
  { readonly letter: string; readonly cls: string }
> = {
  modified: { letter: 'M', cls: 'text-orange' },
  added: { letter: 'A', cls: 'text-green' },
  deleted: { letter: 'D', cls: 'text-red' },
  renamed: { letter: 'R', cls: 'text-accent-ink' },
  untracked: { letter: 'U', cls: 'text-green' },
  conflicted: { letter: '!', cls: 'text-red' },
};

export type PendingDeleteTarget =
  | { readonly source: 'local'; readonly path: string; readonly name: string; readonly kind: 'file' | 'directory' }
  | { readonly source: 'remote'; readonly storageId: string; readonly entry: RemoteFileEntry };

export type InlineEditState =
  | { readonly kind: 'create-file'; readonly dirPath: string }
  | { readonly kind: 'create-folder'; readonly dirPath: string }
  | { readonly kind: 'rename'; readonly path: string; readonly entryKind: 'file' | 'directory' };
