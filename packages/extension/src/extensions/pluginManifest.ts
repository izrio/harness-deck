/**
 * 开放声明式第三方插件清单（`halo-plugin.json`）校验、目录扫描、密钥模板解析与内置连接器模板（F9）。
 *
 * 安全原则：
 * - 插件 ID 严格限制为 `/^[a-z0-9][a-z0-9._-]{1,63}$/` 且禁止 `..` 与路径分隔符；
 * - 所有目录与清单文件均通过 `realpath` 校验必须位于插件根目录之内，防止符号链接越界读取；
 * - 权限最小化：声明 `panel` / `commands` / `secrets` / `mcpServers` / `iframe` 必须对应声明权限；
 * - `iframeUrl`、`homepage`、`openUrl` 与 HTTP/SSE MCP 端点仅允许 `http://` 或 `https://` 协议；
 * - 单个损坏或非法的插件不会影响其他插件加载。
 */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type {
  HaloPluginCategory,
  HaloPluginManifest,
  HaloPluginPermission,
  HaloPluginTemplateId,
} from '@harness-deck/shared';
import { z } from 'zod';

export const PLUGIN_MANIFEST_FILENAME = 'halo-plugin.json';

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/u;
const SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u;
const SECRET_TEMPLATE_PATTERN = /\$\{secret:([A-Za-z_][A-Za-z0-9_.-]*)\}/gu;
const MAX_MANIFEST_BYTES = 512 * 1024;

export const HALO_PLUGIN_PERMISSIONS = [
  'network',
  'mcp',
  'secrets',
  'commands',
  'sidebar',
] as const satisfies readonly HaloPluginPermission[];

export const HALO_PLUGIN_CATEGORIES = [
  'collab',
  'workflow',
  'quality',
  'devtools',
] as const satisfies readonly HaloPluginCategory[];

export type PluginDirectorySource = 'user' | 'workspace';

export interface LoadedPluginEntry {
  readonly source: PluginDirectorySource;
  readonly id: string;
  readonly dirPath: string;
  readonly manifestPath: string;
  readonly manifest?: HaloPluginManifest;
  readonly error?: string;
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_PATTERN.test(id) && !id.includes('..');
}

export function isValidSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

export function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\//iu.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isRealPathInside(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const haloPluginSecretSpecSchema = z.object({
  key: z
    .string()
    .regex(SECRET_KEY_PATTERN, 'Secret key must match /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/'),
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  required: z.boolean().optional(),
});

const haloPluginCommandSpecSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(500),
  prompt: z.string().min(1).max(20_000),
  hint: z.string().trim().max(200).optional(),
});

const haloPluginPanelActionSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    label: z.string().trim().min(1).max(120),
    kind: z.enum(['prompt', 'openUrl', 'command']),
    value: z.string().min(1).max(20_000),
  })
  .superRefine((action, ctx) => {
    if (action.kind === 'openUrl' && !isSafeHttpUrl(action.value)) {
      ctx.addIssue({
        code: 'custom',
        path: ['value'],
        message: 'Panel openUrl action must use http:// or https:// URL',
      });
    }
  });

const haloPluginPanelCardSchema = z.object({
  id: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().max(500).optional(),
  badge: z.string().trim().max(64).optional(),
  actions: z.array(haloPluginPanelActionSchema).max(20).optional(),
});

const haloPluginPanelSpecSchema = z.object({
  title: z.string().trim().min(1).max(120),
  icon: z.string().trim().min(1).max(64).optional(),
  mode: z.enum(['cards', 'iframe']),
  description: z.string().trim().max(1_000).optional(),
  cards: z.array(haloPluginPanelCardSchema).max(100).optional(),
  iframeUrl: z.string().trim().max(2_000).optional(),
});

const haloPluginMcpSpecSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    transport: z.enum(['stdio', 'http', 'sse']),
    command: z.string().trim().min(1).max(500).optional(),
    args: z.array(z.string().max(1_000)).max(64).optional(),
    env: z.record(z.string().min(1).max(120), z.string().max(4_000)).optional(),
    url: z.string().trim().max(2_000).optional(),
    headers: z.record(z.string().min(1).max(120), z.string().max(4_000)).optional(),
  })
  .superRefine((server, ctx) => {
    if (server.transport === 'stdio' && !server.command) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: 'stdio MCP server requires a non-empty command',
      });
    }
    if (server.transport === 'http' || server.transport === 'sse') {
      if (!server.url || !isSafeHttpUrl(server.url)) {
        ctx.addIssue({
          code: 'custom',
          path: ['url'],
          message: `${server.transport} MCP server requires an http:// or https:// url`,
        });
      }
    }
  });

export const haloPluginManifestSchema = z
  .object({
    id: z
      .string()
      .regex(PLUGIN_ID_PATTERN, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{1,63}$/')
      .refine((id) => !id.includes('..'), 'Plugin id must not contain ".."'),
    name: z.string().trim().min(1).max(120),
    version: z.string().trim().min(1).max(64),
    description: z.string().trim().min(1).max(4_000),
    category: z.enum(HALO_PLUGIN_CATEGORIES),
    author: z.string().trim().min(1).max(120).optional(),
    homepage: z
      .string()
      .trim()
      .max(2_000)
      .refine(isSafeHttpUrl, 'Homepage must use http:// or https:// URL')
      .optional(),
    permissions: z.array(z.enum(HALO_PLUGIN_PERMISSIONS)).max(32),
    secrets: z.array(haloPluginSecretSpecSchema).max(50).optional(),
    mcpServers: z.array(haloPluginMcpSpecSchema).max(20).optional(),
    commands: z.array(haloPluginCommandSpecSchema).max(100).optional(),
    panel: haloPluginPanelSpecSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const perms = new Set<HaloPluginPermission>(manifest.permissions);

    if (manifest.mcpServers?.length && !perms.has('mcp')) {
      ctx.addIssue({
        code: 'custom',
        path: ['permissions'],
        message: 'Declaring mcpServers requires the "mcp" permission',
      });
    }

    if (manifest.secrets?.length && !perms.has('secrets')) {
      ctx.addIssue({
        code: 'custom',
        path: ['permissions'],
        message: 'Declaring secrets requires the "secrets" permission',
      });
    }

    if (manifest.commands?.length && !perms.has('commands')) {
      ctx.addIssue({
        code: 'custom',
        path: ['permissions'],
        message: 'Declaring commands requires the "commands" permission',
      });
    }

    if (manifest.panel && !perms.has('sidebar')) {
      ctx.addIssue({
        code: 'custom',
        path: ['permissions'],
        message: 'Declaring panel requires the "sidebar" permission',
      });
    }

    if (manifest.panel?.mode === 'iframe') {
      if (!perms.has('network')) {
        ctx.addIssue({
          code: 'custom',
          path: ['permissions'],
          message: 'iframe panel requires the "network" permission',
        });
      }
      if (!manifest.panel.iframeUrl || !isSafeHttpUrl(manifest.panel.iframeUrl)) {
        ctx.addIssue({
          code: 'custom',
          path: ['panel', 'iframeUrl'],
          message: 'iframe panel requires an http:// or https:// iframeUrl',
        });
      }
    }

    if (manifest.secrets?.length) {
      const seenKeys = new Set<string>();
      for (let i = 0; i < manifest.secrets.length; i += 1) {
        const key = manifest.secrets[i]!.key;
        if (seenKeys.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: ['secrets', i, 'key'],
            message: `Duplicate secret key "${key}"`,
          });
        }
        seenKeys.add(key);
      }
    }
  });

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${path}${issue.message}`;
    })
    .join('; ');
}

function deduplicatePermissions(permissions: readonly HaloPluginPermission[]): readonly HaloPluginPermission[] {
  return [...new Set(permissions)];
}

export function parsePluginManifest(
  raw: unknown,
): { ok: true; manifest: HaloPluginManifest } | { ok: false; error: string } {
  const result = haloPluginManifestSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, error: formatZodError(result.error) };
  }
  const data = result.data;
  const manifest: HaloPluginManifest = {
    id: data.id,
    name: data.name,
    version: data.version,
    description: data.description,
    category: data.category,
    ...(data.author !== undefined ? { author: data.author } : {}),
    ...(data.homepage !== undefined ? { homepage: data.homepage } : {}),
    permissions: deduplicatePermissions(data.permissions),
    ...(data.secrets !== undefined
      ? {
          secrets: data.secrets.map((s) => ({
            key: s.key,
            label: s.label,
            ...(s.description !== undefined ? { description: s.description } : {}),
            ...(s.required !== undefined ? { required: s.required } : {}),
          })),
        }
      : {}),
    ...(data.mcpServers !== undefined
      ? {
          mcpServers: data.mcpServers.map((m) => ({
            name: m.name,
            transport: m.transport,
            ...(m.command !== undefined ? { command: m.command } : {}),
            ...(m.args !== undefined ? { args: m.args } : {}),
            ...(m.env !== undefined ? { env: m.env } : {}),
            ...(m.url !== undefined ? { url: m.url } : {}),
            ...(m.headers !== undefined ? { headers: m.headers } : {}),
          })),
        }
      : {}),
    ...(data.commands !== undefined
      ? {
          commands: data.commands.map((c) => ({
            name: c.name,
            description: c.description,
            prompt: c.prompt,
            ...(c.hint !== undefined ? { hint: c.hint } : {}),
          })),
        }
      : {}),
    ...(data.panel !== undefined
      ? {
          panel: {
            title: data.panel.title,
            ...(data.panel.icon !== undefined ? { icon: data.panel.icon } : {}),
            mode: data.panel.mode,
            ...(data.panel.description !== undefined ? { description: data.panel.description } : {}),
            ...(data.panel.cards !== undefined
              ? {
                  cards: data.panel.cards.map((card) => ({
                    id: card.id,
                    title: card.title,
                    ...(card.subtitle !== undefined ? { subtitle: card.subtitle } : {}),
                    ...(card.badge !== undefined ? { badge: card.badge } : {}),
                    ...(card.actions !== undefined ? { actions: card.actions } : {}),
                  })),
                }
              : {}),
            ...(data.panel.iframeUrl !== undefined ? { iframeUrl: data.panel.iframeUrl } : {}),
          },
        }
      : {}),
  };
  return { ok: true, manifest };
}

export function resolveSecretTemplates(
  record: Readonly<Record<string, string>> | undefined,
  secrets: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  if (!record) return undefined;
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    resolved[key] = value.replace(SECRET_TEMPLATE_PATTERN, (match, secretKey: string) =>
      Object.prototype.hasOwnProperty.call(secrets, secretKey) ? secrets[secretKey]! : match,
    );
  }
  return resolved;
}

function isEnoent(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === 'ENOENT');
}

export async function readAndParseManifestFile(
  manifestPath: string,
): Promise<{ ok: true; manifest: HaloPluginManifest } | { ok: false; error: string; rawId?: string }> {
  let info;
  try {
    info = await stat(manifestPath);
  } catch (err) {
    return { ok: false, error: `Unable to read manifest: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!info.isFile()) {
    return { ok: false, error: `${PLUGIN_MANIFEST_FILENAME} is not a regular file` };
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    return { ok: false, error: `${PLUGIN_MANIFEST_FILENAME} exceeds maximum size of ${MAX_MANIFEST_BYTES} bytes` };
  }

  let content: string;
  try {
    content = await readFile(manifestPath, 'utf8');
  } catch (err) {
    return { ok: false, error: `Unable to read manifest: ${err instanceof Error ? err.message : String(err)}` };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }

  const parsed = parsePluginManifest(raw);
  if (parsed.ok) return parsed;

  const maybeId =
    raw && typeof raw === 'object' && 'id' in raw && typeof (raw as { id?: unknown }).id === 'string'
      ? (raw as { id: string }).id
      : undefined;
  return {
    ok: false,
    error: parsed.error,
    ...(maybeId && isValidPluginId(maybeId) ? { rawId: maybeId } : {}),
  };
}

export async function scanPluginsDirectory(
  dirPath: string,
  source: PluginDirectorySource,
): Promise<LoadedPluginEntry[]> {
  let rootReal: string;
  try {
    rootReal = await realpath(dirPath);
    const rootStat = await stat(rootReal);
    if (!rootStat.isDirectory()) return [];
  } catch (err) {
    if (isEnoent(err)) return [];
    return [];
  }

  let entries;
  try {
    entries = await readdir(rootReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: LoadedPluginEntry[] = [];

  for (const dirent of entries) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
    const candidateDir = join(rootReal, dirent.name);
    const fallbackManifestPath = join(candidateDir, PLUGIN_MANIFEST_FILENAME);

    let entryReal: string;
    try {
      entryReal = await realpath(candidateDir);
    } catch {
      results.push({
        source,
        id: dirent.name,
        dirPath: candidateDir,
        manifestPath: fallbackManifestPath,
        error: `Plugin directory "${dirent.name}" could not be resolved`,
      });
      continue;
    }

    if (!isRealPathInside(rootReal, entryReal)) {
      results.push({
        source,
        id: dirent.name,
        dirPath: candidateDir,
        manifestPath: fallbackManifestPath,
        error: `Plugin directory "${dirent.name}" resolves outside plugins root`,
      });
      continue;
    }

    let entryStat;
    try {
      entryStat = await stat(entryReal);
    } catch {
      continue;
    }
    if (!entryStat.isDirectory()) continue;

    const candidateManifestPath = join(entryReal, PLUGIN_MANIFEST_FILENAME);
    let manifestReal: string;
    try {
      manifestReal = await realpath(candidateManifestPath);
    } catch (err) {
      if (isEnoent(err)) continue;
      results.push({
        source,
        id: dirent.name,
        dirPath: entryReal,
        manifestPath: candidateManifestPath,
        error: `Manifest "${PLUGIN_MANIFEST_FILENAME}" could not be resolved`,
      });
      continue;
    }

    if (!isRealPathInside(rootReal, manifestReal)) {
      results.push({
        source,
        id: dirent.name,
        dirPath: entryReal,
        manifestPath: candidateManifestPath,
        error: `Manifest "${PLUGIN_MANIFEST_FILENAME}" resolves outside plugins root`,
      });
      continue;
    }

    const parsed = await readAndParseManifestFile(manifestReal);
    if (parsed.ok) {
      results.push({
        source,
        id: parsed.manifest.id,
        dirPath: entryReal,
        manifestPath: manifestReal,
        manifest: parsed.manifest,
      });
    } else {
      results.push({
        source,
        id: parsed.rawId ?? dirent.name,
        dirPath: entryReal,
        manifestPath: manifestReal,
        error: parsed.error,
      });
    }
  }

  results.sort((a, b) => a.id.localeCompare(b.id));
  return results;
}

/** 内置可一键安装的第三方连接器模板（F9）。 */
export const PLUGIN_TEMPLATES: Readonly<Record<HaloPluginTemplateId, HaloPluginManifest>> = {
  linear: {
    id: 'connector.linear',
    name: 'Linear',
    version: '1.0.0',
    description:
      'Connect Linear issues, cycles, and workflows directly into Halo via MCP, slash commands, and quick action cards.',
    category: 'workflow',
    author: 'Halo',
    homepage: 'https://linear.app',
    permissions: ['network', 'mcp', 'secrets', 'commands', 'sidebar'],
    secrets: [
      {
        key: 'LINEAR_API_KEY',
        label: 'Linear API Key',
        description: 'Personal API key generated in Linear Settings > API.',
        required: true,
      },
    ],
    mcpServers: [
      {
        name: 'linear',
        transport: 'http',
        url: 'https://mcp.linear.app/sse',
        headers: {
          Authorization: 'Bearer ${secret:LINEAR_API_KEY}',
        },
      },
    ],
    commands: [
      {
        name: 'linear-triage',
        description: 'Triage my assigned Linear issues',
        prompt: 'List my open Linear issues grouped by priority and suggest what to tackle next.',
        hint: 'Optional team or cycle filter',
      },
      {
        name: 'linear-plan',
        description: 'Inspect a Linear issue and draft an implementation plan',
        prompt: 'Fetch the specified Linear issue and draft a concrete implementation plan against this repo.',
        hint: 'ENG-123',
      },
    ],
    panel: {
      title: 'Linear',
      icon: 'layers',
      mode: 'cards',
      description: 'Inspect cycles, triage assigned issues, and start fixing them from Halo.',
      cards: [
        {
          id: 'my-issues',
          title: 'Assigned Issues',
          subtitle: 'Summarize open Linear issues assigned to you and prioritize the next step.',
          badge: 'MCP',
          actions: [
            {
              id: 'triage-prompt',
              label: 'Triage Issues',
              kind: 'prompt',
              value: 'List my open Linear issues grouped by priority and recommend the next task.',
            },
            {
              id: 'open-linear',
              label: 'Open Linear',
              kind: 'openUrl',
              value: 'https://linear.app/my-issues',
            },
          ],
        },
        {
          id: 'current-cycle',
          title: 'Active Cycle',
          subtitle: 'Review blockers and status across the current team cycle.',
          badge: 'Workflow',
          actions: [
            {
              id: 'cycle-summary',
              label: 'Summarize Cycle',
              kind: 'command',
              value: '/linear-triage',
            },
          ],
        },
      ],
    },
  },
  'github-issues': {
    id: 'connector.github-issues',
    name: 'GitHub Issues',
    version: '1.0.0',
    description:
      'Sync GitHub Issues and bug triage workflows into Halo with MCP tools, slash commands, and quick action cards.',
    category: 'devtools',
    author: 'Halo',
    homepage: 'https://github.com',
    permissions: ['network', 'mcp', 'secrets', 'commands', 'sidebar'],
    secrets: [
      {
        key: 'GITHUB_TOKEN',
        label: 'GitHub Personal Access Token',
        description: 'Token with repository Issues read/write permission.',
        required: true,
      },
    ],
    mcpServers: [
      {
        name: 'github-issues',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: '${secret:GITHUB_TOKEN}',
        },
      },
    ],
    commands: [
      {
        name: 'gh-issues',
        description: 'List open GitHub issues for the current repository',
        prompt: 'Summarize open GitHub issues for this repository ordered by priority and recent activity.',
        hint: 'Optional label filter',
      },
      {
        name: 'gh-issue-plan',
        description: 'Analyze a GitHub issue and draft a fix plan',
        prompt: 'Read the specified GitHub issue, inspect relevant files in the workspace, and propose a fix plan.',
        hint: '#123',
      },
    ],
    panel: {
      title: 'GitHub Issues',
      icon: 'git-pull-request',
      mode: 'cards',
      description: 'Triage repository issues, inspect bug reports, and kick off fixes inside Halo.',
      cards: [
        {
          id: 'open-issues',
          title: 'Open Issues',
          subtitle: 'Pull open issues for the active repository and surface top blockers.',
          badge: 'MCP',
          actions: [
            {
              id: 'list-open-issues',
              label: 'Summarize Issues',
              kind: 'command',
              value: '/gh-issues',
            },
            {
              id: 'open-github',
              label: 'Open GitHub',
              kind: 'openUrl',
              value: 'https://github.com/issues',
            },
          ],
        },
        {
          id: 'bug-triage',
          title: 'Bug Triage',
          subtitle: 'Group recent bug-labeled issues and identify quick wins.',
          badge: 'Triage',
          actions: [
            {
              id: 'triage-bugs',
              label: 'Find Quick Wins',
              kind: 'prompt',
              value: 'List open GitHub issues labeled bug and highlight the easiest high-impact fixes.',
            },
          ],
        },
      ],
    },
  },
};
