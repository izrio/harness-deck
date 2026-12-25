/**
 * 工具调用怎么显示成一行（两种底层共用）：按工具名归类（命令、修改、浏览、子代理、其他），从参数里取最能说明这次调用的一项做摘要。
 * 纯函数，只看工具名和参数，不涉及任何底层的协议。
 */
import { fileURLToPath } from 'node:url';
import { joinLabel, splitLabel, type Item } from '@harness-deck/shared';
import { t } from '../i18n.ts';
import { displayPath } from './paths.ts';
import { canonicalTool } from './toolNames.ts';

const COMMAND_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'shell']);
const EDIT_TOOLS = new Set(['edit', 'write', 'multi_edit', 'apply_patch', 'notebook_edit']);
const EXPLORE_TOOLS = new Set(['read', 'read_image', 'glob', 'grep', 'ls', 'list']);

/** 按工具类型渲染；带前缀或别名的工具（`ops_grep`、`read_files`）按归一后的名字判断。 */
export function toolVariant(tool: string): 'command' | 'edit' | 'explore' | 'subagent' | 'generic' {
  const name = canonicalTool(tool);
  if (name === 'subagent') return 'subagent';
  if (COMMAND_TOOLS.has(name)) return 'command';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (EXPLORE_TOOLS.has(name)) return 'explore';
  return 'generic';
}

/** 工具参数是 JSON 字符串；不是合法 JSON 时当作没有参数。 */
export function parseArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== 'string') return {};
  return tryParseJsonObject(raw) ?? {};
}

/** 快速尝试把完整 JSON 对象文本解析为键值表；流式半截片段直接跳过不抛异常。 */
export function tryParseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 把 `file://` URI 归一为本地路径；非 file URI 原样返回。 */
export function normalizeFilePathValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('file://')) return trimmed;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return trimmed;
  }
}

/** 表示目标文件的参数名（各家工具叫法不同）。 */
export const FILE_KEYS = [
  'file_path',
  'filePath',
  'FilePath',
  'notebook_path',
  'NotebookPath',
  'file',
  'filename',
  'fileName',
  'FileName',
  'target_file',
  'targetFile',
  'TargetFile',
  'target_path',
  'targetPath',
  'TargetPath',
  'filepath',
  'Path',
  'AbsolutePath',
  'absolute_path',
  'absolutePath',
] as const;

/** 从工具执行结果元数据中兜底提取文件路径（如 Claude Read 的 `tool_use_result.file.filePath`）。 */
export function extractFilePathFromResult(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const direct = stringArg(obj, ...FILE_KEYS, 'path');
  if (direct) return normalizeFilePathValue(direct);
  const fileObj = obj.file && typeof obj.file === 'object' && !Array.isArray(obj.file)
    ? (obj.file as Record<string, unknown>)
    : undefined;
  if (fileObj) {
    const nested = stringArg(fileObj, ...FILE_KEYS, 'path');
    if (nested) return normalizeFilePathValue(nested);
  }
  return undefined;
}

/** 字符串数组参数；元素也可以是带 path 的对象。 */
export function stringList(args: Readonly<Record<string, unknown>>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = args[key];
    if (!Array.isArray(value)) continue;
    const list = value
      .map((item) => (typeof item === 'string' ? item : item && typeof item === 'object' ? (item as { path?: unknown; file_path?: unknown }).path ?? (item as { file_path?: unknown }).file_path : undefined))
      .filter((item): item is string => typeof item === 'string' && item.trim() !== '');
    if (list.length) return list;
  }
  return [];
}

export function stringArg(args: Readonly<Record<string, unknown>>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** 工具调用的一行摘要：取最能说明这次调用的参数。 */
export function activityLabel(tool: string, rawArguments: unknown, workspacePath?: string): string {
  const args = parseArguments(rawArguments);
  const pick = (...keys: string[]): string | undefined => stringArg(args, ...keys);
  const kind = canonicalTool(tool);
  // 优先级：命令 > 目标文件 > 搜索词 / URL > 目录 > 描述
  if (kind === 'exit_plan_mode') {
    const plan = typeof args.plan === 'string' ? args.plan : '';
    const heading = /^#{1,6}\s+(.+?)\s*$/mu.exec(plan)?.[1];
    return joinLabel(t('plan.label'), heading ?? t('plan.untitled'));
  }
  if (kind === 'ask_user_question') {
    const first = (args.questions as { question?: unknown }[] | undefined)?.[0]?.question;
    return typeof first === 'string' ? joinLabel(t('question.label'), firstLine(first)) : t('question.label');
  }
  const command = pick('command', 'CommandLine', 'command_line', 'cmd', 'script');
  if (command) return joinLabel(tool, firstLine(command));
  const file = pick(...FILE_KEYS);
  if (file) return joinLabel(tool, displayPath(normalizeFilePathValue(file), workspacePath));
  const fileUri = pick('file_uri', 'fileUri', 'uri', 'Uri');
  if (fileUri?.startsWith('file://')) return joinLabel(tool, displayPath(normalizeFilePathValue(fileUri), workspacePath));
  // 一次读多个文件的工具（read_files）：第一个文件 + 其余数量
  const files = stringList(args, 'paths', 'files', 'file_paths', 'filePaths');
  if (files.length) return joinLabel(tool, `${displayPath(normalizeFilePathValue(files[0]!), workspacePath)}${files.length > 1 ? ` +${files.length - 1}` : ''}`);
  const target = pick('pattern', 'query', 'url');
  if (target) return joinLabel(tool, firstLine(target));
  const path = pick('path');
  if (path) return joinLabel(tool, displayPath(normalizeFilePathValue(path), workspacePath));
  const other = pick('description', 'prompt', 'name');
  if (other) return joinLabel(tool, firstLine(other));
  return tool;
}

export function firstLine(text: string): string {
  const line = text.split('\n', 1)[0] ?? '';
  return line.length < text.length ? `${line} …` : line;
}

type ExploreItem = Extract<Item, { kind: 'explore' }>;

/** 合并只读操作的摘要：「读取 2 个文件，搜索 1 次，列出 1 个目录」（dsh 与 ACP 共用）。 */
export function summarizeExplore(group: ExploreItem): ExploreItem {
  let reads = 0;
  let searches = 0;
  let lists = 0;
  for (const entry of group.entries) {
    const rawName = splitLabel(entry.label).name;
    const tool = canonicalTool(rawName);
    if (tool === 'read' || tool === 'read_image' || /read|cat|view/iu.test(rawName)) reads++;
    else if (tool === 'ls' || tool === 'list' || /^list[_-]?dir/iu.test(rawName)) lists++;
    else searches++;
  }
  const parts = [
    reads ? t('explore.reads', reads) : '',
    searches ? t('explore.searches', searches) : '',
    lists ? t('explore.lists', lists) : '',
  ].filter(Boolean);
  const statuses = group.entries.map((e) => e.status);
  const status = statuses.includes('running') ? 'running' : statuses.every((s) => s === 'error') ? 'error' : 'ok';
  return { ...group, summary: parts.join(t('explore.separator')), status };
}
