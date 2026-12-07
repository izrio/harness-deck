/**
 * 底层的图标（Beautiful UI Monogram & Tile 风格）。
 */
import type { BackendView } from '@harness-deck/shared';
import { cn } from '../lib/utils.ts';
import antigravity from '../assets/backends/antigravity.svg?inline';
import claude from '../assets/backends/claude.svg?inline';
import codebuddy from '../assets/backends/codebuddy.svg?inline';
import codex from '../assets/backends/codex.svg?inline';
import deepseek from '../assets/backends/deepseek.svg?inline';
import ohMyPi from '../assets/backends/oh-my-pi.svg?inline';
import opencode from '../assets/backends/opencode.svg?inline';
import zcode from '../assets/backends/zcode.svg?inline';

const LOGOS: Readonly<Record<string, { readonly src: string; readonly invertInDark?: boolean }>> = {
  dsh: { src: deepseek },
  pi: { src: ohMyPi },
  'oh-my-pi': { src: ohMyPi },
  codebuddy: { src: codebuddy },
  claude: { src: claude },
  codex: { src: codex, invertInDark: true },
  opencode: { src: opencode },
  antigravity: { src: antigravity },
  zcode: { src: zcode },
};

export function BackendLogo({ backend, size = 'md' }: { readonly backend: Pick<BackendView, 'id' | 'name'>; readonly size?: 'sm' | 'md' }) {
  const logo = LOGOS[backend.id];
  const sizeCls = size === 'sm' ? 'size-4 rounded-tight' : 'size-8.5 rounded-control';
  if (logo) {
    return (
      <span
        className={cn(
          'backend-logo inline-flex shrink-0 items-center justify-center overflow-hidden',
          `backend-logo--${size}`,
          sizeCls,
        )}
        aria-hidden="true"
        data-logo={backend.id}
      >
        <img
          src={logo.src}
          alt=""
          draggable={false}
          className={cn('block size-full object-contain', logo.invertInDark && 'dark:invert')}
        />
      </span>
    );
  }
  return (
    <span
      className={cn(
        'backend-logo backend-logo--monogram inline-flex shrink-0 items-center justify-center overflow-hidden bg-ink font-semibold text-canvas',
        `backend-logo--${size}`,
        sizeCls,
        size === 'sm' ? 'text-label tracking-normal' : 'text-caption tracking-wide',
      )}
      aria-hidden="true"
    >
      {monogram(backend.name)}
    </span>
  );
}

export function monogram(name: string): string {
  const words = name.split(/[\s_-]+/u).filter(Boolean);
  if (words.length > 1) return words.slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const word = words[0] ?? '?';
  const capitals = word.match(/\p{Lu}/gu) ?? [];
  return (capitals.length >= 2 ? capitals.slice(0, 2).join('') : Array.from(word).slice(0, 2).join('')).toUpperCase();
}
