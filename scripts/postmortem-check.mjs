#!/usr/bin/env node
/**
 * 事故复盘回归检查脚本（zero-dependency ESM）。
 *
 * - 扫描 `docs/postmortem/*.md`（排除 README.md / TEMPLATE.md），解析 YAML frontmatter。
 * - 支持 `--staged` / `--diff <ref>` / `--files <a,b>` / `--json` / `--strict`。
 * - 默认模式输出易读报告或 JSON 并 exit 0；`--strict` 在命中 antiPatterns 时 exit 1。
 * - 同时导出纯函数供单元测试直接导入。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EXCLUDED_DOC_NAMES = new Set(['readme.md', 'template.md']);
const COMMENT_LINE_RE = /^(?:\/\/|#(?:\s|!|$)|\/\*|\*|<!--|--(?:\s|$))/u;

/** 归一化仓库相对路径为 POSIX 形式。 */
function normalizePath(filePath) {
  return String(filePath ?? '')
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\/+/u, '')
    .replace(/\/+/gu, '/');
}

/** 解码 YAML 标量字符串（支持双引号、单引号与裸值）。 */
function decodeYamlScalar(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    const inner = value.slice(1, -1);
    return inner.replace(/\\(["\\nrt])/gu, (_, ch) => {
      switch (ch) {
        case '"':
          return '"';
        case '\\':
          return '\\';
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        default:
          return ch;
      }
    });
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/gu, "'");
  }
  return value;
}

/** 解析 YAML 行内数组 `[a, b]`。 */
function parseInlineYamlArray(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (quote === '"' && ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          current += "'";
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      const decoded = decodeYamlScalar(current);
      if (decoded) items.push(decoded);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = decodeYamlScalar(current);
  if (tail) items.push(tail);
  return items;
}

/**
 * 解析单篇复盘文档的 frontmatter 元数据。
 * @param {string} content
 * @param {string} [filePath]
 */
export function parsePostmortemFile(content, filePath = '') {
  const text = String(content ?? '').replace(/^\uFEFF/u, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!match) return null;

  const lines = match[1].split(/\r?\n/u);
  const meta = {
    id: '',
    title: '',
    severity: 'P1',
    paths: [],
    antiPatterns: [],
    file: normalizePath(filePath),
  };

  let currentArrayKey = null;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (currentArrayKey && /^-\s*/u.test(trimmed)) {
      const itemRaw = trimmed.replace(/^-\s*/u, '');
      const decoded = decodeYamlScalar(itemRaw);
      if (decoded) meta[currentArrayKey].push(decoded);
      continue;
    }

    const kvMatch = rawLine.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/u);
    if (!kvMatch) {
      currentArrayKey = null;
      continue;
    }

    const [, key, rawValue] = kvMatch;
    const value = rawValue.trim();
    if (key === 'paths' || key === 'antiPatterns') {
      if (!value) {
        currentArrayKey = key;
        meta[key] = [];
      } else {
        const inline = parseInlineYamlArray(value);
        meta[key] = inline ?? [decodeYamlScalar(value)].filter(Boolean);
        currentArrayKey = null;
      }
      continue;
    }

    currentArrayKey = null;
    if (key === 'id' || key === 'title' || key === 'severity' || key === 'date') {
      meta[key] = decodeYamlScalar(value);
    }
  }

  if (!meta.id && !meta.title) return null;
  meta.paths = meta.paths.map((p) => normalizePath(p)).filter(Boolean);
  return meta;
}

/**
 * 加载目录下所有复盘文档（排除 README.md 与 TEMPLATE.md）。
 * @param {string} postmortemDir
 */
export function loadPostmortems(postmortemDir) {
  if (!existsSync(postmortemDir)) return [];
  const entries = readdirSync(postmortemDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .filter((entry) => !EXCLUDED_DOC_NAMES.has(entry.name.toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));

  const results = [];
  for (const entry of entries) {
    const absPath = resolve(postmortemDir, entry.name);
    const content = readFileSync(absPath, 'utf8');
    const relPath = normalizePath(`docs/postmortem/${entry.name}`);
    const parsed = parsePostmortemFile(content, relPath);
    if (parsed) results.push(parsed);
  }
  return results;
}

/** 将简化的 glob 模式转换为 RegExp。 */
function globToRegExp(pattern) {
  let regexStr = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regexStr += '(?:.*/)?';
          i += 2;
        } else {
          regexStr += '.*';
          i += 1;
        }
      } else {
        regexStr += '[^/]*';
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
    } else if (/[.+^${}()|[\]\\]/u.test(ch)) {
      regexStr += `\\${ch}`;
    } else {
      regexStr += ch;
    }
  }
  regexStr += '$';
  return new RegExp(regexStr, 'u');
}

/** 判断文件路径是否匹配复盘声明的 glob 或前缀。 */
function matchesPathPattern(filePath, rawPattern) {
  const file = normalizePath(filePath);
  const pattern = normalizePath(rawPattern);
  if (!file || !pattern) return false;
  if (file === pattern) return true;
  if (pattern.endsWith('/')) return file.startsWith(pattern);
  if (!/[*?]/u.test(pattern)) {
    return file.startsWith(`${pattern}/`);
  }
  return globToRegExp(pattern).test(file);
}

function isPostmortemDocPath(filePath) {
  const normalized = normalizePath(filePath);
  return normalized.startsWith('docs/postmortem/') || normalized.includes('/docs/postmortem/');
}

/**
 * 匹配与变更文件相关的复盘文档。
 * @param {string[]} files
 * @param {Array<{ id: string, title: string, severity: string, paths: string[], antiPatterns: string[], file: string }>} postmortems
 */
export function matchPostmortemsForFiles(files, postmortems) {
  const normalizedFiles = [...new Set(files.map(normalizePath).filter(Boolean))].filter(
    (file) => !isPostmortemDocPath(file),
  );
  const matched = [];
  for (const pm of postmortems) {
    const matchedFiles = normalizedFiles.filter((file) =>
      pm.paths.some((pattern) => matchesPathPattern(file, pattern)),
    );
    if (matchedFiles.length > 0) {
      matched.push({ postmortem: pm, matchedFiles });
    }
  }
  return matched;
}

/**
 * 扫描单个文件内容是否命中匹配复盘的 `antiPatterns`。
 * 自动跳过 `docs/postmortem/` 自身、注释行、含 `postmortem-ignore` 的行，并对非法正则安全捕获。
 * @param {string} filePath
 * @param {string} content
 * @param {Array<{ id: string, title: string, severity: string, paths: string[], antiPatterns: string[], file: string }>} postmortems
 */
export function scanFileForAntiPatterns(filePath, content, postmortems) {
  const normalizedFile = normalizePath(filePath);
  if (!normalizedFile || isPostmortemDocPath(normalizedFile)) {
    return [];
  }

  const applicable = postmortems.filter((pm) =>
    pm.paths.some((pattern) => matchesPathPattern(normalizedFile, pattern)),
  );
  if (applicable.length === 0) return [];

  const compiledRules = [];
  for (const pm of applicable) {
    for (const pattern of pm.antiPatterns ?? []) {
      if (typeof pattern !== 'string' || !pattern.trim()) continue;
      try {
        compiledRules.push({ pm, pattern, regex: new RegExp(pattern, 'u') });
      } catch {
        // 安全忽略非法正则，避免中断检查流程
      }
    }
  }
  if (compiledRules.length === 0) return [];

  const hits = [];
  const lines = String(content ?? '').split(/\r?\n/u);
  let inBlockComment = false;
  let inHtmlComment = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (inHtmlComment) {
      if (trimmed.includes('-->')) inHtmlComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inHtmlComment = true;
      continue;
    }
    if (!trimmed || COMMENT_LINE_RE.test(trimmed)) continue;
    if (line.includes('postmortem-ignore')) continue;

    for (const rule of compiledRules) {
      if (rule.regex.test(line)) {
        hits.push({
          postmortemId: rule.pm.id,
          title: rule.pm.title,
          severity: rule.pm.severity,
          file: normalizedFile,
          line: idx + 1,
          pattern: rule.pattern,
          snippet: trimmed.slice(0, 200),
        });
      }
    }
  }

  return hits;
}

/**
 * 执行完整的复盘匹配与反模式扫描。
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @param {string} [options.postmortemDir]
 * @param {string[]} [options.files]
 * @param {boolean} [options.strict]
 */
export function runPostmortemCheck(options = {}) {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const postmortemDir = resolve(options.postmortemDir ?? resolve(rootDir, 'docs', 'postmortem'));
  const strict = Boolean(options.strict);
  const rawFiles = Array.isArray(options.files) ? options.files : [];

  const checkedFiles = [...new Set(rawFiles.map((f) => {
    if (isAbsolute(f)) {
      return normalizePath(relative(rootDir, f));
    }
    return normalizePath(f);
  }).filter(Boolean))];

  const postmortems = loadPostmortems(postmortemDir);
  const matched = matchPostmortemsForFiles(checkedFiles, postmortems);
  const hits = [];
  const warnings = [];

  for (const pm of postmortems) {
    for (const pattern of pm.antiPatterns ?? []) {
      try {
        new RegExp(pattern, 'u');
      } catch (err) {
        warnings.push(`复盘 ${pm.id || pm.file} 包含非法正则: ${String(pattern)} (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }

  for (const file of checkedFiles) {
    if (isPostmortemDocPath(file)) continue;
    const absPath = resolve(rootDir, file);
    if (!existsSync(absPath)) continue;
    let content;
    try {
      content = readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }
    hits.push(...scanFileForAntiPatterns(file, content, postmortems));
  }

  const ok = !strict || hits.length === 0;
  return {
    ok,
    strict,
    postmortemCount: postmortems.length,
    postmortems: postmortems.map((pm) => ({
      id: pm.id,
      title: pm.title,
      severity: pm.severity,
      file: pm.file,
      paths: pm.paths,
      antiPatternCount: pm.antiPatterns.length,
    })),
    checkedFiles,
    matched: matched.map(({ postmortem, matchedFiles }) => ({
      id: postmortem.id,
      title: postmortem.title,
      severity: postmortem.severity,
      file: postmortem.file,
      matchedFiles,
    })),
    hits,
    warnings,
  };
}

function getGitFiles(args, rootDir) {
  const result = spawnSync('git', args, { cwd: rootDir, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败：${(result.stderr || '').trim()}`);
  }
  return result.stdout.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
}

function parseCliArgs(argv) {
  const parsed = {
    staged: false,
    diffRef: null,
    files: [],
    json: false,
    strict: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--staged') {
      parsed.staged = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--strict') {
      parsed.strict = true;
    } else if (arg === '--diff' && argv[i + 1]) {
      parsed.diffRef = argv[++i];
    } else if (arg.startsWith('--diff=')) {
      parsed.diffRef = arg.slice('--diff='.length);
    } else if (arg === '--files' && argv[i + 1]) {
      parsed.files.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--files=')) {
      parsed.files.push(...arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean));
    }
  }
  return parsed;
}

function formatTextReport(report) {
  const lines = [];
  lines.push(`已加载 ${report.postmortemCount} 篇复盘，检查 ${report.checkedFiles.length} 个文件。`);

  if (report.warnings.length > 0) {
    lines.push('\n警告：');
    for (const warning of report.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  if (report.matched.length > 0) {
    lines.push('\n命中的相关复盘：');
    for (const item of report.matched) {
      lines.push(`  - [${item.severity}] ${item.id} ${item.title} (${item.file})`);
      for (const file of item.matchedFiles) {
        lines.push(`      · ${file}`);
      }
    }
  }

  if (report.hits.length > 0) {
    lines.push(`\n命中 ${report.hits.length} 条反模式（antiPatterns）：`);
    for (const hit of report.hits) {
      lines.push(
        `  - [${hit.severity}] ${hit.postmortemId} ${hit.file}:${hit.line} 匹配 /${hit.pattern}/ -> ${hit.snippet}`,
      );
    }
  } else if (report.checkedFiles.length > 0) {
    lines.push('\n未命中任何复盘反模式。');
  }

  return lines.join('\n');
}

function main() {
  const rootDir = process.cwd();
  const args = parseCliArgs(process.argv.slice(2));
  const files = [...args.files];

  if (args.staged) {
    files.push(...getGitFiles(['diff', '--cached', '--name-only', '--diff-filter=ACMR'], rootDir));
  }
  if (args.diffRef) {
    files.push(...getGitFiles(['diff', '--name-only', '--diff-filter=ACMR', args.diffRef], rootDir));
  }

  const report = runPostmortemCheck({
    rootDir,
    files,
    strict: args.strict,
  });

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }

  process.exit(report.ok ? 0 : 1);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main();
}
