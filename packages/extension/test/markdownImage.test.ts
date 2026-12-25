import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  detectImageMimeType,
  loadMarkdownImage,
  normalizeLocalPathInput,
} from '../src/host/markdownImage.ts';
import { AcpSessionProjection } from '../src/acp/projection.ts';

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP_BYTES = Buffer.from('524946460c0000005745425056503820', 'hex');

describe('markdownImage host loader', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'halo-md-img-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('规范化 file:// URI、Windows 盘符与百分比编码路径', () => {
    expect(normalizeLocalPathInput('file:///home/user/a%20b/%E5%9B%BE.jpg#L1')).toBe('/home/user/a b/图.jpg');
    expect(normalizeLocalPathInput('file://localhost/tmp/test.png?v=2')).toBe('/tmp/test.png');
    expect(normalizeLocalPathInput('file:///C:/Users/demo/pic.png')).toBe('C:/Users/demo/pic.png');
    expect(normalizeLocalPathInput('file:///c%3A/Users/demo/pic.png')).toBe('c:/Users/demo/pic.png');
  });

  it('按魔数识别常见图片并拒绝伪装的非图片内容', () => {
    expect(detectImageMimeType(PNG_BYTES, '.png')).toBe('image/png');
    expect(detectImageMimeType(JPEG_BYTES, '.png')).toBe('image/jpeg');
    expect(detectImageMimeType(WEBP_BYTES, '.webp')).toBe('image/webp');
    expect(detectImageMimeType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), '.svg')).toBe('image/svg+xml');
    expect(detectImageMimeType(Buffer.from('SECRET_API_KEY=12345'), '.png')).toBeUndefined();
    expect(detectImageMimeType(Buffer.from('<html>not svg</html>'), '.svg')).toBeUndefined();
  });

  it('读取 file:// URI、绝对路径与工作区相对路径下的本地图片', async () => {
    const jpgPath = join(workDir, '展示 图.jpg');
    const pngPath = join(workDir, 'sub-pic.png');
    await writeFile(jpgPath, JPEG_BYTES);
    await writeFile(pngPath, PNG_BYTES);

    const byFileUrl = await loadMarkdownImage(pathToFileURL(jpgPath).toString(), { workspacePath: workDir });
    expect(byFileUrl.error).toBeUndefined();
    expect(byFileUrl.dataUrl).toBe(`data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`);
    expect(byFileUrl.resolvedPath).toBe(jpgPath);

    const byRelative = await loadMarkdownImage('./sub-pic.png', { workspacePath: workDir });
    expect(byRelative.error).toBeUndefined();
    expect(byRelative.dataUrl).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(byRelative.version).toBeTruthy();

    // 文件未变更时携带 ifVersion 命中未变更快速返回（跳过重复传 dataUrl）
    const unchangedRes = await loadMarkdownImage('./sub-pic.png', {
      workspacePath: workDir,
      ifVersion: byRelative.version,
    });
    expect(unchangedRes.unchanged).toBe(true);
    expect(unchangedRes.dataUrl).toBeUndefined();
    expect(unchangedRes.version).toBe(byRelative.version);

    // 同名图片被覆盖修改后，旧 ifVersion 自动失效并返回最新图片数据与新版本号
    const updatedPng = Buffer.concat([PNG_BYTES, Buffer.from([1, 2, 3, 4])]);
    await writeFile(pngPath, updatedPng);
    const updatedRes = await loadMarkdownImage('./sub-pic.png', {
      workspacePath: workDir,
      ifVersion: byRelative.version,
    });
    expect(updatedRes.unchanged).toBeUndefined();
    expect(updatedRes.dataUrl).toBe(`data:image/png;base64,${updatedPng.toString('base64')}`);
    expect(updatedRes.version).not.toBe(byRelative.version);
  });

  it('拒绝非图片扩展名、伪装扩展名的文本文件与超限图片', async () => {
    const secretPath = join(workDir, '.env');
    const fakePngPath = join(workDir, 'fake.png');
    const bigPngPath = join(workDir, 'big.png');
    await writeFile(secretPath, 'TOKEN=secret');
    await writeFile(fakePngPath, 'not a real png');
    await writeFile(bigPngPath, Buffer.concat([PNG_BYTES, Buffer.alloc(128)]));

    const envRes = await loadMarkdownImage(secretPath, { workspacePath: workDir });
    expect(envRes.dataUrl).toBeUndefined();
    expect(envRes.error).toBe('unsupported_type');

    const fakeRes = await loadMarkdownImage(fakePngPath, { workspacePath: workDir });
    expect(fakeRes.dataUrl).toBeUndefined();
    expect(fakeRes.error).toBe('unsupported_type');

    const bigRes = await loadMarkdownImage(bigPngPath, { workspacePath: workDir, maxBytes: 32 });
    expect(bigRes.dataUrl).toBeUndefined();
    expect(bigRes.error).toBe('too_large');
  });

  it('经由代理 fetch 读取远程 https 图片并校验魔数', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } });

    const ok = await loadMarkdownImage('https://example.com/demo.png', { workspacePath: workDir, fetchImpl });
    expect(ok.error).toBeUndefined();
    expect(ok.dataUrl).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);

    const badFetch: typeof fetch = async () =>
      new Response('<html>oops</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const bad = await loadMarkdownImage('https://example.com/page.png', { workspacePath: workDir, fetchImpl: badFetch });
    expect(bad.dataUrl).toBeUndefined();
    expect(bad.error).toBe('unsupported_type');
  });

  it('ACP agent_message_chunk 中的结构化 image 块投影为 Markdown 图片', () => {
    const proj = new AcpSessionProjection('/workspace');
    proj.apply({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '结果如下：' },
    });
    proj.apply({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'image', mimeType: 'image/png', data: PNG_BYTES.toString('base64') },
    });
    const assistant = proj.snapshotItems().find((item) => item.kind === 'assistant');
    expect(assistant?.kind).toBe('assistant');
    if (assistant?.kind === 'assistant') {
      expect(assistant.markdown).toContain('结果如下：');
      expect(assistant.markdown).toContain(`![image](data:image/png;base64,${PNG_BYTES.toString('base64')})`);
    }
  });
});
