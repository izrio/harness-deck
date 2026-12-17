import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARTIFACT_TRASH_TTL_MS,
  ArtifactLibrary,
  artifactTitleFromPath,
  classifyArtifactFile,
  eraseArtifactRecord,
  extractTextSnippet,
  markArtifactSeenRecord,
  mergeScannedArtifacts,
  parseStoredArtifactData,
  renameArtifactRecord,
  restoreArtifactRecord,
  softDeleteArtifactRecord,
  type ScannedArtifactFile,
  type StoredArtifactRecord,
} from '../src/hub/ArtifactLibrary.ts';

class MemoryStore {
  private readonly map = new Map<string, unknown>();
  get<T>(key: string): T | undefined {
    return this.map.get(key) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.map.set(key, value);
  }
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function scanned(path: string, overrides: Partial<ScannedArtifactFile> = {}): ScannedArtifactFile {
  return {
    path,
    relativePath: path.split('/').slice(1).join('/'),
    projectPath: '/repo/demo',
    kind: 'document',
    format: 'md',
    size: 100,
    mtimeMs: 1_000,
    createdAt: 900,
    ...overrides,
  };
}

describe('产物库纯逻辑（ArtifactLibrary）', () => {
  it('按扩展名识别五种产物类型与标题', () => {
    expect(classifyArtifactFile('/a/report.md')).toEqual({ kind: 'document', format: 'md' });
    expect(classifyArtifactFile('/a/deck.pptx')).toEqual({ kind: 'slides', format: 'pptx' });
    expect(classifyArtifactFile('/a/page.html')).toEqual({ kind: 'web', format: 'html' });
    expect(classifyArtifactFile('/a/diagram.svg')).toEqual({ kind: 'canvas', format: 'svg' });
    expect(classifyArtifactFile('/a/data.csv')).toEqual({ kind: 'sheet', format: 'csv' });
    expect(classifyArtifactFile('/a/image.png')).toBeUndefined();
    expect(artifactTitleFromPath('/a/report.final.md')).toBe('report.final');
  });

  it('解析持久化数据时丢弃非法条目并按 30 天清理软删除记录', () => {
    const now = 100 * ARTIFACT_TRASH_TTL_MS;
    const parsed = parseStoredArtifactData(
      {
        records: [
          {
            id: 'live',
            title: '规格说明',
            kind: 'document',
            format: 'md',
            path: '/repo/a/spec.md',
            relativePath: 'spec.md',
            projectPath: '/repo/a',
            origin: 'workspace',
            size: 12,
            version: 2,
            createdAt: 10,
            updatedAt: 20,
            seenAt: 15,
            mtimeMs: 20,
          },
          { id: 'expired', kind: 'document', path: '/repo/a/old.md', deletedAt: now - ARTIFACT_TRASH_TTL_MS - 1 },
          { id: 'bad', kind: 'unknown', path: '/repo/a/x' },
          { id: 'missing-path', kind: 'document' },
        ],
        dismissed: [{ path: '/repo/a/x.md', mtimeMs: 5 }, { nope: true }],
      },
      now,
    );
    expect(parsed.records.map((r) => r.id)).toEqual(['live']);
    expect(parsed.records[0]?.title).toBe('规格说明');
    expect(parsed.records[0]?.seenAt).toBe(15);
    expect(parsed.dismissed).toEqual([{ path: '/repo/a/x.md', mtimeMs: 5 }]);
  });

  it('合并扫描结果时保留重命名/已读/软删除状态并检测文件变化递增版本', () => {
    const base: StoredArtifactRecord[] = [
      {
        id: 'r1',
        title: '自定义标题',
        kind: 'document',
        format: 'md',
        path: '/repo/demo/spec.md',
        relativePath: 'spec.md',
        projectPath: '/repo/demo',
        origin: 'workspace',
        size: 100,
        version: 1,
        createdAt: 900,
        updatedAt: 1_000,
        seenAt: 1_000,
        mtimeMs: 1_000,
      },
      {
        id: 'gone',
        title: '已删除文件',
        kind: 'document',
        format: 'md',
        path: '/repo/demo/gone.md',
        relativePath: 'gone.md',
        projectPath: '/repo/demo',
        origin: 'workspace',
        size: 10,
        version: 1,
        createdAt: 100,
        updatedAt: 100,
        seenAt: 100,
        mtimeMs: 100,
      },
      {
        id: 'dismissed',
        title: '永久删除',
        kind: 'document',
        format: 'md',
        path: '/repo/demo/hidden.md',
        relativePath: 'hidden.md',
        projectPath: '/repo/demo',
        origin: 'workspace',
        size: 10,
        version: 1,
        createdAt: 100,
        updatedAt: 100,
        seenAt: 100,
        mtimeMs: 100,
      },
      {
        id: 'imported',
        title: '导入文档',
        kind: 'document',
        format: 'md',
        path: '/storage/imported/i1/doc.md',
        relativePath: 'doc.md',
        projectPath: '/repo/demo',
        origin: 'imported',
        size: 20,
        version: 1,
        createdAt: 300,
        updatedAt: 300,
        seenAt: 300,
        mtimeMs: 300,
      },
    ];

    const merged = mergeScannedArtifacts(
      base,
      [
        scanned('/repo/demo/spec.md', { mtimeMs: 2_000, size: 140 }),
        scanned('/repo/demo/plan.html', { relativePath: 'plan.html', kind: 'web', format: 'html', mtimeMs: 1_800 }),
        scanned('/repo/demo/hidden.md', { mtimeMs: 999 }),
      ],
      [{ path: '/repo/demo/hidden.md', mtimeMs: 1_000 }],
      5_000,
    );

    const spec = merged.find((r) => r.path === '/repo/demo/spec.md')!;
    expect(spec.id).toBe('r1');
    expect(spec.title).toBe('自定义标题');
    expect(spec.version).toBe(2);
    expect(spec.updatedAt).toBeGreaterThan(spec.seenAt ?? 0);
    expect(merged.find((r) => r.path === '/repo/demo/plan.html')?.title).toBe('plan');
    expect(merged.find((r) => r.path === '/repo/demo/gone.md')).toBeUndefined();
    expect(merged.find((r) => r.path === '/repo/demo/hidden.md')).toBeUndefined();
    expect(merged.find((r) => r.id === 'imported')).toBeTruthy();

    // 文件在永久删除后再次被修改则重新收录
    const readded = mergeScannedArtifacts(
      merged,
      [scanned('/repo/demo/spec.md', { mtimeMs: 2_000, size: 140 }), scanned('/repo/demo/hidden.md', { mtimeMs: 2_000 })],
      [{ path: '/repo/demo/hidden.md', mtimeMs: 1_000 }],
      5_000,
    );
    expect(readded.find((r) => r.path === '/repo/demo/hidden.md')).toBeTruthy();
  });

  it('重命名 / 已读 / 软删除 / 恢复 / 永久删除变换互不干扰', () => {
    const record: StoredArtifactRecord = {
      id: 'a1',
      title: '旧名称',
      kind: 'document',
      format: 'md',
      path: '/repo/a/a.md',
      relativePath: 'a.md',
      projectPath: '/repo/a',
      origin: 'workspace',
      size: 1,
      version: 1,
      createdAt: 10,
      updatedAt: 20,
      seenAt: 10,
      mtimeMs: 20,
    };
    let records = renameArtifactRecord([record], 'a1', '新名称');
    expect(records[0]?.title).toBe('新名称');
    records = markArtifactSeenRecord(records, 'a1');
    expect(records[0]?.seenAt).toBe(20);
    records = softDeleteArtifactRecord(records, 'a1', 30);
    expect(records[0]?.deletedAt).toBe(30);
    records = restoreArtifactRecord(records, 'a1');
    expect(records[0]?.deletedAt).toBeUndefined();
    expect(eraseArtifactRecord(records, 'a1')).toEqual([]);
  });
});

describe('产物库宿主集成（扫描 / 预览 / 导入 / 删除）', () => {
  it('扫描项目产物、排除依赖目录、检测变更并支持回收站与导入复制', async () => {
    const project = await makeTempDir('halo-artifact-project-');
    const storage = await makeTempDir('halo-artifact-storage-');
    const outside = await makeTempDir('halo-artifact-outside-');
    await mkdir(join(project, 'docs'), { recursive: true });
    await mkdir(join(project, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(project, 'docs', 'report.md'), '# 报告\n\n第一版内容\n');
    await writeFile(join(project, 'docs', 'page.html'), '<h1>Hello</h1>');
    await writeFile(join(project, 'docs', 'data.csv'), 'name,value\nA,1\nB,2\n');
    await writeFile(join(project, 'docs', 'deck.pptx'), 'fake pptx bytes');
    await writeFile(join(project, 'node_modules', 'pkg', 'ignored.md'), '# ignored');

    const store = new MemoryStore();
    const artifactsDir = join(storage, 'artifacts');
    let now = Date.now();
    const library = new ArtifactLibrary({
      globalState: store,
      getKnownProjectPaths: () => [project],
      now: () => now,
      artifactsDir,
    });

    await library.refresh();
    const state = library.listState();
    expect(state.artifacts.map((a) => a.relativePath).sort()).toEqual([
      'docs/data.csv',
      'docs/deck.pptx',
      'docs/page.html',
      'docs/report.md',
    ]);
    const report = state.artifacts.find((a) => a.relativePath === 'docs/report.md')!;
    expect(report.kind).toBe('document');
    expect(report.title).toBe('report');
    expect(report.projectName).toBe(project.split('/').pop());
    expect(report.version).toBe(1);

    // Markdown / HTML / CSV / 二进制预览
    const mdPreview = await library.readPreview(report.id, 1);
    expect(mdPreview.previewKind).toBe('markdown');
    expect(mdPreview.content).toContain('第一版内容');
    const html = state.artifacts.find((a) => a.relativePath === 'docs/page.html')!;
    expect((await library.readPreview(html.id, 2)).previewKind).toBe('html');
    const csv = state.artifacts.find((a) => a.relativePath === 'docs/data.csv')!;
    expect((await library.readPreview(csv.id, 3)).previewKind).toBe('csv');
    const deck = state.artifacts.find((a) => a.relativePath === 'docs/deck.pptx')!;
    expect((await library.readPreview(deck.id, 4)).previewKind).toBe('unsupported');

    // 修改文件后刷新：版本递增且标记为上次打开后有改动
    await writeFile(join(project, 'docs', 'report.md'), '# 报告\n\n第二版内容\n');
    const future = new Date(Date.now() + 5_000);
    await utimes(join(project, 'docs', 'report.md'), future, future);
    now += 10_000;
    await library.refresh();
    const updated = library.listState().artifacts.find((a) => a.id === report.id)!;
    expect(updated.version).toBe(2);
    expect(updated.updatedAt).toBeGreaterThan(updated.seenAt ?? 0);
    expect((await library.readPreview(report.id, 5)).content).toContain('第二版内容');

    await library.markSeen(report.id);
    expect(library.listState().artifacts.find((a) => a.id === report.id)?.seenAt).toBe(updated.updatedAt);

    // 软删除 -> 回收站 -> 恢复 -> 永久删除，永久删除后扫描不重新收录
    await library.softDelete(report.id);
    expect(library.listState().artifacts.find((a) => a.id === report.id)).toBeUndefined();
    expect(library.listState().deletedArtifacts.map((a) => a.id)).toContain(report.id);
    await library.restore(report.id);
    expect(library.listState().artifacts.map((a) => a.id)).toContain(report.id);
    await library.softDelete(report.id);
    await library.erase(report.id);
    expect(library.listState().deletedArtifacts.map((a) => a.id)).not.toContain(report.id);
    await library.refresh();
    expect(library.listState().artifacts.map((a) => a.id)).not.toContain(report.id);

    // 导入外部文件会复制到扩展存储且不修改原文件
    await writeFile(join(outside, 'notes.md'), '# Notes\n');
    const importResult = await library.importPaths([join(outside, 'notes.md')], project);
    expect(importResult.imported).toBe(1);
    const imported = library.listState().artifacts.find((a) => a.origin === 'imported')!;
    expect(imported.title).toBe('notes');
    expect(imported.path.startsWith(artifactsDir)).toBe(true);
    expect(imported.path).not.toBe(join(outside, 'notes.md'));
    expect(await readFile(imported.path, 'utf8')).toBe('# Notes\n');
    expect(await readFile(join(outside, 'notes.md'), 'utf8')).toBe('# Notes\n');

    // 导入文件夹：递归扫描并复制受支持的产物文件
    const importFolder = await makeTempDir('halo-artifact-folder-');
    await mkdir(join(importFolder, 'nested'), { recursive: true });
    await writeFile(join(importFolder, 'nested', 'slides.md'), '# Slides');
    await writeFile(join(importFolder, 'nested', 'ignore.txt.bak'), 'ignored');
    const folderResult = await library.importDirectory(importFolder, project);
    expect(folderResult.imported).toBe(1);

    // 清空回收站
    await library.softDelete(imported.id);
    expect(await library.emptyTrash()).toBe(1);
    expect(library.listState().deletedArtifacts).toEqual([]);
  });

  it('扫描提取文档/表格摘要与安全 SVG 缩略图，并支持批量软删除、批量恢复与批量永久删除', async () => {
    const project = await makeTempDir('halo-artifact-batch-');
    await writeFile(join(project, 'spec.md'), '---\ntitle: Spec\n---\n# 架构设计\n\n核心流程说明\n');
    await writeFile(join(project, 'metrics.csv'), '指标,数值\nQPS,1200\n延迟,12ms\n');
    await writeFile(join(project, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>');
    await writeFile(join(project, 'unsafe.svg'), '<svg><script>alert(1)</script></svg>');

    expect(extractTextSnippet('<html><head><title>落地页</title></head><body><h1>欢迎</h1></body></html>', 'html')).toBe('落地页\n欢迎');
    expect(
      extractTextSnippet(
        '<p align="center"><img src="logo.png" width="72" /></p>\n<h1 align="center">Halo</h1>\n<p align="center">编程代理工作台</p>\n',
        'md',
      ),
    ).toBe('Halo\n编程代理工作台');

    const store = new MemoryStore();
    const library = new ArtifactLibrary({
      globalState: store,
      getKnownProjectPaths: () => [project],
      now: () => 1_700_000_000_000,
    });
    await library.refresh();
    const items = library.listState().artifacts;
    const spec = items.find((a) => a.relativePath === 'spec.md')!;
    const metrics = items.find((a) => a.relativePath === 'metrics.csv')!;
    const icon = items.find((a) => a.relativePath === 'icon.svg')!;
    const unsafe = items.find((a) => a.relativePath === 'unsafe.svg')!;

    expect(spec.snippet).toContain('架构设计');
    expect(spec.snippet).toContain('核心流程说明');
    expect(metrics.snippet).toContain('指标,数值');
    expect(icon.thumbnailDataUrl?.startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(unsafe.thumbnailDataUrl).toBeUndefined();

    // 批量软删除 -> 批量恢复 -> 批量永久删除
    expect(await library.softDeleteMany([spec.id, metrics.id])).toBe(2);
    expect(library.listState().deletedArtifacts.map((a) => a.id).sort()).toEqual([spec.id, metrics.id].sort());
    expect(await library.restoreMany([spec.id, metrics.id])).toBe(2);
    expect(library.listState().deletedArtifacts).toHaveLength(0);
    expect(await library.softDeleteMany([spec.id, metrics.id])).toBe(2);
    expect(await library.eraseMany([spec.id, metrics.id])).toBe(2);
    expect(library.listState().deletedArtifacts).toHaveLength(0);
  });
});
