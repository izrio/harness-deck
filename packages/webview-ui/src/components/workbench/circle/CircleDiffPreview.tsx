/**
 * 协作圈彩色 Diff 预览与验真证据条：
 * - `CircleDiffPreview` 将 unified diff 逐行着色（文件头 / hunk / 新增 / 删除 / 上下文），支持多文件过滤与一键复制
 * - `CircleProbeResultsBar` 以紧凑探针胶囊展示红→绿验真结果，展开后呈现 exit code、片段、受保护路径与宿主签名
 */
import { useMemo, useState } from 'react';
import type { CircleVerificationProof } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { useT } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CopyIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from '../../icons.tsx';

type DiffLineKind = 'header' | 'hunk' | 'add' | 'del' | 'context';

interface DiffLine {
  readonly kind: DiffLineKind;
  readonly text: string;
}

interface DiffSection {
  readonly file: string;
  lines: DiffLine[];
}

export interface CircleDiffPreviewProps {
  readonly diffPreview: string;
  readonly changedFiles?: readonly string[];
  readonly maxHeightClass?: string;
  readonly onCopy?: () => void;
}

const LINE_KIND_CLASS: Readonly<Record<DiffLineKind, string>> = {
  header: 'bg-field/85 text-ink font-semibold',
  hunk: 'bg-accent-tint/50 text-accent-ink',
  add: 'bg-green-tint/55 text-green',
  del: 'bg-red-tint/55 text-red',
  context: 'text-ink-2',
};

function parseDiffSections(diffPreview: string): readonly DiffSection[] {
  const sections: DiffSection[] = [];
  let current: DiffSection | undefined;
  let currentFile = '(diff)';
  let inHunk = false;

  for (const line of diffPreview.split(/\r?\n/u)) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line);
      currentFile = match?.[2] ?? currentFile;
      current = { file: currentFile, lines: [{ kind: 'header', text: line }] };
      sections.push(current);
      inHunk = false;
      continue;
    }

    if (!current) {
      current = { file: currentFile, lines: [] };
      sections.push(current);
      inHunk = false;
    }

    if (line.startsWith('@@')) {
      inHunk = true;
      current.lines.push({ kind: 'hunk', text: line });
    } else if (!inHunk && (line.startsWith('--- ') || line.startsWith('+++ '))) {
      if (line.startsWith('+++ ')) {
        const path = line.slice(4).replace(/^b\//u, '').trim();
        if (path) currentFile = path;
      }
      current.lines.push({ kind: 'header', text: line });
    } else if (line.startsWith('+')) {
      current.lines.push({ kind: 'add', text: line });
    } else if (line.startsWith('-')) {
      current.lines.push({ kind: 'del', text: line });
    } else {
      current.lines.push({ kind: 'context', text: line });
    }
  }

  return sections;
}

export function CircleDiffPreview({
  diffPreview,
  changedFiles,
  maxHeightClass,
  onCopy,
}: CircleDiffPreviewProps) {
  const t = useT();
  const [activeFile, setActiveFile] = useState<string | undefined>();
  const sections = useMemo(() => parseDiffSections(diffPreview), [diffPreview]);

  const fileChips = useMemo(() => {
    if (changedFiles && changedFiles.length > 1) return [...changedFiles];
    const parsed = [...new Set(sections.map((section) => section.file))];
    return parsed.length > 1 ? parsed : [];
  }, [changedFiles, sections]);

  if (!diffPreview.trim()) return null;

  const visibleSections = activeFile
    ? sections.filter((section) => section.file === activeFile)
    : sections;

  return (
    <div
      data-testid="circle-diff-preview"
      className="overflow-hidden rounded-xl bg-canvas/70 ring-1 ring-inset ring-line/45"
    >
      {fileChips.length > 0 || onCopy ? (
        <div className="flex items-center justify-between gap-2 border-b border-line/55 bg-field/55 px-2.5 py-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {fileChips.length > 1 ? (
              <button
                type="button"
                data-testid="circle-diff-filter-all"
                onClick={() => setActiveFile(undefined)}
                className={cn(
                  'rounded-md px-1.5 py-0.5 text-micro font-medium transition-colors',
                  activeFile === undefined
                    ? 'bg-accent-tint/50 text-accent-ink'
                    : 'text-ink-2 hover:bg-field/85 hover:text-ink',
                )}
              >
                {t('circle.assets.filterAll')}
              </button>
            ) : null}
            {fileChips.map((file) => (
              <button
                key={file}
                type="button"
                title={file}
                data-testid={`circle-diff-file-${file}`}
                onClick={() => setActiveFile((prev) => (prev === file ? undefined : file))}
                className={cn(
                  'max-w-44 truncate rounded-md px-1.5 py-0.5 font-mono text-micro transition-colors',
                  activeFile === file
                    ? 'bg-accent-tint/50 text-accent-ink'
                    : 'text-ink-2 hover:bg-field/85 hover:text-ink',
                )}
              >
                {file.split('/').pop() ?? file}
              </button>
            ))}
          </div>
          {onCopy ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="circle-diff-copy"
              onClick={onCopy}
              className="shrink-0 text-ink-2"
            >
              <CopyIcon className="size-3" />
              <span>{t('circle.card.copyDiff')}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className={cn('overflow-auto', maxHeightClass ?? 'max-h-52')}>
        {visibleSections.map((section, sectionIndex) => (
          <div key={`${section.file}-${sectionIndex}`} data-diff-file={section.file}>
            {section.lines.map((line, lineIndex) => (
              <div
                key={lineIndex}
                data-diff-kind={line.kind}
                className={cn(
                  'px-2.5 font-mono text-micro leading-5 whitespace-pre',
                  LINE_KIND_CLASS[line.kind],
                )}
              >
                {line.text || ' '}
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export interface CircleProbeResultsBarProps {
  readonly proof: CircleVerificationProof;
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.max(0, Math.round(ms))}ms`;
}

export function CircleProbeResultsBar({ proof }: CircleProbeResultsBarProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [selectedProbe, setSelectedProbe] = useState<string | undefined>();
  const probes = proof.probeResults ?? [];
  const detailedProbes = selectedProbe
    ? probes.filter((probe) => probe.name === selectedProbe)
    : probes;

  return (
    <div data-testid="circle-probe-results-bar" className="flex flex-col gap-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {probes.map((probe) => (
          <button
            key={probe.name}
            type="button"
            data-testid={`circle-probe-pill-${probe.name}`}
            onClick={() => {
              setSelectedProbe((prev) => (prev === probe.name ? undefined : probe.name));
              setExpanded(true);
            }}
            className={cn(
              'inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-micro font-medium ring-1 ring-inset ring-line/40 transition-colors',
              probe.passed ? 'bg-green-tint/60 text-green' : 'bg-red-tint/60 text-red',
            )}
          >
            {probe.passed ? (
              <CheckIcon className="size-3" aria-hidden="true" />
            ) : (
              <AlertTriangleIcon className="size-3" aria-hidden="true" />
            )}
            <span>{probe.name}</span>
            <span className="tabular-nums opacity-75">{formatDuration(probe.durationMs)}</span>
          </button>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid="circle-probe-details-toggle"
          aria-expanded={expanded}
          onClick={() => {
            setExpanded((prev) => !prev);
            setSelectedProbe(undefined);
          }}
          className="text-ink-2"
        >
          {expanded ? (
            <ChevronUpIcon className="size-3" />
          ) : (
            <ChevronDownIcon className="size-3" />
          )}
          <span>{t('circle.card.probeDetails')}</span>
        </Button>
      </div>

      {expanded ? (
        <div
          data-testid="circle-probe-details-panel"
          className="flex flex-col gap-2 rounded-xl bg-inset/75 p-2.5 ring-1 ring-inset ring-line/45"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-micro">
            <span
              className={cn(
                'rounded-md px-1.5 py-0.5 font-medium tabular-nums',
                proof.redGreenStatus === 'passed'
                  ? 'bg-green-tint/60 text-green'
                  : 'bg-red-tint/60 text-red',
              )}
            >
              {t('circle.card.probeRedExit', proof.redExitCode ?? -1)}
            </span>
            <span
              className={cn(
                'rounded-md px-1.5 py-0.5 font-medium tabular-nums',
                proof.greenExitCode === 0
                  ? 'bg-green-tint/60 text-green'
                  : 'bg-orange-tint/60 text-orange',
              )}
            >
              {t('circle.card.probeGreenExit', proof.greenExitCode ?? -1)}
            </span>
            {proof.testTarget ? (
              <span className="font-mono text-ink-3">{proof.testTarget}</span>
            ) : null}
          </div>

          {proof.redSnippet ? (
            <pre className="m-0 max-h-24 overflow-auto rounded-lg bg-canvas/70 p-2 font-mono text-micro leading-4.5 whitespace-pre-wrap text-ink-2">
              {proof.redSnippet}
            </pre>
          ) : null}
          {proof.greenSnippet ? (
            <pre className="m-0 max-h-24 overflow-auto rounded-lg bg-canvas/70 p-2 font-mono text-micro leading-4.5 whitespace-pre-wrap text-ink-2">
              {proof.greenSnippet}
            </pre>
          ) : null}

          {proof.touchedProtectedPaths.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 text-micro font-medium text-orange">
                <ShieldAlertIcon className="size-3" aria-hidden="true" />
                {t('circle.card.guardrailTouched')}
              </span>
              {proof.touchedProtectedPaths.map((path) => (
                <span
                  key={path}
                  className="rounded-md bg-orange-tint/60 px-1.5 py-0.5 font-mono text-micro text-orange"
                >
                  {path}
                </span>
              ))}
            </div>
          ) : null}

          {detailedProbes.map((probe) => (
            <div key={probe.name} className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-1.5 text-micro">
                {probe.passed ? (
                  <CheckIcon className="size-3 text-green" aria-hidden="true" />
                ) : (
                  <AlertTriangleIcon className="size-3 text-red" aria-hidden="true" />
                )}
                <span className="font-medium text-ink">{probe.name}</span>
                <span className="font-mono text-ink-3">{probe.command}</span>
                <span className="tabular-nums text-ink-3">
                  exit={probe.exitCode} · {formatDuration(probe.durationMs)}
                </span>
              </div>
              {probe.outputSnippet ? (
                <pre className="m-0 max-h-24 overflow-auto rounded-lg bg-canvas/70 p-2 font-mono text-micro leading-4.5 whitespace-pre-wrap text-ink-2">
                  {probe.outputSnippet}
                </pre>
              ) : null}
            </div>
          ))}

          <div className="flex items-center gap-1 text-micro text-ink-3">
            <ShieldCheckIcon className="size-3" aria-hidden="true" />
            <span className="font-mono">{t('circle.card.probeSignature', proof.signature)}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
