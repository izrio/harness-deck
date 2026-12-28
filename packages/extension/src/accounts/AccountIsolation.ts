/**
 * 各智能体官方多账号的隔离环境准备、凭据槽位快照切换（Antigravity）与安全清理。
 *
 * 设计原则：
 * 1. L1 原生目录隔离（Claude / Codex / Pi / CodeBuddy / OpenCode）：
 *    绝不覆写进程 `HOME`，只使用各 CLI 原生配置目录环境变量，避免破坏 bash 工具里的 ~/.ssh、~/.gitconfig。
 *    默认仅隔离凭据文件，通过软链共享项目历史会话；勾选 `isolateSessions` 时则完全独立。
 * 2. L2 凭据槽位快照（Antigravity）：
 *    将 `~/.gemini/antigravity-cli/antigravity-oauth-token` 按账号加密托管在 SecretStorage 中，
 *    切换账号时自动备份当前槽位并原子写入目标账号槽位（权限 0600）。
 * 3. L1 API Key 隔离（DeepSeek dsh）：
 *    每个官方账号的 API Key 存在 SecretStorage 中，通过环境变量 `DEEPSEEK_API_KEY` 注入。
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { AccountConfig, AccountRegion } from '@harness-deck/shared';
import type {
  BindMountSpec,
  IsolationLevel,
  SessionGatewayBinding,
  SessionIsolationSpec,
} from '../daemon/types.ts';
import type { SecretStore } from '../host/HostPlatform.ts';
import { parseEpochMs, rec, type Rec } from '../quota/util.ts';
import { isWslEnvironment } from '../runtime/wsl.ts';
import {
  accountApiKeySecretKey,
  accountCookieSecretKey,
  accountSlotSecretKey,
  isSystemAccountId,
  systemAccountId,
} from './AccountStore.ts';

export interface AccountLaunchPatch {
  readonly env: Record<string, string | undefined>;
  /** 仅当 L1 隔离改变了配置目录时提供，供会话扫描与额度查询同步对齐。 */
  readonly configDir?: string;
  /** 当底层通过 CLI 参数切换独立配置目录时（如 Antigravity `--gemini-dir`），追加的启动参数。 */
  readonly extraArgs?: readonly string[];
  /** 声明式 Rust 隔离策略（供 `halo-daemon` 实施 mount-ns、Landlock 与零明文凭据代理）。 */
  readonly isolation?: SessionIsolationSpec;
  /** 已被剥离且未由当前账号重新设置的宿主冲突环境变量名（供子进程启动器/Rust 隔离层移除继承值）。 */
  readonly stripEnvKeys?: readonly string[];
  /** 当 `codebuddy` 账号在本次启动中实际写入/占用了本机磁盘 OAuth 槽位时为 `true`。 */
  readonly usedCodebuddyDiskSlot?: boolean;
  /** 当 `codebuddy` 本次启动使用只读内存快照交接（`CODEBUDDY_CREDENTIALS_IN_MEMORY=1`）时记录传入的 accessToken 与账号键，便于 401 时精确触发单飞刷新。 */
  readonly codebuddyHandoverAccessToken?: string;
  readonly codebuddyHandoverAccountKey?: string;
  /** 本次启动创建的临时凭据快照或互斥租约清理回调（进程退出或启动失败时务必调用）。 */
  readonly cleanup?: () => Promise<void>;
}

const STRIP_ENV_KEYS_BY_BACKEND: Readonly<Record<string, readonly string[]>> = {
  claude: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ],
  codex: [
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_ORG_ID',
    'OPENAI_ORGANIZATION',
    'CODEX_API_KEY',
  ],
  pi: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'DEEPSEEK_API_KEY',
  ],
  'oh-my-pi': [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'DEEPSEEK_API_KEY',
  ],
  opencode: [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'DEEPSEEK_API_KEY',
  ],
  codebuddy: ['CODEBUDDY_COOKIE', 'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'],
  antigravity: [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_APPLICATION_CREDENTIALS',
    'GEMINI_CLI_HOME',
  ],
  dsh: ['DEEPSEEK_API_KEY'],
};

/** 返回非系统独立账号启动时需要从宿主环境剥离的冲突凭据/端点环境变量名。 */
export function accountStripEnvKeys(backendId: string, accountId: string): string[] {
  if (isSystemAccountId(accountId)) return [];
  const keys = STRIP_ENV_KEYS_BY_BACKEND[backendId.trim().toLowerCase()];
  return keys ? [...keys] : [];
}

const ANTIGRAVITY_PRIMARY_REL = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const ANTIGRAVITY_FALLBACK_REL = join('.gemini', 'jetski-standalone-oauth-token');
export const SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY = 'harnessDeck.account.loggedOut.system:antigravity';
const ZCODE_SECRET_MIN_BYTES = 32;
const ZCODE_SECRET_MAX_BYTES = 4096;

/**
 * 解析 ZCode v2 共享凭据文件路径（与 `zcode-app-cli` 保持一致）：
 * 1. `ZCODE_CLI_CREDENTIALS_FILE`
 * 2. `<ZCODE_DATA_BASE_DIR | desktop setting.json dataBaseDir | HOME>/.zcode/v2/credentials.json`
 */
export async function resolveZcodeCredentialsPath(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const explicitFile = env?.ZCODE_CLI_CREDENTIALS_FILE?.trim();
  if (explicitFile) return resolve(explicitFile);
  const userHome = resolveUserHome(env);
  let baseDir = env?.ZCODE_DATA_BASE_DIR?.trim();
  if (!baseDir) {
    try {
      const raw = await readFile(join(userHome, '.zcode', 'v2', 'setting.json'), 'utf8');
      const parsed = rec(JSON.parse(raw));
      if (typeof parsed?.dataBaseDir === 'string' && parsed.dataBaseDir.trim()) {
        baseDir = parsed.dataBaseDir.trim();
      }
    } catch {
      // ignore missing or unreadable desktop setting.json
    }
  }
  return join(baseDir ? resolve(baseDir) : userHome, '.zcode', 'v2', 'credentials.json');
}

/**
 * 判断当前 Linux 环境是否缺少可用的系统凭据仓库（Secret Service）：
 * 覆盖无头服务器、Remote-SSH、Docker/DevContainer、Codespaces、WSL 与无 D-Bus 会话总线的环境。
 */
export function isHeadlessLinuxCredentialEnv(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  procVersion?: string,
): boolean {
  if (platform !== 'linux') return false;
  if (!env.DBUS_SESSION_BUS_ADDRESS?.trim()) return true;
  if (!env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) return true;
  if (isWslEnvironment(env, procVersion)) return true;
  if (
    env.SSH_CONNECTION?.trim() ||
    env.SSH_CLIENT?.trim() ||
    env.SSH_TTY?.trim() ||
    env.REMOTE_CONTAINERS?.trim() ||
    env.CODESPACES?.trim() ||
    env.VSCODE_REMOTE_CONTAINERS_SESSION?.trim()
  ) {
    return true;
  }
  return false;
}

async function isValidZcodeSecretFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    const raw = await readFile(filePath, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    return bytes >= ZCODE_SECRET_MIN_BYTES && bytes <= ZCODE_SECRET_MAX_BYTES;
  } catch {
    return false;
  }
}

/**
 * 为无头 Linux 环境下的 ZCode 准备受管凭据加密密钥文件（`<v2Dir>/credential-secret`，0600 权限、32 字节 base64url）：
 * - 若用户已显式配置 `ZCODE_CREDENTIAL_SECRET` 或 `ZCODE_CREDENTIAL_SECRET_FILE`，直接尊重用户配置（避免同时设置两个受管密钥源而报错）；
 * - 若现有凭据已绑定系统钥匙串（`credential-source === "os"` 或 `credentials.json` 含 `enc:v2:os:`），绝不强行切到受管密钥文件；
 * - 若同目录 `credential-secret` 已存在且有效，直接复用其路径；
 * - 否则仅在无头 Linux 环境下原子创建（`wx` + `0600`），避免并发覆写已有密钥；路径与 ZCode 内置同目录回退一致，终端单独运行 `zcode` 也能解密。
 */
export async function ensureZcodeManagedSecretFile(params: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly procVersion?: string;
}): Promise<string | undefined> {
  const { env, platform = process.platform, procVersion } = params;
  if (env.ZCODE_CREDENTIAL_SECRET?.trim() || env.ZCODE_CREDENTIAL_SECRET_FILE?.trim()) {
    return undefined;
  }

  const credentialsPath = await resolveZcodeCredentialsPath(env);
  const v2Dir = dirname(credentialsPath);

  const sourceMarker = await readFile(join(v2Dir, 'credential-source'), 'utf8').catch(() => undefined);
  if (sourceMarker?.trim() === 'os') {
    return undefined;
  }
  const existingCredentials = await readFile(credentialsPath, 'utf8').catch(() => undefined);
  if (existingCredentials?.includes('enc:v2:os:')) {
    return undefined;
  }

  const secretPath = join(v2Dir, 'credential-secret');
  const existingInfo = await stat(secretPath).catch(() => undefined);
  if (existingInfo) {
    if (!existingInfo.isFile()) return undefined;
    if (platform !== 'win32' && (existingInfo.mode & 0o077) !== 0) {
      await chmod(secretPath, 0o600).catch(() => undefined);
    }
    return (await isValidZcodeSecretFile(secretPath)) ? secretPath : undefined;
  }

  if (!isHeadlessLinuxCredentialEnv(env, platform, procVersion)) {
    return undefined;
  }

  await mkdir(v2Dir, { recursive: true, mode: 0o700 });
  if (platform !== 'win32') {
    await chmod(v2Dir, 0o700).catch(() => undefined);
  }

  const secret = randomBytes(ZCODE_SECRET_MIN_BYTES).toString('base64url');
  try {
    await writeFile(secretPath, secret, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (platform !== 'win32') {
      await chmod(secretPath, 0o600).catch(() => undefined);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EEXIST') return undefined;
  }

  return (await isValidZcodeSecretFile(secretPath)) ? secretPath : undefined;
}

export function resolveUserHome(env?: Readonly<Record<string, string | undefined>>): string {
  return env?.HOME?.trim() || env?.USERPROFILE?.trim() || homedir();
}

export function safeSegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 120);
  if (!cleaned || /^\.+$/u.test(cleaned)) return 'default';
  return cleaned;
}

/** 独立账号的受控本地隔离根目录：`<storageRoot>/accounts/<backendId>/<accountId>`。 */
export function accountIsolationDir(storageRoot: string, backendId: string, accountId: string): string {
  return join(storageRoot, 'accounts', safeSegment(backendId.toLowerCase()), safeSegment(accountId));
}

function isStrictTwoLevelAccountDir(storageRoot: string, targetDir: string): boolean {
  const accountsRoot = resolve(storageRoot, 'accounts');
  const resolvedTarget = resolve(targetDir);
  const rel = relative(accountsRoot, resolvedTarget);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return false;
  const parts = rel.split(sep).filter(Boolean);
  return parts.length === 2 && parts.every((p) => p !== '.' && p !== '..');
}

async function unlinkIfSymlink(targetPath: string): Promise<void> {
  const info = await lstat(targetPath).catch(() => undefined);
  if (info?.isSymbolicLink()) {
    await unlink(targetPath).catch(() => undefined);
  }
}

async function stripOauthAccountFromClaudeJson(claudeJsonPath: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(claudeJsonPath, 'utf8');
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const obj = parsed as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(obj, 'oauthAccount')) return;
  delete obj.oauthAccount;
  await writeFileAtomicPrivate(claudeJsonPath, `${JSON.stringify(obj, null, 2)}\n`).catch(() => undefined);
}

export function antigravityPrimaryTokenPath(env?: Readonly<Record<string, string | undefined>>): string {
  return join(resolveUserHome(env), ANTIGRAVITY_PRIMARY_REL);
}

export function antigravityFallbackTokenPath(env?: Readonly<Record<string, string | undefined>>): string {
  return join(resolveUserHome(env), ANTIGRAVITY_FALLBACK_REL);
}

export interface AntigravityIsolationPaths {
  readonly accountHome: string;
  readonly geminiDir: string;
  readonly appDataDir: string;
  readonly tokenPath: string;
}

export function antigravityAccountIsolationPaths(
  storageRoot: string,
  backendId: string,
  accountId: string,
): AntigravityIsolationPaths {
  const accountHome = accountIsolationDir(storageRoot, backendId, accountId);
  const geminiDir = join(accountHome, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity-cli');
  const tokenPath = join(appDataDir, 'antigravity-oauth-token');
  return { accountHome, geminiDir, appDataDir, tokenPath };
}

/** 返回用于解析 `antigravity-oauth-token` 与短期 `agy -p /usage` 配额查询的环境（不用于主交互进程 HOME 覆盖）。 */
export function antigravityQuotaEnvForAccount(
  baseEnv: Readonly<Record<string, string | undefined>>,
  storageRoot: string,
  backendId: string,
  accountId: string,
): Record<string, string | undefined> {
  if (isSystemAccountId(accountId)) {
    return { ...baseEnv };
  }
  const { accountHome } = antigravityAccountIsolationPaths(storageRoot, backendId, accountId);
  return {
    ...baseEnv,
    HOME: accountHome,
    USERPROFILE: accountHome,
  };
}

/**
 * 将历史上仅存在 SecretStorage（`accountSlotSecretKey`）的独立 Antigravity 账号凭据
 * 一次性落盘到 L1 隔离目录 `<accountDir>/.gemini/antigravity-cli/antigravity-oauth-token`（0600），
 * 并在磁盘文件已被 CLI 续期更新时同步回 SecretStorage（供导入/导出与快速元数据读取复用）。
 */
export async function ensureAntigravityIsolatedTokenHydrated(params: {
  readonly storageRoot: string;
  readonly backendId: string;
  readonly accountId: string;
  readonly secrets: SecretStore;
}): Promise<string | undefined> {
  const { storageRoot, backendId, accountId, secrets } = params;
  if (isSystemAccountId(accountId)) return undefined;
  const { geminiDir, appDataDir, tokenPath } = antigravityAccountIsolationPaths(storageRoot, backendId, accountId);
  await Promise.all([ensureDirPrivate(geminiDir), ensureDirPrivate(appDataDir)]);

  const slotKey = accountSlotSecretKey(accountId);
  const [diskRaw, storedRaw] = await Promise.all([
    readFile(tokenPath, 'utf8').then((raw) => (raw.trim() ? raw : undefined), () => undefined),
    secrets.get(slotKey).then((raw) => (raw?.trim() ? raw : undefined)),
  ]);

  if (diskRaw) {
    if (
      !storedRaw ||
      (diskRaw.trim() !== storedRaw.trim() &&
        antigravityTokensSameAccount(storedRaw, diskRaw) &&
        isNotOlderAntigravityToken(diskRaw, storedRaw))
    ) {
      await secrets.store(slotKey, diskRaw).catch(() => undefined);
    }
    return diskRaw;
  }
  if (storedRaw) {
    await writeFileAtomicPrivate(tokenPath, storedRaw);
    return storedRaw;
  }
  return undefined;
}

async function ensureDirPrivate(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dirPath, 0o700).catch(() => undefined);
  }
}

async function ensureSymlinkIfExists(src: string, dest: string, isDir: boolean): Promise<void> {
  try {
    await stat(src);
  } catch {
    return;
  }
  try {
    await lstat(dest);
    return;
  } catch {
    // dest does not exist yet
  }
  await mkdir(dirname(dest), { recursive: true });
  try {
    await symlink(src, dest, isDir ? 'junction' : 'file');
  } catch {
    // 忽略无符号链接权限等平台差异
  }
}

/** 将 `fromDir` 中的文件无损合并到 `toDir`（缺失或较新的文件才复制，不覆盖目标中更新的文件）。 */
async function mergeDirectoryInto(fromDir: string, toDir: string): Promise<void> {
  await mkdir(toDir, { recursive: true });
  const entries = await readdir(fromDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fromPath = join(fromDir, entry.name);
    const toPath = join(toDir, entry.name);
    if (entry.isDirectory()) {
      await mergeDirectoryInto(fromPath, toPath);
    } else if (entry.isFile()) {
      const [fromStat, toStat] = await Promise.all([
        stat(fromPath).catch(() => undefined),
        stat(toPath).catch(() => undefined),
      ]);
      if (!fromStat) continue;
      if (!toStat || fromStat.mtimeMs > toStat.mtimeMs) {
        await copyFile(fromPath, toPath);
      }
    } else if (entry.isSymbolicLink()) {
      const exists = await lstat(toPath).then(() => true, () => false);
      if (!exists) {
        const target = await readlink(fromPath).catch(() => undefined);
        if (target) {
          await symlink(target, toPath).catch(() => undefined);
        }
      }
    }
  }
}

/**
 * 确保独立账号目录内的会话子目录 `dest` 指向本机共享目录 `src`：
 * - 若 `src` 尚不存在则先创建，避免首次启动时 CLI 在 `dest` 建出实目录导致永久割裂；
 * - 若 `dest` 已是历史遗留的实目录，先无损合并其会话文件回 `src`，再原子切换为符号链接（失败自动回滚）。
 */
export async function ensureSharedSessionDir(src: string, dest: string): Promise<void> {
  const absSrc = resolve(src);
  const absDest = resolve(dest);
  if (absSrc === absDest) return;

  await mkdir(absSrc, { recursive: true });
  const destStat = await lstat(absDest).catch(() => undefined);

  if (destStat?.isSymbolicLink()) {
    const target = await readlink(absDest).catch(() => undefined);
    if (target && resolve(dirname(absDest), target) === absSrc) return;
    await unlink(absDest).catch(() => undefined);
  } else if (destStat?.isDirectory()) {
    await mergeDirectoryInto(absDest, absSrc);
    const backup = `${absDest}.halo-migrate-${process.pid}-${Date.now()}`;
    await rename(absDest, backup);
    try {
      await symlink(absSrc, absDest, 'junction');
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    } catch {
      await rename(backup, absDest).catch(() => undefined);
    }
    return;
  } else if (destStat) {
    return;
  }

  await mkdir(dirname(absDest), { recursive: true });
  try {
    await symlink(absSrc, absDest, 'junction');
  } catch {
    // 忽略无符号链接权限等平台差异
  }
}

async function writeFileAtomicPrivate(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(tmpPath, 0o600).catch(() => undefined);
  }
  await rename(tmpPath, targetPath);
}

/** 仅读取本机 Antigravity CLI 主凭据文件（不回退 IDE 备用凭据，用于多账号隔离读取与登录保存）。 */
export async function readAntigravityPrimaryTokenRaw(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  try {
    const raw = await readFile(antigravityPrimaryTokenPath(env), 'utf8');
    if (raw.trim()) return raw;
  } catch {
    // missing or unreadable
  }
  return undefined;
}

/** 读取本机当前 Antigravity OAuth 凭据文件内容（优先 CLI 凭据，其次 IDE 凭据；若两者属同账号则优先采用未过期或更新的一份）。 */
export async function readAntigravityDiskTokenRaw(
  env?: Readonly<Record<string, string | undefined>>,
  now = Date.now(),
): Promise<string | undefined> {
  const [primary, fallback] = await Promise.all([
    readFile(antigravityPrimaryTokenPath(env), 'utf8').then((raw) => (raw.trim() ? raw : undefined), () => undefined),
    readFile(antigravityFallbackTokenPath(env), 'utf8').then((raw) => (raw.trim() ? raw : undefined), () => undefined),
  ]);
  if (primary && fallback) {
    const primaryMeta = parseAntigravityTokenMeta(primary);
    const primaryUsable = isAntigravityTokenUsable(primary, now);
    const fallbackUsable = isAntigravityTokenUsable(fallback, now);
    const sameAccount = antigravityTokensSameAccount(primary, fallback);
    if (!primaryUsable && fallbackUsable && (sameAccount || !primaryMeta.refreshToken)) {
      return fallback;
    }
    if (primaryUsable && fallbackUsable && sameAccount && !isNotOlderAntigravityToken(primary, fallback)) {
      return fallback;
    }
    return primary;
  }
  return primary ?? fallback;
}

/** 删除本机 Antigravity CLI 主凭据文件（不触碰 IDE 独立凭据文件）。 */
export async function clearAntigravityPrimaryDiskToken(
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await unlink(antigravityPrimaryTokenPath(env)).catch(() => undefined);
}

/** 将 Antigravity 凭据槽位原子写入本机 CLI 凭据文件（供 `agy acp` 直接使用）。 */
export async function writeAntigravityDiskTokenRaw(
  raw: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  await writeFileAtomicPrivate(antigravityPrimaryTokenPath(env), raw);
}

/**
 * 将账号区域配置映射为 CodeBuddy CLI 真实识别的 `CODEBUDDY_INTERNET_ENVIRONMENT` 值：
 * - `cn`（国内版 codebuddy.cn）→ `internal`
 * - `ai`（国际版 codebuddy.ai）→ `external`
 * - `internal`（iOA 企业版）→ `ioa`
 */
export function codebuddyInternetEnvForRegion(region?: AccountRegion): string | undefined {
  if (region === 'cn') return 'internal';
  if (region === 'ai') return 'external';
  if (region === 'internal') return 'ioa';
  return undefined;
}

/** CodeBuddy CLI 实际存放 OAuth 登录态文件的目录（由 `os.homedir()` 决定，不随 `CODEBUDDY_CONFIG_DIR` 改变）。 */
export function codebuddyAuthDir(
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  const home = resolveUserHome(env);
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  }
  if (platform === 'win32') {
    return join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  }
  return join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

/** 读取本机当前有效的 CodeBuddy OAuth 凭据快照（所有无 `.logged-out` 标记的 `.info` 文件）。 */
export async function readCodebuddyDiskAuthSnapshot(
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const authDir = codebuddyAuthDir(env, platform);
  let entries: string[];
  try {
    entries = await readdir(authDir);
  } catch {
    return undefined;
  }
  const entrySet = new Set(entries);
  const files: Record<string, string> = {};
  for (const name of entries) {
    if (!name.endsWith('.info')) continue;
    if (entrySet.has(`${name}.logged-out`)) continue;
    try {
      const content = await readFile(join(authDir, name), 'utf8');
      if (content.trim()) files[name] = content;
    } catch {
      // ignore unreadable entry
    }
  }
  if (Object.keys(files).length === 0) return undefined;
  return JSON.stringify({ files });
}

function codebuddyAuthDirs(
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const primary = codebuddyAuthDir(env, platform);
  if (platform !== 'linux') return [primary];
  const linuxConfig = join(resolveUserHome(env), '.config', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  return linuxConfig === primary ? [primary] : [primary, linuxConfig];
}

/** 清理本机 CodeBuddy OAuth 凭据目录中的 `.info` 与 `.logged-out` 文件（用于切换槽位或重新登录）。 */
export async function clearCodebuddyDiskAuth(
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const dirs = codebuddyAuthDirs(env, platform);
  await Promise.all(
    dirs.map(async (authDir) => {
      let entries: string[];
      try {
        entries = await readdir(authDir);
      } catch {
        return;
      }
      await Promise.all(
        entries
          .filter((name) => name.endsWith('.info') || name.endsWith('.info.logged-out'))
          .map((name) => unlink(join(authDir, name)).catch(() => undefined)),
      );
    }),
  );
}

const PREFERRED_CODEBUDDY_AUTH_FILE = 'Tencent-Cloud.coding-copilot.info';
const codebuddyDiskAuthLocks = new Map<string, Promise<void>>();

/** 按 CodeBuddy auth 目录串行化本机磁盘 `.info` 读写与槽位切换，防止并发启动互相删改凭据文件。 */
export async function withCodebuddyDiskAuthLock<T>(authDir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(authDir);
  const prev = codebuddyDiskAuthLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const tail = prev.then(() => gate, () => gate);
  codebuddyDiskAuthLocks.set(key, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (codebuddyDiskAuthLocks.get(key) === tail) {
      codebuddyDiskAuthLocks.delete(key);
    }
  }
}

export interface CodebuddySnapshotMeta {
  readonly fileName?: string;
  readonly session?: Record<string, unknown>;
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly tokenEncrypted?: boolean;
  readonly uid?: string;
  readonly enterpriseId?: string;
  readonly domain?: string;
  readonly identity?: string;
  readonly lastRefreshTime?: number;
  readonly expiresAt?: number;
  readonly refreshExpiresAt?: number;
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseSingleCodebuddySessionJson(rawText: string, fileName?: string): CodebuddySnapshotMeta | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  const root = rec(parsed);
  if (!root) return undefined;
  const auth = rec(root.auth);
  const account = rec(root.account);
  if (!auth && !account) return undefined;

  const rawAccess = auth?.accessToken ?? auth?.access_token;
  const accessToken = nonEmptyTrimmed(rawAccess);
  const rawRefresh = auth?.refreshToken ?? auth?.refresh_token;
  const refreshToken = nonEmptyTrimmed(rawRefresh);
  const tokenEncrypted =
    (!accessToken && rawAccess !== undefined && rawAccess !== null && typeof rawAccess === 'object') ||
    (!refreshToken && rawRefresh !== undefined && rawRefresh !== null && typeof rawRefresh === 'object');
  const uid = nonEmptyTrimmed(account?.uid) ?? nonEmptyTrimmed(account?.userId) ?? nonEmptyTrimmed(account?.user_id);
  const enterpriseId = nonEmptyTrimmed(account?.enterpriseId) ?? nonEmptyTrimmed(account?.enterprise_id);
  const domain = nonEmptyTrimmed(auth?.domain) ?? nonEmptyTrimmed(account?.domain);
  const identity =
    nonEmptyTrimmed(account?.email) ??
    nonEmptyTrimmed(account?.nickname) ??
    nonEmptyTrimmed(account?.nickName) ??
    nonEmptyTrimmed(account?.username) ??
    nonEmptyTrimmed(account?.name) ??
    nonEmptyTrimmed(account?.phoneNumber);
  const lastRefreshTime = parseEpochMs(auth?.lastRefreshTime ?? auth?.last_refresh_time);
  const expiresAt = parseEpochMs(auth?.expiresAt ?? auth?.expires_at);
  const refreshExpiresAt = parseEpochMs(auth?.refreshExpiresAt ?? auth?.refresh_expires_at);

  return {
    ...(fileName ? { fileName } : {}),
    session: root,
    ...(accessToken ? { accessToken } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(tokenEncrypted ? { tokenEncrypted: true } : {}),
    ...(uid ? { uid } : {}),
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(domain ? { domain } : {}),
    ...(identity ? { identity } : {}),
    ...(lastRefreshTime !== undefined ? { lastRefreshTime } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
  };
}

/** 从 CodeBuddy 槽位快照（`{ files: { '*.info': '...' } }`）或单个 `.info` JSON 提取会话与新鲜度元数据。 */
export function parseCodebuddySnapshotMeta(raw: string | undefined): CodebuddySnapshotMeta | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const root = rec(parsed);
  if (!root) return undefined;
  const files = rec(root.files);
  if (files) {
    const entries = Object.entries(files).filter(([, val]) => typeof val === 'string' && val.trim().length > 0) as [
      string,
      string,
    ][];
    if (entries.length === 0) return undefined;
    entries.sort(([a], [b]) =>
      a === PREFERRED_CODEBUDDY_AUTH_FILE ? -1 : b === PREFERRED_CODEBUDDY_AUTH_FILE ? 1 : a.localeCompare(b),
    );
    let best: CodebuddySnapshotMeta | undefined;
    for (const [name, content] of entries) {
      const info = parseSingleCodebuddySessionJson(content, name);
      if (!info) continue;
      if (name === PREFERRED_CODEBUDDY_AUTH_FILE && info.accessToken) return info;
      if (!best) {
        best = info;
        continue;
      }
      if (!best.accessToken && info.accessToken) {
        best = info;
        continue;
      }
      if (best.accessToken && info.accessToken && (info.expiresAt ?? 0) > (best.expiresAt ?? 0)) {
        best = info;
      }
    }
    return best;
  }
  return parseSingleCodebuddySessionJson(trimmed);
}

/** 判断两份 CodeBuddy OAuth 快照是否属于同一账号（无法解析或加密态时保守返回 true，避免误覆写）。 */
export function codebuddySnapshotsSameAccount(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true;
  const ma = parseCodebuddySnapshotMeta(a);
  const mb = parseCodebuddySnapshotMeta(b);
  if (!ma || !mb) return true;
  if (ma.uid && mb.uid) {
    if (ma.uid !== mb.uid) return false;
    if ((ma.enterpriseId ?? '') !== (mb.enterpriseId ?? '')) return false;
    if (ma.domain && mb.domain && ma.domain.toLowerCase() !== mb.domain.toLowerCase()) return false;
    return true;
  }
  if (ma.identity && mb.identity) {
    return ma.identity.toLowerCase() === mb.identity.toLowerCase();
  }
  if (ma.accessToken && mb.accessToken) {
    return ma.accessToken === mb.accessToken;
  }
  return true;
}

/** 判断 candidate 是否不比 existing 更旧（避免用 SecretStorage 中已轮换失效的旧 refreshToken 快照倒灌覆盖磁盘新 token）。 */
export function isNotOlderCodebuddySnapshot(candidate: string, existing: string): boolean {
  if (candidate.trim() === existing.trim()) return true;
  const mc = parseCodebuddySnapshotMeta(candidate);
  const me = parseCodebuddySnapshotMeta(existing);
  if (!mc || !me) return true;
  if (mc.lastRefreshTime !== undefined && me.lastRefreshTime !== undefined) {
    if (mc.lastRefreshTime !== me.lastRefreshTime) {
      return mc.lastRefreshTime > me.lastRefreshTime;
    }
  }
  if (mc.expiresAt !== undefined && me.expiresAt !== undefined) {
    if (mc.expiresAt !== me.expiresAt) {
      return mc.expiresAt > me.expiresAt;
    }
  }
  if (mc.refreshExpiresAt !== undefined && me.refreshExpiresAt !== undefined) {
    return mc.refreshExpiresAt >= me.refreshExpiresAt;
  }
  return true;
}

/** 将 CodeBuddy OAuth 凭据快照原子写回本机 auth 目录（内容一致且无残留标记时跳过写入；先原子替换再清旧文件，避免出现空窗期）。 */
export async function writeCodebuddyDiskAuthSnapshot(
  raw: string,
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  let files: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(raw) as { files?: unknown };
    if (parsed && typeof parsed === 'object' && parsed.files && typeof parsed.files === 'object') {
      files = parsed.files as Record<string, unknown>;
    }
  } catch {
    return false;
  }
  if (!files) return false;
  const validEntries = Object.entries(files).filter(
    ([name, val]) => basename(name) === name && name.endsWith('.info') && typeof val === 'string' && val.trim().length > 0,
  ) as [string, string][];
  if (validEntries.length === 0) return false;

  const authDir = codebuddyAuthDir(env, platform);
  const allDirs = codebuddyAuthDirs(env, platform);
  const validMap = new Map(validEntries);

  // 快速检测磁盘是否已经与目标快照完全一致且无 .logged-out 或多余 .info，一致则直接跳过，避免触发运行中 CLI 的 fs.watch
  let alreadySynced = true;
  try {
    const primaryEntries = await readdir(authDir);
    const relevantPrimary = primaryEntries.filter((n) => n.endsWith('.info') || n.endsWith('.info.logged-out'));
    if (relevantPrimary.length !== validEntries.length) {
      alreadySynced = false;
    } else {
      for (const name of relevantPrimary) {
        const expected = validMap.get(name);
        if (expected === undefined) {
          alreadySynced = false;
          break;
        }
        const current = await readFile(join(authDir, name), 'utf8').catch(() => undefined);
        if (current !== expected) {
          alreadySynced = false;
          break;
        }
      }
    }
    if (alreadySynced && allDirs.length > 1) {
      for (const extraDir of allDirs.slice(1)) {
        const extraEntries = await readdir(extraDir).catch(() => []);
        if (extraEntries.some((n) => n.endsWith('.info') || n.endsWith('.info.logged-out'))) {
          alreadySynced = false;
          break;
        }
      }
    }
  } catch {
    alreadySynced = false;
  }
  if (alreadySynced) return true;

  await mkdir(authDir, { recursive: true });
  for (const [name, content] of validEntries) {
    await writeFileAtomicPrivate(join(authDir, name), content);
  }

  // 写入完成后再清理过时的 .info 与 .info.logged-out，保证目标 .info 永远不会出现被删空的竞争窗口
  const primaryAfter = await readdir(authDir).catch(() => []);
  await Promise.all(
    primaryAfter
      .filter((name) => name.endsWith('.info.logged-out') || (name.endsWith('.info') && !validMap.has(name)))
      .map((name) => unlink(join(authDir, name)).catch(() => undefined)),
  );
  if (allDirs.length > 1) {
    await Promise.all(
      allDirs.slice(1).map(async (extraDir) => {
        const entries = await readdir(extraDir).catch(() => []);
        await Promise.all(
          entries
            .filter((name) => name.endsWith('.info') || name.endsWith('.info.logged-out'))
            .map((name) => unlink(join(extraDir, name)).catch(() => undefined)),
        );
      }),
    );
  }
  return true;
}

/** 备份本机当前 CodeBuddy OAuth 凭据到对应槽位，再激活目标账号槽位（使用 API Key 的账号无需替换磁盘槽位）。 */
export async function switchCodebuddyCredentialSlot(params: {
  readonly targetAccountId: string;
  readonly previousAccountId?: string;
  readonly validAccountIds?: ReadonlySet<string>;
  readonly secrets: SecretStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}): Promise<{ readonly activated: boolean; readonly hasStoredSlot: boolean; readonly usedApiKey?: boolean }> {
  const { targetAccountId, previousAccountId, validAccountIds, secrets, env, platform = process.platform } = params;
  const authDir = codebuddyAuthDir(env, platform);
  return withCodebuddyDiskAuthLock(authDir, async () => {
    const sysId = systemAccountId('codebuddy');

    // 若目标账号配置了独立官方 API Key，无需改写磁盘 OAuth 槽位；但若前一个账号不同且有效，仍先备份当前磁盘 OAuth 快照
    if (!isSystemAccountId(targetAccountId)) {
      const targetApiKey = (await secrets.get(accountApiKeySecretKey(targetAccountId)))?.trim();
      if (targetApiKey) {
        if (previousAccountId && previousAccountId !== targetAccountId) {
          const canPersistOwner =
            isSystemAccountId(previousAccountId) || !validAccountIds || validAccountIds.has(previousAccountId);
          if (canPersistOwner) {
            const currentDisk = await readCodebuddyDiskAuthSnapshot(env, platform);
            if (currentDisk) {
              const existingPrev = await secrets.get(accountSlotSecretKey(previousAccountId));
              const canOverwritePrev =
                !existingPrev?.trim() ||
                (codebuddySnapshotsSameAccount(existingPrev, currentDisk) &&
                  isNotOlderCodebuddySnapshot(currentDisk, existingPrev));
              if (canOverwritePrev && currentDisk.trim() !== existingPrev?.trim()) {
                await secrets.store(accountSlotSecretKey(previousAccountId), currentDisk);
              }
            }
          }
        }
        return { activated: false, hasStoredSlot: true, usedApiKey: true };
      }
    }

    const currentDisk = await readCodebuddyDiskAuthSnapshot(env, platform);
    const ownerId = previousAccountId || sysId;
    const canPersistOwner = isSystemAccountId(ownerId) || !validAccountIds || validAccountIds.has(ownerId);

    if (currentDisk) {
      const existingOwner = await secrets.get(accountSlotSecretKey(ownerId));
      if (ownerId !== targetAccountId) {
        if (canPersistOwner) {
          const canSaveToOwner =
            !existingOwner?.trim() ||
            (codebuddySnapshotsSameAccount(existingOwner, currentDisk) &&
              isNotOlderCodebuddySnapshot(currentDisk, existingOwner));
          if (canSaveToOwner && currentDisk.trim() !== existingOwner?.trim()) {
            await secrets.store(accountSlotSecretKey(ownerId), currentDisk);
          }
        }
      } else {
        // 同一槽位重激活：若磁盘凭据已被 CLI 续期得更新（或本机默认账号被用户重新登录），
        // 同步回 SecretStorage 并保留磁盘文件，严禁用 SecretStorage 中的旧 refreshToken 快照倒灌覆写磁盘！
        const diskMatchesTarget =
          !existingOwner?.trim() ||
          ((ownerId === sysId || codebuddySnapshotsSameAccount(existingOwner, currentDisk)) &&
            isNotOlderCodebuddySnapshot(currentDisk, existingOwner));
        if (diskMatchesTarget) {
          if (canPersistOwner && currentDisk.trim() !== existingOwner?.trim()) {
            await secrets.store(accountSlotSecretKey(targetAccountId), currentDisk);
          }
          return { activated: true, hasStoredSlot: true };
        }
      }
    }

    const targetRaw = await secrets.get(accountSlotSecretKey(targetAccountId));
    if (targetRaw?.trim()) {
      const ok =
        currentDisk?.trim() === targetRaw.trim()
          ? true
          : await writeCodebuddyDiskAuthSnapshot(targetRaw, env, platform);
      return { activated: ok, hasStoredSlot: ok };
    }

    if (targetAccountId === sysId && currentDisk && (!previousAccountId || previousAccountId === sysId)) {
      await secrets.store(accountSlotSecretKey(sysId), currentDisk);
      return { activated: true, hasStoredSlot: true };
    }

    return { activated: false, hasStoredSlot: false };
  });
}

function decodeJwtEmailUnsafe(jwt: unknown): string | undefined {
  if (typeof jwt !== 'string') return undefined;
  const parts = jwt.trim().split('.');
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const normalized = parts[1].replace(/-/gu, '+').replace(/_/gu, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const decoded = Buffer.from(`${normalized}${pad}`, 'base64').toString('utf8');
    const payload: Rec | undefined = rec(JSON.parse(decoded));
    return typeof payload?.email === 'string' && payload.email.trim() ? payload.email.trim().toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function parseAntigravityTokenMeta(raw: string): {
  readonly accessToken?: string;
  readonly refreshToken?: string;
  readonly email?: string;
  readonly expiryMs?: number;
} {
  try {
    const json = rec(JSON.parse(raw));
    const token = rec(json?.token);
    const accessToken = typeof token?.access_token === 'string' && token.access_token.trim() ? token.access_token.trim() : undefined;
    const refreshToken =
      (typeof token?.refresh_token === 'string' && token.refresh_token.trim()) ||
      (typeof token?.refreshToken === 'string' && token.refreshToken.trim()) ||
      (typeof json?.refresh_token === 'string' && json.refresh_token.trim()) ||
      (typeof json?.refreshToken === 'string' && json.refreshToken.trim()) ||
      undefined;
    const email =
      (typeof json?.email === 'string' && json.email.trim().toLowerCase()) ||
      (typeof json?.id_token_email === 'string' && json.id_token_email.trim().toLowerCase()) ||
      decodeJwtEmailUnsafe(token?.id_token ?? json?.id_token) ||
      undefined;
    const expiryMs = parseEpochMs(token?.expiry);
    return {
      ...(accessToken ? { accessToken } : {}),
      ...(refreshToken ? { refreshToken } : {}),
      ...(email ? { email } : {}),
      ...(expiryMs !== undefined ? { expiryMs } : {}),
    };
  } catch {
    return {};
  }
}

/** 判断两份 Antigravity OAuth 凭据是否属于同一账号（同邮箱优先认定为同账号，避免重登刷新 refresh_token 后错判；避免不同账号串槽）。 */
export function antigravityTokensSameAccount(a: string, b: string): boolean {
  const fa = parseAntigravityTokenMeta(a);
  const fb = parseAntigravityTokenMeta(b);
  if (fa.email && fb.email) {
    return fa.email === fb.email;
  }
  if (fa.refreshToken && fb.refreshToken) {
    return fa.refreshToken === fb.refreshToken;
  }
  if (fa.accessToken && fb.accessToken) return fa.accessToken === fb.accessToken;
  return a.trim() === b.trim();
}

/** 判断 Antigravity OAuth 凭据 JSON 是否包含未过期的 access_token。 */
export function isAntigravityTokenUsable(raw: string | undefined, now = Date.now()): boolean {
  if (!raw?.trim()) return false;
  const meta = parseAntigravityTokenMeta(raw);
  return Boolean(meta.accessToken) && (meta.expiryMs === undefined || meta.expiryMs > now);
}

/** 判断 candidate 是否不比 existing 更旧（避免用已过期的旧快照倒灌覆盖磁盘上已被 CLI 续期的新 token）。 */
export function isNotOlderAntigravityToken(candidate: string, existing: string): boolean {
  const candidateExp = parseAntigravityTokenMeta(candidate).expiryMs;
  const existingExp = parseAntigravityTokenMeta(existing).expiryMs;
  if (candidateExp !== undefined && existingExp !== undefined) {
    return candidateExp >= existingExp;
  }
  return true;
}

/** 若磁盘上的 Antigravity 凭据与当前激活槽位同账号且更新，则同步回 SecretStorage。 */
export async function syncActiveAntigravitySlotFromDisk(params: {
  readonly accountId: string;
  readonly secrets: SecretStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<void> {
  const { accountId, secrets, env } = params;
  const diskRaw = await readAntigravityDiskTokenRaw(env);
  if (!diskRaw?.trim()) return;
  const slotKey = accountSlotSecretKey(accountId);
  const existingRaw = await secrets.get(slotKey);
  if (existingRaw?.trim()) {
    if (
      diskRaw.trim() !== existingRaw.trim() &&
      antigravityTokensSameAccount(existingRaw, diskRaw) &&
      isNotOlderAntigravityToken(diskRaw, existingRaw)
    ) {
      await secrets.store(slotKey, diskRaw);
    }
    return;
  }
  if (isSystemAccountId(accountId)) {
    await secrets.store(slotKey, diskRaw);
  }
}

/** 备份本机当前 Antigravity 凭据到对应槽位，再激活目标账号槽位。 */
export async function switchAntigravityCredentialSlot(params: {
  readonly targetAccountId: string;
  readonly previousAccountId?: string;
  readonly secrets: SecretStore;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<{ readonly activated: boolean; readonly hasStoredSlot: boolean }> {
  const { targetAccountId, previousAccountId, secrets, env } = params;
  const sysId = systemAccountId('antigravity');

  // 1. 先把当前磁盘凭据写回上一个激活槽位（若尚未记录，兜底备份到系统默认槽位，避免丢失用户原始登录；
  //    同一槽位重激活时若磁盘凭据已被 CLI 续期得更新，则同步回 SecretStorage 并保留磁盘文件，避免旧快照倒灌）
  const currentDisk = await readAntigravityDiskTokenRaw(env);
  if (currentDisk?.trim()) {
    const ownerId = previousAccountId || sysId;
    const existingOwner = await secrets.get(accountSlotSecretKey(ownerId));
    if (ownerId !== targetAccountId) {
      const canSaveToOwner = existingOwner?.trim()
        ? antigravityTokensSameAccount(existingOwner, currentDisk) && isNotOlderAntigravityToken(currentDisk, existingOwner)
        : ownerId === sysId;
      if (canSaveToOwner && currentDisk.trim() !== existingOwner?.trim()) {
        await secrets.store(accountSlotSecretKey(ownerId), currentDisk);
      }
    } else if (existingOwner?.trim()) {
      if (antigravityTokensSameAccount(existingOwner, currentDisk) && isNotOlderAntigravityToken(currentDisk, existingOwner)) {
        if (currentDisk.trim() !== existingOwner.trim()) {
          await secrets.store(accountSlotSecretKey(targetAccountId), currentDisk);
        }
        return { activated: true, hasStoredSlot: true };
      }
    } else if (ownerId === sysId) {
      await secrets.store(accountSlotSecretKey(sysId), currentDisk);
      return { activated: true, hasStoredSlot: true };
    }
  }

  // 2. 读取目标槽位并激活到磁盘
  const targetRaw = await secrets.get(accountSlotSecretKey(targetAccountId));
  if (targetRaw?.trim()) {
    if (currentDisk?.trim() !== targetRaw.trim()) {
      await writeAntigravityDiskTokenRaw(targetRaw, env);
    }
    return { activated: true, hasStoredSlot: true };
  }

  // 目标是系统默认账号且此前磁盘就属于系统默认账号时，才将其视为已激活（切自其他自定义账号时绝不把对方的磁盘 token 错拷给系统默认账号）
  if (targetAccountId === sysId && currentDisk?.trim() && (!previousAccountId || previousAccountId === sysId)) {
    await secrets.store(accountSlotSecretKey(sysId), currentDisk);
    return { activated: true, hasStoredSlot: true };
  }

  // 目标是尚未登录的新槽位：不清空磁盘文件，等待用户触发 loginAccount
  return { activated: false, hasStoredSlot: false };
}

/**
 * 为指定官方账号准备底层进程启动（或登录）所需的环境变量与隔离目录。
 */
export async function prepareAccountLaunchPatch(params: {
  readonly backendId: string;
  readonly accountId: string;
  readonly account?: AccountConfig;
  readonly storageRoot: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly secrets: SecretStore;
  /** 若为 true，且底层为 antigravity，执行凭据槽位激活。 */
  readonly activateSlot?: boolean;
  readonly previousAccountId?: string;
  readonly validAccountIds?: ReadonlySet<string>;
  readonly platform?: NodeJS.Platform;
  readonly procVersion?: string;
}): Promise<AccountLaunchPatch> {
  const {
    backendId,
    accountId,
    account,
    storageRoot,
    baseEnv,
    secrets,
    activateSlot,
    previousAccountId,
    validAccountIds,
    platform,
    procVersion,
  } = params;
  const nextEnv: Record<string, string | undefined> = { ...baseEnv };
  const userHome = resolveUserHome(baseEnv);
  const isSystem = isSystemAccountId(accountId);
  const isolateSessions = account?.isolateSessions === true;
  const normalizedBackend = backendId.toLowerCase();
  const baseStripKeys = accountStripEnvKeys(normalizedBackend, accountId);

  if (!isSystem) {
    for (const key of baseStripKeys) {
      delete nextEnv[key];
    }
  }

  const finalizePatch = (patch: Omit<AccountLaunchPatch, 'stripEnvKeys'>): AccountLaunchPatch => {
    const remainingStrip = baseStripKeys.filter((k) => patch.env[k] === undefined);
    return remainingStrip.length > 0 ? { ...patch, stripEnvKeys: remainingStrip } : patch;
  };

  // 1. Claude Code: CLAUDE_CONFIG_DIR
  if (normalizedBackend === 'claude') {
    if (isSystem) {
      return { env: nextEnv };
    }
    const dir = accountIsolationDir(storageRoot, backendId, accountId);
    await ensureDirPrivate(dir);
    if (isolateSessions) {
      await unlinkIfSymlink(join(dir, 'projects'));
    } else {
      const userClaudeDir = baseEnv.CLAUDE_CONFIG_DIR?.trim()
        ? resolve(baseEnv.CLAUDE_CONFIG_DIR.trim())
        : join(userHome, '.claude');
      await Promise.all([
        ensureSharedSessionDir(join(userClaudeDir, 'projects'), join(dir, 'projects')),
        ensureSymlinkIfExists(join(userClaudeDir, 'skills'), join(dir, 'skills'), true),
      ]);
    }
    nextEnv.CLAUDE_CONFIG_DIR = dir;
    return finalizePatch({ env: nextEnv, configDir: dir });
  }

  // 2. OpenAI Codex: CODEX_HOME
  if (normalizedBackend === 'codex') {
    if (isSystem) {
      return { env: nextEnv };
    }
    const dir = accountIsolationDir(storageRoot, backendId, accountId);
    await ensureDirPrivate(dir);
    if (isolateSessions) {
      await unlinkIfSymlink(join(dir, 'sessions'));
    } else {
      const userCodexDir = baseEnv.CODEX_HOME?.trim()
        ? resolve(baseEnv.CODEX_HOME.trim())
        : join(userHome, '.codex');
      await Promise.all([
        ensureSharedSessionDir(join(userCodexDir, 'sessions'), join(dir, 'sessions')),
        ensureSymlinkIfExists(join(userCodexDir, 'skills'), join(dir, 'skills'), true),
      ]);
    }
    nextEnv.CODEX_HOME = dir;
    return finalizePatch({ env: nextEnv, configDir: dir });
  }

  // 3. Pi: PI_CODING_AGENT_DIR
  if (normalizedBackend === 'pi' || normalizedBackend === 'oh-my-pi') {
    if (isSystem) {
      return { env: nextEnv };
    }
    const dir = accountIsolationDir(storageRoot, backendId, accountId);
    await ensureDirPrivate(dir);
    if (isolateSessions) {
      await unlinkIfSymlink(join(dir, 'sessions'));
    } else {
      const userPiDir = baseEnv.PI_CODING_AGENT_DIR?.trim()
        ? resolve(baseEnv.PI_CODING_AGENT_DIR.trim())
        : join(userHome, '.pi', 'agent');
      await Promise.all([
        ensureSharedSessionDir(join(userPiDir, 'sessions'), join(dir, 'sessions')),
        ensureSymlinkIfExists(join(userPiDir, 'skills'), join(dir, 'skills'), true),
        ensureSymlinkIfExists(join(userPiDir, 'settings.json'), join(dir, 'settings.json'), false),
      ]);
    }
    nextEnv.PI_CODING_AGENT_DIR = dir;
    return finalizePatch({ env: nextEnv, configDir: dir });
  }

  // 4. CodeBuddy: CODEBUDDY_CONFIG_DIR + 真实 CODEBUDDY_INTERNET_ENVIRONMENT + 官方 API Key / OAuth 槽位 + 可选 usage-cookie
  if (normalizedBackend === 'codebuddy') {
    const internetEnv = codebuddyInternetEnvForRegion(account?.region);
    if (internetEnv) {
      nextEnv.CODEBUDDY_INTERNET_ENVIRONMENT = internetEnv;
    }
    const cookie = (await secrets.get(accountCookieSecretKey(accountId)))?.trim();
    if (cookie) {
      nextEnv.CODEBUDDY_COOKIE = cookie;
    }
    let hasApiKey = false;
    if (!isSystem) {
      const apiKey = (await secrets.get(accountApiKeySecretKey(accountId)))?.trim();
      if (apiKey) {
        nextEnv.CODEBUDDY_API_KEY = apiKey;
        hasApiKey = true;
      }
    }
    let usedCodebuddyDiskSlot = false;
    if (!hasApiKey && activateSlot) {
      const sw = await switchCodebuddyCredentialSlot({
        targetAccountId: accountId,
        ...(previousAccountId ? { previousAccountId } : {}),
        ...(validAccountIds ? { validAccountIds } : {}),
        secrets,
        env: baseEnv,
      });
      if (sw.activated) {
        usedCodebuddyDiskSlot = true;
      }
    }
    if (isSystem) {
      return {
        env: nextEnv,
        ...(usedCodebuddyDiskSlot ? { usedCodebuddyDiskSlot: true } : {}),
      };
    }
    const dir = accountIsolationDir(storageRoot, backendId, accountId);
    await ensureDirPrivate(dir);
    if (isolateSessions) {
      await unlinkIfSymlink(join(dir, 'projects'));
    } else {
      const userCbDir = baseEnv.CODEBUDDY_CONFIG_DIR?.trim()
        ? resolve(baseEnv.CODEBUDDY_CONFIG_DIR.trim())
        : join(userHome, '.codebuddy');
      await ensureSharedSessionDir(join(userCbDir, 'projects'), join(dir, 'projects'));
    }
    nextEnv.CODEBUDDY_CONFIG_DIR = dir;
    return finalizePatch({
      env: nextEnv,
      configDir: dir,
      ...(usedCodebuddyDiskSlot ? { usedCodebuddyDiskSlot: true } : {}),
    });
  }

  // 5. OpenCode: XDG_CONFIG_HOME / XDG_DATA_HOME
  if (normalizedBackend === 'opencode') {
    if (isSystem) {
      return { env: nextEnv };
    }
    const dir = accountIsolationDir(storageRoot, backendId, accountId);
    const xdgConfig = join(dir, 'config');
    const xdgData = join(dir, 'data');
    await Promise.all([ensureDirPrivate(dir), ensureDirPrivate(xdgConfig), ensureDirPrivate(xdgData)]);
    if (isolateSessions) {
      await unlinkIfSymlink(join(xdgData, 'opencode', 'storage'));
    } else {
      const userData = baseEnv.XDG_DATA_HOME?.trim()
        ? resolve(baseEnv.XDG_DATA_HOME.trim())
        : join(userHome, '.local', 'share');
      await ensureSharedSessionDir(
        join(userData, 'opencode', 'storage'),
        join(xdgData, 'opencode', 'storage'),
      );
    }
    nextEnv.XDG_CONFIG_HOME = xdgConfig;
    nextEnv.XDG_DATA_HOME = xdgData;
    return finalizePatch({ env: nextEnv, configDir: dir });
  }

  // 6. DeepSeek (dsh): 官方 API Key 账号（独立账号无 key 时绝不继承宿主 DEEPSEEK_API_KEY）
  if (normalizedBackend === 'dsh') {
    if (!isSystem) {
      const apiKey = (await secrets.get(accountApiKeySecretKey(accountId)))?.trim();
      if (apiKey) {
        nextEnv.DEEPSEEK_API_KEY = apiKey;
      }
    }
    return finalizePatch({ env: nextEnv });
  }

  // 7. Antigravity: L1 原生目录隔离（--gemini-dir / --app-data-dir），绝不覆盖 HOME 也不改写系统全局凭据槽位
  if (normalizedBackend === 'antigravity') {
    const userGeminiDir = join(userHome, '.gemini');
    if (isSystem) {
      // 显式传入绝对路径 `--gemini-dir`，避免 agy 1.6+ 解析默认相对值 `.gemini` 时报错并落盘不稳
      return {
        env: nextEnv,
        extraArgs: ['--gemini-dir', userGeminiDir, '--app-data-dir', 'antigravity-cli'],
      };
    }
    const { geminiDir, appDataDir } = antigravityAccountIsolationPaths(storageRoot, backendId, accountId);
    await Promise.all([ensureDirPrivate(geminiDir), ensureDirPrivate(appDataDir)]);
    await ensureAntigravityIsolatedTokenHydrated({ storageRoot, backendId, accountId, secrets });

    await Promise.all([
      ensureSymlinkIfExists(join(userGeminiDir, 'antigravity-cli', 'settings.json'), join(appDataDir, 'settings.json'), false),
      ensureSymlinkIfExists(join(userGeminiDir, 'antigravity-cli', 'skills'), join(appDataDir, 'skills'), true),
      ensureSymlinkIfExists(join(userGeminiDir, 'antigravity', 'skills'), join(geminiDir, 'antigravity', 'skills'), true),
      ...(isolateSessions
        ? [
            unlinkIfSymlink(join(appDataDir, 'conversations')),
            unlinkIfSymlink(join(appDataDir, 'brain')),
            unlinkIfSymlink(join(appDataDir, 'annotations')),
            unlinkIfSymlink(join(appDataDir, 'media_cas')),
            unlinkIfSymlink(join(geminiDir, 'antigravity', 'conversations')),
          ]
        : [
            ensureSharedSessionDir(
              join(userGeminiDir, 'antigravity-cli', 'conversations'),
              join(appDataDir, 'conversations'),
            ),
            ensureSharedSessionDir(join(userGeminiDir, 'antigravity-cli', 'brain'), join(appDataDir, 'brain')),
            ensureSharedSessionDir(
              join(userGeminiDir, 'antigravity-cli', 'annotations'),
              join(appDataDir, 'annotations'),
            ),
            ensureSharedSessionDir(
              join(userGeminiDir, 'antigravity-cli', 'media_cas'),
              join(appDataDir, 'media_cas'),
            ),
            ensureSymlinkIfExists(
              join(userGeminiDir, 'antigravity', 'conversations'),
              join(geminiDir, 'antigravity', 'conversations'),
              true,
            ),
          ]),
    ]);

    return finalizePatch({
      env: nextEnv,
      configDir: geminiDir,
      extraArgs: ['--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli'],
    });
  }

  // 8. ZCode: 独立账号使用专属 ZCODE_CLI_CREDENTIALS_FILE；无头 Linux 自动准备受管凭据密钥文件
  if (normalizedBackend === 'zcode') {
    if (!isSystem) {
      const dir = accountIsolationDir(storageRoot, backendId, accountId);
      await ensureDirPrivate(dir);
      nextEnv.ZCODE_CLI_CREDENTIALS_FILE = join(dir, 'credentials.json');
      const secretFile = await ensureZcodeManagedSecretFile({
        env: nextEnv,
        ...(platform ? { platform } : {}),
        ...(procVersion !== undefined ? { procVersion } : {}),
      });
      if (secretFile) {
        nextEnv.ZCODE_CREDENTIAL_SECRET_FILE = secretFile;
      }
      return finalizePatch({ env: nextEnv, configDir: dir });
    }
    const secretFile = await ensureZcodeManagedSecretFile({
      env: nextEnv,
      ...(platform ? { platform } : {}),
      ...(procVersion !== undefined ? { procVersion } : {}),
    });
    if (secretFile) {
      nextEnv.ZCODE_CREDENTIAL_SECRET_FILE = secretFile;
    }
    return finalizePatch({ env: nextEnv });
  }

  return finalizePatch({ env: nextEnv });
}

/** 退出指定账号登录：只清理凭据文件与 SecretStorage 中的凭据，保留账号配置与项目历史会话。 */
export async function clearAccountCredentials(params: {
  readonly backendId: string;
  readonly accountId: string;
  readonly storageRoot: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly secrets: SecretStore;
  /** CodeBuddy 退出时是否同时清理宿主机磁盘 OAuth 凭据目录（默认仅 system 账号为 true）。 */
  readonly clearDiskAuth?: boolean;
}): Promise<void> {
  const { backendId, accountId, storageRoot, baseEnv, secrets, clearDiskAuth } = params;
  const normalizedBackend = backendId.toLowerCase();
  const isSystem = isSystemAccountId(accountId);
  const userHome = resolveUserHome(baseEnv);

  const tryUnlink = async (fp: string): Promise<void> => {
    await unlink(fp).catch(() => undefined);
  };

  if (normalizedBackend === 'claude') {
    const dir = isSystem
      ? baseEnv.CLAUDE_CONFIG_DIR?.trim()
        ? resolve(baseEnv.CLAUDE_CONFIG_DIR.trim())
        : join(userHome, '.claude')
      : accountIsolationDir(storageRoot, backendId, accountId);
    await Promise.all([
      tryUnlink(join(dir, '.credentials.json')),
      stripOauthAccountFromClaudeJson(join(dir, '.claude.json')),
    ]);
    return;
  }

  if (normalizedBackend === 'codex') {
    const dir = isSystem
      ? baseEnv.CODEX_HOME?.trim()
        ? resolve(baseEnv.CODEX_HOME.trim())
        : join(userHome, '.codex')
      : accountIsolationDir(storageRoot, backendId, accountId);
    await tryUnlink(join(dir, 'auth.json'));
    return;
  }

  if (normalizedBackend === 'pi' || normalizedBackend === 'oh-my-pi') {
    const dir = isSystem
      ? baseEnv.PI_CODING_AGENT_DIR?.trim()
        ? resolve(baseEnv.PI_CODING_AGENT_DIR.trim())
        : join(userHome, '.pi', 'agent')
      : accountIsolationDir(storageRoot, backendId, accountId);
    await tryUnlink(join(dir, 'auth.json'));
    return;
  }

  if (normalizedBackend === 'opencode') {
    const dataRoot = isSystem
      ? baseEnv.XDG_DATA_HOME?.trim()
        ? resolve(baseEnv.XDG_DATA_HOME.trim())
        : join(userHome, '.local', 'share')
      : join(accountIsolationDir(storageRoot, backendId, accountId), 'data');
    await tryUnlink(join(dataRoot, 'opencode', 'auth.json'));
    return;
  }

  if (normalizedBackend === 'codebuddy') {
    await Promise.all([
      secrets.delete(accountApiKeySecretKey(accountId)),
      secrets.delete(accountCookieSecretKey(accountId)),
      secrets.delete(accountSlotSecretKey(accountId)),
    ]);
    if (clearDiskAuth ?? isSystem) {
      await clearCodebuddyDiskAuth(baseEnv);
    }
    const dir = isSystem
      ? baseEnv.CODEBUDDY_CONFIG_DIR?.trim()
        ? resolve(baseEnv.CODEBUDDY_CONFIG_DIR.trim())
        : join(userHome, '.codebuddy')
      : accountIsolationDir(storageRoot, backendId, accountId);
    await Promise.all([
      tryUnlink(join(dir, 'auth.json')),
      tryUnlink(join(dir, '.credentials.json')),
      tryUnlink(join(dir, 'token.json')),
    ]);
    return;
  }

  if (normalizedBackend === 'antigravity') {
    await secrets.delete(accountSlotSecretKey(accountId));
    if (isSystem) {
      await tryUnlink(antigravityPrimaryTokenPath(baseEnv));
      await secrets.store(SYSTEM_ANTIGRAVITY_LOGGED_OUT_SECRET_KEY, '1').catch(() => undefined);
    } else {
      await tryUnlink(antigravityAccountIsolationPaths(storageRoot, backendId, accountId).tokenPath);
    }
    return;
  }

  if (normalizedBackend === 'dsh') {
    await secrets.delete(accountApiKeySecretKey(accountId));
    return;
  }

  if (normalizedBackend === 'zcode') {
    if (isSystem) {
      const credentialsPath = await resolveZcodeCredentialsPath(baseEnv);
      await Promise.all([
        tryUnlink(credentialsPath),
        tryUnlink(join(userHome, '.zcode', 'auth.json')),
      ]);
      return;
    }
    const dir = accountIsolationDir(storageRoot, backendId, accountId);
    await Promise.all([
      tryUnlink(join(dir, 'credentials.json')),
      tryUnlink(join(dir, 'auth.json')),
    ]);
  }
}

/** 彻底删除一个独立官方账号的本地隔离目录与全部 SecretStorage 凭据（严禁对系统默认账号或非法路径调用）。 */
export async function removeIsolatedAccountData(params: {
  readonly backendId: string;
  readonly accountId: string;
  readonly storageRoot: string;
  readonly secrets: SecretStore;
}): Promise<void> {
  const { backendId, accountId, storageRoot, secrets } = params;
  const trimmedBackend = backendId.trim();
  const trimmedAccount = accountId.trim();
  if (
    !trimmedBackend ||
    !trimmedAccount ||
    /^\.+$/u.test(trimmedBackend) ||
    /^\.+$/u.test(trimmedAccount) ||
    isSystemAccountId(trimmedAccount)
  ) {
    return;
  }

  const targetDir = accountIsolationDir(storageRoot, trimmedBackend, trimmedAccount);
  const accountsRoot = resolve(storageRoot, 'accounts');
  const backendDir = dirname(resolve(targetDir));
  const safeToRemove =
    isStrictTwoLevelAccountDir(storageRoot, targetDir) &&
    !(await lstat(accountsRoot).then((s) => s.isSymbolicLink(), () => false)) &&
    !(await lstat(backendDir).then((s) => s.isSymbolicLink(), () => false)) &&
    (await lstat(targetDir).then((s) => !s.isSymbolicLink(), () => false));

  await Promise.all([
    secrets.delete(accountApiKeySecretKey(trimmedAccount)),
    secrets.delete(accountCookieSecretKey(trimmedAccount)),
    secrets.delete(accountSlotSecretKey(trimmedAccount)),
    safeToRemove ? rm(targetDir, { recursive: true, force: true }).catch(() => undefined) : Promise.resolve(),
  ]);
}

export interface BuildAccountIsolationSpecParams {
  readonly backendId: string;
  readonly accountId: string;
  /** 同底层（或全宿主）所有其他已知账号 ID，用于在 mount-ns 中屏蔽跨账号凭据目录读取。 */
  readonly siblingAccountIds?: readonly string[];
  /** 跨底层其他已知账号隔离目录，合并去重写入 `denyReadPaths`。 */
  readonly otherAccountDirs?: readonly string[];
  readonly storageRoot: string;
  readonly workspaceDir: string;
  readonly configDir?: string;
  /** 若为 true，不向 Landlock 放行宿主机共享会话目录（与 `account.isolateSessions` 一致）。 */
  readonly isolateSessions?: boolean;
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly level?: IsolationLevel;
  readonly gatewayBindings?: readonly SessionGatewayBinding[];
  readonly stripEnvKeys?: readonly string[];
  /** 显式声明 Antigravity 隔离账号的 token 文件是否已就绪；缺省时在真实 `storageRoot` 存在的情况下按磁盘 `existsSync(tokenPath)` 探测。 */
  readonly hasAntigravityToken?: boolean;
  readonly platform?: NodeJS.Platform;
}

/**
 * 自带原生 OS 沙箱（Linux 嵌套 user+mount namespace / bwrap，macOS Seatbelt）的底层列表：
 * 若外层再叠加 Linux Landlock 或 macOS Seatbelt，内核会拒绝内层 `mount(2)`、`/proc/<pid>/uid_map` 或 `sandbox_init`，
 * 导致 Antigravity 判定终端沙箱不可用并隐藏 `Auto` 权限模式、Codex 内置沙箱无法创建。
 * 默认将外层写入沙箱设为 `off`，同时仍完整保留 `halo-daemon` 的私有 mount namespace（`bindMounts` + `denyReadPaths`）与进程组监管。
 */
const SELF_SANDBOXING_BACKENDS: ReadonlySet<string> = new Set(['antigravity', 'codex']);

/**
 * 构造供 Rust `halo-daemon` 执行的声明式会话账号隔离契约（`SessionIsolationSpec`）：
 * - `denyReadPaths`：自动屏蔽同底层其他独立账号的隔离目录，防止子进程跨账号偷读凭据；
 * - `bindMounts`：Linux/WSL2 下为 Antigravity 独立账号把专属 OAuth token bind-mount 到标准路径，
 *   实现无宿主机污染的多会话并发多账号运行；
 * - `gatewayBindings` & `stripEnvKeys`：配合 `halo-vault` 实现零明文密钥代理。
 */
export function buildAccountIsolationSpec(
  params: BuildAccountIsolationSpecParams,
): SessionIsolationSpec {
  const {
    backendId,
    accountId,
    siblingAccountIds = [],
    otherAccountDirs = [],
    storageRoot,
    workspaceDir,
    configDir,
    isolateSessions = false,
    baseEnv,
    level,
    gatewayBindings = [],
    stripEnvKeys,
    hasAntigravityToken,
    platform = process.platform,
  } = params;

  const normalizedBackend = backendId.toLowerCase();
  const effectiveLevel: IsolationLevel =
    level ?? (SELF_SANDBOXING_BACKENDS.has(normalizedBackend) ? 'off' : 'workspace');
  const isSystem = isSystemAccountId(accountId);
  const denyReadPaths: string[] = [];
  const seenDeny = new Set<string>();
  const bindMounts: BindMountSpec[] = [];

  let resolvedConfigDir = configDir;
  if (!resolvedConfigDir && !isSystem) {
    resolvedConfigDir = accountIsolationDir(storageRoot, backendId, accountId);
  }
  const resolvedSelfDir = isSystem ? undefined : resolve(resolvedConfigDir ?? accountIsolationDir(storageRoot, backendId, accountId));
  const pushDeny = (rawPath: string | undefined): void => {
    const trimmed = rawPath?.trim();
    if (!trimmed || seenDeny.has(trimmed)) return;
    if (resolvedSelfDir && resolve(trimmed) === resolvedSelfDir) return;
    seenDeny.add(trimmed);
    denyReadPaths.push(trimmed);
  };

  for (const otherId of siblingAccountIds) {
    if (!otherId || otherId === accountId || isSystemAccountId(otherId)) continue;
    pushDeny(accountIsolationDir(storageRoot, backendId, otherId));
  }
  for (const otherDir of otherAccountDirs) {
    pushDeny(otherDir);
  }

  // Linux/WSL2 下通过私有 mount namespace 为 Antigravity 独立账号并发挂载专属 OAuth token，
  // 即使 CLI 内部回落读取 `~/.gemini/antigravity-cli/antigravity-oauth-token` 或
  // `~/.gemini/jetski-standalone-oauth-token` 也不会踩踏宿主机或其他会话。
  const writablePaths: string[] = [];
  if (normalizedBackend === 'antigravity') {
    const hostGeminiDir = join(resolveUserHome(baseEnv), '.gemini');
    if (isSystem) {
      writablePaths.push(hostGeminiDir);
    } else {
      const { accountHome, tokenPath } = antigravityAccountIsolationPaths(storageRoot, backendId, accountId);
      writablePaths.push(accountHome, hostGeminiDir);
      if (platform === 'linux') {
        const hostTokenPath = antigravityPrimaryTokenPath(baseEnv);
        const hostFallbackTokenPath = antigravityFallbackTokenPath(baseEnv);
        const hasToken = hasAntigravityToken ?? (existsSync(tokenPath) || !existsSync(storageRoot));
        if (hasToken) {
          bindMounts.push({
            source: tokenPath,
            target: hostTokenPath,
            readOnly: false,
          });
        } else {
          // 尚未登录的自定义账号不挂载不存在的源文件（避免 ENOENT），改用 denyReadPaths 防止串读宿主主凭据
          pushDeny(hostTokenPath);
        }
        // 屏蔽宿主机 IDE 备用 token，避免独立账号回落串读到系统账号凭据
        pushDeny(hostFallbackTokenPath);
      }
    }
  } else if (normalizedBackend === 'claude') {
    const userClaudeDir = baseEnv?.CLAUDE_CONFIG_DIR?.trim()
      ? resolve(baseEnv.CLAUDE_CONFIG_DIR.trim())
      : join(resolveUserHome(baseEnv), '.claude');
    if (isSystem) {
      writablePaths.push(userClaudeDir);
    } else if (!isolateSessions) {
      writablePaths.push(join(userClaudeDir, 'projects'));
    }
  } else if (normalizedBackend === 'codex') {
    const userCodexDir = baseEnv?.CODEX_HOME?.trim()
      ? resolve(baseEnv.CODEX_HOME.trim())
      : join(resolveUserHome(baseEnv), '.codex');
    if (isSystem) {
      writablePaths.push(userCodexDir);
    } else if (!isolateSessions) {
      writablePaths.push(join(userCodexDir, 'sessions'));
    }
  } else if (normalizedBackend === 'codebuddy') {
    const userCbDir = baseEnv?.CODEBUDDY_CONFIG_DIR?.trim()
      ? resolve(baseEnv.CODEBUDDY_CONFIG_DIR.trim())
      : join(resolveUserHome(baseEnv), '.codebuddy');
    if (isSystem) {
      writablePaths.push(userCbDir);
    } else if (!isolateSessions) {
      writablePaths.push(join(userCbDir, 'projects'));
    }
    if (baseEnv?.CODEBUDDY_CREDENTIALS_IN_MEMORY !== '1' && (isSystem || !baseEnv?.CODEBUDDY_API_KEY?.trim())) {
      writablePaths.push(codebuddyAuthDir(baseEnv, platform));
    }
  } else if (normalizedBackend === 'pi' || normalizedBackend === 'oh-my-pi') {
    const userPiDir = baseEnv?.PI_CODING_AGENT_DIR?.trim()
      ? resolve(baseEnv.PI_CODING_AGENT_DIR.trim())
      : join(resolveUserHome(baseEnv), '.pi', 'agent');
    if (isSystem) {
      writablePaths.push(join(resolveUserHome(baseEnv), '.pi'));
    } else if (!isolateSessions) {
      writablePaths.push(join(userPiDir, 'sessions'));
    }
  } else if (normalizedBackend === 'opencode') {
    const userData = baseEnv?.XDG_DATA_HOME?.trim()
      ? resolve(baseEnv.XDG_DATA_HOME.trim())
      : join(resolveUserHome(baseEnv), '.local', 'share');
    if (isSystem) {
      const userConfig = baseEnv?.XDG_CONFIG_HOME?.trim()
        ? resolve(baseEnv.XDG_CONFIG_HOME.trim())
        : join(resolveUserHome(baseEnv), '.config');
      writablePaths.push(join(userData, 'opencode'), join(userConfig, 'opencode'));
    } else if (!isolateSessions) {
      writablePaths.push(join(userData, 'opencode', 'storage'));
    }
  } else if (normalizedBackend === 'zcode') {
    if (isSystem) {
      writablePaths.push(join(resolveUserHome(baseEnv), '.zcode'));
      const dataBaseDir = baseEnv?.ZCODE_DATA_BASE_DIR?.trim();
      if (dataBaseDir) {
        writablePaths.push(resolve(dataBaseDir));
      }
      const credsFile = baseEnv?.ZCODE_CLI_CREDENTIALS_FILE?.trim();
      if (credsFile) {
        writablePaths.push(dirname(resolve(credsFile)));
      }
    }
  }

  const dedupedWritablePaths = Array.from(new Set(writablePaths));
  const mergedStripEnvKeys =
    stripEnvKeys !== undefined
      ? Array.from(new Set(stripEnvKeys))
      : Array.from(new Set(accountStripEnvKeys(normalizedBackend, accountId).filter((k) => !baseEnv?.[k])));

  return {
    level: effectiveLevel,
    backendId,
    accountId,
    workspaceDir,
    ...(resolvedConfigDir ? { configDir: resolvedConfigDir } : {}),
    ...(dedupedWritablePaths.length > 0 ? { writablePaths: dedupedWritablePaths } : {}),
    ...(denyReadPaths.length > 0 ? { denyReadPaths } : {}),
    ...(bindMounts.length > 0 ? { bindMounts } : {}),
    ...(mergedStripEnvKeys.length > 0 ? { stripEnvKeys: mergedStripEnvKeys } : {}),
    ...(gatewayBindings.length > 0 ? { gatewayBindings } : {}),
  };
}
