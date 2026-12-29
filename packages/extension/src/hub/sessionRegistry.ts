/**
 * 跨项目会话注册表（SessionRegistry）：管理持久化的跨项目会话缓存、已删除会话黑名单、
 * 未读标记、活跃会话运行态追踪与按项目分组/过期计算。
 */
import {
  DEFAULT_SESSION_EXPIRATION_DAYS,
  SESSION_EXPIRATION_DAY_MS,
  isSessionExpired,
  normalizeSessionExpirationDays,
  type GroupedSessionItem,
  type ProjectsState,
  type ProjectSessionGroup,
  type SourceControlState,
} from '@harness-deck/shared';
import type { BackendProfile, SessionObservation } from '../backend/types.ts';
import {
  disambiguateProjectNames,
  isPathInsideProject,
  normalizeProjectPath,
  projectBaseName,
  resolveEnclosingProjectPath,
} from '../projects/ProjectService.ts';
import type { ActiveControllerContext, StateStore } from './WorkbenchHub.ts';

const SESSION_REGISTRY_KEY = 'harnessDeck.hub.sessionRegistry';
const DELETED_SESSIONS_KEY = 'harnessDeck.hub.deletedSessions';
const MAX_REGISTRY_SESSIONS = 400;
/** 用户从会话列表删除过的会话 key（`backendId:sessionId`），防止底层重新扫描后再次出现。 */
const MAX_DELETED_SESSIONS = 500;

export interface StoredRegistrySession {
  readonly id: string;
  readonly title: string;
  readonly projectPath: string;
  readonly backendId: string;
  readonly updatedAt: number;
  /** 首次登记到会话列表的时间；列表据此排序并保持位置稳定，不再随最近活动变化。 */
  readonly createdAt: number;
  readonly unread?: boolean;
  readonly unreadSummary?: string;
  readonly agentName?: string;
  /** 该会话最近一次使用的模型显示名，随会话打开时记录。 */
  readonly model?: string;
  /** 该会话所在仓库的 Git 分支名，随会话打开或源码控制同步时记录。 */
  readonly branch?: string;
}

export interface SessionRegistryDeps {
  readonly globalState: StateStore;
  readonly workspacePath: () => string;
  readonly projects: () => ProjectsState;
  readonly profiles: () => readonly BackendProfile[];
  readonly isWebviewVisible: () => boolean;
  readonly sessionExpirationDays?: () => number;
  readonly activeSessionKeys?: () => ReadonlySet<string>;
  readonly isHiddenSession: (sessionId: string, backendId?: string) => boolean;
  readonly knownProjectPaths: () => string[];
  readonly getSourceControl: () => SourceControlState | undefined;
  readonly now: () => number;
  readonly schedulePush: () => void;
}

function parseDeletedSessionKeys(raw: unknown): Set<string> {
  if (!Array.isArray(raw)) return new Set();
  const keys = raw.filter((entry): entry is string => typeof entry === 'string' && entry.includes(':'));
  return new Set(keys.slice(-MAX_DELETED_SESSIONS));
}

export class SessionRegistry {
  private registry = new Map<string, StoredRegistrySession>();
  private deletedSessionKeys: Set<string>;
  private readonly sessionPrevRunning = new Map<string, boolean>();
  private nextSessionExpirationAt: number | undefined;

  constructor(private readonly deps: SessionRegistryDeps) {
    this.deletedSessionKeys = parseDeletedSessionKeys(deps.globalState.get(DELETED_SESSIONS_KEY));
    this.loadRegistry(deps.globalState.get(SESSION_REGISTRY_KEY));
  }

  entries(): IterableIterator<[string, StoredRegistrySession]> {
    return this.registry.entries();
  }

  /** 外部进程（如另一客户端）更新了会话注册表或已删除集合时热重载并推送视图。 */
  reloadFromStore(): void {
    const nextDeleted = parseDeletedSessionKeys(this.deps.globalState.get(DELETED_SESSIONS_KEY));
    for (const key of nextDeleted) {
      this.deletedSessionKeys.add(key);
    }
    if (this.deletedSessionKeys.size > MAX_DELETED_SESSIONS) {
      this.deletedSessionKeys = new Set([...this.deletedSessionKeys].slice(-MAX_DELETED_SESSIONS));
    }
    for (const key of this.deletedSessionKeys) {
      this.registry.delete(key);
      this.sessionPrevRunning.delete(key);
    }

    const raw = this.deps.globalState.get(SESSION_REGISTRY_KEY);
    if (Array.isArray(raw)) {
      const next = new Map<string, StoredRegistrySession>();
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const r = entry as Partial<StoredRegistrySession>;
        if (
          typeof r.id !== 'string' ||
          typeof r.title !== 'string' ||
          typeof r.projectPath !== 'string' ||
          typeof r.backendId !== 'string'
        ) {
          continue;
        }
        const key = `${r.backendId}:${r.id}`;
        if (this.deps.isHiddenSession(r.id, r.backendId)) continue;
        if (this.deletedSessionKeys.has(key)) continue;
        const projectPath = normalizeProjectPath(r.projectPath) || r.projectPath;
        const updatedAt = typeof r.updatedAt === 'number' ? r.updatedAt : 0;
        const createdAt = typeof r.createdAt === 'number' ? r.createdAt : updatedAt;
        next.set(key, {
          id: r.id,
          title: r.title,
          projectPath,
          backendId: r.backendId,
          updatedAt,
          createdAt,
          ...(r.unread ? { unread: true } : {}),
          ...(typeof r.unreadSummary === 'string' && r.unreadSummary ? { unreadSummary: r.unreadSummary } : {}),
          ...(typeof r.agentName === 'string' && r.agentName ? { agentName: r.agentName } : {}),
          ...(typeof r.model === 'string' && r.model ? { model: r.model } : {}),
          ...(typeof r.branch === 'string' && r.branch ? { branch: r.branch } : {}),
        });
      }
      this.registry = next;
    }
    this.deps.schedulePush();
  }

  /** 判断会话是否已被用户从列表中删除。 */
  isDeletedSession(backendId: string, sessionId: string): boolean {
    return this.deletedSessionKeys.has(`${backendId}:${sessionId}`);
  }

  markSessionDeleted(backendId: string, sessionId: string): void {
    this.deletedSessionKeys.add(`${backendId}:${sessionId}`);
    if (this.deletedSessionKeys.size > MAX_DELETED_SESSIONS) {
      this.deletedSessionKeys = new Set([...this.deletedSessionKeys].slice(-MAX_DELETED_SESSIONS));
    }
    void this.deps.globalState.update(DELETED_SESSIONS_KEY, [...this.deletedSessionKeys]);
  }

  deleteSession(backendId: string, sessionId: string): void {
    const key = `${backendId}:${sessionId}`;
    if (this.registry.delete(key)) this.persistRegistry();
    this.sessionPrevRunning.delete(key);
  }

  /** 若定时轮询发现最近一个待过期会话已到过期点，清空缓存并返回 true 提示刷新视图。 */
  consumeExpiredTick(now: number): boolean {
    if (this.nextSessionExpirationAt !== undefined && now > this.nextSessionExpirationAt) {
      this.nextSessionExpirationAt = undefined;
      return true;
    }
    return false;
  }

  /** 移除指定项目在会话注册表中的缓存记录（用于「设置 -> 项目」删除最近项目后同步清理残留分组）。 */
  removeProjectSessions(projectPath: string): void {
    const target = normalizeProjectPath(projectPath);
    if (!target) return;
    const knownPaths = this.deps.knownProjectPaths().filter((p) => p !== target);
    let changed = false;
    for (const [key, rec] of this.registry) {
      if (!isPathInsideProject(target, rec.projectPath)) continue;
      const otherKnown = resolveEnclosingProjectPath(rec.projectPath, knownPaths);
      if (!otherKnown) {
        this.registry.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.persistRegistry();
      this.deps.schedulePush();
    }
  }

  /** 根据控制器上报的会话运行状态变化维护未读标记。 */
  observeSessionActivity(
    obs: SessionObservation,
    resolvedBackendId: string,
    activeCtx: ActiveControllerContext | undefined,
    sourceCtx: ActiveControllerContext | undefined,
  ): void {
    if (!obs.sessionId) return;
    const regKey = `${resolvedBackendId}:${obs.sessionId}`;
    const prevRunning = this.sessionPrevRunning.get(regKey) ?? false;
    this.sessionPrevRunning.set(regKey, obs.running);

    const existing = this.registry.get(regKey);
    const isActivelyViewed =
      this.deps.isWebviewVisible() &&
      activeCtx?.backendId === resolvedBackendId &&
      activeCtx?.snapshot.session.id === obs.sessionId;

    if (prevRunning && !obs.running && !obs.turnAborted && !isActivelyViewed) {
      const summary = sourceCtx?.latestAssistantText(obs.sessionId) ?? '';
      if (existing) {
        this.registry.set(regKey, {
          ...existing,
          title: obs.title || existing.title,
          updatedAt: this.deps.now(),
          unread: true,
          ...(summary ? { unreadSummary: summary.slice(0, 240) } : {}),
        });
        this.persistRegistry();
      }
    } else if (isActivelyViewed && existing?.unread) {
      const { unread: _u, unreadSummary: _s, ...rest } = existing;
      this.registry.set(regKey, rest);
      this.persistRegistry();
    }
  }

  clearAllUnread(): void {
    for (const [k, v] of this.registry) {
      if (v.unread) {
        const { unread: _u, unreadSummary: _s, ...rest } = v;
        this.registry.set(k, rest);
      }
    }
    this.persistRegistry();
  }

  clearUnreadByKey(regKey: string): void {
    const entry = this.registry.get(regKey);
    if (entry?.unread) {
      const { unread: _u, unreadSummary: _s, ...rest } = entry;
      this.registry.set(regKey, rest);
      this.persistRegistry();
    }
  }

  clearSessionUnread(sessionId: string, backendId?: string): void {
    let changed = false;
    for (const [key, entry] of this.registry) {
      if (entry.id === sessionId && (!backendId || entry.backendId === backendId) && entry.unread) {
        const { unread: _u, unreadSummary: _s, ...rest } = entry;
        this.registry.set(key, rest);
        changed = true;
      }
    }
    if (changed) this.persistRegistry();
  }

  recordAgentOnSession(backendId: string, sessionId: string, projectPath: string, title: string, agentName: string): void {
    const resolvedPath =
      resolveEnclosingProjectPath(projectPath, this.deps.knownProjectPaths()) ??
      (normalizeProjectPath(projectPath) || projectPath);
    const key = `${backendId}:${sessionId}`;
    const existing = this.registry.get(key);
    this.registry.set(key, {
      id: sessionId,
      title: existing?.title || title,
      projectPath: resolvedPath,
      backendId,
      updatedAt: this.deps.now(),
      createdAt: existing?.createdAt ?? this.deps.now(),
      ...(existing?.unread ? { unread: true } : {}),
      ...(existing?.unreadSummary ? { unreadSummary: existing.unreadSummary } : {}),
      ...(existing?.model ? { model: existing.model } : {}),
      ...(existing?.branch ? { branch: existing.branch } : {}),
      agentName,
    });
    this.persistRegistry();
  }

  syncFromContext(ctx: ActiveControllerContext): void {
    const knownPaths = this.deps.knownProjectPaths();
    const currentProject = resolveEnclosingProjectPath(ctx.workspacePath, knownPaths);
    let dirty = false;
    const upsert = (id: string, title: string, projectPath: string, backendId: string, updatedAt: number) => {
      if (this.deps.isHiddenSession(id, backendId) || this.isDeletedSession(backendId, id) || !projectPath) return;
      const key = `${backendId}:${id}`;
      const prev = this.registry.get(key);
      if (!prev || prev.title !== title || prev.projectPath !== projectPath || Math.abs(prev.updatedAt - updatedAt) > 1_000) {
        this.registry.set(key, {
          id,
          title,
          projectPath,
          backendId,
          updatedAt,
          createdAt: prev?.createdAt ?? (updatedAt > 0 ? updatedAt : this.deps.now()),
          ...(prev?.unread ? { unread: true } : {}),
          ...(prev?.unreadSummary ? { unreadSummary: prev.unreadSummary } : {}),
          ...(prev?.agentName ? { agentName: prev.agentName } : {}),
          ...(prev?.model ? { model: prev.model } : {}),
          ...(prev?.branch ? { branch: prev.branch } : {}),
        });
        dirty = true;
      }
    };

    const explicitCwdIds = new Set<string>();
    for (const s of ctx.crossProjectSessions) {
      const explicitCwd = s.cwd.trim();
      if (explicitCwd) {
        explicitCwdIds.add(s.id);
        const targetProject = resolveEnclosingProjectPath(explicitCwd, knownPaths);
        if (!targetProject) continue;
        upsert(s.id, s.title, targetProject, ctx.backendId, s.updatedAt);
      } else {
        const prev = this.registry.get(`${ctx.backendId}:${s.id}`);
        const prevResolved = prev ? resolveEnclosingProjectPath(prev.projectPath, knownPaths) : undefined;
        const targetProject = prevResolved ?? currentProject;
        if (targetProject) upsert(s.id, s.title, targetProject, ctx.backendId, s.updatedAt);
      }
    }

    for (const s of ctx.snapshot.sessions) {
      if (explicitCwdIds.has(s.id)) continue;
      const prev = this.registry.get(`${ctx.backendId}:${s.id}`);
      const prevResolved = prev ? resolveEnclosingProjectPath(prev.projectPath, knownPaths) : undefined;
      const targetProject = prevResolved ?? currentProject;
      if (targetProject) upsert(s.id, s.title, targetProject, ctx.backendId, s.updatedAt);
    }

    // 当前打开的会话能拿到正在使用的模型与当前分支：记到注册表里，供会话列表逐条展示
    const activeSessionId = ctx.snapshot.session.id;
    const currentModel = ctx.snapshot.models.current;
    if (activeSessionId) {
      const key = `${ctx.backendId}:${activeSessionId}`;
      const rec = this.registry.get(key);
      if (rec) {
        let nextRec = rec;
        if (currentModel) {
          const option = ctx.snapshot.models.options.find(
            (o) => o.provider === currentModel.provider && o.model === currentModel.model,
          );
          const modelLabel = option?.name ?? currentModel.model;
          if (modelLabel && nextRec.model !== modelLabel) {
            nextRec = { ...nextRec, model: modelLabel };
          }
        }
        const sourceControl = this.deps.getSourceControl();
        const activeBranch =
          sourceControl?.available && sourceControl.branch && rec.projectPath === currentProject
            ? sourceControl.branch
            : undefined;
        if (activeBranch && nextRec.branch !== activeBranch) {
          nextRec = { ...nextRec, branch: activeBranch };
        }
        if (nextRec !== rec) {
          this.registry.set(key, nextRec);
          dirty = true;
        }
      }
    }

    if (this.registry.size > MAX_REGISTRY_SESSIONS) {
      const sorted = [...this.registry.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_REGISTRY_SESSIONS);
      this.registry = new Map(sorted);
      dirty = true;
    }
    if (dirty) this.persistRegistry();
  }

  buildSessionGroups(contexts: readonly ActiveControllerContext[]): ProjectSessionGroup[] {
    const currentPath = normalizeProjectPath(this.deps.workspacePath()) || this.deps.workspacePath();
    const projects = this.deps.projects();
    const profiles = this.deps.profiles();
    const sourceControl = this.deps.getSourceControl();
    const backendNameOf = (id: string) => profiles.find((p) => p.id === id)?.name ?? id;

    const liveMap = new Map<string, { running: boolean; needsAttention?: boolean; title?: string; updatedAt?: number }>();
    for (const ctx of contexts) {
      for (const s of ctx.snapshot.sessions) {
        liveMap.set(`${ctx.backendId}:${s.id}`, {
          running: s.running,
          ...(s.needsAttention ? { needsAttention: true } : {}),
          title: s.title,
          updatedAt: s.updatedAt,
        });
      }
      for (const s of ctx.crossProjectSessions) {
        const key = `${ctx.backendId}:${s.id}`;
        if (!liveMap.has(key)) {
          liveMap.set(key, {
            running: s.running,
            ...(s.needsAttention ? { needsAttention: true } : {}),
            title: s.title,
            updatedAt: s.updatedAt,
          });
        }
      }
    }

    const knownPaths = this.deps.knownProjectPaths();
    const grouped = new Map<string, GroupedSessionItem[]>();
    /** 会话首次创建时间：列表顺序只看它，运行中的活动更新不再引起重排。 */
    const createdAtByKey = new Map<string, number>();
    for (const path of knownPaths) {
      if (path && !grouped.has(path)) grouped.set(path, []);
    }

    const expirationDays = normalizeSessionExpirationDays(
      this.deps.sessionExpirationDays?.() ?? DEFAULT_SESSION_EXPIRATION_DAYS,
    );
    const now = this.deps.now();
    const activeKeys = new Set<string>(this.deps.activeSessionKeys?.() ?? []);
    for (const ctx of contexts) {
      const sid = ctx.snapshot.session.id;
      if (sid) activeKeys.add(`${ctx.backendId}:${sid}`);
    }
    let nextExpireAt: number | undefined;

    for (const [key, rec] of this.registry) {
      if (this.deps.isHiddenSession(rec.id, rec.backendId) || this.isDeletedSession(rec.backendId, rec.id)) continue;
      const targetProject = resolveEnclosingProjectPath(rec.projectPath, knownPaths);
      if (!targetProject) continue;
      const live = liveMap.get(key);
      const effectiveUpdatedAt = live?.updatedAt ?? rec.updatedAt;
      const running = live?.running ?? false;
      const needsAttention = live?.needsAttention;
      const keep = activeKeys.has(key);
      if (
        isSessionExpired(
          {
            updatedAt: effectiveUpdatedAt,
            running,
            ...(needsAttention ? { needsAttention: true } : {}),
          },
          expirationDays,
          now,
          keep ? { keep: true } : undefined,
        )
      ) {
        continue;
      }
      if (
        !keep &&
        !running &&
        !needsAttention &&
        expirationDays > 0 &&
        Number.isFinite(effectiveUpdatedAt) &&
        effectiveUpdatedAt > 0
      ) {
        const expiresAt = effectiveUpdatedAt + expirationDays * SESSION_EXPIRATION_DAY_MS;
        nextExpireAt = nextExpireAt === undefined ? expiresAt : Math.min(nextExpireAt, expiresAt);
      }
      createdAtByKey.set(key, rec.createdAt);
      const branch =
        rec.branch ??
        (targetProject === currentPath && sourceControl?.available ? sourceControl.branch : undefined);
      grouped.get(targetProject)!.push({
        id: rec.id,
        title: live?.title || rec.title,
        projectPath: targetProject,
        backendId: rec.backendId,
        backendName: backendNameOf(rec.backendId),
        updatedAt: effectiveUpdatedAt,
        running,
        ...(needsAttention ? { needsAttention: true } : {}),
        ...(rec.unread ? { unread: true } : {}),
        ...(rec.agentName ? { agentName: rec.agentName } : {}),
        ...(rec.model ? { model: rec.model } : {}),
        ...(branch ? { branch } : {}),
      });
    }
    this.nextSessionExpirationAt = nextExpireAt;

    const recentMap = new Map<string, { readonly name: string; readonly lastOpenedAt: number }>();
    for (const p of projects.recent) {
      const norm = normalizeProjectPath(p.path);
      if (!norm) continue;
      const existing = recentMap.get(norm);
      if (!existing || p.lastOpenedAt > existing.lastOpenedAt) {
        recentMap.set(norm, { name: p.name, lastOpenedAt: p.lastOpenedAt });
      }
    }

    const baseEntries: { readonly projectPath: string; readonly baseName: string }[] = [];
    for (const projectPath of grouped.keys()) {
      const baseName = recentMap.get(projectPath)?.name ?? (projectBaseName(projectPath) || projectPath);
      baseEntries.push({ projectPath, baseName });
    }
    const disambiguatedNames = disambiguateProjectNames(baseEntries);

    const result: ProjectSessionGroup[] = [];
    for (const [projectPath, sessions] of grouped) {
      const keyOf = (s: GroupedSessionItem) => `${s.backendId}:${s.id}`;
      sessions.sort((a, b) => (createdAtByKey.get(keyOf(b)) ?? 0) - (createdAtByKey.get(keyOf(a)) ?? 0));
      result.push({
        projectPath,
        projectName: disambiguatedNames.get(projectPath) ?? (projectBaseName(projectPath) || projectPath),
        isCurrent: projectPath === currentPath,
        sessions,
      });
    }

    const newestCreatedAt = (group: ProjectSessionGroup): number => {
      let max = 0;
      for (const s of group.sessions) {
        max = Math.max(max, createdAtByKey.get(`${s.backendId}:${s.id}`) ?? 0);
      }
      return max;
    };
    result.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      // 项目分组同样只看会话创建时间与项目打开时间，避免会话活动导致整组来回跳动
      const aActivity = Math.max(newestCreatedAt(a), recentMap.get(a.projectPath)?.lastOpenedAt ?? 0);
      const bActivity = Math.max(newestCreatedAt(b), recentMap.get(b.projectPath)?.lastOpenedAt ?? 0);
      if (aActivity !== bActivity) return bActivity - aActivity;
      const byName = a.projectName.localeCompare(b.projectName);
      if (byName !== 0) return byName;
      return a.projectPath.localeCompare(b.projectPath);
    });
    return result;
  }

  private loadRegistry(raw: unknown): void {
    if (!Array.isArray(raw)) return;
    let needsPersist = false;
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const r = entry as Partial<StoredRegistrySession>;
      if (
        typeof r.id !== 'string' ||
        typeof r.title !== 'string' ||
        typeof r.projectPath !== 'string' ||
        typeof r.backendId !== 'string'
      ) {
        continue;
      }
      if (this.deps.isHiddenSession(r.id, r.backendId)) continue;
      if (this.deletedSessionKeys.has(`${r.backendId}:${r.id}`)) continue;
      const projectPath = normalizeProjectPath(r.projectPath) || r.projectPath;
      const updatedAt = typeof r.updatedAt === 'number' ? r.updatedAt : 0;
      // 旧数据没有 createdAt：用当时的最近活动时间补一次，随后固定下来不再变化
      const createdAt = typeof r.createdAt === 'number' ? r.createdAt : updatedAt;
      if (typeof r.createdAt !== 'number') needsPersist = true;
      this.registry.set(`${r.backendId}:${r.id}`, {
        id: r.id,
        title: r.title,
        projectPath,
        backendId: r.backendId,
        updatedAt,
        createdAt,
        ...(r.unread ? { unread: true } : {}),
        ...(typeof r.unreadSummary === 'string' && r.unreadSummary ? { unreadSummary: r.unreadSummary } : {}),
        ...(typeof r.agentName === 'string' && r.agentName ? { agentName: r.agentName } : {}),
        ...(typeof r.model === 'string' && r.model ? { model: r.model } : {}),
        ...(typeof r.branch === 'string' && r.branch ? { branch: r.branch } : {}),
      });
    }
    if (needsPersist) this.persistRegistry();
  }

  private persistRegistry(): void {
    void this.deps.globalState.update(SESSION_REGISTRY_KEY, [...this.registry.values()]);
  }
}
