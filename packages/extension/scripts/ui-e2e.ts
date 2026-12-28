/**
 * 界面端到端测试：真实 dsh + 本地假模型 + 插件的 RuntimeManager / DshConnection / ChatController，
 * 界面用 Chromium 加载构建好的 webview，`acquireVsCodeApi` 直接桥接到 ChatController。
 * 覆盖 VS Code 外壳之外的全部链路，并截图供界面验收。
 *
 * 用法（需要先 `pnpm build`，本机装有 playwright 和 Chromium）：
 *   pnpm --filter harness-deck run e2e -- --dsh /path/to/dsh [--node-bin <Node 24 bin>] [--out <截图目录>]
 */
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { mkdir } from 'node:fs/promises';
import type { HostToWebview } from '@harness-deck/shared';
import { parseWebviewMessage } from '@harness-deck/shared/bridge-schema';
import { DshConnection } from '../src/dsh/DshConnection.ts';
import { RuntimeManager } from '../src/runtime/RuntimeManager.ts';
import { setLocale } from '../src/i18n.ts';
import { ChatController } from '../src/dsh/view/ChatController.ts';
import { reverseToolDiffs } from '../src/vm/diffs.ts';
import type { DiffRequest, EditorSnapshot, Workbench } from '../src/vm/workbench.ts';
import { createDshTestEnv } from '../test/support/dshEnv.ts';
import { loadPlaywright, type Page } from './playwright-lite.ts';
import { DARK_THEME, LIGHT_THEME, VSCODE_DEFAULT_STYLES } from './theme-vars.ts';

const { values: cli } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    dsh: { type: 'string' },
    'node-bin': { type: 'string' },
    out: { type: 'string' },
    headed: { type: 'boolean', default: false },
  },
});
if (!cli.dsh) {
  console.error('需要 --dsh <dsh 可执行文件路径>');
  process.exit(2);
}

// playwright 不是项目依赖：使用本机安装的版本（见 playwright-lite.ts）
const playwright = loadPlaywright();

const here = fileURLToPath(new URL('.', import.meta.url));
const webviewDist = resolve(here, '../dist/webview');
const outDir = resolve(cli.out ?? join(here, '../../../.e2e-screenshots'));
await mkdir(outDir, { recursive: true });

const results: { name: string; ok: boolean; detail?: string }[] = [];
function check(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, ...(detail ? { detail } : {}) });
  console.log(`${ok ? '✔' : '✘'} ${name}${detail && !ok ? `  (${detail})` : ''}`);
}

const MARKDOWN_ANSWER = [
  '## 项目结构\n\n',
  '这个仓库有三个包：\n\n',
  '- `shared`：共用的类型\n',
  '- `extension`：插件主体\n',
  '- `webview-ui`：界面\n\n',
  '入口代码大致如下：\n\n',
  '```ts\n',
  "export function activate(context: vscode.ExtensionContext) {\n",
  "  const manager = new RuntimeManager({ log: console.log });\n",
  '  void manager.start();\n',
  '}\n',
  '```\n\n',
  '| 包 | 说明 |\n| --- | --- |\n| shared | 类型 |\n| extension | 插件 |\n\n',
  '需要我继续展开哪一部分？',
];

const env = await createDshTestEnv({
  nodeBin: cli['node-bin'],
  files: {
    'README.md': '# demo\n\n一个演示项目。\n',
    'src/index.ts': 'export const answer = 42;\n',
    // 工作区里的 skill：dsh 的 skill 不在 commands/list 里，要从 skills/list 读到
    '.dsh/skills/e2e-review/SKILL.md': '---\nname: e2e-review\ndescription: E2E 测试用的代码审查 skill\n---\n\n按清单审查改动。\n',
  },
  scripts: {
    E2E_MARKDOWN: { kind: 'text', chunks: MARKDOWN_ANSWER, delayMs: 80 },
    E2E_TOOL: {
      kind: 'tools',
      tools: [
        { name: 'read', input: { file_path: 'README.md' } },
        { name: 'grep', input: { pattern: 'answer', path: '.' } },
        { name: 'bash', input: { description: 'Run tests', command: 'echo "3 passed"' } },
      ],
      after: '看过了：README 介绍了项目，`src/index.ts` 导出了 `answer`，测试全部通过。',
    },
    E2E_QUEUE: { kind: 'hold', chunks: ['先', '处理', '这个'] },
    E2E_PLAN: { kind: 'tool', tool: { name: 'exit_plan_mode', input: { plan: '# 重构计划\n\n1. 拆分 `RuntimeManager`\n2. 补充单元测试\n3. 更新文档' } }, after: '好的，按审阅结果继续。' },
    E2E_TODO: {
      kind: 'tool',
      tool: { name: 'todo_write', input: { todos: [{ content: '阅读现有实现', status: 'completed' }, { content: '修改启动逻辑', status: 'in_progress' }, { content: '运行测试', status: 'pending' }] } },
      after: '待办列好了。',
    },
    E2E_CTX: { kind: 'text', chunks: ['收到，', '我看了你选中的代码。'], delayMs: 30 },
    E2E_SLOW: { kind: 'hold', chunks: ['正在', '仔细', '分析'] },
    E2E_EDIT: {
      kind: 'tools',
      tools: [
        { name: 'read', input: { file_path: 'README.md' } },
        { name: 'edit', input: { file_path: 'README.md', old_string: '一个演示项目。', new_string: '一个用来演示的项目。\n\n## 用法\n\n运行 `pnpm dev`。' } },
        { name: 'write', input: { file_path: 'docs/notes.md', content: '# 笔记\n\n- 第一条\n- 第二条\n' } },
      ],
      after: '改好了：README 补充了用法，另外新建了 `docs/notes.md`。',
    },
    E2E_APPROVE: {
      kind: 'tool',
      tool: {
        name: 'bash',
        input: { description: 'Install deps', command: 'echo installed', sandbox_permissions: 'danger-full-access', justification: '需要访问网络下载依赖' },
      },
      after: '依赖装好了。',
    },
    E2E_DENY: {
      kind: 'tool',
      tool: {
        name: 'bash',
        input: { description: 'Clean cache', command: 'echo should-not-run', sandbox_permissions: 'danger-full-access', justification: '需要清理全局缓存' },
      },
      after: '好的，不清理了。',
    },
    E2E_ASK: {
      kind: 'tool',
      tool: {
        name: 'ask_user_question',
        input: {
          questions: [
            {
              id: 'scope',
              header: '范围',
              question: '这次改动要包括哪些部分？',
              options: [
                { label: '只改测试', description: '不动实现代码' },
                { label: '一起改实现', description: '同时修复发现的问题' },
              ],
            },
          ],
        },
      },
      after: '明白，按你的选择来。',
    },
    E2E_IMAGE: { kind: 'text', chunks: ['图片', '收到了。'] },
    // 子代理：父会话派出子代理；子代理的回答带 E2E_SUBDONE，父会话收到结束通知后据此回复
    E2E_SUBAGENT: { kind: 'tool', tool: { name: 'subagent', input: { description: '核对配置', prompt: 'CHILD_E2E 看一下配置' } }, after: '已派出子代理。' },
    CHILD_E2E: { kind: 'text', chunks: ['E2E_SUBDONE ', '配置', '没问题。'], delayMs: 700 },
    E2E_SUBDONE: { kind: 'text', chunks: ['子代理汇报：配置没问题。'] },
    default: { kind: 'text', chunks: ['你好！', '有什么可以帮你？'], delayMs: 40 },
  },
});

// ---- Host 侧：与 extension.ts 相同的组装方式 ----
let page: Page | undefined;
let pageReady = false;
const posted: HostToWebview[] = [];
const runtime = new RuntimeManager({
  getConfig: () => ({
    configuredPath: cli.dsh,
    profile: 'web',
    cwd: env.workspace,
    env: withoutKey ? { ...env.env, DSH_TEST_API_KEY: undefined } : env.env,
    launcherArgs: env.launcherArgs,
    readyTimeoutMs: 120_000,
  }),
  log: (line) => console.log(`  [runtime] ${line}`),
  backoffMs: () => 500,
});
const connection = new DshConnection({ log: (line) => console.log(`  [connection] ${line}`) });
let activeSessionId: string | undefined;
// 记录打开 Diff 等编辑器操作；确认框总是同意
const diffRequests: DiffRequest[] = [];
const confirms: string[] = [];
let dirtyFiles: string[] = [];
let editorSnapshot: EditorSnapshot | undefined;
/** 为 true 时启动 dsh 不带 API Key（最后的 API Key 引导场景）。 */
let withoutKey = false;
const inputAnswers: (string | undefined)[] = [];
const workbench: Workbench = {
  openDiff: async (request) => void diffRequests.push(request),
  readFile: (path) => readFile(path, 'utf8').catch(() => undefined),
  writeFile: (path, content) => writeFile(path, content, 'utf8'),
  deleteFile: (path) => unlink(path).catch(() => undefined),
  openFile: async () => undefined,
  activeEditor: () => editorSnapshot,
  findFiles: async () => [],
  dirtyFiles: () => dirtyFiles,
  saveAll: async () => {
    dirtyFiles = [];
    controller.workspaceChanged();
  },
  // 原生输入框：按顺序取预设的回答
  input: async () => inputAnswers.shift(),
  confirm: async (message) => {
    confirms.push(message);
    return true;
  },
};
const controller = new ChatController({
  workbench,
  workspacePath: env.workspace,
  post: (message) => {
    posted.push(message);
    if (page && pageReady) void page.evaluate((m: unknown) => window.postMessage(m, '*'), message as unknown).catch(() => undefined);
  },
  log: (line) => console.log(`  [chat] ${line}`),
  loadActiveSessionId: () => activeSessionId,
  saveActiveSessionId: (id) => {
    activeSessionId = id;
  },
  openExternal: () => undefined,
  restartRuntime: () => void runtime.restart(),
  showLogs: () => undefined,
  openWebUI: () => undefined,
});
runtime.onStatus((status) => controller.setRuntimeStatus(status));
runtime.onEndpoint((endpoint) => connection.setEndpoint(endpoint));
connection.onClient((client) => controller.setClient(client));
connection.onStatus((status) => controller.setConnectionStatus(status));

// ---- 界面侧：静态服务 + 模拟 VS Code 的 Webview 环境 ----
// CSP 与 ChatViewProvider 生成的完全一致（没有 'unsafe-inline'），这样测试能发现被 CSP 拦掉的内容；
// 主题变量放在单独的 CSS 文件里，模拟脚本带 nonce。
const NONCE = 'e2e-nonce';
const harnessHtml = (theme: 'dark' | 'light', origin: string) => `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${NONCE}' ${origin}; img-src ${origin} data:; font-src ${origin}; script-src 'nonce-${NONCE}' ${origin}">
<link rel="stylesheet" href="/theme-${theme}.css">
<link rel="stylesheet" href="/index.css">
<script nonce="${NONCE}">
  let state;
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', (e) =>
    window.__cspViolations.push(e.violatedDirective + ' ' + (e.blockedURI || 'inline') + (e.sourceFile ? ' @ ' + e.sourceFile.split('/').pop() + ':' + e.lineNumber + ':' + e.columnNumber : '') + (e.sample ? ' ' + e.sample : '')),
  );
  let acquired = false;
  window.acquireVsCodeApi = () => {
    if (acquired) throw new Error('An instance of the VS Code API has already been acquired');
    acquired = true;
    return {
      postMessage: (m) => window.__toHost(JSON.stringify(m)),
      getState: () => state,
      setState: (s) => { state = s; },
    };
  };
</script>
</head><body class="vscode-${theme}"><div id="root"></div><script type="module" nonce="${NONCE}" src="/index.js"></script></body></html>`;

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(harnessHtml(url.searchParams.get('theme') === 'light' ? 'light' : 'dark', `http://${request.headers.host}`));
      return;
    }
    if (url.pathname === '/theme-dark.css' || url.pathname === '/theme-light.css') {
      response.writeHead(200, { 'content-type': 'text/css' });
      response.end(`:root{${url.pathname === '/theme-dark.css' ? DARK_THEME : LIGHT_THEME}}${VSCODE_DEFAULT_STYLES}`);
      return;
    }
    const path = normalize(join(webviewDist, url.pathname));
    if (!path.startsWith(webviewDist)) {
      response.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(path);
      const type = extname(path) === '.js' ? 'text/javascript' : extname(path) === '.css' ? 'text/css' : 'application/octet-stream';
      response.writeHead(200, { 'content-type': type });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  })();
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const browser = await playwright.chromium.launch({ headless: !cli.headed });
const pageErrors: string[] = [];
try {
  const context = await browser.newContext({ viewport: { width: 380, height: 760 }, deviceScaleFactor: 2 });
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  await page.exposeFunction('__toHost', (json: never) => {
    const message = parseWebviewMessage(JSON.parse(json as string));
    if (message) void controller.handle(message);
  });
  const load = async (theme: 'dark' | 'light' = 'dark') => {
    pageReady = false;
    await page!.goto(`${base}/?theme=${theme}`);
    pageReady = true;
  };
  await load();
  // 页面准备好之前发出的 ready 已经由 exposeFunction 处理；补一次快照以防竞态
  await page.evaluate((m: unknown) => window.postMessage(m, '*'), { type: 'snapshot', payload: controller.snapshot() } as unknown);

  const shot = (name: string) => page!.screenshot({ path: join(outDir, `${name}.png`) });
  const composer = page.getByRole('textbox', { name: '消息' });
  /** 展开折叠中的思考轨迹卡片，让内部活动行可被定位。 */
  const expandTraces = async () => {
    const toggles = page!.locator('[data-testid="thinking-toggle"][aria-expanded="false"]');
    for (let i = 0; i < 20 && (await toggles.count()) > 0; i++) await toggles.first().click();
  };
  /** 新操作可能还在形成新的轨迹卡片：边等待边展开，直到目标活动行出现。 */
  const waitForActivity = async (text: string, timeout = 30_000) => {
    const activity = page!.locator('.activity', { hasText: text });
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if ((await activity.count()) > 0) return;
      await expandTraces();
      await page!.waitForTimeout(150);
    }
    await activity.first().waitFor({ timeout: 1_000 });
  };
  const send = async (text: string) => {
    await composer.fill(text);
    await composer.press('Enter');
  };

  await page.locator('.banner').first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
  await shot('01-starting');
  await runtime.start();
  await page.waitForFunction(() => !document.querySelector('.banner'), undefined, { timeout: 60_000 });
  check('dsh 就绪后状态提示消失，显示空状态', await page.locator('.empty').isVisible());
  check('空状态有示例任务', (await page.getByTestId('suggestions').locator('.suggestion').count()) === 4);
  await page.getByTestId('suggestions').locator('.suggestion').first().click();
  await page.waitForFunction(() => (document.querySelector('textarea')?.value.length ?? 0) > 10, undefined, { timeout: 5_000 }).then(
    () => check('点击示例任务放进输入框', true),
    () => check('点击示例任务放进输入框', false),
  );
  await composer.fill('');
  await shot('02-empty');

  // 1. Markdown 流式输出
  await send('E2E_MARKDOWN 介绍一下这个项目');
  await page.locator('.user__bubble', { hasText: 'E2E_MARKDOWN' }).waitFor();
  check('发送后立即显示用户消息', true);
  await page.locator('.cursor').waitFor({ timeout: 20_000 });
  check('流式输出时显示光标', true);
  await shot('03-streaming');
  await page.locator('.assistant', { hasText: '需要我继续展开' }).waitFor({ timeout: 30_000 });
  await page.locator('.cursor').waitFor({ state: 'detached', timeout: 10_000 });
  check('回复完成后光标消失', true);
  await page.locator('.shiki').first().waitFor({ timeout: 10_000 }).then(
    () => check('代码块完成语法高亮', true),
    () => check('代码块完成语法高亮', false),
  );
  // 高亮颜色真的生效了（CSP 拦掉内联样式时元素还在，但颜色会退回正文颜色）
  const colors = await page.locator('.shiki .line span').first().evaluate((el) => ({
    token: getComputedStyle(el).color,
    body: getComputedStyle(document.body).color,
  }));
  check('代码高亮颜色生效（不被 CSP 拦截）', colors.token !== colors.body, JSON.stringify(colors));
  // 行内代码不能沿用 VS Code 默认样式里的 textPreformat 色（深色主题里是橙色，太抢眼）
  const inlineColor = await page.locator('.inline-code').first().evaluate((el) => getComputedStyle(el).color);
  check('行内代码用正文色，不是主题的橙色', inlineColor !== 'rgb(215, 186, 125)', inlineColor);
  check('表格渲染', (await page.locator('.markdown table').count()) === 1);
  const ring = page.getByTestId('context-ring');
  await ring.waitFor({ timeout: 10_000 }).then(
    async () => check('上下文用量显示为环形进度，提示里有 token 数', /tokens/u.test((await ring.getAttribute('title')) ?? ''), (await ring.getAttribute('title')) ?? ''),
    () => check('上下文用量显示为环形进度，提示里有 token 数', false),
  );
  check('只有一条助手回复（没有重复）', (await page.locator('.assistant').count()) === 1);
  check('用户消息没有重复', (await page.locator('.user').count()) === 1);
  await shot('04-markdown');

  // 2. 工具调用
  await send('E2E_TOOL 看看 README，再跑一下测试');
  await page.locator('.assistant', { hasText: '测试全部通过' }).waitFor({ timeout: 30_000 });
  await expandTraces();
  const activities = page.locator('.activity');
  check('读文件和搜索合并成一行「浏览」，命令单独一行', (await activities.count()) === 2, String(await activities.count()));
  check('浏览行显示摘要', (await page.locator('.activity', { hasText: '已浏览' }).locator('.activity__detail', { hasText: '读取 1 个文件，搜索 1 次' }).count()) === 1);
  check('命令行显示命令', (await page.locator('.activity__detail', { hasText: 'echo "3 passed"' }).count()) === 1);
  await page.locator('.activity__row', { hasText: '已浏览' }).click();
  check('展开浏览行显示每一步和相对路径', await page.locator('.explore__entry', { hasText: 'README.md' }).isVisible());
  await shot('05-tools');
  await page.locator('.activity__row', { hasText: 'echo' }).click();
  check('展开命令行显示输出', await page.locator('.activity__output', { hasText: '3 passed' }).isVisible());
  await shot('06-tool-output');

  // 2b. 文件修改：增删行数、Diff、本轮改动汇总
  await send('E2E_EDIT 给 README 补充用法，再记一份笔记');
  await page.locator('.assistant', { hasText: '改好了' }).waitFor({ timeout: 30_000 });
  await expandTraces();
  const editRow = page.locator('.activity--edit', { hasText: 'README.md' });
  check('修改行显示「已编辑」和增删行数', (await editRow.locator('.activity__name').innerText()) === '已编辑' && (await editRow.locator('.stats').innerText()).replace(/\s+/gu, ' ') === '+5 −1', await editRow.innerText());
  check('新建文件显示「已新建」', (await page.locator('.activity--edit', { hasText: 'docs/notes.md' }).locator('.activity__name').innerText()) === '已新建');
  await page.locator('.changes').waitFor({ timeout: 10_000 }).then(
    () => check('本轮结束显示改动汇总卡片', true),
    () => check('本轮结束显示改动汇总卡片', false),
  );
  check('改动汇总列出两个文件', (await page.locator('.changes__file').count()) === 2 && (await page.locator('.changes__header').innerText()).includes('2 个文件已更改'));
  await shot('13-edits');
  await editRow.locator('.activity__row').click();
  await page.waitForTimeout(200);
  const toolDiff = diffRequests.at(-1);
  const readmeNow = await readFile(join(env.workspace, 'README.md'), 'utf8');
  check(
    '点击修改行：用工具片段还原出修改前的 README',
    toolDiff?.kind === 'tool' && reverseToolDiffs(readmeNow, toolDiff.diffs) === '# demo\n\n一个演示项目。\n',
    JSON.stringify(toolDiff),
  );
  await page.locator('.changes__file', { hasText: 'README.md' }).click();
  await page.waitForTimeout(500);
  const turnDiff = diffRequests.at(-1);
  check(
    '点击汇总里的文件：在本地用工具片段还原出修改前的 README（不请求 dsh）',
    turnDiff?.kind === 'contents' && turnDiff.scope === 'turn' && turnDiff.path === join(env.workspace, 'README.md') && turnDiff.before === '# demo\n\n一个演示项目。\n' && turnDiff.after === undefined,
    JSON.stringify(turnDiff),
  );
  const changesBar = page.getByTestId('session-changes');
  check('输入框上方显示本会话改动栏', (await changesBar.innerText()).includes('2 个文件'), await changesBar.innerText().catch(() => ''));
  await changesBar.locator('.session-changes__toggle').click();
  // 文件列表展开在状态栏上方（和待办共用一个位置），不在「改动」那一段里面
  await page.getByTestId('dock').locator('.session-changes__file', { hasText: 'README.md' }).click();
  await page.waitForTimeout(300);
  const sessionDiff = diffRequests.at(-1);
  check(
    '点击改动栏里的文件：打开本会话的累计 Diff',
    sessionDiff?.kind === 'contents' && sessionDiff.scope === 'session' && sessionDiff.before === '# demo\n\n一个演示项目。\n',
    JSON.stringify(sessionDiff),
  );
  await shot('13b-session-changes');
  await changesBar.locator('.session-changes__toggle').click();

  // 拖动输入框顶边调整高度，双击恢复
  const inputBox = async () => (await composer.boundingBox())?.height ?? 0;
  const autoHeight = await inputBox();
  const handle = await page.getByTestId('composer-resize').boundingBox();
  if (handle) {
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(handle.x + handle.width / 2, handle.y - 120, { steps: 6 });
    await page.mouse.up();
  }
  const dragged = await inputBox();
  check('拖动输入框顶边可以调高输入框', dragged >= autoHeight + 100, `${autoHeight} → ${dragged}`);
  await shot('13c-composer-resized');
  await page.getByTestId('composer-resize').evaluate((el) => el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  await page.waitForTimeout(100);
  check('双击拖动条恢复自动高度', Math.abs((await inputBox()) - autoHeight) < 2, `${autoHeight} vs ${await inputBox()}`);

  // 2b2. 粘贴图片：输入框显示缩略图，随消息发给 dsh，消息里显示 dsh 保存的图片
  // 图片数据直接写在函数里：带参数的 evaluate 在页面里走 eval，会被 CSP 拦下并记成违规
  await composer.evaluate((el) => {
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  });
  await page.getByTestId('composer-images').locator('img').waitFor({ timeout: 5_000 }).then(
    () => check('粘贴图片后输入框显示缩略图', true),
    () => check('粘贴图片后输入框显示缩略图', false),
  );
  await send('E2E_IMAGE 看看这张图');
  await page.locator('.user', { hasText: 'E2E_IMAGE' }).locator('.user__images img').waitFor({ timeout: 20_000 }).then(
    () => check('消息里显示发送的图片', true),
    () => check('消息里显示发送的图片', false),
  );
  for (let i = 0; i < 40 && !env.model.requests.some((r) => r.userText?.includes('E2E_IMAGE')); i++) await page.waitForTimeout(250);
  check('dsh 把图片发给了模型', env.model.requests.some((r) => r.userText?.includes('E2E_IMAGE') && (r.images ?? 0) === 1), JSON.stringify(env.model.requests.filter((r) => r.userText?.includes('E2E_IMAGE'))));
  check('发送后输入框里的缩略图清空', (await page.getByTestId('composer-images').count()) === 0);
  await page.locator('.assistant', { hasText: '图片收到了' }).waitFor({ timeout: 20_000 });
  await shot('14b-image');

  // 2b4. 子代理：卡片显示任务和状态，结束后显示回答；可以打开子代理的对话（只读）
  await send('E2E_SUBAGENT 派个子代理核对配置');
  const subagent = page.getByTestId('subagent').first();
  await subagent.waitFor({ timeout: 20_000 });
  check('子代理显示成一张卡片（描述 + 运行中）', (await subagent.innerText()).includes('核对配置') && /运行中|已完成/u.test(await subagent.innerText()), await subagent.innerText());
  await page.locator('.subagent--done').waitFor({ timeout: 30_000 }).then(
    () => check('子代理结束后显示已完成和用时', true),
    async () => check('子代理结束后显示已完成和用时', false, await subagent.innerText()),
  );
  await page.locator('.assistant', { hasText: '子代理汇报' }).waitFor({ timeout: 20_000 });
  check('结束通知不显示成用户消息', (await page.locator('.user', { hasText: 'Background subagent' }).count()) === 0);
  await subagent.locator('.subagent__row').click();
  check('点开子代理看到任务和回答', (await subagent.innerText()).includes('看一下配置') && (await subagent.innerText()).includes('配置没问题'), await subagent.innerText());
  await shot('14d-subagent');
  await subagent.getByRole('button', { name: '查看子代理的对话' }).click();
  await page.getByTestId('subagent-strip').waitFor({ timeout: 10_000 }).then(
    () => check('打开子代理的对话：提示只读，输入框不可用', true),
    () => check('打开子代理的对话：提示只读，输入框不可用', false),
  );
  check('子代理对话里输入框禁用', await composer.isDisabled());
  check('子代理对话的标题用任务描述', (await page.getByTestId('tabs').locator('.tab--active').innerText()).includes('子代理 · 核对配置'));
  await page.locator('.assistant', { hasText: '配置没问题' }).first().waitFor({ timeout: 10_000 }).then(
    () => check('子代理的对话内容可以查看', true),
    () => check('子代理的对话内容可以查看', false),
  );
  await shot('14e-subagent-chat');
  await page.getByTestId('subagent-strip').getByRole('button', { name: '返回父会话' }).click();
  await page.locator('.assistant', { hasText: '子代理汇报' }).waitFor({ timeout: 10_000 });
  await page.getByTestId('tabs').locator('.tab').nth(1).hover();
  await page.getByTestId('tabs').locator('.tab').nth(1).locator('.tab__close').click();
  await page.waitForTimeout(200);

  // 2b3. 多 Tab 设置页、阅读与聊天字号与浅色/深色主题：点顶栏设置按钮进入
  const proseSize = () =>
    page!.evaluate(() => {
      const el = document.querySelector('.markdown') ?? document.body;
      return Number.parseFloat(getComputedStyle(el).fontSize);
    });
  const sizeBefore = await proseSize();
  await page.getByTestId('settings-button').click();
  await page.getByTestId('appearance-panel').waitFor({ timeout: 5_000 });
  await page.getByRole('button', { name: '增大字号' }).click();
  await page.getByRole('button', { name: '增大字号' }).click();
  check('阅读与聊天面板里加大字号立即生效', (await proseSize()) === sizeBefore + 2, `${sizeBefore} → ${await proseSize()}`);
  await shot('14c-appearance');
  // 浅色/深色主题：切换主题不会改变阅读与聊天字号
  const isDarkTheme = () => page!.evaluate(() => document.documentElement.classList.contains('dark'));
  await page.getByTestId('theme-card-dark').click();
  check('切换到深色主题且不改变阅读字号', (await isDarkTheme()) === true && (await proseSize()) === sizeBefore + 2);
  await page.getByTestId('theme-card-system').click();
  await page.getByTestId('prose-reset').click();
  check('恢复排版默认后回到原来的字号', (await proseSize()) === sizeBefore);
  await page.getByTestId('settings-back').click();

  // 2c. 审批：允许
  await send('E2E_APPROVE 装一下依赖');
  const approval = page.getByTestId('approval-card');
  await approval.waitFor({ timeout: 30_000 });
  check('审批卡片显示要运行的命令', (await approval.locator('.interaction__command').innerText()).includes('echo installed'));
  check('审批卡片显示原因', (await approval.locator('.interaction__reason').innerText()).includes('需要访问网络下载依赖'));
  check('等待审批时运行状态显示「等待你处理」', ((await page.getByTestId('run-status').innerText().catch(() => '')) ?? '').includes('等待你处理'));
  await shot('14-approval');
  await approval.getByRole('button', { name: '允许本次' }).click();
  await page.locator('.assistant', { hasText: '依赖装好了' }).waitFor({ timeout: 30_000 });
  await expandTraces();
  check('允许后卡片消失，命令执行成功', (await approval.count()) === 0 && (await page.locator('.activity--ok', { hasText: 'echo installed' }).count()) === 1);

  // 2d. 审批：拒绝
  await send('E2E_DENY 顺便清一下缓存');
  await approval.waitFor({ timeout: 30_000 });
  await approval.getByRole('button', { name: '拒绝' }).click();
  await page.locator('.assistant', { hasText: '不清理了' }).waitFor({ timeout: 30_000 });
  await expandTraces();
  check('拒绝后命令标记为失败', (await page.locator('.activity--error', { hasText: 'should-not-run' }).count()) === 1);

  // 2e. 提问
  await send('E2E_ASK 帮我修一下测试');
  const question = page.getByTestId('question-card');
  await question.waitFor({ timeout: 30_000 });
  check('提问卡片显示问题和选项', (await question.innerText()).includes('这次改动要包括哪些部分？') && (await question.getByRole('radio').count()) === 2);
  check('没选之前不能提交', await question.getByRole('button', { name: '提交' }).isDisabled());
  await question.getByRole('radio', { name: /一起改实现/u }).click();
  await shot('15-question');
  await question.getByRole('button', { name: '提交' }).click();
  await page.locator('.assistant', { hasText: '按你的选择来' }).waitFor({ timeout: 30_000 });
  check('提交后卡片消失，dsh 收到选择', (await question.count()) === 0);

  // 2e2. 模型选择：上方选模型，下方直接展示思考等级滑块
  await page.getByTestId('model-picker').click();
  await page.locator('.model-menu').waitFor({ timeout: 5_000 });
  check('模型菜单里当前模型带勾和强调色', (await page.locator('.model-menu .model-item.menu-item--active .model-item__check svg').count()) === 1);
  const effortMenu = page.getByTestId('effort-menu');
  if ((await effortMenu.count()) > 0) {
    check('模型菜单下方直接展示思考等级选择', (await effortMenu.locator('.model-effort-option').count()) > 1);
    await shot('15b-model-efforts');
  }
  await shot('15c-model-menu');
  await page.keyboard.press('Escape');

  // 2f. 权限预设
  const permission = page.getByTestId('permission-picker');
  // 侧边栏较窄时权限只显示图标，名称在悬停提示里
  check('输入框工具条显示当前权限', ((await permission.getAttribute('title')) ?? '').includes('工作区可写'));
  await permission.click();
  await page.getByRole('menuitem', { name: /只读/u }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="permission-picker"]')?.textContent?.includes('只读'), undefined, { timeout: 10_000 });
  check('切换到只读', true);
  await permission.click();
  await shot('16-permissions');
  await page.getByRole('menuitem', { name: /完全访问/u }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="permission-picker"]')?.textContent?.includes('完全访问'), undefined, { timeout: 10_000 });
  check('切换到完全访问前先确认，按钮标为警告色', confirms.length === 1 && (await permission.getAttribute('class'))?.includes('toolbar-button--danger') === true);
  await permission.click();
  await page.getByRole('menuitem', { name: /工作区可写/u }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="permission-picker"]')?.textContent?.includes('工作区可写'), undefined, { timeout: 10_000 });

  // 2g. 未保存的文件
  dirtyFiles = [join(env.workspace, 'README.md')];
  controller.workspaceChanged();
  await page.getByTestId('dirty-strip').waitFor({ timeout: 5_000 });
  check('有未保存文件时输入框上方提示', (await page.getByTestId('dirty-strip').innerText()).includes('1 个文件有未保存的修改'));
  await shot('17-dirty');
  await page.getByTestId('dirty-strip').getByRole('button', { name: '全部保存' }).click();
  await page.getByTestId('dirty-strip').waitFor({ state: 'detached', timeout: 5_000 });
  check('全部保存后提示消失', true);

  // 2h. 编辑器上下文：选区标签、@ 引用、斜杠命令
  editorSnapshot = {
    path: join(env.workspace, 'src/index.ts'),
    languageId: 'typescript',
    selection: { startLine: 1, endLine: 1, text: 'export const answer = 42;', diagnostics: [] },
  };
  controller.workspaceChanged();
  const activeChip = page.getByTestId('active-context');
  await activeChip.waitFor({ timeout: 5_000 });
  check('输入框显示当前选区标签', (await activeChip.innerText()).includes('index.ts:1'));
  await composer.fill('');
  await composer.press('@');
  await composer.press('R');
  await composer.press('E');
  const completion = page.getByTestId('completion');
  await completion.locator('[role="option"]', { hasText: 'README.md' }).waitFor({ timeout: 10_000 });
  check('输入 @ 列出匹配的文件', true);
  await shot('18-mention');
  await composer.press('Enter');
  check('确认补全后插入 @README.md', (await composer.inputValue()) === '@README.md ');
  await composer.fill('E2E_CTX 解释一下，参考 @README.md');
  await shot('19-context');
  await composer.press('Enter');
  await page.locator('.assistant', { hasText: '我看了你选中的代码' }).waitFor({ timeout: 30_000 });
  const ctxRequest = env.model.requests.filter((r) => r.marker === 'E2E_CTX').at(-1);
  check(
    'dsh 发给模型的消息里有选区的路径、行号和代码',
    ctxRequest?.userText?.includes('<selection path="src/index.ts" lines="1" language="typescript">\nexport const answer = 42;\n</selection>') === true,
    ctxRequest?.userText?.slice(-300),
  );
  const ctxBubble = page.locator('.user', { hasText: 'E2E_CTX' });
  check('消息气泡里不显示上下文块，选区显示为标签', !(await ctxBubble.innerText()).includes('ide_context') && (await ctxBubble.locator('.chip', { hasText: 'index.ts:1' }).count()) === 1);
  check('消息里的 @README.md 显示为可点击的引用', (await ctxBubble.locator('.mention', { hasText: '@README.md' }).count()) === 1);
  await activeChip.click();
  check('点击标签后不附带', (await activeChip.getAttribute('aria-pressed')) === 'false');
  await send('E2E_CTX 这次不带选区');
  await page.locator('.user', { hasText: '这次不带选区' }).waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  check('关掉标签后发送的消息不带上下文', (await page.locator('.user', { hasText: '这次不带选区' }).locator('.chip').count()) === 0);
  await page.locator('.assistant', { hasText: '我看了你选中的代码' }).nth(1).waitFor({ timeout: 30_000 });
  editorSnapshot = undefined;
  controller.workspaceChanged();
  await activeChip.waitFor({ state: 'detached', timeout: 5_000 });

  await composer.fill('');
  await composer.press('/');
  await completion.locator('[role="option"]', { hasText: '/compact' }).waitFor({ timeout: 10_000 });
  const commandOptions = await completion.locator('[role="option"]').allInnerTexts();
  check('输入 / 列出插件模板和 dsh 命令（不含 /export）', ['/explain', '/fix', '/test', '/new', '/compact', '/plan'].every((name) => commandOptions.some((t) => t.includes(name))) && !commandOptions.some((t) => t.includes('/export')), commandOptions.join(' | '));
  check('输入 / 也列出 dsh 的 skill，带 skill 标签', commandOptions.some((t) => t.includes('/e2e-review') && t.includes('skill')), commandOptions.join(' | '));
  // 名字中间的一段也能搜到 skill
  await page.keyboard.type('review');
  await completion.locator('[role="option"]', { hasText: '/e2e-review' }).waitFor({ timeout: 5_000 }).then(
    () => check('输入 /review 能搜到 e2e-review（名字中间匹配）', true),
    async () => check('输入 /review 能搜到 e2e-review（名字中间匹配）', false, (await completion.allInnerTexts().catch(() => [])).join(' | ')),
  );
  await composer.fill('');
  await composer.press('/');
  await completion.locator('[role="option"]', { hasText: '/compact' }).waitFor({ timeout: 10_000 });
  await shot('20-commands');
  await composer.press('c');
  await composer.press('o');
  await composer.press('Enter');
  check('确认后插入 /compact', (await composer.inputValue()) === '/compact ');
  await composer.press('Enter');
  await waitForActivity('/compact');
  await page.locator('.activity', { hasText: '/compact' }).locator('.activity__detail', { hasText: 'Compacted' }).waitFor({ timeout: 30_000 }).then(
    () => check('/compact 交给 dsh 执行，结果显示在对话里', true),
    () => check('/compact 交给 dsh 执行，结果显示在对话里', false),
  );
  check('压缩生成的检查点消息不显示成用户消息', (await page.locator('.user', { hasText: 'checkpoint' }).count()) === 0);
  await send('/plan');
  await page.getByTestId('plan-badge').waitFor({ timeout: 15_000 }).then(
    () => check('/plan 后输入框显示计划模式', true),
    () => check('/plan 后输入框显示计划模式', false),
  );
  await page.getByTestId('plan-badge').click();
  await page.getByTestId('plan-badge').waitFor({ state: 'detached', timeout: 15_000 }).then(
    () => check('点击计划模式标记退出计划模式', true),
    () => check('点击计划模式标记退出计划模式', false),
  );

  editorSnapshot = { path: join(env.workspace, 'README.md'), languageId: 'markdown' };
  controller.pinActiveEditor();
  editorSnapshot = undefined;
  controller.workspaceChanged();
  const pinnedChip = page.locator('.context-chips .chip', { hasText: 'README.md' });
  await pinnedChip.waitFor({ timeout: 5_000 });
  check('「添加到对话」后输入框显示固定的标签', true);
  await shot('21-pinned');
  await pinnedChip.getByRole('button', { name: /移除/u }).click();
  await pinnedChip.waitFor({ state: 'detached', timeout: 5_000 });
  check('固定的标签可以移除', true);

  // 2i. 排队：运行中继续发送的消息进入 dsh 的队列，可以编辑、删除、插队
  await send('E2E_QUEUE 先处理这个');
  await page.locator('.assistant', { hasText: '先处理这个' }).waitFor({ timeout: 20_000 });
  await send('排队一');
  await send('排队二');
  const queuedMeta = page.getByTestId('queued-meta');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="queued-meta"]').length === 2, undefined, { timeout: 10_000 }).then(
    () => check('运行中发送的两条消息显示为排队中（来自 dsh 的队列）', true),
    () => check('运行中发送的两条消息显示为排队中（来自 dsh 的队列）', false),
  );
  await shot('22-queue');
  await page.locator('.user', { hasText: '排队一' }).getByRole('button', { name: '编辑' }).click();
  const queueEditor = page.getByRole('textbox', { name: '编辑排队的消息' });
  await queueEditor.fill('排队一（改过）');
  await queueEditor.press('Enter');
  await page.locator('.user__bubble', { hasText: '排队一（改过）' }).waitFor({ timeout: 10_000 }).then(
    () => check('编辑排队的消息', true),
    () => check('编辑排队的消息', false),
  );
  await page.locator('.user', { hasText: '排队二' }).getByRole('button', { name: '删除' }).click();
  await page.locator('.user', { hasText: '排队二' }).waitFor({ state: 'detached', timeout: 10_000 }).then(
    () => check('删除排队的消息', true),
    () => check('删除排队的消息', false),
  );
  await page.locator('.user', { hasText: '排队一（改过）' }).getByRole('button', { name: '插队' }).click();
  await queuedMeta.filter({ hasText: '已插队' }).waitFor({ timeout: 10_000 }).then(
    () => check('插队后显示"在下一步送达"', true),
    () => check('插队后显示"在下一步送达"', false),
  );
  await page.getByRole('button', { name: '停止生成' }).click();
  // dsh 停止生成后保留队列，但不会自己开始新的一轮：提供"现在发送"
  const leftover = page.locator('.user', { hasText: '排队一（改过）' });
  await leftover.getByRole('button', { name: '现在发送' }).waitFor({ timeout: 30_000 }).then(
    () => check('停止后留在队列里的消息可以"现在发送"', true),
    () => check('停止后留在队列里的消息可以"现在发送"', false),
  );
  await shot('22b-queue-stopped');
  await leftover.getByRole('button', { name: '现在发送' }).click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="queued-meta"]').length === 0, undefined, { timeout: 30_000 }).then(
    () => check('现在发送后消息离开队列', true),
    () => check('现在发送后消息离开队列', false),
  );
  for (let i = 0; i < 60 && !env.model.requests.some((r) => r.userText?.includes('排队一（改过）')); i++) await page.waitForTimeout(250);
  check('发送给模型的是编辑后的内容', env.model.requests.some((r) => r.userText?.includes('排队一（改过）')));
  await page.waitForFunction(() => !document.querySelector('[aria-label="停止生成"]'), undefined, { timeout: 30_000 });
  check('删除的消息不会以本地回显的形式重新出现', (await page.locator('.user', { hasText: '排队二' }).count()) === 0);
  await page.waitForFunction(() => !document.querySelector('[aria-label="停止生成"]'), undefined, { timeout: 30_000 });
  check('删除的消息没有发给模型', !env.model.requests.some((r) => r.userText?.includes('排队二')));

  // 2j. 待办状态条
  await send('E2E_TODO 列一下待办');
  await page.locator('.assistant', { hasText: '待办列好了' }).waitFor({ timeout: 30_000 });
  const strip = page.getByTestId('status-strip');
  check('待办显示在输入框上方（1/3，正在做的事）', (await strip.innerText()).includes('待办') && (await strip.innerText()).includes('1/3') && (await strip.innerText()).includes('修改启动逻辑'));
  await expandTraces();
  check('待办不在对话流里重复出现', (await page.locator('.activity', { hasText: 'todo_write' }).count()) === 0);
  await strip.click();
  check('点开待办看到全部条目', (await page.getByTestId('dock').locator('.todo').count()) === 3);
  await shot('23-todos');

  // 2k. 计划审阅
  await send('/plan');
  await page.getByTestId('plan-badge').waitFor({ timeout: 15_000 });
  await send('E2E_PLAN 出个方案');
  const planCard = page.getByTestId('plan-review-card');
  await planCard.waitFor({ timeout: 30_000 });
  check('计划审阅卡片显示计划内容（Markdown）', (await planCard.locator('.markdown h1').innerText()) === '重构计划' && (await planCard.locator('.markdown li').count()) === 3);
  await shot('24-plan-review');
  await planCard.getByRole('button', { name: '继续完善' }).click();
  await planCard.getByRole('textbox', { name: '对计划的反馈' }).fill('先补测试再拆分');
  await planCard.getByRole('button', { name: '发送反馈' }).click();
  await waitForActivity('继续完善');
  await page.waitForFunction(() => !document.querySelector('[aria-label="停止生成"]'), undefined, { timeout: 30_000 });
  check('继续完善：反馈交给模型，仍在计划模式', env.model.requests.some((r) => r.marker === 'E2E_PLAN') && (await page.getByTestId('plan-badge').count()) === 1);
  await send('E2E_PLAN 改好了再看看');
  await planCard.waitFor({ timeout: 30_000 });
  await planCard.getByRole('button', { name: '批准并开始执行' }).click();
  await waitForActivity('已批准');
  check('批准计划后显示"已批准"', (await page.locator('.activity', { hasText: '已批准' }).count()) === 1);
  await page.getByTestId('plan-badge').waitFor({ state: 'detached', timeout: 30_000 }).then(
    () => check('批准后退出计划模式', true),
    () => check('批准后退出计划模式', false),
  );
  await page.waitForFunction(() => !document.querySelector('[aria-label="停止生成"]'), undefined, { timeout: 30_000 });

  // 2l. 重命名（设置 -> 界面 -> 交互与上下文）
  inputAnswers.push('E2E 重命名的会话');
  await page.getByTestId('settings-button').click();
  await page.getByTestId('settings-tab-interface').click();
  await page.getByRole('button', { name: '重命名会话' }).click();
  await page.getByTestId('settings-back').click();
  await page.getByTestId('history-button').click();
  await page.locator('[data-testid="session-history-page"] .history-session-item', { hasText: 'E2E 重命名的会话' }).waitFor({ timeout: 10_000 }).then(
    () => check('重命名会话', true),
    () => check('重命名会话', false),
  );
  await page.getByTestId('history-back').click();

  // 3. 停止生成
  await send('E2E_SLOW 慢慢分析');
  await page.locator('.assistant', { hasText: '正在仔细分析' }).waitFor({ timeout: 20_000 });
  const stop = page.getByRole('button', { name: '停止生成' });
  check('运行中显示停止按钮', await stop.isVisible());
  const runStatus = page.getByTestId('run-status');
  const firstTick = await runStatus.innerText().catch(() => '');
  await page.waitForTimeout(2_200);
  const secondTick = await runStatus.innerText().catch(() => '');
  check('运行中显示运行状态和已用时间，每秒刷新', /秒/u.test(firstTick) && firstTick !== secondTick, `${firstTick} → ${secondTick}`);
  // 系统要求减少动画（Windows 关了动画效果、远程桌面）时，加载中的指示器仍然工作
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const activeAnim = await runStatus.evaluate((el) => el.getAnimations({ subtree: true }).some((a) => a.playState === 'running'));
  check('减少动画模式下运行状态指示器仍在动画', activeAnim);
  await page.emulateMedia({ reducedMotion: null });
  await shot('07-running');
  await stop.click();
  await page.locator('.notice', { hasText: '已停止生成' }).waitFor({ timeout: 20_000 });
  check('停止后显示"已停止生成"，保留部分回复', (await page.locator('.assistant', { hasText: '正在仔细分析' }).count()) === 1);
  await page.getByRole('button', { name: '发送' }).waitFor({ timeout: 10_000 }).then(
    () => check('停止后恢复发送按钮', true),
    () => check('停止后恢复发送按钮', false),
  );
  await shot('08-stopped');
  const firstSession = activeSessionId;
  await expandTraces();
  const firstSessionActivities = await page.locator('.activity').count();

  // 4. 新对话与切换会话
  await page.getByRole('button', { name: '新对话' }).click();
  await page.locator('.empty').waitFor();
  check('新对话显示空状态', true);
  await send('你好');
  await page.locator('.assistant', { hasText: '有什么可以帮你' }).waitFor({ timeout: 20_000 });
  check('新对话第一条消息发送时才创建会话', activeSessionId !== undefined && activeSessionId !== firstSession);
  const sentBubble = page.locator('.user', { hasText: '你好' }).first();
  await sentBubble.hover();
  await sentBubble.getByRole('button', { name: '编辑后重发' }).click();
  await page.waitForFunction(() => document.querySelector('textarea')?.value === '你好', undefined, { timeout: 5_000 }).then(
    () => check('悬停用户消息可以"编辑后重发"（放回输入框）', true),
    async () => check('悬停用户消息可以"编辑后重发"（放回输入框）', false, await composer.inputValue()),
  );
  await composer.fill('');
  await page.getByTestId('history-button').click();
  await page.locator('[data-testid="session-history-page"] .history-session-item').nth(1).waitFor({ timeout: 10_000 });
  check('会话列表里有两个会话', (await page.locator('[data-testid="session-history-page"] .history-session-item').count()) === 2);
  await shot('09-sessions');
  await page.locator('[data-testid="session-history-page"] .history-session-item', { hasNotText: '你好' }).first().click();
  await page.locator('.assistant', { hasText: '需要我继续展开' }).waitFor({ timeout: 20_000 });
  await expandTraces();
  check('切换回第一个会话，历史完整恢复', activeSessionId === firstSession && (await page.locator('.changes').count()) === 1 && (await page.locator('.activity').count()) === firstSessionActivities, (await page.locator('.activity').allInnerTexts()).join(' | '));

  // 4b. 多开会话：加号新开标签，不覆盖当前会话
  const tabBar = page.getByTestId('tabs');
  check('两个会话各占一个标签', (await tabBar.locator('.tab').count()) === 2, await tabBar.innerText().catch(() => ''));
  await shot('09b-tabs');
  const secondSession = tabBar.locator('.tab').nth(1);
  await secondSession.click();
  await page.locator('.assistant', { hasText: '有什么可以帮你' }).waitFor({ timeout: 2_000 }).then(
    () => check('点击后台标签立即切过去（流一直在跟随）', true),
    () => check('点击后台标签立即切过去（流一直在跟随）', false),
  );
  await tabBar.locator('.tab').first().click();
  await page.locator('.assistant', { hasText: '需要我继续展开' }).waitFor({ timeout: 2_000 });
  await tabBar.locator('.tab').nth(1).hover();
  await tabBar.locator('.tab').nth(1).locator('.tab__close').click();
  await page.waitForTimeout(200);
  check('关闭标签后只剩一个会话，标签栏隐藏', (await page.getByTestId('tabs').count()) === 0 && activeSessionId === firstSession);

  // 5. Webview 重新加载：Host 是状态的唯一来源
  await load();
  await page.locator('.assistant', { hasText: '需要我继续展开' }).waitFor({ timeout: 10_000 });
  check('Webview 重新加载后对话内容不丢', true);

  // 6. dsh 进程被杀掉后自动恢复
  const pid = runtime.pid;
  if (pid) process.kill(-pid, 'SIGKILL');
  await page.locator('.banner', { hasText: '意外退出' }).waitFor({ timeout: 15_000 }).then(
    () => check('dsh 被杀掉后显示正在重启', true),
    () => check('dsh 被杀掉后显示正在重启', false),
  );
  check('重启期间继续显示原来的对话内容', await page.locator('.assistant', { hasText: '需要我继续展开' }).isVisible());
  await shot('10-crashed');
  await page.waitForFunction(() => !document.querySelector('.banner'), undefined, { timeout: 90_000 });
  check('dsh 自动重启并重新连接', runtime.pid !== undefined && runtime.pid !== pid);
  await page.locator('.assistant', { hasText: '需要我继续展开' }).waitFor({ timeout: 20_000 });
  check('重启后当前会话的历史仍在', true);
  await page.locator('.changes__note', { hasText: 'dsh 重启过' }).waitFor({ timeout: 15_000 }).then(
    () => check('重启后改动汇总退回按文件工具汇总', true),
    () => check('重启后改动汇总退回按文件工具汇总', false),
  );
  const before = diffRequests.length;
  await page.locator('.changes__file', { hasText: 'README.md' }).click();
  await page.waitForTimeout(300);
  const afterRestart = diffRequests.at(-1);
  check(
    '重启后历史 Diff 仍能打开（来自会话日志）',
    diffRequests.length === before + 1 && afterRestart?.kind === 'tool' && reverseToolDiffs(readmeNow, afterRestart.diffs) === '# demo\n\n一个演示项目。\n',
  );
  await send('重启之后还能继续吗');
  await page.locator('.assistant', { hasText: '有什么可以帮你' }).waitFor({ timeout: 30_000 });
  check('重启后可以继续对话', true);
  await shot('11-recovered');

  // 7. 浅色主题
  await load('light');
  // 会话较长时开场只加载最近几轮，等最后一条消息
  await page.locator('.user', { hasText: '重启之后还能继续吗' }).waitFor({ timeout: 10_000 });
  await page.locator('.thread').evaluate((el) => (el.scrollTop = 0));
  await page.locator('.shiki').first().waitFor({ timeout: 10_000 }).catch(() => undefined);
  await shot('12-light');
  // 翻到上面时出现「滚动到底部」按钮，点一下回到底部。
  // 窗口调矮一些，不依赖这个会话开场加载了多少内容
  await page.setViewportSize({ width: 380, height: 480 });
  await page.locator('.thread').evaluate((el) => (el.scrollTop = 0));
  const toBottom = page.getByTestId('to-bottom');
  await toBottom.waitFor({ timeout: 5_000 }).then(
    () => check('往上翻时出现「滚动到底部」按钮', true),
    () => check('往上翻时出现「滚动到底部」按钮', false),
  );
  await shot('12b-to-bottom');
  await toBottom.click();
  await page
    .waitForFunction(() => {
      const el = document.querySelector('.thread');
      return !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 48 && !document.querySelector('[data-testid="to-bottom"]');
    }, undefined, { timeout: 5_000 })
    .then(
      () => check('点按钮回到底部，按钮消失', true),
      () => check('点按钮回到底部，按钮消失', false),
    );
  await page.setViewportSize({ width: 380, height: 760 });

  // 8. 没有 API Key：引导配置，保存到 dsh 要求的凭据名后立即可用
  withoutKey = true;
  const keylessPid = runtime.pid;
  await runtime.restart();
  await page.waitForFunction(() => !document.querySelector('.banner'), undefined, { timeout: 90_000 });
  check('不带 API Key 重启 dsh', runtime.pid !== keylessPid);
  await page.getByRole('button', { name: '新对话' }).click();
  await page.getByTestId('api-key-setup').waitFor({ timeout: 20_000 }).then(
    () => check('没有 API Key 时空状态显示配置引导', true),
    () => check('没有 API Key 时空状态显示配置引导', false),
  );
  await shot('25-api-key');
  await send('你好');
  const keyNotice = page.locator('.notice', { hasText: 'API Key' });
  await keyNotice.waitFor({ timeout: 30_000 });
  inputAnswers.push('local-test-only');
  await keyNotice.getByRole('button', { name: '配置 API Key' }).click();
  await page.locator('.toast', { hasText: 'API Key 已保存' }).waitFor({ timeout: 15_000 }).then(
    () => check('从提示里配置 API Key（保存到 dsh 要求的凭据名）', true),
    () => check('从提示里配置 API Key（保存到 dsh 要求的凭据名）', false),
  );
  await send('配置好了吗');
  await page.locator('.assistant', { hasText: '有什么可以帮你' }).waitFor({ timeout: 30_000 }).then(
    () => check('配置后不用重启就能对话', true),
    () => check('配置后不用重启就能对话', false),
  );

  // 9. 英文界面：切换语言后 Webview 和 Host 生成的文字都换成英文
  setLocale('en');
  controller.localeChanged();
  await page.waitForFunction(() => document.querySelector('textarea')?.getAttribute('placeholder')?.startsWith('Describe a task') ?? false, undefined, { timeout: 10_000 }).then(
    () => check('切换到英文后输入框是英文', true),
    () => check('切换到英文后输入框是英文', false),
  );
  await page.locator('.notice', { hasText: 'No API key is set' }).waitFor({ timeout: 10_000 }).then(
    () => check('对话流里 Host 生成的提示也换成英文', true),
    () => check('对话流里 Host 生成的提示也换成英文', false),
  );
  // 会话标题来自用户自己的消息，不算
  const chrome = [
    ...(await page.locator('.composer').allInnerTexts()),
    ...(await page.locator('.header button').evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label') ?? ''))),
  ];
  check('顶栏和输入框里没有残留的中文', !chrome.some((text) => /[\u4e00-\u9fff]/u.test(text)), chrome.join(' | '));
  await shot('26-english');
  setLocale('zh');

  check('页面没有脚本错误', pageErrors.length === 0, pageErrors.join(' | '));
  const violations = await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations);
  check('没有违反 CSP 的内容', violations.length === 0, violations.join(' | '));
} catch (error) {
  check('未预期的错误', false, error instanceof Error ? error.stack : String(error));
} finally {
  await browser.close();
  server.close();
  controller.dispose();
  connection.dispose();
  await runtime.stop();
  await env.cleanup();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 项通过；截图：${outDir}`);
process.exit(failed.length === 0 ? 0 : 1);
