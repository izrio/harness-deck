/**
 * 工作台 · 市场模块（参考对齐 Kettu Marketplace）：
 * - 两大空间分段切换（发现 / 已安装），粘滞操作栏按空间动态呈现搜索框、检测状态与「添加」下拉菜单；
 * - 统一纳管技能（skills.sh + Git 仓库扫描 + 本机导入）与 MCP 服务器（MCP Registry + 手动/JSON 添加 + OAuth + 本机导入）；
 * - 原「设置 → 扩展」全部能力无损迁入本模块。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  HaloPluginTemplateId,
  InstalledPluginView,
  InstalledSkillView,
  McpImportCandidate,
  McpMarketDetail,
  McpServerConfig,
  SkillImportCandidate,
  SkillMarketDetail,
  SkillMarketSort,
} from '@harness-deck/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { useT } from '../../i18n.ts';
import { cn } from '../../lib/utils.ts';
import {
  closeMcpMarketDetail,
  closeSkillMarketDetail,
  requestMcpMarketDetail,
  requestSkillMarketDetail,
  setActiveModule,
  setExtensionsLocal,
  useView,
} from '../../store.ts';
import { set as setStoreState } from '../../store/core.ts';
import { postToHost } from '../../vscode.ts';
import {
  CheckCircleIcon,
  DownloadIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitPullRequestOpenIcon,
  LayersIcon,
  LinkIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshIcon,
  SearchIcon,
} from '../icons.tsx';
import { MCP_MARKET_CATALOG, type McpMarketCategory, type McpMarketEntry } from '../settings/mcp/mcpCatalog.ts';
import { McpFormDialog } from '../settings/mcp/McpFormDialog.tsx';
import { McpImportDialog } from '../settings/mcp/McpImportDialog.tsx';
import { McpMarketDetailDialog } from '../settings/mcp/McpMarketDetailDialog.tsx';
import {
  emptyMcpForm,
  formatArgs,
  formFromServer,
  parseKeyValueLines,
  parsePastedMcpSnippet,
  splitCommandArgs,
  type McpFormState,
} from '../settings/mcp/mcpParsers.ts';
import { SKILL_MARKET_CATALOG, type SkillMarketCategory, type SkillMarketEntry } from '../settings/skillCatalog.ts';
import { SkillMarketDetailDialog } from '../settings/SkillMarketDetailDialog.tsx';
import { SkillImportDialog } from '../settings/skills/SkillImportDialog.tsx';
import { SkillInstallDialog } from '../settings/skills/SkillInstallDialog.tsx';
import { DiscoverView, type DiscoverKind } from './marketplace/DiscoverView.tsx';
import { InstalledView, type InstalledKind } from './marketplace/InstalledView.tsx';
import { PluginDetailDialog } from './marketplace/PluginDetailDialog.tsx';

type MarketSpace = 'discover' | 'installed';

export function MarketplaceView() {
  const t = useT();
  const locale = useView((s) => s.locale);
  const extensions = useView((s) => s.extensions);
  const skillMarketDetail = useView((s) => s.skillMarketDetail);
  const mcpMarketDetail = useView((s) => s.mcpMarketDetail);
  const pickedPluginDir = useView((s) => s.pickedPluginDir);
  const pluginActionResult = useView((s) => s.pluginActionResult);
  const { skills, mcp } = extensions;
  const plugins = extensions.plugins?.items ?? [];

  const [space, setSpace] = useState<MarketSpace>('discover');
  const [discoverKind, setDiscoverKind] = useState<DiscoverKind>('all');
  const [installedKind, setInstalledKind] = useState<InstalledKind>('all');
  const [selectedPluginId, setSelectedPluginId] = useState<string | undefined>();
  const [discoverQuery, setDiscoverQuery] = useState('');
  const [installedQuery, setInstalledQuery] = useState('');

  // 安装第三方插件弹窗状态（模板 / 本地目录 / 清单 JSON）
  const [installPluginOpen, setInstallPluginOpen] = useState(false);
  const [installPluginTab, setInstallPluginTab] = useState<'templates' | 'local' | 'json'>('templates');
  const [pluginDirPath, setPluginDirPath] = useState('');
  const [pluginManifestJson, setPluginManifestJson] = useState('');
  const [installPluginError, setInstallPluginError] = useState<string | undefined>();
  const lastPickedDirNRef = useRef<number>(pickedPluginDir?.n ?? 0);
  const lastPluginActionNRef = useRef<number>(pluginActionResult?.n ?? 0);

  // 技能市场筛选与安装态
  const [skillSort, setSkillSort] = useState<SkillMarketSort>('all-time');
  const [skillCategory, setSkillCategory] = useState<'all' | SkillMarketCategory>('all');
  const [installingSkillId, setInstallingSkillId] = useState<string | undefined>();

  // MCP 市场筛选态
  const [mcpCategory, setMcpCategory] = useState<'all' | McpMarketCategory>('all');

  // 技能 Git 安装弹窗状态
  const [skillDialogOpen, setSkillDialogOpen] = useState(false);
  const [repoUrl, setRepoUrl] = useState('');
  const [repoRef, setRepoRef] = useState('');
  const [subpath, setSubpath] = useState('');
  const [selectedSubpaths, setSelectedSubpaths] = useState<string[]>([]);
  const [skillFormError, setSkillFormError] = useState<string | undefined>();
  const [pendingSkillInstall, setPendingSkillInstall] = useState(false);

  // 技能本机导入弹窗状态
  const [skillImportOpen, setSkillImportOpen] = useState(false);
  const [selectedSkillImportKeys, setSelectedSkillImportKeys] = useState<string[]>([]);

  // MCP 新增/编辑弹窗状态
  const [mcpForm, setMcpForm] = useState<McpFormState | undefined>();
  const [mcpFormError, setMcpFormError] = useState<string | undefined>();
  const [showJsonPaste, setShowJsonPaste] = useState(false);
  const [jsonText, setJsonText] = useState('');

  // MCP 本机导入弹窗状态
  const [mcpImportOpen, setMcpImportOpen] = useState(false);
  const [selectedMcpImportKeys, setSelectedMcpImportKeys] = useState<string[]>([]);

  // ---- 同步弹窗扫描与安装结果 ----
  useEffect(() => {
    if (skills.scanned) {
      setSelectedSubpaths(skills.scanned.skills.map((item) => item.subpath));
    }
  }, [skills.scanned]);

  useEffect(() => {
    if (!skills.importCandidates) return;
    setSelectedSkillImportKeys(skills.importCandidates.filter((c) => !c.conflict).map((c) => c.key));
  }, [skills.importCandidates]);

  useEffect(() => {
    if (!mcp.importCandidates) return;
    setSelectedMcpImportKeys(mcp.importCandidates.filter((c) => !c.conflict).map((c) => c.key));
  }, [mcp.importCandidates]);

  useEffect(() => {
    if (!pendingSkillInstall) return;
    if (skills.installing) return;
    setPendingSkillInstall(false);
    if (!skills.error) {
      setSkillDialogOpen(false);
    }
  }, [pendingSkillInstall, skills.installing, skills.error]);

  useEffect(() => {
    if (!skills.installing) {
      setInstallingSkillId(undefined);
    }
  }, [skills.installing]);

  useEffect(() => {
    if (!pickedPluginDir || pickedPluginDir.n === lastPickedDirNRef.current) return;
    lastPickedDirNRef.current = pickedPluginDir.n;
    if (pickedPluginDir.dirPath) {
      setPluginDirPath(pickedPluginDir.dirPath);
      setInstallPluginError(undefined);
    }
  }, [pickedPluginDir]);

  useEffect(() => {
    if (!pluginActionResult || pluginActionResult.n === lastPluginActionNRef.current) return;
    lastPluginActionNRef.current = pluginActionResult.n;
    if (pluginActionResult.action !== 'install') return;
    if (pluginActionResult.ok) {
      setInstallPluginOpen(false);
      setInstallPluginError(undefined);
      setPluginDirPath('');
      setPluginManifestJson('');
    } else if (pluginActionResult.message) {
      setInstallPluginError(pluginActionResult.message);
    }
  }, [pluginActionResult]);

  // ---- 在线市场数据拉取与搜索防抖（按通道独立去重，避免两路回包互相触发重复请求与闪烁） ----
  const skillMarketRequestedRef = useRef(false);
  const mcpMarketRequestedRef = useRef(false);
  const skillMarketRetriedRef = useRef(false);
  const mcpMarketRetriedRef = useRef(false);
  const autoProbedRef = useRef(false);

  const buildSkillMarketPayload = (opts?: {
    readonly query?: string;
    readonly sort?: SkillMarketSort;
    readonly page?: number;
    readonly force?: boolean;
  }) => {
    const q = opts?.query?.trim();
    const s = opts?.sort ?? skillSort;
    return {
      ...(q ? { query: q } : {}),
      ...(s !== 'all-time' ? { sort: s } : {}),
      ...(opts?.page && opts.page > 0 ? { page: opts.page } : {}),
      ...(opts?.force ? { force: true } : {}),
    };
  };

  useEffect(() => {
    if (space !== 'discover') {
      skillMarketRequestedRef.current = false;
      skillMarketRetriedRef.current = false;
      return;
    }
    if (!skills.market) {
      if (!skillMarketRequestedRef.current) {
        skillMarketRequestedRef.current = true;
        postToHost({ type: 'fetchSkillMarket', payload: buildSkillMarketPayload() });
      }
    } else if (skills.market.source === 'fallback' && !skills.market.loading && !skillMarketRetriedRef.current) {
      skillMarketRetriedRef.current = true;
      postToHost({
        type: 'fetchSkillMarket',
        payload: buildSkillMarketPayload({ query: discoverQuery, force: true }),
      });
    }
  }, [space, skills.market, discoverQuery, skillSort]);

  useEffect(() => {
    if (space !== 'discover') {
      mcpMarketRequestedRef.current = false;
      mcpMarketRetriedRef.current = false;
      return;
    }
    if (!mcp.market) {
      if (!mcpMarketRequestedRef.current) {
        mcpMarketRequestedRef.current = true;
        postToHost({ type: 'fetchMcpMarket', payload: {} });
      }
    } else if (mcp.market.source === 'fallback' && !mcp.market.loading && !mcpMarketRetriedRef.current) {
      mcpMarketRetriedRef.current = true;
      const q = discoverQuery.trim();
      postToHost({ type: 'fetchMcpMarket', payload: { ...(q ? { query: q } : {}), force: true } });
    }
  }, [space, mcp.market, discoverQuery]);

  useEffect(() => {
    if (space !== 'discover') return;
    const trimmed = discoverQuery.trim();
    const needSkillFetch =
      Boolean(skills.market) &&
      !skills.market?.loading &&
      trimmed.length !== 1 &&
      trimmed !== (skills.market?.query ?? '');
    const needMcpFetch = Boolean(mcp.market) && !mcp.market?.loading && trimmed !== (mcp.market?.query ?? '');
    if (!needSkillFetch && !needMcpFetch) return;

    const timer = window.setTimeout(() => {
      if (needSkillFetch) {
        postToHost({
          type: 'fetchSkillMarket',
          payload: buildSkillMarketPayload({ query: trimmed }),
        });
      }
      if (needMcpFetch) {
        postToHost({
          type: 'fetchMcpMarket',
          payload: trimmed ? { query: trimmed } : {},
        });
      }
    }, 320);
    return () => window.clearTimeout(timer);
  }, [space, discoverQuery, skillSort, skills.market, mcp.market]);

  useEffect(() => {
    if (space !== 'installed') {
      autoProbedRef.current = false;
      return;
    }
    if (autoProbedRef.current) return;
    const hasUncheckedEnabled = mcp.servers.some((s) => s.enabled && !mcp.statuses?.[s.id]);
    if (!hasUncheckedEnabled) return;
    autoProbedRef.current = true;
    postToHost({ type: 'probeMcpServers', payload: {} });
  }, [space, mcp.servers, mcp.statuses]);

  // ---- 派生数据集 ----
  const skillMarketItems = useMemo(() => {
    if (skills.market) {
      if (skills.market.items.length > 0 || (skills.market.source === 'online' && skills.market.query)) {
        return skills.market.items;
      }
    }
    return SKILL_MARKET_CATALOG;
  }, [skills.market]);

  const mcpMarketItems = useMemo(() => {
    if (mcp.market) {
      if (mcp.market.items.length > 0 || (mcp.market.source === 'online' && mcp.market.query)) {
        return mcp.market.items;
      }
    }
    return MCP_MARKET_CATALOG;
  }, [mcp.market]);

  const filteredMarketSkills = useMemo(() => {
    const q = discoverQuery.trim().toLowerCase();
    const serverMatched =
      skills.market?.source === 'online' &&
      Boolean(q) &&
      (skills.market.query?.trim().toLowerCase() ?? '') === q;
    return skillMarketItems.filter((entry) => {
      if (discoverKind === 'skills' && skillCategory !== 'all' && entry.category !== skillCategory) return false;
      if (!q || serverMatched) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        (entry.descZh?.toLowerCase().includes(q) ?? false) ||
        (entry.descEn?.toLowerCase().includes(q) ?? false) ||
        entry.repo.toLowerCase().includes(q)
      );
    });
  }, [discoverKind, discoverQuery, skillCategory, skillMarketItems, skills.market?.query, skills.market?.source]);

  const filteredMarketMcp = useMemo(() => {
    const q = discoverQuery.trim().toLowerCase();
    const serverMatched =
      mcp.market?.source === 'online' &&
      Boolean(q) &&
      (mcp.market.query?.trim().toLowerCase() ?? '') === q;
    return mcpMarketItems.filter((entry) => {
      if (discoverKind === 'mcp' && mcpCategory !== 'all' && entry.category !== mcpCategory) return false;
      if (!q || serverMatched) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q) ||
        (entry.descZh?.toLowerCase().includes(q) ?? false) ||
        (entry.descEn?.toLowerCase().includes(q) ?? false) ||
        (entry.command?.toLowerCase().includes(q) ?? false) ||
        (entry.url?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [discoverKind, discoverQuery, mcpCategory, mcpMarketItems, mcp.market?.query, mcp.market?.source]);

  const installedSkillNames = useMemo(
    () => new Set(skills.items.map((item) => item.name.toLowerCase())),
    [skills.items],
  );

  const installedMcpKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const s of mcp.servers) {
      keys.add(s.id.toLowerCase());
      keys.add(s.name.toLowerCase());
    }
    return keys;
  }, [mcp.servers]);

  const filteredInstalledSkills = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    if (!q) return skills.items;
    return skills.items.filter((item) => {
      const hay = [item.name, item.description, item.repoUrl, item.subpath, item.importedFrom]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [skills.items, installedQuery]);

  const filteredInstalledMcp = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    if (!q) return mcp.servers;
    return mcp.servers.filter((s) => {
      const hay = [
        s.name,
        s.transport,
        s.importedFrom,
        s.transport === 'stdio' ? s.command : s.url,
        ...(s.transport === 'stdio' ? (s.args ?? []) : []),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [mcp.servers, installedQuery]);

  const filteredDiscoverPlugins = useMemo(() => {
    const q = discoverQuery.trim().toLowerCase();
    if (!q) return plugins;
    return plugins.filter((p) => {
      const hay = [p.id, p.name, p.nameZh, p.nameEn, p.taglineZh, p.taglineEn, p.descriptionZh, p.descriptionEn]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [plugins, discoverQuery]);

  const installedPlugins = useMemo(() => plugins.filter((p) => p.enabled || !p.official), [plugins]);

  const filteredInstalledPlugins = useMemo(() => {
    const q = installedQuery.trim().toLowerCase();
    if (!q) return installedPlugins;
    return installedPlugins.filter((p) => {
      const hay = [p.id, p.name, p.nameZh, p.nameEn, p.taglineZh, p.taglineEn, p.author ?? '']
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [installedPlugins, installedQuery]);

  const selectedPlugin = useMemo(
    () => (selectedPluginId ? plugins.find((p) => p.id === selectedPluginId) : undefined),
    [plugins, selectedPluginId],
  );

  const togglePluginEnabled = (plugin: InstalledPluginView, enabled: boolean) => {
    const nextPlugins = plugins.map((p) => (p.id === plugin.id ? { ...p, enabled } : p));
    setExtensionsLocal({ ...extensions, plugins: { items: nextPlugins } });
    postToHost({ type: 'togglePlugin', payload: { id: plugin.id, enabled } });
  };

  const openPluginWorkbench = (plugin: InstalledPluginView) => {
    if (plugin.workbenchModule) {
      setActiveModule(plugin.workbenchModule);
    }
  };

  const openPluginPanel = (plugin: InstalledPluginView) => {
    setStoreState({ activePluginPanelId: plugin.id });
  };

  const uninstallPlugin = (plugin: InstalledPluginView) => {
    if (plugin.official) return;
    postToHost({ type: 'uninstallPlugin', payload: { id: plugin.id } });
  };

  const refreshPlugins = () => {
    postToHost({ type: 'refreshPlugins', payload: {} });
  };

  const openInstallPluginDialog = (tab: 'templates' | 'local' | 'json' = 'templates') => {
    setInstallPluginError(undefined);
    setInstallPluginTab(tab);
    setInstallPluginOpen(true);
  };

  const handleInstallTemplate = (templateId: HaloPluginTemplateId) => {
    setInstallPluginError(undefined);
    postToHost({ type: 'installLocalPlugin', payload: { templateId } });
  };

  const handleInstallLocalDir = () => {
    const trimmed = pluginDirPath.trim();
    if (!trimmed) {
      setInstallPluginError(t('wb.market.installPlugin.localRequired'));
      return;
    }
    setInstallPluginError(undefined);
    postToHost({ type: 'installLocalPlugin', payload: { dirPath: trimmed } });
  };

  const handleInstallManifestJson = () => {
    const trimmed = pluginManifestJson.trim();
    if (!trimmed) {
      setInstallPluginError(t('wb.market.installPlugin.jsonRequired'));
      return;
    }
    try {
      JSON.parse(trimmed);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setInstallPluginError(t('wb.market.installPlugin.jsonInvalid', msg));
      return;
    }
    setInstallPluginError(undefined);
    postToHost({ type: 'installLocalPlugin', payload: { manifestJson: trimmed } });
  };

  const totalInstalled = installedPlugins.length + skills.items.length + mcp.servers.length;
  const attentionCount = useMemo(
    () =>
      mcp.servers.filter((s) => {
        if (!s.enabled) return false;
        const st = mcp.statuses?.[s.id];
        return st?.status === 'auth_required' || st?.status === 'error';
      }).length,
    [mcp.servers, mcp.statuses],
  );
  const probingAny = useMemo(
    () => Object.values(mcp.statuses ?? {}).some((st) => st.status === 'connecting'),
    [mcp.statuses],
  );

  // ---- 技能操作 ----
  const openSkillInstallDialog = () => {
    setSkillFormError(undefined);
    setRepoUrl('');
    setRepoRef('');
    setSubpath('');
    setSelectedSubpaths([]);
    setPendingSkillInstall(false);
    setSkillDialogOpen(true);
  };

  const closeSkillInstallDialog = () => {
    if (skills.installing) return;
    setSkillDialogOpen(false);
    setSkillFormError(undefined);
    setPendingSkillInstall(false);
  };

  const discoveredSkills = skills.scanned?.skills ?? [];
  const hasScannedSkills = skillDialogOpen && skills.scanned !== undefined && discoveredSkills.length > 0;

  const handleScanGitSkills = () => {
    const cleanRepo = repoUrl.trim();
    if (!cleanRepo) {
      setSkillFormError(t('settings.skills.dialog.validation'));
      return;
    }
    setSkillFormError(undefined);
    const cleanRef = repoRef.trim();
    const cleanSubpath = subpath.trim();
    postToHost({
      type: 'scanGitSkills',
      payload: {
        repoUrl: cleanRepo,
        ...(cleanRef ? { ref: cleanRef } : {}),
        ...(cleanSubpath ? { subpath: cleanSubpath } : {}),
      },
    });
  };

  const handleInstallGitSkills = () => {
    const cleanRepo = repoUrl.trim();
    if (!cleanRepo) {
      setSkillFormError(t('settings.skills.dialog.validation'));
      return;
    }
    setSkillFormError(undefined);
    setPendingSkillInstall(true);
    const cleanRef = repoRef.trim();
    const cleanSubpath = subpath.trim();
    postToHost({
      type: 'installGitSkills',
      payload: {
        repoUrl: cleanRepo,
        ...(cleanRef ? { ref: cleanRef } : {}),
        ...(cleanSubpath ? { subpath: cleanSubpath } : {}),
        ...(hasScannedSkills ? { selectedSubpaths } : {}),
      },
    });
  };

  const installSkillFromMarket = (entry: SkillMarketEntry) => {
    setInstallingSkillId(entry.id);
    const targetRepo = /^https?:\/\//iu.test(entry.repo) ? entry.repo : `https://github.com/${entry.repo}`;
    postToHost({
      type: 'installGitSkills',
      payload: {
        repoUrl: targetRepo,
        ...(entry.ref ? { ref: entry.ref } : {}),
        ...(entry.subpath ? { subpath: entry.subpath } : {}),
      },
    });
  };

  const installSkillFromDetail = (detail: SkillMarketDetail) => {
    setInstallingSkillId(detail.id);
    const targetRepo = /^https?:\/\//iu.test(detail.repo) ? detail.repo : `https://github.com/${detail.repo}`;
    postToHost({
      type: 'installGitSkills',
      payload: {
        repoUrl: targetRepo,
        ...(detail.ref ? { ref: detail.ref } : {}),
        ...(detail.subpath ? { subpath: detail.subpath } : {}),
      },
    });
  };

  const updateSkillLocalAndHost = (
    skill: InstalledSkillView,
    patch: { readonly enabled?: boolean; readonly agents?: readonly string[] | null },
  ) => {
    const nextItems = skills.items.map((item) => {
      if (item.id !== skill.id) return item;
      const nextAgents =
        patch.agents === undefined ? item.agents : patch.agents && patch.agents.length > 0 ? patch.agents : undefined;
      const { agents: _prev, ...rest } = item;
      return {
        ...rest,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(nextAgents ? { agents: nextAgents } : {}),
      };
    });
    setExtensionsLocal({ ...extensions, skills: { ...skills, items: nextItems } });
    postToHost({
      type: 'updateSkill',
      payload: {
        id: skill.id,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.agents !== undefined ? { agents: patch.agents ? [...patch.agents] : null } : {}),
      },
    });
  };

  const openSkillImportDialog = () => {
    setSkillImportOpen(true);
    postToHost({ type: 'scanAgentSkills', payload: {} });
  };

  const skillImportCandidates: readonly SkillImportCandidate[] = skills.importCandidates ?? [];
  const selectedSkillImportCandidates = skillImportCandidates.filter((c) => selectedSkillImportKeys.includes(c.key));

  const submitSkillImport = () => {
    if (selectedSkillImportCandidates.length === 0) return;
    postToHost({
      type: 'importLocalSkills',
      payload: {
        skills: selectedSkillImportCandidates.map((item) => ({
          sourceDir: item.sourceDir,
          importedFrom: item.sourceAgentName,
        })),
      },
    });
    setSkillImportOpen(false);
  };

  // ---- MCP 操作 ----
  const openAddMcp = () => {
    setMcpFormError(undefined);
    setShowJsonPaste(false);
    setJsonText('');
    setMcpForm(emptyMcpForm([]));
  };

  const openEditMcp = (server: McpServerConfig) => {
    setMcpFormError(undefined);
    setShowJsonPaste(false);
    setJsonText('');
    setMcpForm(formFromServer(server));
  };

  const closeMcpForm = () => {
    setMcpForm(undefined);
    setMcpFormError(undefined);
    setShowJsonPaste(false);
    setJsonText('');
  };

  const applyPastedMcpJson = () => {
    if (!mcpForm) return;
    const patch = parsePastedMcpSnippet(jsonText, mcpForm);
    if (!patch) {
      setMcpFormError(t('settings.mcp.form.jsonError'));
      return;
    }
    setMcpFormError(undefined);
    setMcpForm({ ...mcpForm, ...patch });
    setShowJsonPaste(false);
    setJsonText('');
  };

  const submitMcpForm = () => {
    if (!mcpForm) return;
    const cleanName = mcpForm.name.trim();
    if (mcpForm.transport === 'stdio') {
      const cleanCmd = mcpForm.command.trim();
      if (!cleanName || !cleanCmd) {
        setMcpFormError(t('settings.mcp.form.validationStdio'));
        return;
      }
      const args = splitCommandArgs(mcpForm.argsText);
      const env = parseKeyValueLines(mcpForm.envText, false);
      const id =
        mcpForm.id ?? (cleanName.toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'mcp-server');
      const nextServer: McpServerConfig = {
        id,
        name: cleanName,
        transport: 'stdio',
        command: cleanCmd,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        enabled: mcpForm.enabled,
        agents: [],
        ...(mcpForm.importedFrom ? { importedFrom: mcpForm.importedFrom } : {}),
      };
      const existingIdx = mcp.servers.findIndex((s) => s.id === (mcpForm.id ?? id));
      const nextServers =
        existingIdx >= 0
          ? mcp.servers.map((s, idx) => (idx === existingIdx ? nextServer : s))
          : [...mcp.servers, nextServer];
      setExtensionsLocal({ ...extensions, mcp: { ...mcp, servers: nextServers } });
      postToHost({
        type: 'upsertMcpServer',
        payload: {
          ...(mcpForm.id ? { id: mcpForm.id } : {}),
          name: cleanName,
          transport: 'stdio',
          command: cleanCmd,
          ...(args.length > 0 ? { args } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
          enabled: mcpForm.enabled,
          agents: [],
          ...(mcpForm.importedFrom ? { importedFrom: mcpForm.importedFrom } : {}),
        },
      });
      closeMcpForm();
      return;
    }

    const cleanUrl = mcpForm.url.trim();
    if (!cleanName || !/^https?:\/\/\S+/iu.test(cleanUrl)) {
      setMcpFormError(t('settings.mcp.form.validationHttp'));
      return;
    }
    const headers = parseKeyValueLines(mcpForm.headersText, true);
    const id =
      mcpForm.id ?? (cleanName.toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'mcp-server');
    const nextServer: McpServerConfig = {
      id,
      name: cleanName,
      transport: mcpForm.transport,
      url: cleanUrl,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      enabled: mcpForm.enabled,
      agents: [],
      ...(mcpForm.importedFrom ? { importedFrom: mcpForm.importedFrom } : {}),
    };
    const existingIdx = mcp.servers.findIndex((s) => s.id === (mcpForm.id ?? id));
    const nextServers =
      existingIdx >= 0
        ? mcp.servers.map((s, idx) => (idx === existingIdx ? nextServer : s))
        : [...mcp.servers, nextServer];
    setExtensionsLocal({ ...extensions, mcp: { ...mcp, servers: nextServers } });
    postToHost({
      type: 'upsertMcpServer',
      payload: {
        ...(mcpForm.id ? { id: mcpForm.id } : {}),
        name: cleanName,
        transport: mcpForm.transport,
        url: cleanUrl,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        enabled: mcpForm.enabled,
        agents: [],
        ...(mcpForm.importedFrom ? { importedFrom: mcpForm.importedFrom } : {}),
      },
    });
    closeMcpForm();
  };

  const installMcpFromMarket = (
    entry: Pick<McpMarketEntry, 'id' | 'name' | 'transport' | 'command' | 'args' | 'envKeys' | 'url' | 'needsConfig'>,
  ) => {
    if (entry.needsConfig) {
      setMcpFormError(undefined);
      setShowJsonPaste(false);
      setJsonText('');
      setMcpForm({
        name: entry.name,
        transport: entry.transport,
        command: entry.command ?? '',
        argsText: formatArgs(entry.args),
        envText: entry.envKeys ? entry.envKeys.map((k) => `${k}=`).join('\n') : '',
        url: entry.url ?? '',
        headersText: '',
        enabled: true,
        agents: [],
        importedFrom: 'Marketplace',
      });
      return;
    }

    const nextServer: McpServerConfig =
      entry.transport === 'stdio'
        ? {
            id: entry.id,
            name: entry.name,
            transport: 'stdio',
            command: entry.command ?? '',
            ...(entry.args && entry.args.length > 0 ? { args: [...entry.args] } : {}),
            enabled: true,
            agents: [],
            importedFrom: 'Marketplace',
          }
        : {
            id: entry.id,
            name: entry.name,
            transport: entry.transport,
            url: entry.url ?? '',
            enabled: true,
            agents: [],
            importedFrom: 'Marketplace',
          };
    const existingIdx = mcp.servers.findIndex((s) => s.id === entry.id);
    const nextServers =
      existingIdx >= 0
        ? mcp.servers.map((s, idx) => (idx === existingIdx ? nextServer : s))
        : [...mcp.servers, nextServer];
    setExtensionsLocal({ ...extensions, mcp: { ...mcp, servers: nextServers } });
    postToHost({
      type: 'upsertMcpServer',
      payload:
        entry.transport === 'stdio'
          ? {
              id: entry.id,
              name: entry.name,
              transport: 'stdio',
              command: entry.command ?? '',
              ...(entry.args && entry.args.length > 0 ? { args: [...entry.args] } : {}),
              enabled: true,
              agents: [],
              importedFrom: 'Marketplace',
            }
          : {
              id: entry.id,
              name: entry.name,
              transport: entry.transport,
              url: entry.url ?? '',
              enabled: true,
              agents: [],
              importedFrom: 'Marketplace',
            },
    });
  };

  const installMcpFromDetail = (detail: McpMarketDetail) => {
    installMcpFromMarket({
      id: detail.id,
      name: detail.name,
      transport: detail.transport,
      ...(detail.command ? { command: detail.command } : {}),
      ...(detail.args ? { args: detail.args } : {}),
      ...(detail.envKeys ? { envKeys: detail.envKeys } : {}),
      ...(detail.url ? { url: detail.url } : {}),
      ...(detail.needsConfig !== undefined ? { needsConfig: detail.needsConfig } : {}),
    });
    closeMcpMarketDetail();
  };

  const toggleMcpEnabled = (server: McpServerConfig, enabled: boolean) => {
    setExtensionsLocal({
      ...extensions,
      mcp: {
        ...mcp,
        servers: mcp.servers.map((item) => (item.id === server.id ? { ...item, enabled } : item)),
      },
    });
    postToHost({ type: 'toggleMcpServer', payload: { id: server.id, enabled } });
  };

  const deleteMcpServer = (id: string) => {
    setExtensionsLocal({
      ...extensions,
      mcp: { ...mcp, servers: mcp.servers.filter((item) => item.id !== id) },
    });
    postToHost({ type: 'deleteMcpServer', payload: { id } });
  };

  const openMcpImportDialog = () => {
    setMcpImportOpen(true);
    postToHost({ type: 'scanAgentMcpConfigs', payload: {} });
  };

  const mcpImportCandidates: readonly McpImportCandidate[] = mcp.importCandidates ?? [];
  const selectedMcpImportCandidates = mcpImportCandidates.filter((c) => selectedMcpImportKeys.includes(c.key));

  const submitMcpImport = () => {
    if (selectedMcpImportCandidates.length === 0) return;
    postToHost({
      type: 'importMcpServers',
      payload: {
        servers: selectedMcpImportCandidates.map((item) => ({
          name: item.name,
          transport: item.transport,
          ...(item.command ? { command: item.command } : {}),
          ...(item.args ? { args: [...item.args] } : {}),
          ...(item.env ? { env: { ...item.env } } : {}),
          ...(item.url ? { url: item.url } : {}),
          ...(item.headers ? { headers: { ...item.headers } } : {}),
          importedFrom: item.sourceAgentName,
        })),
        agents: [],
      },
    });
    setMcpImportOpen(false);
  };

  const renderAddMenu = () => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="secondary" size="sm" data-testid="market-add-btn" className="shrink-0 gap-1">
          <PlusIcon className="size-3.5" />
          <span>{t('wb.market.addButton')}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem
          data-testid="market-add-plugin"
          onSelect={() => openInstallPluginDialog('templates')}
          className="items-start gap-2.5 py-2"
        >
          <PuzzleIcon className="mt-0.5 size-4 shrink-0 text-ink-2" />
          <div className="flex min-w-0 flex-col">
            <span className="text-body-sm font-medium text-ink">{t('wb.market.pluginInstallMenu')}</span>
            <span className="text-caption text-ink-3">{t('wb.market.pluginInstallMenuDesc')}</span>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem data-testid="market-add-mcp" onSelect={openAddMcp} className="items-start gap-2.5 py-2">
          <LinkIcon className="mt-0.5 size-4 shrink-0 text-ink-2" />
          <div className="flex min-w-0 flex-col">
            <span className="text-body-sm font-medium text-ink">{t('wb.market.addMcp')}</span>
            <span className="text-caption text-ink-3">{t('wb.market.addMcpDesc')}</span>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="market-add-skill-git"
          onSelect={openSkillInstallDialog}
          className="items-start gap-2.5 py-2"
        >
          <GitBranchIcon className="mt-0.5 size-4 shrink-0 text-ink-2" />
          <div className="flex min-w-0 flex-col">
            <span className="text-body-sm font-medium text-ink">{t('wb.market.addSkillGit')}</span>
            <span className="text-caption text-ink-3">{t('wb.market.addSkillGitDesc')}</span>
          </div>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="market-import-mcp"
          onSelect={openMcpImportDialog}
          className="items-start gap-2.5 py-2"
        >
          <DownloadIcon className="mt-0.5 size-4 shrink-0 text-ink-2" />
          <div className="flex min-w-0 flex-col">
            <span className="text-body-sm font-medium text-ink">{t('wb.market.importMcp')}</span>
            <span className="text-caption text-ink-3">{t('wb.market.importMcpDesc')}</span>
          </div>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="market-import-skills"
          onSelect={openSkillImportDialog}
          className="items-start gap-2.5 py-2"
        >
          <DownloadIcon className="mt-0.5 size-4 shrink-0 text-ink-2" />
          <div className="flex min-w-0 flex-col">
            <span className="text-body-sm font-medium text-ink">{t('wb.market.importSkills')}</span>
            <span className="text-caption text-ink-3">{t('wb.market.importSkillsDesc')}</span>
          </div>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <ScrollArea className="min-h-0 min-w-0 flex-1 bg-canvas" data-testid="marketplace-view">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col px-6 pt-6 pb-16 sm:px-8">
        {/* 页头：左侧标题与说明 */}
        <header className="flex flex-col gap-1">
          <h1 className="m-0 text-[20px] leading-7 font-semibold tracking-tight text-ink">{t('wb.market.title')}</h1>
          <p className="m-0 text-body-sm text-ink-3">{t('wb.market.subtitle')}</p>
        </header>

        {/* 粘滞操作栏：左侧「发现 / 已安装」分段滑块，右侧搜索 / 检测 / 添加菜单 */}
        <div className="sticky top-0 z-10 mt-4 flex flex-wrap items-center justify-between gap-3 bg-canvas/95 py-2.5 backdrop-blur-xs">
          <div
            role="tablist"
            aria-label={t('wb.market.title')}
            className="inline-flex items-center gap-0.5 rounded-xl bg-field/80 p-0.5 dark:bg-surface/80"
          >
            <button
              type="button"
              role="tab"
              aria-selected={space === 'discover'}
              data-testid="market-space-discover"
              onClick={() => setSpace('discover')}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-[10px] px-3.5 text-body-sm font-medium transition-colors',
                space === 'discover'
                  ? 'bg-canvas text-ink shadow-xs dark:bg-page/90'
                  : 'text-ink-3 hover:text-ink',
              )}
            >
              <span>{t('wb.market.spaceDiscover')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={space === 'installed'}
              data-testid="market-space-installed"
              onClick={() => setSpace('installed')}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-[10px] px-3.5 text-body-sm font-medium transition-colors',
                space === 'installed'
                  ? 'bg-canvas text-ink shadow-xs dark:bg-page/90'
                  : 'text-ink-3 hover:text-ink',
              )}
            >
              <span>{t('wb.market.spaceInstalled')}</span>
              {attentionCount > 0 ? (
                <span
                  data-testid="market-attention-count"
                  className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-orange px-1 text-micro leading-none font-semibold text-brand-foreground tabular-nums"
                >
                  {attentionCount}
                </span>
              ) : totalInstalled > 0 ? (
                <span className="text-caption font-normal text-ink-3 tabular-nums">{totalInstalled}</span>
              ) : null}
            </button>
          </div>

          <div className="flex min-w-0 flex-1 items-center justify-end gap-2 sm:flex-initial">
            {space === 'discover' ? (
              <>
                <div className="relative min-w-44 flex-1 sm:w-64 sm:flex-initial">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                  <Input
                    size="sm"
                    data-testid="market-discover-search"
                    value={discoverQuery}
                    onChange={(e) => setDiscoverQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        const trimmed = discoverQuery.trim();
                        postToHost({
                          type: 'fetchSkillMarket',
                          payload: buildSkillMarketPayload({ query: trimmed, force: true }),
                        });
                        postToHost({
                          type: 'fetchMcpMarket',
                          payload: { ...(trimmed ? { query: trimmed } : {}), force: true },
                        });
                      }
                    }}
                    placeholder={t('wb.market.searchPlaceholder')}
                    aria-label={t('wb.market.searchPlaceholder')}
                    className="pl-8"
                  />
                </div>
                {renderAddMenu()}
              </>
            ) : (
              <>
                <div className="relative min-w-40 flex-1 sm:w-56 sm:flex-initial">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-ink-3" />
                  <Input
                    size="sm"
                    data-testid="market-installed-search"
                    value={installedQuery}
                    onChange={(e) => setInstalledQuery(e.target.value)}
                    placeholder={t('wb.market.searchInstalledPlaceholder')}
                    aria-label={t('wb.market.searchInstalledPlaceholder')}
                    className="pl-8"
                  />
                </div>
                {mcp.servers.length > 0 ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={probingAny}
                    data-testid="market-probe-all"
                    onClick={() => postToHost({ type: 'probeMcpServers', payload: {} })}
                    className="shrink-0 gap-1"
                  >
                    <RefreshIcon className={cn('size-3.5', probingAny && 'animate-spin')} />
                    <span>{probingAny ? t('wb.market.probing') : t('wb.market.probeAll')}</span>
                  </Button>
                ) : null}
                {renderAddMenu()}
              </>
            )}
          </div>
        </div>

        {/* 空间主体 */}
        <div className="mt-3">
          {space === 'discover' ? (
            <DiscoverView
              locale={locale}
              kind={discoverKind}
              query={discoverQuery}
              skillMarket={skills.market}
              mcpMarket={mcp.market}
              skillSort={skillSort}
              skillCategory={skillCategory}
              mcpCategory={mcpCategory}
              plugins={filteredDiscoverPlugins}
              skills={filteredMarketSkills}
              mcpServers={filteredMarketMcp}
              installedSkillNames={installedSkillNames}
              installedMcpKeys={installedMcpKeys}
              installingSkill={Boolean(skills.installing)}
              installingSkillId={installingSkillId}
              onKindChange={setDiscoverKind}
              onSkillSortChange={(nextSort) => {
                setSkillSort(nextSort);
                postToHost({
                  type: 'fetchSkillMarket',
                  payload: buildSkillMarketPayload({ query: discoverQuery, sort: nextSort }),
                });
              }}
              onSkillCategoryChange={setSkillCategory}
              onMcpCategoryChange={setMcpCategory}
              onRefreshSkills={() => {
                postToHost({
                  type: 'fetchSkillMarket',
                  payload: buildSkillMarketPayload({ query: discoverQuery, force: true }),
                });
              }}
              onRefreshMcp={() => {
                const q = discoverQuery.trim();
                postToHost({ type: 'fetchMcpMarket', payload: { ...(q ? { query: q } : {}), force: true } });
              }}
              onLoadMoreSkills={() => {
                postToHost({
                  type: 'fetchSkillMarket',
                  payload: buildSkillMarketPayload({
                    query: discoverQuery,
                    page: (skills.market?.page ?? 0) + 1,
                  }),
                });
              }}
              onLoadMoreMcp={() => {
                if (!mcp.market?.nextCursor) return;
                const q = discoverQuery.trim();
                postToHost({
                  type: 'fetchMcpMarket',
                  payload: {
                    ...(q ? { query: q } : {}),
                    cursor: mcp.market.nextCursor,
                  },
                });
              }}
              onOpenSkillDetail={(entry) => requestSkillMarketDetail(entry)}
              onInstallSkill={installSkillFromMarket}
              onOpenMcpDetail={(entry) => requestMcpMarketDetail(entry)}
              onInstallMcp={installMcpFromMarket}
              onOpenPluginDetail={(plugin) => setSelectedPluginId(plugin.id)}
              onTogglePlugin={togglePluginEnabled}
              onOpenInstallPlugin={() => openInstallPluginDialog('templates')}
              onRefreshPlugins={refreshPlugins}
              onClearSearch={() => setDiscoverQuery('')}
              onOpenAddMcp={openAddMcp}
              onOpenAddSkill={openSkillInstallDialog}
            />
          ) : (
            <InstalledView
              locale={locale}
              kind={installedKind}
              onKindChange={setInstalledKind}
              totalPlugins={installedPlugins.length}
              totalSkills={skills.items.length}
              totalMcp={mcp.servers.length}
              filteredPlugins={filteredInstalledPlugins}
              filteredSkills={filteredInstalledSkills}
              filteredMcp={filteredInstalledMcp}
              mcpStatuses={mcp.statuses}
              mcpOAuthProgress={mcp.oauthProgress}
              onGoDiscover={(targetKind) => {
                setSpace('discover');
                if (targetKind) setDiscoverKind(targetKind);
              }}
              onOpenPluginDetail={(plugin) => setSelectedPluginId(plugin.id)}
              onTogglePluginEnabled={togglePluginEnabled}
              onOpenPluginWorkbench={openPluginWorkbench}
              onOpenPluginPanel={openPluginPanel}
              onUninstallPlugin={uninstallPlugin}
              onOpenInstallPlugin={() => openInstallPluginDialog('templates')}
              onRefreshPlugins={refreshPlugins}
              onOpenImportSkills={openSkillImportDialog}
              onOpenImportMcp={openMcpImportDialog}
              onToggleSkillEnabled={(skill, enabled) => updateSkillLocalAndHost(skill, { enabled })}
              onEditMcp={openEditMcp}
              onToggleMcpEnabled={toggleMcpEnabled}
              onDeleteMcp={deleteMcpServer}
              onProbeMcp={(id) => postToHost({ type: 'probeMcpServers', payload: { id } })}
              onStartMcpOAuth={(id) => postToHost({ type: 'startMcpOAuth', payload: { id } })}
              onCancelMcpOAuth={(id) => postToHost({ type: 'cancelMcpOAuth', payload: { id } })}
              onRevokeMcpOAuth={(id) => postToHost({ type: 'revokeMcpOAuth', payload: { id } })}
            />
          )}
        </div>
      </div>

      {/* ---- 技能与 MCP 弹窗（默认全部智能体可用） ---- */}
      <SkillInstallDialog
        open={skillDialogOpen}
        skills={skills}
        installedNames={installedSkillNames}
        repoUrl={repoUrl}
        refValue={repoRef}
        subpath={subpath}
        selectedSubpaths={selectedSubpaths}
        formError={skillFormError}
        onRepoUrlChange={setRepoUrl}
        onRefChange={setRepoRef}
        onSubpathChange={setSubpath}
        onSelectedSubpathsChange={setSelectedSubpaths}
        onToggleDiscoveredSubpath={(sp) =>
          setSelectedSubpaths((prev) => (prev.includes(sp) ? prev.filter((item) => item !== sp) : [...prev, sp]))
        }
        onScan={handleScanGitSkills}
        onInstall={handleInstallGitSkills}
        onClose={closeSkillInstallDialog}
      />

      <SkillImportDialog
        open={skillImportOpen}
        skills={skills}
        importCandidates={skillImportCandidates}
        selectedImportKeys={selectedSkillImportKeys}
        onSelectedImportKeysChange={setSelectedSkillImportKeys}
        onToggleImportCandidate={(key) =>
          setSelectedSkillImportKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
        }
        onSubmit={submitSkillImport}
        onClose={() => setSkillImportOpen(false)}
      />

      <SkillMarketDetailDialog
        detail={skillMarketDetail}
        installed={Boolean(skillMarketDetail && installedSkillNames.has(skillMarketDetail.name.toLowerCase()))}
        installing={Boolean(skills.installing) && installingSkillId === skillMarketDetail?.id}
        onClose={closeSkillMarketDetail}
        onInstall={installSkillFromDetail}
      />

      {mcpForm ? (
        <McpFormDialog
          form={mcpForm}
          formError={mcpFormError}
          showJsonPaste={showJsonPaste}
          jsonText={jsonText}
          setForm={setMcpForm}
          setShowJsonPaste={setShowJsonPaste}
          setJsonText={setJsonText}
          applyPastedJson={applyPastedMcpJson}
          closeForm={closeMcpForm}
          submitForm={submitMcpForm}
        />
      ) : null}

      <McpImportDialog
        mcp={mcp}
        importOpen={mcpImportOpen}
        setImportOpen={setMcpImportOpen}
        candidates={mcpImportCandidates}
        selectedCandidateKeys={selectedMcpImportKeys}
        setSelectedCandidateKeys={setSelectedMcpImportKeys}
        selectedCandidates={selectedMcpImportCandidates}
        toggleCandidate={(key) =>
          setSelectedMcpImportKeys((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]))
        }
        submitImport={submitMcpImport}
      />

      <McpMarketDetailDialog
        detail={mcpMarketDetail}
        installed={Boolean(
          mcpMarketDetail &&
            (installedMcpKeys.has(mcpMarketDetail.id.toLowerCase()) ||
              installedMcpKeys.has(mcpMarketDetail.name.toLowerCase())),
        )}
        onClose={closeMcpMarketDetail}
        onInstall={installMcpFromDetail}
      />

      <PluginDetailDialog
        plugin={selectedPlugin}
        locale={locale}
        onClose={() => setSelectedPluginId(undefined)}
        onToggleEnabled={togglePluginEnabled}
        onOpenWorkbench={openPluginWorkbench}
        onOpenPanel={openPluginPanel}
        onUninstall={uninstallPlugin}
      />

      {/* 安装第三方插件弹窗（内置连接器模板 / 本地目录 / 清单 JSON） */}
      <Dialog
        open={installPluginOpen}
        onOpenChange={(open) => {
          setInstallPluginOpen(open);
          if (!open) setInstallPluginError(undefined);
        }}
      >
        <DialogContent className="sm:max-w-lg" data-testid="install-plugin-dialog">
          <DialogHeader>
            <DialogTitle>{t('wb.market.installPlugin.title')}</DialogTitle>
            <DialogDescription>{t('wb.market.installPlugin.desc')}</DialogDescription>
          </DialogHeader>

          <Tabs
            value={installPluginTab}
            onValueChange={(value) => {
              setInstallPluginTab(value as 'templates' | 'local' | 'json');
              setInstallPluginError(undefined);
            }}
            className="gap-3"
          >
            <TabsList className="grid w-full grid-cols-3">
              <TabsTrigger value="templates" data-testid="install-plugin-tab-templates">
                {t('wb.market.installPlugin.tabTemplates')}
              </TabsTrigger>
              <TabsTrigger value="local" data-testid="install-plugin-tab-local">
                {t('wb.market.installPlugin.tabLocal')}
              </TabsTrigger>
              <TabsTrigger value="json" data-testid="install-plugin-tab-json">
                {t('wb.market.installPlugin.tabJson')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="templates" className="flex flex-col gap-2.5 pt-1">
              {(
                [
                  {
                    templateId: 'linear' as const,
                    pluginId: 'connector.linear',
                    name: 'Linear',
                    desc: t('wb.market.installPlugin.templateLinearDesc'),
                    icon: <LayersIcon className="size-4 text-ink-2" />,
                  },
                  {
                    templateId: 'github-issues' as const,
                    pluginId: 'connector.github-issues',
                    name: 'GitHub Issues',
                    desc: t('wb.market.installPlugin.templateGithubDesc'),
                    icon: <GitPullRequestOpenIcon className="size-4 text-ink-2" />,
                  },
                ] as const
              ).map((tpl) => {
                const isInstalled = plugins.some((p) => p.id === tpl.pluginId);
                return (
                  <div
                    key={tpl.templateId}
                    data-testid={`install-template-card-${tpl.templateId}`}
                    className="flex items-start justify-between gap-3 rounded-2xl bg-field/55 p-3.5 dark:bg-surface/65"
                  >
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-canvas/80 dark:bg-page/60">
                        {tpl.icon}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[13px] font-semibold text-ink">{tpl.name}</span>
                          {isInstalled ? (
                            <Badge variant="secondary" className="gap-1 text-micro font-normal">
                              <CheckCircleIcon className="size-2.5 text-green" />
                              <span>{t('wb.market.installPlugin.templateInstalled')}</span>
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-0.5 mb-0 text-caption leading-4.5 text-ink-2">{tpl.desc}</p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant={isInstalled ? 'outline' : 'default'}
                      data-testid={`install-template-btn-${tpl.templateId}`}
                      onClick={() => handleInstallTemplate(tpl.templateId)}
                      className="shrink-0"
                    >
                      {t('wb.market.installPlugin.templateInstall')}
                    </Button>
                  </div>
                );
              })}
            </TabsContent>

            <TabsContent value="local" className="flex flex-col gap-3 pt-1">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="plugin-dir-path" className="text-[13px] font-medium text-ink">
                  {t('wb.market.installPlugin.localLabel')}
                </label>
                <p className="m-0 text-caption text-ink-3">{t('wb.market.installPlugin.localHint')}</p>
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    id="plugin-dir-path"
                    size="sm"
                    value={pluginDirPath}
                    onChange={(e) => {
                      setPluginDirPath(e.target.value);
                      if (installPluginError) setInstallPluginError(undefined);
                    }}
                    placeholder={t('wb.market.installPlugin.localPlaceholder')}
                    data-testid="install-plugin-dir-input"
                    className="min-w-0 flex-1"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid="install-plugin-pick-dir"
                    onClick={() => postToHost({ type: 'pickPluginDir', payload: {} })}
                    className="shrink-0 gap-1"
                  >
                    <FolderOpenIcon className="size-3.5" />
                    <span>{t('wb.market.installPlugin.localPick')}</span>
                  </Button>
                </div>
              </div>
              <DialogFooter className="pt-1">
                <Button
                  type="button"
                  size="sm"
                  data-testid="install-plugin-dir-submit"
                  onClick={handleInstallLocalDir}
                >
                  {t('wb.market.installPlugin.localSubmit')}
                </Button>
              </DialogFooter>
            </TabsContent>

            <TabsContent value="json" className="flex flex-col gap-3 pt-1">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="plugin-manifest-json" className="text-[13px] font-medium text-ink">
                  {t('wb.market.installPlugin.jsonLabel')}
                </label>
                <p className="m-0 text-caption text-ink-3">{t('wb.market.installPlugin.jsonHint')}</p>
                <Textarea
                  id="plugin-manifest-json"
                  rows={8}
                  value={pluginManifestJson}
                  onChange={(e) => {
                    setPluginManifestJson(e.target.value);
                    if (installPluginError) setInstallPluginError(undefined);
                  }}
                  placeholder={'{\n  "id": "my.plugin",\n  "name": "My Plugin",\n  "version": "1.0.0",\n  "description": "...",\n  "category": "workflow",\n  "permissions": ["sidebar"]\n}'}
                  data-testid="install-plugin-json-input"
                  className="font-mono text-xs"
                />
              </div>
              <DialogFooter className="pt-1">
                <Button
                  type="button"
                  size="sm"
                  data-testid="install-plugin-json-submit"
                  onClick={handleInstallManifestJson}
                >
                  {t('wb.market.installPlugin.jsonSubmit')}
                </Button>
              </DialogFooter>
            </TabsContent>
          </Tabs>

          {installPluginError ? (
            <div
              className="rounded-xl bg-destructive/10 px-3 py-2 text-caption text-destructive"
              role="alert"
              data-testid="install-plugin-error"
            >
              {installPluginError}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </ScrollArea>
  );
}
