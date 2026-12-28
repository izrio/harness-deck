import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadPostmortems,
  matchPostmortemsForFiles,
  parsePostmortemFile,
  runPostmortemCheck,
  scanFileForAntiPatterns,
} from '../../../scripts/postmortem-check.mjs';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'halo-postmortem-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('postmortem-check', () => {
  it('parses block and inline YAML frontmatter metadata', () => {
    const blockDoc = `---
id: "010"
title: "代理劫持测试"
severity: "P0"
paths:
  - "packages/extension/src/providers/**"
  - "packages/extension/src/net.ts"
antiPatterns:
  - "\\\\bhttps?\\\\.request\\\\s*\\\\("
  - 'globalThis\\.fetch\\s*\\('
---

# body
`;
    const parsed = parsePostmortemFile(blockDoc, 'docs/postmortem/010-test.md');
    expect(parsed).toEqual({
      id: '010',
      title: '代理劫持测试',
      severity: 'P0',
      paths: ['packages/extension/src/providers/**', 'packages/extension/src/net.ts'],
      antiPatterns: ['\\bhttps?\\.request\\s*\\(', 'globalThis\\.fetch\\s*\\('],
      file: 'docs/postmortem/010-test.md',
    });

    const inlineDoc = `---
id: '011'
title: 内联数组
severity: P1
paths: ["packages/relay/src/**", 'packages/shared/src/e2ee.ts']
antiPatterns: ["token\\\\s*===\\\\s*expected"]
---
`;
    expect(parsePostmortemFile(inlineDoc, 'docs/postmortem/011-inline.md')).toEqual({
      id: '011',
      title: '内联数组',
      severity: 'P1',
      paths: ['packages/relay/src/**', 'packages/shared/src/e2ee.ts'],
      antiPatterns: ['token\\s*===\\s*expected'],
      file: 'docs/postmortem/011-inline.md',
    });

    expect(parsePostmortemFile('# no frontmatter', 'a.md')).toBeNull();
  });

  it('matches files against glob and prefix paths while skipping docs/postmortem/', () => {
    const postmortems = [
      {
        id: '001',
        title: 'Proxy',
        severity: 'P0',
        paths: ['packages/extension/src/providers/proxyFetch.ts', 'packages/extension/src/providers/proxy/**'],
        antiPatterns: [],
        file: 'docs/postmortem/001.md',
      },
      {
        id: '003',
        title: 'Relay',
        severity: 'P0',
        paths: ['packages/relay/src'],
        antiPatterns: [],
        file: 'docs/postmortem/003.md',
      },
    ];

    const matched = matchPostmortemsForFiles(
      [
        './packages/extension/src/providers/proxy/wslWindowsProxy.ts',
        'packages/relay/src/server.ts',
        'docs/postmortem/001-wsl2-proxy-hijack-and-fallback.md',
      ],
      postmortems,
    );

    expect(matched).toHaveLength(2);
    expect(matched[0]?.postmortem.id).toBe('001');
    expect(matched[0]?.matchedFiles).toEqual(['packages/extension/src/providers/proxy/wslWindowsProxy.ts']);
    expect(matched[1]?.postmortem.id).toBe('003');
    expect(matched[1]?.matchedFiles).toEqual(['packages/relay/src/server.ts']);
  });

  it('detects antiPatterns and skips comments, postmortem-ignore, self docs, and invalid regexes', () => {
    const postmortems = [
      {
        id: '099',
        title: 'Test Rule',
        severity: 'P0',
        paths: ['packages/example/src/**'],
        antiPatterns: ['\\bhttp\\.request\\s*\\(', '[invalid-regex'],
        file: 'docs/postmortem/099.md',
      },
    ];

    const source = [
      '// http.request(ignoredInSingleLineComment)',
      '/*',
      ' * http.request(ignoredInBlockComment)',
      ' */',
      'const safe = http.request(url); // postmortem-ignore: loopback test',
      'const bad = http.request(url);',
    ].join('\n');

    const hits = scanFileForAntiPatterns('packages/example/src/client.ts', source, postmortems);
    expect(hits).toEqual([
      {
        postmortemId: '099',
        title: 'Test Rule',
        severity: 'P0',
        file: 'packages/example/src/client.ts',
        line: 6,
        pattern: '\\bhttp\\.request\\s*\\(',
        snippet: 'const bad = http.request(url);',
      },
    ]);

    expect(scanFileForAntiPatterns('docs/postmortem/099.md', source, postmortems)).toEqual([]);
    expect(scanFileForAntiPatterns('packages/other/src/client.ts', source, postmortems)).toEqual([]);
  });

  it('loads all 4 baseline postmortems cleanly and reports zero hits on current target files', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    const postmortems = loadPostmortems(resolve(repoRoot, 'docs', 'postmortem'));

    expect(postmortems.map((pm) => pm.id)).toEqual(['001', '002', '003', '004']);
    for (const pm of postmortems) {
      expect(pm.title.length).toBeGreaterThan(0);
      expect(['P0', 'P1', 'P2']).toContain(pm.severity);
      expect(pm.paths.length).toBeGreaterThan(0);
      expect(pm.antiPatterns.length).toBeGreaterThan(0);
    }

    const report = runPostmortemCheck({
      rootDir: repoRoot,
      files: [
        'packages/extension/src/providers/proxyFetch.ts',
        'packages/extension/src/providers/proxy/wslWindowsProxy.ts',
        'packages/extension/src/accounts/CodebuddyAuthHandover.ts',
        'packages/extension/src/accounts/AccountIsolation.ts',
        'packages/extension/src/extensions/skillService.ts',
        'packages/relay/src/server.ts',
        'packages/relay/src/cli.ts',
        'packages/shared/src/e2ee.ts',
        'packages/desktop/src/cdpBridgeServer.ts',
        'packages/desktop/src/main.ts',
        'packages/jetbrains/src/main/kotlin/io/harnessdeck/jetbrains/ui/JcefWebviewBridge.kt',
        'packages/webview-ui/src/components/workbench/BrowserView.tsx',
      ],
      strict: true,
    });

    expect(report.warnings).toEqual([]);
    expect(report.hits).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.matched.map((m) => m.id)).toEqual(['001', '002', '003', '004']);
  });

  it('marks ok=false only in strict mode when antiPatterns match', () => {
    const root = createTempDir();
    const pmDir = join(root, 'docs', 'postmortem');
    const srcDir = join(root, 'packages', 'demo', 'src');
    mkdirSync(pmDir, { recursive: true });
    mkdirSync(srcDir, { recursive: true });

    writeFileSync(
      join(pmDir, 'README.md'),
      '# should be ignored\n',
      'utf8',
    );
    writeFileSync(
      join(pmDir, 'TEMPLATE.md'),
      '---\nid: "000"\ntitle: "template"\nseverity: "P1"\npaths: []\nantiPatterns: []\n---\n',
      'utf8',
    );
    writeFileSync(
      join(pmDir, '001-demo.md'),
      '---\nid: "001"\ntitle: "demo"\nseverity: "P0"\npaths:\n  - "packages/demo/src/**"\nantiPatterns:\n  - "unsafeCall\\\\("\n---\n',
      'utf8',
    );
    writeFileSync(
      join(srcDir, 'index.ts'),
      'unsafeCall(123);\n',
      'utf8',
    );

    const nonStrict = runPostmortemCheck({ rootDir: root, files: ['packages/demo/src/index.ts'], strict: false });
    expect(nonStrict.postmortemCount).toBe(1);
    expect(nonStrict.hits).toHaveLength(1);
    expect(nonStrict.ok).toBe(true);

    const strict = runPostmortemCheck({ rootDir: root, files: ['packages/demo/src/index.ts'], strict: true });
    expect(strict.hits).toHaveLength(1);
    expect(strict.ok).toBe(false);
  });
});
