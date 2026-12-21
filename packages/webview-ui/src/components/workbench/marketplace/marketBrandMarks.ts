/**
 * 市场品牌标志（基于官方离线 Iconify 矢量图标集 `@iconify-icons/logos` 与 `@iconify-icons/simple-icons`）：
 * 全部按单图标静态按需导入、构建期打入 bundle，零外网请求、严格兼容 IDE Webview CSP（`default-src 'none'`）。
 */
import type { IconifyIcon } from '@iconify/react/offline';

import airtableLogo from '@iconify-icons/logos/airtable';
import amplitudeLogo from '@iconify-icons/logos/amplitude-icon';
import asanaLogo from '@iconify-icons/logos/asana-icon';
import atlassianLogo from '@iconify-icons/logos/atlassian';
import auth0Logo from '@iconify-icons/logos/auth0-icon';
import braveLogo from '@iconify-icons/logos/brave';
import chromeLogo from '@iconify-icons/logos/chrome';
import clerkLogo from '@iconify-icons/logos/clerk-icon';
import clickhouseLogo from '@iconify-icons/logos/clickhouse-icon';
import cloudflareLogo from '@iconify-icons/logos/cloudflare-icon';
import discordLogo from '@iconify-icons/logos/discord-icon';
import dockerLogo from '@iconify-icons/logos/docker-icon';
import exaLogo from '@iconify-icons/logos/exa-icon';
import figmaLogo from '@iconify-icons/logos/figma';
import firebaseLogo from '@iconify-icons/logos/firebase-icon';
import gitLogo from '@iconify-icons/logos/git-icon';
import gitlabLogo from '@iconify-icons/logos/gitlab-icon';
import huggingFaceLogo from '@iconify-icons/logos/hugging-face-icon';
import jiraLogo from '@iconify-icons/logos/jira';
import kubernetesLogo from '@iconify-icons/logos/kubernetes';
import microsoftAzureLogo from '@iconify-icons/logos/microsoft-azure';
import miroLogo from '@iconify-icons/logos/miro-icon';
import mondayLogo from '@iconify-icons/logos/monday-icon';
import mongodbLogo from '@iconify-icons/logos/mongodb-icon';
import neonLogo from '@iconify-icons/logos/neon-icon';
import notionLogo from '@iconify-icons/logos/notion-icon';
import paypalLogo from '@iconify-icons/logos/paypal';
import playwrightLogo from '@iconify-icons/logos/playwright';
import postgresqlLogo from '@iconify-icons/logos/postgresql';
import posthogLogo from '@iconify-icons/logos/posthog-icon';
import puppeteerLogo from '@iconify-icons/logos/puppeteer';
import slackLogo from '@iconify-icons/logos/slack-icon';
import supabaseLogo from '@iconify-icons/logos/supabase-icon';
import todoistLogo from '@iconify-icons/logos/todoist-icon';
import zapierLogo from '@iconify-icons/logos/zapier-icon';

import anthropicSimple from '@iconify-icons/simple-icons/anthropic';
import canvaSimple from '@iconify-icons/simple-icons/canva';
import githubSimple from '@iconify-icons/simple-icons/github';
import linearSimple from '@iconify-icons/simple-icons/linear';
import openaiSimple from '@iconify-icons/simple-icons/openai';
import planetscaleSimple from '@iconify-icons/simple-icons/planetscale';
import prismaSimple from '@iconify-icons/simple-icons/prisma';
import railwaySimple from '@iconify-icons/simple-icons/railway';
import resendSimple from '@iconify-icons/simple-icons/resend';
import sanitySimple from '@iconify-icons/simple-icons/sanity';
import sentrySimple from '@iconify-icons/simple-icons/sentry';
import sqliteSimple from '@iconify-icons/simple-icons/sqlite';
import stripeSimple from '@iconify-icons/simple-icons/stripe';
import vercelSimple from '@iconify-icons/simple-icons/vercel';
import webflowSimple from '@iconify-icons/simple-icons/webflow';

export interface MarketBrandMark {
  readonly icon: IconifyIcon;
  /** 单色图标前景色（多色官方图标无需设置，保留原厂配色）。 */
  readonly color?: string;
  /** 仅当原厂徽标在深色/浅色下需要固定品牌底色（如 Stripe / Linear / GitHub）时设置。 */
  readonly tile?: string;
  readonly scale?: number;
  /** 原厂图标带深色文字或黑边（如 PostHog / Airtable / Notion）时在浅色纸面容器内渲染，保证暗色主题清晰可读。 */
  readonly lightSurface?: boolean;
}

const MARKS = {
  // ---- 多色官方原版 SVG（@iconify-icons/logos） ----
  cloudflare: { icon: cloudflareLogo, scale: 1.15 },
  atlassian: { icon: atlassianLogo, scale: 1.0 },
  jira: { icon: jiraLogo, scale: 1.0 },
  playwright: { icon: playwrightLogo, scale: 1.15 },
  chrome: { icon: chromeLogo, scale: 1.08 },
  gitlab: { icon: gitlabLogo, scale: 1.05 },
  figma: { icon: figmaLogo, scale: 1.05 },
  supabase: { icon: supabaseLogo, scale: 1.0 },
  postgresql: { icon: postgresqlLogo, scale: 1.05 },
  posthog: { icon: posthogLogo, scale: 1.18, lightSurface: true },
  airtable: { icon: airtableLogo, scale: 1.08 },
  todoist: { icon: todoistLogo, scale: 1.05 },
  miro: { icon: miroLogo, scale: 1.08 },
  slack: { icon: slackLogo, scale: 1.0 },
  asana: { icon: asanaLogo, scale: 1.05 },
  firebase: { icon: firebaseLogo, scale: 1.08 },
  mongodb: { icon: mongodbLogo, scale: 1.12 },
  discord: { icon: discordLogo, scale: 1.1 },
  neon: { icon: neonLogo, scale: 1.0 },
  zapier: { icon: zapierLogo, scale: 1.0 },
  notion: { icon: notionLogo, scale: 1.02, lightSurface: true },
  git: { icon: gitLogo, scale: 1.05 },
  kubernetes: { icon: kubernetesLogo, scale: 1.08 },
  azure: { icon: microsoftAzureLogo, scale: 1.05 },
  paypal: { icon: paypalLogo, scale: 1.05 },
  amplitude: { icon: amplitudeLogo, scale: 1.05, lightSurface: true },
  clerk: { icon: clerkLogo, scale: 1.02 },
  auth0: { icon: auth0Logo, color: 'var(--mkt-brand-auth0)', scale: 1.0 },
  monday: { icon: mondayLogo, scale: 1.15 },
  exa: { icon: exaLogo, scale: 1.0, lightSurface: true },
  huggingface: { icon: huggingFaceLogo, scale: 1.1 },
  brave: { icon: braveLogo, scale: 1.05 },
  puppeteer: { icon: puppeteerLogo, scale: 1.1 },
  docker: { icon: dockerLogo, scale: 1.12 },
  clickhouse: { icon: clickhouseLogo, color: 'var(--mkt-brand-clickhouse)', tile: 'var(--mkt-brand-clickhouse-tile)', scale: 0.96 },

  // ---- 官方单色徽标（@iconify-icons/simple-icons，严格适配深/浅双主题高对比度） ----
  github: { icon: githubSimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-github)', scale: 1.0 },
  linear: { icon: linearSimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-linear)', scale: 0.92 },
  sentry: { icon: sentrySimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-sentry)', scale: 1.0 },
  stripe: { icon: stripeSimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-stripe)', scale: 0.95 },
  vercel: { icon: vercelSimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-vercel)', scale: 0.84 },
  webflow: { icon: webflowSimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-webflow)', scale: 1.02 },
  prisma: { icon: prismaSimple, color: 'currentColor', scale: 1.0 },
  canva: { icon: canvaSimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-canva)', scale: 1.02 },
  sanity: { icon: sanitySimple, color: 'var(--mkt-brand-tile-ink)', tile: 'var(--mkt-brand-sanity)', scale: 0.96 },
  resend: { icon: resendSimple, color: 'currentColor', scale: 0.92 },
  railway: { icon: railwaySimple, color: 'currentColor', scale: 1.0 },
  planetscale: { icon: planetscaleSimple, color: 'currentColor', scale: 1.0 },
  sqlite: { icon: sqliteSimple, color: 'var(--mkt-brand-sqlite)', scale: 1.05 },
  anthropic: { icon: anthropicSimple, color: 'currentColor', scale: 0.95 },
  openai: { icon: openaiSimple, color: 'currentColor', scale: 1.0 },
} satisfies Record<string, MarketBrandMark>;

export type MarketBrandId = keyof typeof MARKS;

const BRAND_ALIASES: Readonly<Record<string, MarketBrandId>> = {
  'chrome-devtools': 'chrome',
  'chrome-devtools-mcp': 'chrome',
  githubcopilot: 'github',
  postgres: 'postgresql',
  'pg-aiguide': 'postgresql',
  mongo: 'mongodb',
  'vercel-labs': 'vercel',
  'hugging-face': 'huggingface',
  'hf-mcp-server': 'huggingface',
  'monday.com': 'monday',
  'microsoft-azure': 'azure',
  psdb: 'planetscale',
};

export function brandMarkById(brand: string | null | undefined): MarketBrandMark | null {
  if (!brand) return null;
  const key = brand.trim().toLowerCase();
  if (Object.hasOwn(MARKS, key)) return MARKS[key as MarketBrandId];
  const alias = BRAND_ALIASES[key];
  return alias ? MARKS[alias] : null;
}

function inferBrandFromToken(raw: string | null | undefined): MarketBrandMark | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  const direct = brandMarkById(normalized);
  if (direct) return direct;
  const segments = normalized.split(/[/:._\s-]+/u).filter(Boolean);
  for (const seg of segments) {
    // 避免把 `io.github.<other-owner>/...` 的注册表前缀误判为 GitHub 官方图标（对齐 Kettu tile-art.ts）
    if (seg === 'github' && normalized.startsWith('io.github.') && !normalized.startsWith('io.github.github/')) {
      continue;
    }
    const found = brandMarkById(seg);
    if (found) return found;
  }
  return null;
}

function inferBrandFromUrl(url: string | null | undefined): MarketBrandMark | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    for (const label of host.split('.')) {
      const found = brandMarkById(label);
      if (found) return found;
    }
  } catch {
    // ignore invalid url
  }
  return null;
}

export function resolveMcpBrandMark(input: {
  readonly brand?: string | null;
  readonly name?: string | null;
  readonly id?: string | null;
  readonly url?: string | null;
}): MarketBrandMark | null {
  return (
    brandMarkById(input.brand) ??
    inferBrandFromToken(input.name) ??
    inferBrandFromToken(input.id) ??
    inferBrandFromUrl(input.url)
  );
}
