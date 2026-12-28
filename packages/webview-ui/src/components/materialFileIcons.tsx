/**
 * Kettu 风格 Material Icon Theme 离线文件与语义目录图标系统：
 * - 基于 `@iconify-icons/material-icon-theme` 静态按需打包 + `@iconify/react/offline` 渲染，零网络请求，完全兼容严格 Webview CSP；
 * - 参照 VS Code / Kettu 规则解析：先匹配精确文件名（如 `package.json`、`Dockerfile`、`README.md`），
 *   再按最长复合扩展名优先匹配（如 `.d.ts`、`.test.tsx`、`.spec.ts`、`.config.ts`），最后回退通用文档图标；
 * - 目录按常见语义名称（`src`、`components`、`test`、`docs`、`packages`、`hooks`、`lib`、`styles`、`assets`、`store`、
 *   `types`、`api`、`server`、`client`、`shared`、`dist`、`node_modules`、`.github`、`.vscode` 等）自动区分闭合/展开彩色目录图标。
 */
import type { ComponentPropsWithoutRef } from 'react';
import type { IconifyIcon } from '@iconify/react/offline';
import { Icon } from '@iconify/react/offline';

// 文件图标（Material Icon Theme）
import matAstro from '@iconify-icons/material-icon-theme/astro';
import matAudio from '@iconify-icons/material-icon-theme/audio';
import matBabel from '@iconify-icons/material-icon-theme/babel';
import matC from '@iconify-icons/material-icon-theme/c';
import matCert from '@iconify-icons/material-icon-theme/certificate';
import matChangelog from '@iconify-icons/material-icon-theme/changelog';
import matClaude from '@iconify-icons/material-icon-theme/claude';
import matCmake from '@iconify-icons/material-icon-theme/cmake';
import matConsole from '@iconify-icons/material-icon-theme/console';
import matContributing from '@iconify-icons/material-icon-theme/contributing';
import matCopilot from '@iconify-icons/material-icon-theme/copilot';
import matCpp from '@iconify-icons/material-icon-theme/cpp';
import matCsharp from '@iconify-icons/material-icon-theme/csharp';
import matCss from '@iconify-icons/material-icon-theme/css';
import matCursor from '@iconify-icons/material-icon-theme/cursor';
import matDart from '@iconify-icons/material-icon-theme/dart';
import matDatabase from '@iconify-icons/material-icon-theme/database';
import matDiff from '@iconify-icons/material-icon-theme/diff';
import matDocker from '@iconify-icons/material-icon-theme/docker';
import matDocument from '@iconify-icons/material-icon-theme/document';
import matElixir from '@iconify-icons/material-icon-theme/elixir';
import matEslint from '@iconify-icons/material-icon-theme/eslint';
import matFont from '@iconify-icons/material-icon-theme/font';
import matGhWorkflow from '@iconify-icons/material-icon-theme/github-actions-workflow';
import matGit from '@iconify-icons/material-icon-theme/git';
import matGo from '@iconify-icons/material-icon-theme/go';
import matGradle from '@iconify-icons/material-icon-theme/gradle';
import matGraphql from '@iconify-icons/material-icon-theme/graphql';
import matHaskell from '@iconify-icons/material-icon-theme/haskell';
import matHtml from '@iconify-icons/material-icon-theme/html';
import matHttp from '@iconify-icons/material-icon-theme/http';
import matImage from '@iconify-icons/material-icon-theme/image';
import matJava from '@iconify-icons/material-icon-theme/java';
import matJavascript from '@iconify-icons/material-icon-theme/javascript';
import matJest from '@iconify-icons/material-icon-theme/jest';
import matJson from '@iconify-icons/material-icon-theme/json';
import matKey from '@iconify-icons/material-icon-theme/key';
import matKotlin from '@iconify-icons/material-icon-theme/kotlin';
import matLess from '@iconify-icons/material-icon-theme/less';
import matLicense from '@iconify-icons/material-icon-theme/license';
import matLock from '@iconify-icons/material-icon-theme/lock';
import matLog from '@iconify-icons/material-icon-theme/log';
import matLua from '@iconify-icons/material-icon-theme/lua';
import matMakefile from '@iconify-icons/material-icon-theme/makefile';
import matMarkdown from '@iconify-icons/material-icon-theme/markdown';
import matMatlab from '@iconify-icons/material-icon-theme/matlab';
import matNetlify from '@iconify-icons/material-icon-theme/netlify';
import matNext from '@iconify-icons/material-icon-theme/next';
import matNix from '@iconify-icons/material-icon-theme/nix';
import matNodejs from '@iconify-icons/material-icon-theme/nodejs';
import matNpm from '@iconify-icons/material-icon-theme/npm';
import matNuxt from '@iconify-icons/material-icon-theme/nuxt';
import matObjC from '@iconify-icons/material-icon-theme/objective-c';
import matPdf from '@iconify-icons/material-icon-theme/pdf';
import matPhp from '@iconify-icons/material-icon-theme/php';
import matPlaywright from '@iconify-icons/material-icon-theme/playwright';
import matPnpm from '@iconify-icons/material-icon-theme/pnpm';
import matPowerpoint from '@iconify-icons/material-icon-theme/powerpoint';
import matPrettier from '@iconify-icons/material-icon-theme/prettier';
import matPrisma from '@iconify-icons/material-icon-theme/prisma';
import matProto from '@iconify-icons/material-icon-theme/proto';
import matPython from '@iconify-icons/material-icon-theme/python';
import matReact from '@iconify-icons/material-icon-theme/react';
import matReactTs from '@iconify-icons/material-icon-theme/react-ts';
import matReadme from '@iconify-icons/material-icon-theme/readme';
import matRuby from '@iconify-icons/material-icon-theme/ruby';
import matRust from '@iconify-icons/material-icon-theme/rust';
import matSass from '@iconify-icons/material-icon-theme/sass';
import matScala from '@iconify-icons/material-icon-theme/scala';
import matSettings from '@iconify-icons/material-icon-theme/settings';
import matStorybook from '@iconify-icons/material-icon-theme/storybook';
import matSvelte from '@iconify-icons/material-icon-theme/svelte';
import matSvg from '@iconify-icons/material-icon-theme/svg';
import matSwift from '@iconify-icons/material-icon-theme/swift';
import matTable from '@iconify-icons/material-icon-theme/table';
import matTailwind from '@iconify-icons/material-icon-theme/tailwindcss';
import matTerraform from '@iconify-icons/material-icon-theme/terraform';
import matTestJs from '@iconify-icons/material-icon-theme/test-js';
import matTestJsx from '@iconify-icons/material-icon-theme/test-jsx';
import matTestTs from '@iconify-icons/material-icon-theme/test-ts';
import matToml from '@iconify-icons/material-icon-theme/toml';
import matTsconfig from '@iconify-icons/material-icon-theme/tsconfig';
import matTune from '@iconify-icons/material-icon-theme/tune';
import matTypescript from '@iconify-icons/material-icon-theme/typescript';
import matTypescriptDef from '@iconify-icons/material-icon-theme/typescript-def';
import matVercel from '@iconify-icons/material-icon-theme/vercel';
import matVideo from '@iconify-icons/material-icon-theme/video';
import matVite from '@iconify-icons/material-icon-theme/vite';
import matVitest from '@iconify-icons/material-icon-theme/vitest';
import matVue from '@iconify-icons/material-icon-theme/vue';
import matWebpack from '@iconify-icons/material-icon-theme/webpack';
import matWord from '@iconify-icons/material-icon-theme/word';
import matXml from '@iconify-icons/material-icon-theme/xml';
import matYaml from '@iconify-icons/material-icon-theme/yaml';
import matYarn from '@iconify-icons/material-icon-theme/yarn';
import matZig from '@iconify-icons/material-icon-theme/zig';
import matZip from '@iconify-icons/material-icon-theme/zip';

// 语义目录图标（Material Icon Theme，含闭合/展开双态）
import matFolderApi from '@iconify-icons/material-icon-theme/folder-api';
import matFolderApiOpen from '@iconify-icons/material-icon-theme/folder-api-open';
import matFolderApp from '@iconify-icons/material-icon-theme/folder-app';
import matFolderAppOpen from '@iconify-icons/material-icon-theme/folder-app-open';
import matFolderBase from '@iconify-icons/material-icon-theme/folder-base';
import matFolderBaseOpen from '@iconify-icons/material-icon-theme/folder-base-open';
import matFolderCi from '@iconify-icons/material-icon-theme/folder-ci';
import matFolderCiOpen from '@iconify-icons/material-icon-theme/folder-ci-open';
import matFolderClient from '@iconify-icons/material-icon-theme/folder-client';
import matFolderClientOpen from '@iconify-icons/material-icon-theme/folder-client-open';
import matFolderComponents from '@iconify-icons/material-icon-theme/folder-components';
import matFolderComponentsOpen from '@iconify-icons/material-icon-theme/folder-components-open';
import matFolderConfig from '@iconify-icons/material-icon-theme/folder-config';
import matFolderConfigOpen from '@iconify-icons/material-icon-theme/folder-config-open';
import matFolderCore from '@iconify-icons/material-icon-theme/folder-core';
import matFolderCoreOpen from '@iconify-icons/material-icon-theme/folder-core-open';
import matFolderCss from '@iconify-icons/material-icon-theme/folder-css';
import matFolderCssOpen from '@iconify-icons/material-icon-theme/folder-css-open';
import matFolderDatabase from '@iconify-icons/material-icon-theme/folder-database';
import matFolderDatabaseOpen from '@iconify-icons/material-icon-theme/folder-database-open';
import matFolderDist from '@iconify-icons/material-icon-theme/folder-dist';
import matFolderDistOpen from '@iconify-icons/material-icon-theme/folder-dist-open';
import matFolderDocker from '@iconify-icons/material-icon-theme/folder-docker';
import matFolderDockerOpen from '@iconify-icons/material-icon-theme/folder-docker-open';
import matFolderDocs from '@iconify-icons/material-icon-theme/folder-docs';
import matFolderDocsOpen from '@iconify-icons/material-icon-theme/folder-docs-open';
import matFolderGit from '@iconify-icons/material-icon-theme/folder-git';
import matFolderGitOpen from '@iconify-icons/material-icon-theme/folder-git-open';
import matFolderGithub from '@iconify-icons/material-icon-theme/folder-github';
import matFolderGithubOpen from '@iconify-icons/material-icon-theme/folder-github-open';
import matFolderHook from '@iconify-icons/material-icon-theme/folder-hook';
import matFolderHookOpen from '@iconify-icons/material-icon-theme/folder-hook-open';
import matFolderI18n from '@iconify-icons/material-icon-theme/folder-i18n';
import matFolderI18nOpen from '@iconify-icons/material-icon-theme/folder-i18n-open';
import matFolderImages from '@iconify-icons/material-icon-theme/folder-images';
import matFolderImagesOpen from '@iconify-icons/material-icon-theme/folder-images-open';
import matFolderLib from '@iconify-icons/material-icon-theme/folder-lib';
import matFolderLibOpen from '@iconify-icons/material-icon-theme/folder-lib-open';
import matFolderMock from '@iconify-icons/material-icon-theme/folder-mock';
import matFolderMockOpen from '@iconify-icons/material-icon-theme/folder-mock-open';
import matFolderNode from '@iconify-icons/material-icon-theme/folder-node';
import matFolderNodeOpen from '@iconify-icons/material-icon-theme/folder-node-open';
import matFolderPackages from '@iconify-icons/material-icon-theme/folder-packages';
import matFolderPackagesOpen from '@iconify-icons/material-icon-theme/folder-packages-open';
import matFolderPlugin from '@iconify-icons/material-icon-theme/folder-plugin';
import matFolderPluginOpen from '@iconify-icons/material-icon-theme/folder-plugin-open';
import matFolderPublic from '@iconify-icons/material-icon-theme/folder-public';
import matFolderPublicOpen from '@iconify-icons/material-icon-theme/folder-public-open';
import matFolderRoutes from '@iconify-icons/material-icon-theme/folder-routes';
import matFolderRoutesOpen from '@iconify-icons/material-icon-theme/folder-routes-open';
import matFolderScripts from '@iconify-icons/material-icon-theme/folder-scripts';
import matFolderScriptsOpen from '@iconify-icons/material-icon-theme/folder-scripts-open';
import matFolderServer from '@iconify-icons/material-icon-theme/folder-server';
import matFolderServerOpen from '@iconify-icons/material-icon-theme/folder-server-open';
import matFolderShared from '@iconify-icons/material-icon-theme/folder-shared';
import matFolderSharedOpen from '@iconify-icons/material-icon-theme/folder-shared-open';
import matFolderSrc from '@iconify-icons/material-icon-theme/folder-src';
import matFolderSrcOpen from '@iconify-icons/material-icon-theme/folder-src-open';
import matFolderStore from '@iconify-icons/material-icon-theme/folder-store';
import matFolderStoreOpen from '@iconify-icons/material-icon-theme/folder-store-open';
import matFolderTest from '@iconify-icons/material-icon-theme/folder-test';
import matFolderTestOpen from '@iconify-icons/material-icon-theme/folder-test-open';
import matFolderTheme from '@iconify-icons/material-icon-theme/folder-theme';
import matFolderThemeOpen from '@iconify-icons/material-icon-theme/folder-theme-open';
import matFolderTools from '@iconify-icons/material-icon-theme/folder-tools';
import matFolderToolsOpen from '@iconify-icons/material-icon-theme/folder-tools-open';
import matFolderTypescript from '@iconify-icons/material-icon-theme/folder-typescript';
import matFolderTypescriptOpen from '@iconify-icons/material-icon-theme/folder-typescript-open';
import matFolderUtils from '@iconify-icons/material-icon-theme/folder-utils';
import matFolderUtilsOpen from '@iconify-icons/material-icon-theme/folder-utils-open';
import matFolderViews from '@iconify-icons/material-icon-theme/folder-views';
import matFolderViewsOpen from '@iconify-icons/material-icon-theme/folder-views-open';
import matFolderVscode from '@iconify-icons/material-icon-theme/folder-vscode';
import matFolderVscodeOpen from '@iconify-icons/material-icon-theme/folder-vscode-open';

const EXACT_FILE_ICONS: Readonly<Record<string, IconifyIcon>> = {
  'package.json': matNodejs,
  'package-lock.json': matNpm,
  '.npmrc': matNpm,
  '.npmignore': matNpm,
  'pnpm-lock.yaml': matPnpm,
  'pnpm-workspace.yaml': matPnpm,
  '.pnpmfile.cjs': matPnpm,
  'yarn.lock': matYarn,
  '.yarnrc': matYarn,
  '.yarnrc.yml': matYarn,
  'tsconfig.json': matTsconfig,
  'jsconfig.json': matTsconfig,
  'dockerfile': matDocker,
  'docker-compose.yml': matDocker,
  'docker-compose.yaml': matDocker,
  'compose.yml': matDocker,
  'compose.yaml': matDocker,
  '.dockerignore': matDocker,
  '.gitignore': matGit,
  '.gitattributes': matGit,
  '.gitmodules': matGit,
  '.gitkeep': matGit,
  'readme': matReadme,
  'readme.md': matReadme,
  'readme.txt': matReadme,
  'changelog': matChangelog,
  'changelog.md': matChangelog,
  'contributing.md': matContributing,
  'license': matLicense,
  'license.md': matLicense,
  'license.txt': matLicense,
  'copying': matLicense,
  'makefile': matMakefile,
  'gnumakefile': matMakefile,
  'cmakelists.txt': matCmake,
  'claude.md': matClaude,
  '.cursorrules': matCursor,
  '.cursorignore': matCursor,
  'copilot-instructions.md': matCopilot,
  'vercel.json': matVercel,
  'netlify.toml': matNetlify,
  '.editorconfig': matSettings,
  '.nvmrc': matNodejs,
  '.node-version': matNodejs,
  'cargo.toml': matRust,
  'cargo.lock': matLock,
  'go.mod': matGo,
  'go.sum': matGo,
  'gradlew': matGradle,
  'gradlew.bat': matGradle,
  'build.gradle': matGradle,
  'build.gradle.kts': matGradle,
  'settings.gradle': matGradle,
  'settings.gradle.kts': matGradle,
  'schema.prisma': matPrisma,
  'tailwind.config.js': matTailwind,
  'tailwind.config.ts': matTailwind,
  'tailwind.config.mjs': matTailwind,
  'tailwind.config.cjs': matTailwind,
  'next.config.js': matNext,
  'next.config.mjs': matNext,
  'next.config.ts': matNext,
  'nuxt.config.ts': matNuxt,
  'nuxt.config.js': matNuxt,
  'astro.config.mjs': matAstro,
  'astro.config.ts': matAstro,
  'webpack.config.js': matWebpack,
  'webpack.config.ts': matWebpack,
  'babel.config.js': matBabel,
  'babel.config.json': matBabel,
  '.babelrc': matBabel,
};

const EXTENSION_ICONS: Readonly<Record<string, IconifyIcon>> = {
  // 复合扩展名（最长优先）
  'd.ts': matTypescriptDef,
  'd.mts': matTypescriptDef,
  'd.cts': matTypescriptDef,
  'test.ts': matTestTs,
  'spec.ts': matTestTs,
  'test.tsx': matTestJsx,
  'spec.tsx': matTestJsx,
  'test.jsx': matTestJsx,
  'spec.jsx': matTestJsx,
  'test.js': matTestJs,
  'spec.js': matTestJs,
  'stories.tsx': matStorybook,
  'stories.ts': matStorybook,
  'stories.jsx': matStorybook,
  'stories.js': matStorybook,
  'gradle.kts': matGradle,
  // 单扩展名
  ts: matTypescript,
  mts: matTypescript,
  cts: matTypescript,
  tsx: matReactTs,
  js: matJavascript,
  mjs: matJavascript,
  cjs: matJavascript,
  jsx: matReact,
  json: matJson,
  jsonc: matJson,
  json5: matJson,
  md: matMarkdown,
  mdx: matMarkdown,
  markdown: matMarkdown,
  html: matHtml,
  htm: matHtml,
  xml: matXml,
  plist: matXml,
  css: matCss,
  scss: matSass,
  sass: matSass,
  less: matLess,
  vue: matVue,
  svelte: matSvelte,
  astro: matAstro,
  py: matPython,
  pyi: matPython,
  pyw: matPython,
  ipynb: matPython,
  go: matGo,
  rs: matRust,
  java: matJava,
  kt: matKotlin,
  kts: matKotlin,
  gradle: matGradle,
  c: matC,
  h: matC,
  cc: matCpp,
  cpp: matCpp,
  cxx: matCpp,
  hpp: matCpp,
  hh: matCpp,
  hxx: matCpp,
  cs: matCsharp,
  rb: matRuby,
  gemspec: matRuby,
  php: matPhp,
  swift: matSwift,
  m: matObjC,
  mm: matObjC,
  mlx: matMatlab,
  mat: matMatlab,
  lua: matLua,
  zig: matZig,
  dart: matDart,
  ex: matElixir,
  exs: matElixir,
  hs: matHaskell,
  scala: matScala,
  nix: matNix,
  sh: matConsole,
  bash: matConsole,
  zsh: matConsole,
  fish: matConsole,
  ps1: matConsole,
  bat: matConsole,
  cmd: matConsole,
  yml: matYaml,
  yaml: matYaml,
  toml: matToml,
  ini: matSettings,
  cfg: matSettings,
  conf: matSettings,
  properties: matSettings,
  env: matTune,
  sql: matDatabase,
  sqlite: matDatabase,
  db: matDatabase,
  graphql: matGraphql,
  gql: matGraphql,
  prisma: matPrisma,
  proto: matProto,
  tf: matTerraform,
  tfvars: matTerraform,
  http: matHttp,
  rest: matHttp,
  svg: matSvg,
  png: matImage,
  jpg: matImage,
  jpeg: matImage,
  gif: matImage,
  webp: matImage,
  ico: matImage,
  bmp: matImage,
  avif: matImage,
  pdf: matPdf,
  doc: matWord,
  docx: matWord,
  ppt: matPowerpoint,
  pptx: matPowerpoint,
  csv: matTable,
  tsv: matTable,
  xls: matTable,
  xlsx: matTable,
  zip: matZip,
  tar: matZip,
  gz: matZip,
  tgz: matZip,
  '7z': matZip,
  rar: matZip,
  vsix: matZip,
  jar: matZip,
  mp3: matAudio,
  wav: matAudio,
  ogg: matAudio,
  flac: matAudio,
  m4a: matAudio,
  mp4: matVideo,
  mov: matVideo,
  webm: matVideo,
  avi: matVideo,
  mkv: matVideo,
  woff: matFont,
  woff2: matFont,
  ttf: matFont,
  otf: matFont,
  eot: matFont,
  pem: matKey,
  key: matKey,
  pub: matKey,
  crt: matCert,
  cer: matCert,
  p12: matCert,
  lock: matLock,
  diff: matDiff,
  patch: matDiff,
  log: matLog,
  txt: matDocument,
};

const FOLDER_ICONS: Readonly<Record<string, readonly [IconifyIcon, IconifyIcon]>> = {
  src: [matFolderSrc, matFolderSrcOpen],
  source: [matFolderSrc, matFolderSrcOpen],
  components: [matFolderComponents, matFolderComponentsOpen],
  component: [matFolderComponents, matFolderComponentsOpen],
  ui: [matFolderComponents, matFolderComponentsOpen],
  test: [matFolderTest, matFolderTestOpen],
  tests: [matFolderTest, matFolderTestOpen],
  __tests__: [matFolderTest, matFolderTestOpen],
  spec: [matFolderTest, matFolderTestOpen],
  e2e: [matFolderTest, matFolderTestOpen],
  docs: [matFolderDocs, matFolderDocsOpen],
  doc: [matFolderDocs, matFolderDocsOpen],
  documentation: [matFolderDocs, matFolderDocsOpen],
  packages: [matFolderPackages, matFolderPackagesOpen],
  pkg: [matFolderPackages, matFolderPackagesOpen],
  assets: [matFolderImages, matFolderImagesOpen],
  images: [matFolderImages, matFolderImagesOpen],
  img: [matFolderImages, matFolderImagesOpen],
  media: [matFolderImages, matFolderImagesOpen],
  icons: [matFolderImages, matFolderImagesOpen],
  hooks: [matFolderHook, matFolderHookOpen],
  hook: [matFolderHook, matFolderHookOpen],
  lib: [matFolderLib, matFolderLibOpen],
  libs: [matFolderLib, matFolderLibOpen],
  styles: [matFolderCss, matFolderCssOpen],
  style: [matFolderCss, matFolderCssOpen],
  css: [matFolderCss, matFolderCssOpen],
  config: [matFolderConfig, matFolderConfigOpen],
  configs: [matFolderConfig, matFolderConfigOpen],
  settings: [matFolderConfig, matFolderConfigOpen],
  scripts: [matFolderScripts, matFolderScriptsOpen],
  script: [matFolderScripts, matFolderScriptsOpen],
  public: [matFolderPublic, matFolderPublicOpen],
  static: [matFolderPublic, matFolderPublicOpen],
  utils: [matFolderUtils, matFolderUtilsOpen],
  util: [matFolderUtils, matFolderUtilsOpen],
  helpers: [matFolderUtils, matFolderUtilsOpen],
  views: [matFolderViews, matFolderViewsOpen],
  pages: [matFolderViews, matFolderViewsOpen],
  store: [matFolderStore, matFolderStoreOpen],
  stores: [matFolderStore, matFolderStoreOpen],
  state: [matFolderStore, matFolderStoreOpen],
  types: [matFolderTypescript, matFolderTypescriptOpen],
  typings: [matFolderTypescript, matFolderTypescriptOpen],
  dist: [matFolderDist, matFolderDistOpen],
  build: [matFolderDist, matFolderDistOpen],
  out: [matFolderDist, matFolderDistOpen],
  output: [matFolderDist, matFolderDistOpen],
  '.github': [matFolderGithub, matFolderGithubOpen],
  github: [matFolderGithub, matFolderGithubOpen],
  node_modules: [matFolderNode, matFolderNodeOpen],
  '.vscode': [matFolderVscode, matFolderVscodeOpen],
  api: [matFolderApi, matFolderApiOpen],
  routes: [matFolderRoutes, matFolderRoutesOpen],
  router: [matFolderRoutes, matFolderRoutesOpen],
  server: [matFolderServer, matFolderServerOpen],
  backend: [matFolderServer, matFolderServerOpen],
  host: [matFolderServer, matFolderServerOpen],
  client: [matFolderClient, matFolderClientOpen],
  frontend: [matFolderClient, matFolderClientOpen],
  web: [matFolderClient, matFolderClientOpen],
  webview: [matFolderClient, matFolderClientOpen],
  shared: [matFolderShared, matFolderSharedOpen],
  common: [matFolderShared, matFolderSharedOpen],
  i18n: [matFolderI18n, matFolderI18nOpen],
  locales: [matFolderI18n, matFolderI18nOpen],
  locale: [matFolderI18n, matFolderI18nOpen],
  db: [matFolderDatabase, matFolderDatabaseOpen],
  database: [matFolderDatabase, matFolderDatabaseOpen],
  prisma: [matFolderDatabase, matFolderDatabaseOpen],
  docker: [matFolderDocker, matFolderDockerOpen],
  mock: [matFolderMock, matFolderMockOpen],
  mocks: [matFolderMock, matFolderMockOpen],
  fixtures: [matFolderMock, matFolderMockOpen],
  fakes: [matFolderMock, matFolderMockOpen],
  ci: [matFolderCi, matFolderCiOpen],
  workflows: [matFolderCi, matFolderCiOpen],
  tools: [matFolderTools, matFolderToolsOpen],
  plugins: [matFolderPlugin, matFolderPluginOpen],
  plugin: [matFolderPlugin, matFolderPluginOpen],
  extensions: [matFolderPlugin, matFolderPluginOpen],
  extension: [matFolderPlugin, matFolderPluginOpen],
  themes: [matFolderTheme, matFolderThemeOpen],
  theme: [matFolderTheme, matFolderThemeOpen],
  '.git': [matFolderGit, matFolderGitOpen],
  git: [matFolderGit, matFolderGitOpen],
  app: [matFolderApp, matFolderAppOpen],
  core: [matFolderCore, matFolderCoreOpen],
};

function baseNameOf(rawPath: string): string {
  const clean = rawPath.trim().replace(/[\\/]+$/u, '');
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase();
}

/** 按 Kettu / Material Icon Theme 规则解析文件图标数据。 */
export function resolveMaterialFileIcon(filePath: string): IconifyIcon {
  const norm = filePath.replace(/\\/gu, '/').toLowerCase();
  const base = baseNameOf(filePath);
  if (!base) return matDocument;

  if (norm.includes('.github/workflows/') && (base.endsWith('.yml') || base.endsWith('.yaml'))) {
    return matGhWorkflow;
  }

  const exact = EXACT_FILE_ICONS[base];
  if (exact) return exact;

  if (base.startsWith('.env')) return matTune;
  if (base.startsWith('tsconfig.') && base.endsWith('.json')) return matTsconfig;
  if (base.startsWith('vite.config.')) return matVite;
  if (base.startsWith('vitest.config.')) return matVitest;
  if (base.startsWith('jest.config.')) return matJest;
  if (base.startsWith('playwright.config.')) return matPlaywright;
  if (base.startsWith('eslint.config.') || base.startsWith('.eslintrc') || base === '.eslintignore') return matEslint;
  if (base.startsWith('prettier.config.') || base.startsWith('.prettierrc') || base === '.prettierignore') return matPrettier;
  if (base.startsWith('dockerfile')) return matDocker;
  if (base.startsWith('readme.')) return matReadme;
  if (base.startsWith('license.')) return matLicense;

  // 最长复合扩展名优先（如 foo.test.tsx -> test.tsx -> tsx）
  let dot = base.indexOf('.');
  while (dot >= 0 && dot < base.length - 1) {
    const ext = base.slice(dot + 1);
    const matched = EXTENSION_ICONS[ext];
    if (matched) return matched;
    dot = base.indexOf('.', dot + 1);
  }

  return matDocument;
}

/** 按目录名与展开态解析 Material Icon Theme 语义目录图标数据。 */
export function resolveMaterialFolderIcon(folderPath: string, open = false): IconifyIcon {
  const base = baseNameOf(folderPath);
  const pair = FOLDER_ICONS[base];
  if (pair) return open ? pair[1] : pair[0];
  return open ? matFolderBaseOpen : matFolderBase;
}

export const MATERIAL_DEFAULT_FOLDER_ICON = matFolderBase;
export const MATERIAL_DEFAULT_FOLDER_OPEN_ICON = matFolderBaseOpen;

type MaterialIconProps = Omit<ComponentPropsWithoutRef<typeof Icon>, 'icon' | 'ref'>;

export const VscodeFolderIcon = (props: MaterialIconProps) => (
  <Icon icon={matFolderBase} width={16} height={16} {...props} />
);
export const VscodeFolderOpenIcon = (props: MaterialIconProps) => (
  <Icon icon={matFolderBaseOpen} width={16} height={16} {...props} />
);

export type FileIconKind =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'json'
  | 'markdown'
  | 'css'
  | 'scss'
  | 'less'
  | 'html'
  | 'xml'
  | 'vue'
  | 'svelte'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'kotlin'
  | 'gradle'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'ruby'
  | 'php'
  | 'swift'
  | 'shell'
  | 'yaml'
  | 'toml'
  | 'dotenv'
  | 'ini'
  | 'docker'
  | 'git'
  | 'npm'
  | 'pnpm'
  | 'yarn'
  | 'tsconfig'
  | 'vite'
  | 'vitest'
  | 'eslint'
  | 'prettier'
  | 'sql'
  | 'graphql'
  | 'prisma'
  | 'svg'
  | 'image'
  | 'pdf'
  | 'archive'
  | 'csv'
  | 'excel'
  | 'audio'
  | 'video'
  | 'font'
  | 'key'
  | 'diff'
  | 'license'
  | 'text'
  | 'file';

/** 根据文件名与扩展名推断 VS Code 图标分类。 */
export function resolveFileIconKind(path?: string): FileIconKind {
  const normalized = (path ?? '').replace(/\\/gu, '/');
  const name = (normalized.slice(normalized.lastIndexOf('/') + 1) || normalized).toLowerCase();

  if (name === 'package.json' || name === 'package-lock.json' || name === '.npmrc' || name === '.npmignore') return 'npm';
  if (name === 'pnpm-lock.yaml' || name === 'pnpm-workspace.yaml' || name === '.pnpmfile.cjs') return 'pnpm';
  if (name === 'yarn.lock' || name === '.yarnrc' || name === '.yarnrc.yml') return 'yarn';
  if (/^tsconfig(?:\..+)?\.json$/u.test(name) || /^jsconfig(?:\..+)?\.json$/u.test(name)) return 'tsconfig';
  if (/^vite\.config\./u.test(name)) return 'vite';
  if (/^vitest\.config\./u.test(name)) return 'vitest';
  if (/^(?:eslint\.config\.|\.eslintrc)/u.test(name)) return 'eslint';
  if (/^(?:prettier\.config\.|\.prettierrc|\.prettierignore)/u.test(name)) return 'prettier';
  if (name === 'dockerfile' || name.startsWith('dockerfile.') || name === '.dockerignore' || /^docker-compose.*\.(?:ya?ml)$/u.test(name)) {
    return 'docker';
  }
  if (name === '.gitignore' || name === '.gitattributes' || name === '.gitmodules' || name === '.gitkeep') return 'git';
  if (name === '.env' || name.startsWith('.env.')) return 'dotenv';
  if (name === 'license' || name.startsWith('license.') || name === 'copying') return 'license';
  if (name === 'build.gradle' || name === 'build.gradle.kts' || name === 'settings.gradle' || name === 'settings.gradle.kts') {
    return 'gradle';
  }

  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  switch (ext) {
    case 'ts':
    case 'mts':
    case 'cts':
      return 'typescript';
    case 'tsx':
      return 'tsx';
    case 'js':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'jsx':
      return 'jsx';
    case 'json':
    case 'jsonc':
    case 'json5':
    case 'ndjson':
      return 'json';
    case 'md':
    case 'mdx':
    case 'markdown':
      return 'markdown';
    case 'css':
      return 'css';
    case 'scss':
    case 'sass':
      return 'scss';
    case 'less':
      return 'less';
    case 'html':
    case 'htm':
    case 'xhtml':
      return 'html';
    case 'xml':
    case 'plist':
      return 'xml';
    case 'vue':
      return 'vue';
    case 'svelte':
      return 'svelte';
    case 'py':
    case 'pyi':
      return 'python';
    case 'go':
      return 'go';
    case 'rs':
      return 'rust';
    case 'java':
      return 'java';
    case 'kt':
    case 'kts':
      return 'kotlin';
    case 'gradle':
      return 'gradle';
    case 'c':
    case 'h':
      return 'c';
    case 'cpp':
    case 'cc':
    case 'cxx':
    case 'hpp':
    case 'hh':
      return 'cpp';
    case 'cs':
      return 'csharp';
    case 'rb':
      return 'ruby';
    case 'php':
      return 'php';
    case 'swift':
      return 'swift';
    case 'sh':
    case 'bash':
    case 'zsh':
    case 'fish':
    case 'ps1':
    case 'bat':
    case 'cmd':
      return 'shell';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'toml':
      return 'toml';
    case 'ini':
    case 'cfg':
    case 'conf':
    case 'properties':
    case 'editorconfig':
      return 'ini';
    case 'sql':
    case 'sqlite':
    case 'db':
      return 'sql';
    case 'graphql':
    case 'gql':
      return 'graphql';
    case 'prisma':
      return 'prisma';
    case 'svg':
      return 'svg';
    case 'png':
    case 'jpg':
    case 'jpeg':
    case 'gif':
    case 'webp':
    case 'ico':
    case 'bmp':
    case 'avif':
      return 'image';
    case 'pdf':
      return 'pdf';
    case 'zip':
    case 'tar':
    case 'gz':
    case 'tgz':
    case '7z':
    case 'rar':
    case 'vsix':
    case 'jar':
      return 'archive';
    case 'csv':
    case 'tsv':
      return 'csv';
    case 'xls':
    case 'xlsx':
      return 'excel';
    case 'mp3':
    case 'wav':
    case 'ogg':
    case 'flac':
    case 'm4a':
      return 'audio';
    case 'mp4':
    case 'mov':
    case 'webm':
    case 'avi':
    case 'mkv':
      return 'video';
    case 'woff':
    case 'woff2':
    case 'ttf':
    case 'otf':
    case 'eot':
      return 'font';
    case 'pem':
    case 'key':
    case 'crt':
    case 'cer':
    case 'pub':
    case 'p12':
      return 'key';
    case 'diff':
    case 'patch':
      return 'diff';
    case 'txt':
    case 'rst':
    case 'adoc':
    case 'log':
      return 'text';
    default:
      return 'file';
  }
}

/** 按文件路径/目录名渲染 Kettu 风格离线 Material Icon Theme 图标（`@iconify-icons/material-icon-theme`）。 */
export function FileTypeIcon({
  path,
  folder = false,
  open = false,
  className,
  width = 16,
  height = 16,
  ...rest
}: MaterialIconProps & { readonly path?: string; readonly folder?: boolean; readonly open?: boolean }) {
  const kind = folder ? 'folder' : resolveFileIconKind(path);
  const iconData = folder
    ? resolveMaterialFolderIcon(path ?? '', open)
    : resolveMaterialFileIcon(path ?? '');
  return (
    <Icon
      icon={iconData}
      width={width}
      height={height}
      data-file-icon-kind={kind}
      className={className}
      {...rest}
    />
  );
}

/** 渲染 Kettu 风格 Material 文件或语义目录图标。 */
export function MaterialFileIcon({
  path,
  folder = false,
  open = false,
  className = 'size-4',
}: {
  readonly path: string;
  readonly folder?: boolean;
  readonly open?: boolean;
  readonly className?: string;
}) {
  const iconData = folder ? resolveMaterialFolderIcon(path, open) : resolveMaterialFileIcon(path);
  return <Icon icon={iconData} width="1em" height="1em" className={className} aria-hidden="true" />;
}
