/**
 * Mermaid 图表离线渲染器：
 * - 动态按需加载 `mermaid`（独立 chunk，零外网请求，不增加首屏体积）
 * - 使用 `securityLevel: 'strict'` + `htmlLabels: false` 输出纯标准 SVG XML
 * - 通过 `data:image/svg+xml` 渲染，天然兼容 VS Code 严格 CSP（`style-src` 无 `'unsafe-inline'`、`img-src data:` 允许）
 *   且具备浏览器级脚本隔离与零 CSS 泄漏
 * - 内置浅/深主题配色同步与 LRU 缓存，避免流式结束重挂载或虚拟列表复用时闪烁
 */
import type { Mermaid, MermaidConfig } from 'mermaid';

export type MermaidTheme = 'light' | 'dark';

export interface RenderedMermaid {
  readonly svg: string;
  readonly dataUrl: string;
  readonly width?: number;
  readonly height?: number;
}

const FONT_FAMILY = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';

const LIGHT_THEME_VARIABLES: Record<string, string | boolean> = {
  darkMode: false,
  background: 'transparent',
  fontFamily: FONT_FAMILY,
  fontSize: '13px',
  primaryColor: '#f4f4f5',
  primaryTextColor: '#27272a',
  primaryBorderColor: '#d4d4d8',
  secondaryColor: '#eef2ff',
  secondaryTextColor: '#27272a',
  secondaryBorderColor: '#c7d2fe',
  tertiaryColor: '#fafafa',
  tertiaryTextColor: '#27272a',
  tertiaryBorderColor: '#e4e4e7',
  lineColor: '#71717b',
  textColor: '#27272a',
  mainBkg: '#ffffff',
  nodeBorder: '#d4d4d8',
  clusterBkg: '#f4f4f5',
  clusterBorder: '#d4d4d8',
  defaultLinkColor: '#71717b',
  edgeLabelBackground: '#fcfcfc',
  titleColor: '#27272a',
  actorBkg: '#ffffff',
  actorBorder: '#d4d4d8',
  actorTextColor: '#27272a',
  actorLineColor: '#a1a1aa',
  signalColor: '#52525b',
  signalTextColor: '#27272a',
  labelBoxBkgColor: '#f4f4f5',
  labelBoxBorderColor: '#d4d4d8',
  labelTextColor: '#27272a',
  loopTextColor: '#52525b',
  noteBkgColor: '#fefce8',
  noteBorderColor: '#fde68a',
  noteTextColor: '#27272a',
  activationBkgColor: '#eef2ff',
  activationBorderColor: '#93c5fd',
  sectionBkgColor: '#f4f4f5',
  altSectionBkgColor: '#fafafa',
  gridColor: '#e4e4e7',
  cScale0: '#e0e7ff',
  cScale1: '#dcfce7',
  cScale2: '#fef3c7',
  cScale3: '#ffe4e6',
  cScale4: '#f3e8ff',
};

const DARK_THEME_VARIABLES: Record<string, string | boolean> = {
  darkMode: true,
  background: 'transparent',
  fontFamily: FONT_FAMILY,
  fontSize: '13px',
  primaryColor: '#272930',
  primaryTextColor: '#e4e4e7',
  primaryBorderColor: '#4b4f5c',
  secondaryColor: '#1f283d',
  secondaryTextColor: '#e4e4e7',
  secondaryBorderColor: '#3d5078',
  tertiaryColor: '#202228',
  tertiaryTextColor: '#e4e4e7',
  tertiaryBorderColor: '#3b3e48',
  lineColor: '#9ca3af',
  textColor: '#e4e4e7',
  mainBkg: '#272930',
  nodeBorder: '#4b4f5c',
  clusterBkg: '#1d1f25',
  clusterBorder: '#3e424e',
  defaultLinkColor: '#9ca3af',
  edgeLabelBackground: '#1b1d22',
  titleColor: '#f4f4f5',
  actorBkg: '#272930',
  actorBorder: '#4b4f5c',
  actorTextColor: '#e4e4e7',
  actorLineColor: '#71717a',
  signalColor: '#a1a1aa',
  signalTextColor: '#e4e4e7',
  labelBoxBkgColor: '#272930',
  labelBoxBorderColor: '#4b4f5c',
  labelTextColor: '#e4e4e7',
  loopTextColor: '#d4d4d8',
  noteBkgColor: '#2d2a1f',
  noteBorderColor: '#5c5236',
  noteTextColor: '#f4f4f5',
  activationBkgColor: '#222d46',
  activationBorderColor: '#4b68a6',
  sectionBkgColor: '#23252c',
  altSectionBkgColor: '#1e2026',
  gridColor: '#363944',
  cScale0: '#273459',
  cScale1: '#1e3a2f',
  cScale2: '#42331b',
  cScale3: '#45222a',
  cScale4: '#35264a',
};

const CACHE_LIMIT = 100;
const cache = new Map<string, RenderedMermaid>();

let mermaidLoader: Promise<Mermaid> | undefined;
let renderSeq = 0;
let renderChain: Promise<unknown> = Promise.resolve();
let customRendererForTests: ((code: string, theme: MermaidTheme) => Promise<RenderedMermaid>) | undefined;

function cacheKey(code: string, theme: MermaidTheme): string {
  return `${theme}\u0000${code}`;
}

/** 同步读取已渲染的图表结果，避免流式结束重挂载或主题切换回退时闪烁。 */
export function cachedMermaid(code: string, theme: MermaidTheme): RenderedMermaid | undefined {
  return cache.get(cacheKey(code, theme));
}

function setCachedMermaid(code: string, theme: MermaidTheme, result: RenderedMermaid): void {
  const key = cacheKey(code, theme);
  cache.delete(key);
  cache.set(key, result);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function loadMermaid(): Promise<Mermaid> {
  mermaidLoader ??= import('mermaid').then((mod) => mod.default);
  return mermaidLoader;
}

function buildConfig(theme: MermaidTheme): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    themeVariables: theme === 'dark' ? DARK_THEME_VARIABLES : LIGHT_THEME_VARIABLES,
    fontFamily: FONT_FAMILY,
    htmlLabels: false,
    flowchart: {
      htmlLabels: false,
      useMaxWidth: false,
      curve: 'basis',
      padding: 14,
      nodeSpacing: 42,
      rankSpacing: 52,
    },
    sequence: {
      useMaxWidth: false,
    },
    gantt: {
      useMaxWidth: false,
    },
    er: {
      useMaxWidth: false,
    },
    class: {
      htmlLabels: false,
    },
    state: {
      useMaxWidth: false,
    },
    journey: {
      useMaxWidth: false,
    },
    gitGraph: {
      useMaxWidth: false,
    },
  };
}

/**
 * 规范化 Mermaid 输出的 SVG 字符串，使其在 `data:image/svg+xml` 独立文档中稳定渲染：
 * 1. 补齐 SVG/XLink 命名空间；
 * 2. 将 HTML 实体 `&nbsp;` 与未自闭合 `<br>` 规范化为合法 XML；
 * 3. 从 `viewBox` 提取自然宽高写入根 `<svg width height>`，避免 `width="100%"` 导致 `<img>` 尺寸坍塌。
 */
export function normalizeMermaidSvg(rawSvg: string): RenderedMermaid {
  let svg = rawSvg.trim();
  svg = svg.replace(/&nbsp;/gu, '&#160;').replace(/<br(\s[^>]*)?>/giu, '<br$1/>');

  const openTagMatch = /^<svg\b([^>]*)>/iu.exec(svg);
  let width: number | undefined;
  let height: number | undefined;

  if (openTagMatch) {
    let attrs = openTagMatch[1] ?? '';

    if (!/\bxmlns=/iu.test(attrs)) {
      attrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (/\bxlink:/iu.test(svg) && !/\bxmlns:xlink=/iu.test(attrs)) {
      attrs += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    }

    const viewBoxMatch = /\bviewBox\s*=\s*["']([^"']+)["']/iu.exec(attrs);
    if (viewBoxMatch?.[1]) {
      const parts = viewBoxMatch[1]
        .trim()
        .split(/[\s,]+/u)
        .map((n) => Number(n));
      if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2]! > 0 && parts[3]! > 0) {
        width = Math.ceil(parts[2]!);
        height = Math.ceil(parts[3]!);
      }
    }

    if (width === undefined) {
      const wMatch = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/iu.exec(attrs);
      if (wMatch?.[1]) width = Math.ceil(Number(wMatch[1]));
    }
    if (height === undefined) {
      const hMatch = /\bheight\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/iu.exec(attrs);
      if (hMatch?.[1]) height = Math.ceil(Number(hMatch[1]));
    }

    if (width !== undefined && height !== undefined) {
      // 移除 width="100%" / height="100%" 与内联 max-width，统一写入明确像素自然尺寸
      attrs = attrs
        .replace(/\s+\bwidth\s*=\s*["'][^"']*["']/giu, '')
        .replace(/\s+\bheight\s*=\s*["'][^"']*["']/giu, '')
        .replace(/\s+\bstyle\s*=\s*["'][^"']*["']/giu, '');
      attrs += ` width="${width}" height="${height}"`;
    }

    svg = `<svg${attrs}>${svg.slice(openTagMatch[0].length)}`;
  }

  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  return {
    svg,
    dataUrl,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/**
 * 串行渲染 Mermaid 代码为规范化 SVG + data URL。
 * Mermaid 全局配置非并发安全，因此通过内部队列串行执行 initialize + render，并在结束时清理临时测量节点。
 */
export async function renderMermaid(code: string, theme: MermaidTheme): Promise<RenderedMermaid> {
  const cached = cachedMermaid(code, theme);
  if (cached) return cached;

  if (customRendererForTests) {
    const result = await customRendererForTests(code, theme);
    setCachedMermaid(code, theme, result);
    return result;
  }

  const task = renderChain.then(async () => {
    const again = cachedMermaid(code, theme);
    if (again) return again;

    const mermaid = await loadMermaid();
    const id = `halo-mermaid-${++renderSeq}`;
    let host: HTMLDivElement | undefined;

    if (typeof document !== 'undefined' && document.body) {
      host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.position = 'fixed';
      host.style.left = '-99999px';
      host.style.top = '0';
      host.style.visibility = 'hidden';
      host.style.pointerEvents = 'none';
      document.body.appendChild(host);
    }

    try {
      mermaid.initialize(buildConfig(theme));
      const { svg } = await mermaid.render(id, code, host);
      const normalized = normalizeMermaidSvg(svg);
      setCachedMermaid(code, theme, normalized);
      return normalized;
    } finally {
      host?.remove();
      if (typeof document !== 'undefined') {
        document.getElementById(id)?.remove();
        document.getElementById(`d${id}`)?.remove();
      }
    }
  });

  renderChain = task.catch(() => undefined);
  return task;
}

/** 仅用于单测注入渲染桩与清理缓存。 */
export function setMermaidRendererForTests(
  fn: ((code: string, theme: MermaidTheme) => Promise<RenderedMermaid>) | undefined,
): void {
  customRendererForTests = fn;
  cache.clear();
}

export function clearMermaidCacheForTests(): void {
  cache.clear();
}
