/**
 * 输入框（Beautiful UI PromptBar / ChatComposer 卡片）：
 * 上面是上下文标签和图片缩略图、中间是多行输入、下面是工具条（模型、权限、上下文用量、发送/停止）。
 */
import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import type {
  AgentProfile,
  BackendView,
  BrowserElementAnnotation,
  ChatCommand,
  CommandView,
  ModelOption,
  PromptImage,
  SubSessionPermissionPreset,
  WorkflowRecipe,
  WorkflowStepSpec,
} from '@harness-deck/shared';
import { MAX_IMAGES } from '@harness-deck/shared/limits';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { focusActiveMenuRow, GlideMenu } from './beautifului/index.ts';
import {
  addBrowserAnnotation,
  clearActiveBrowserSelection,
  clearBrowserAnnotations,
  clearWorkflowDraft,
  consumePendingPromptApp,
  hydrateBrowserAnnotations,
  loadWorkflowRecipe,
  removeBrowserAnnotation,
  setRightPanelOpen,
  setWorkflowDraft,
  toggleActiveBrowserSelectionExcluded,
  useView,
} from '../store.ts';
import {
  compileGuidedOrchestrationPrompt,
  getBuiltinWorkflowRecipes,
  parseFlowShorthand,
} from '../lib/workflowOrchestration.ts';
import {
  browserAnnotationKey,
  dedupeBrowserAnnotations,
  formatBrowserAnnotationsPrompt,
} from '../lib/browserAnnotations.ts';
import { extractImageFiles, extractPastedImages, preparePromptImages } from '../lib/imageInput.ts';
import { canBackendCompact } from '../lib/contextCompact.ts';
import { ImageThumbGroup } from './Images.tsx';
import { collectSkillNames, extractFileTrigger, formatFileMention, splitMentions, type ActiveAtToken } from '../mentions.ts';
import { loadState, MAX_PERSISTED_DRAFT_CHARS, postToHost, saveState } from '../vscode.ts';
import { cn } from '../lib/utils.ts';
import { AgentDelegatePicker, type DelegateTarget } from './AgentDelegatePicker.tsx';
import { AttachMenuButton } from './AttachMenuButton.tsx';
import { BackendLogo } from './BackendLogo.tsx';
import { BrowserAnnotationChips } from './BrowserAnnotationChips.tsx';
import { Completion, type CompletionItem } from './Completion.tsx';
import { ContextChips } from './ContextChips.tsx';
import { ContextRing, hasContextUsage } from './ContextRing.tsx';
import {
  AgentIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseIcon,
  CornerDownLeftIcon,
  FileIcon,
  ImageIcon,
  PlanIcon,
  RefreshIcon,
  ShieldIcon,
  StopIcon,
} from './icons.tsx';
import { ModelPicker, type ModelPickerSelection } from './ModelPicker.tsx';
import { PermissionPicker } from './PermissionPicker.tsx';
import { PromptAppRunnerDialog } from './PromptAppRunnerDialog.tsx';
import { StatusDock } from './StatusDock.tsx';
import { ComposerFooter } from './ComposerFooter.tsx';
import { WorkflowPipelineBar } from './WorkflowPipelineBar.tsx';
import { useT } from '../i18n.ts';

/** 粘贴超过此字符数或行数时折叠为轻量附件胶囊，避免巨量文本塞入 textarea 导致 Chromium 排版与拼写检查卡死。 */
export const LARGE_PASTE_CHAR_THRESHOLD = 12_000;
export const LARGE_PASTE_LINE_THRESHOLD = 200;
const DRAFT_SAVE_DEBOUNCE_MS = 250;
const SPELLCHECK_MAX_CHARS = 4_000;
const HIGHLIGHT_MAX_CHARS = 4_000;
const PASTED_PREVIEW_MAX_CHARS = 2_000;

interface PastedTextAttachment {
  readonly id: string;
  readonly text: string;
  readonly lineCount: number;
  readonly charCount: number;
  readonly preview: string;
}

let pastedTextCounter = 0;
const nextPastedTextId = () => `paste-${Date.now().toString(36)}-${(++pastedTextCounter).toString(36)}`;

function countLinesFast(text: string): number {
  let lines = 1;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines++;
  }
  return lines;
}

function isLargeText(text: string): boolean {
  if (text.length >= LARGE_PASTE_CHAR_THRESHOLD) return true;
  let lines = 1;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    lines++;
    if (lines >= LARGE_PASTE_LINE_THRESHOLD) return true;
  }
  return false;
}

function shouldFoldLargePaste(text: string): boolean {
  return isLargeText(text) && /\S/u.test(text);
}

function formatPastedSize(charCount: number): string {
  if (charCount >= 1_000_000) return `${(charCount / 1_000_000).toFixed(1)} MB`;
  if (charCount >= 1_000) return `${(charCount / 1_000).toFixed(1)} KB`;
  return `${charCount} B`;
}

function buildPastedAttachment(raw: string): PastedTextAttachment {
  const snippet = raw.slice(0, 160).replace(/\s+/gu, ' ').trim();
  return {
    id: nextPastedTextId(),
    text: raw,
    lineCount: countLinesFast(raw),
    charCount: raw.length,
    preview: raw.length > 160 ? `${snippet}…` : snippet,
  };
}

/** 快速判断文本是否必然超过最大可视高度，命中时直接设 maxHeight 避免 height:auto 触发全量重排。 */
function exceedsMaxHeightFast(text: string, maxHeightPx: number): boolean {
  const approxMaxLines = Math.ceil(maxHeightPx / 18) + 2;
  if (text.length >= Math.max(approxMaxLines * 200, 4_000)) return true;
  let newlines = 0;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) {
    newlines++;
    if (newlines >= approxMaxLines) return true;
  }
  return false;
}

const MAX_HEIGHT = 200;
const MIN_HEIGHT = 40;
const RESIZE_STEP = 16;

const resizeLimit = () => Math.max(120, Math.round(window.innerHeight * 0.7));
const clampHeight = (height: number) => Math.round(Math.min(Math.max(height, MIN_HEIGHT), resizeLimit()));
const SEARCH_DELAY_MS = 60;

const MAX_STASH_ENTRIES = 24;
const EMPTY_ANNOTATIONS: readonly BrowserElementAnnotation[] = [];

function pruneStash<V>(map: Map<string, V>, openKeys: ReadonlySet<string>): void {
  for (const key of map.keys()) {
    if (!openKeys.has(key)) map.delete(key);
  }
  while (map.size > MAX_STASH_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type Trigger = { readonly kind: 'command'; readonly query: string } | { readonly kind: 'file'; readonly token: ActiveAtToken; readonly start: number };

function normalizeShortcutKey(raw: string): string {
  const lower = raw.trim().toLowerCase();
  switch (lower) {
    case 'esc':
      return 'escape';
    case 'return':
      return 'enter';
    case 'space':
    case 'spacebar':
      return ' ';
    case 'plus':
      return '+';
    case 'up':
      return 'arrowup';
    case 'down':
      return 'arrowdown';
    case 'left':
      return 'arrowleft';
    case 'right':
      return 'arrowright';
    default:
      return lower;
  }
}

function detectIsMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad|ipod/iu.test(navigator.platform || navigator.userAgent);
}

/**
 * 判断键盘事件是否匹配自定义命令快捷键字符串（如 `Mod+Shift+R`、`Ctrl+Alt+K`）。
 * 要求至少包含一个修饰键，避免拦截普通打字输入。
 */
export function matchesShortcut(
  event: Pick<globalThis.KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>,
  shortcut: string,
  isMac: boolean = detectIsMac(),
): boolean {
  const trimmed = shortcut.trim();
  if (!trimmed || !event.key) return false;

  const parts = trimmed
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return false;

  let needCtrl = false;
  let needMeta = false;
  let needAlt = false;
  let needShift = false;
  let targetKey: string | undefined;

  for (const part of parts) {
    const token = part.toLowerCase();
    if (token === 'mod' || token === 'cmdorctrl' || token === 'commandorcontrol') {
      if (isMac) needMeta = true;
      else needCtrl = true;
    } else if (token === 'ctrl' || token === 'control') {
      needCtrl = true;
    } else if (token === 'cmd' || token === 'meta' || token === 'command' || token === 'super') {
      needMeta = true;
    } else if (token === 'alt' || token === 'option' || token === 'opt') {
      needAlt = true;
    } else if (token === 'shift') {
      needShift = true;
    } else {
      if (targetKey !== undefined) return false;
      targetKey = normalizeShortcutKey(part);
    }
  }

  if (!targetKey) return false;
  if (!needCtrl && !needMeta && !needAlt && !needShift) return false;

  if (
    Boolean(event.ctrlKey) !== needCtrl ||
    Boolean(event.metaKey) !== needMeta ||
    Boolean(event.altKey) !== needAlt ||
    Boolean(event.shiftKey) !== needShift
  ) {
    return false;
  }

  return normalizeShortcutKey(event.key) === targetKey;
}

export function matchCommands<T extends { readonly name: string }>(commands: readonly T[], query: string): T[] {
  const q = query.toLowerCase();
  const starts: T[] = [];
  const contains: T[] = [];
  for (const command of commands) {
    const at = command.name.replace(/^\/+/u, '').toLowerCase().indexOf(q);
    if (at === 0) starts.push(command);
    else if (at > 0) contains.push(command);
  }
  return [...starts, ...contains];
}

function triggerAt(text: string, caret: number): Trigger | undefined {
  if (caret <= 0 || !text) return undefined;
  const clampedCaret = Math.min(caret, text.length);
  if (clampedCaret <= 256 && text.charCodeAt(0) === 47 /* '/' */) {
    const command = /^\/(\S*)$/u.exec(text.slice(0, clampedCaret));
    if (command) return { kind: 'command', query: command[1] ?? '' };
  }
  const file = extractFileTrigger(text, clampedCaret);
  return file ? { kind: 'file', token: file.token, start: file.start } : undefined;
}

export interface CompositionState {
  readonly start: number;
  readonly data: string;
}

/** 定位当前输入法组合（IME preedit）子串在文本中的起止区间，用于高亮镜像层渲染虚线下划线。 */
export function resolveCompositionRange(
  text: string,
  caret: number,
  composition: CompositionState | undefined,
): { readonly start: number; readonly end: number } | undefined {
  if (!composition || !composition.data) return undefined;
  const { start, data } = composition;
  const len = data.length;
  if (start >= 0 && start + len <= text.length && text.slice(start, start + len) === data) {
    return { start, end: start + len };
  }
  const clampedCaret = Math.max(0, Math.min(caret, text.length));
  const beforeCaret = Math.max(0, clampedCaret - len);
  if (text.slice(beforeCaret, beforeCaret + len) === data) {
    return { start: beforeCaret, end: beforeCaret + len };
  }
  const idx = text.indexOf(data, Math.max(0, Math.min(start, text.length)));
  if (idx >= 0 && idx <= clampedCaret && idx + len >= clampedCaret) {
    return { start: idx, end: idx + len };
  }
  return undefined;
}

function renderSegmentWithComposing(
  segment: string,
  offset: number,
  range: { readonly start: number; readonly end: number } | undefined,
): ReactNode {
  if (!range || !segment) return segment;
  const segEnd = offset + segment.length;
  const overlapStart = Math.max(offset, range.start);
  const overlapEnd = Math.min(segEnd, range.end);
  if (overlapStart >= overlapEnd) return segment;
  const localStart = overlapStart - offset;
  const localEnd = overlapEnd - offset;
  return (
    <>
      {localStart > 0 ? segment.slice(0, localStart) : null}
      <span className="composer__composing" data-composing="true">
        {segment.slice(localStart, localEnd)}
      </span>
      {localEnd < segment.length ? segment.slice(localEnd) : null}
    </>
  );
}

let nextRequestId = 0;
let nextDelegateModelFetchId = 300_000;

export function Composer({
  onNewWorktree,
  variant = 'dock',
  afterComposer,
}: {
  readonly onNewWorktree?: () => void;
  readonly variant?: 'dock' | 'hero';
  readonly afterComposer?: ReactNode;
} = {}) {
  const session = useView((s) => s.session);
  const connected = useView((s) => s.connection === 'connected');
  const runtimeKind = useView((s) => s.runtime.kind);
  // 乐观就绪：只要底层不是明确不可用的终态，输入框/发送/工具栏默认可用；消息交由宿主在冷启动完成后自动发出
  const runtimeBlocked =
    runtimeKind === 'notInstalled' ||
    runtimeKind === 'unsupportedVersion' ||
    runtimeKind === 'untrusted' ||
    runtimeKind === 'failed';
  const composerInteractive = !runtimeBlocked;
  const clientSurface = useView((s) => s.clientSurface);
  const clientScope = useView((s) => s.clientScope);
  const focusRequests = useView((s) => s.focusRequests);
  const pendingPromptApp = useView((s) => s.pendingPromptApp);
  const prefill = useView((s) => s.prefill);
  const pendingImages = useView((s) => s.pendingImages);
  const context = useView((s) => s.context);
  const backendCommands = useView((s) => s.commands);
  const installedSkills = useView((s) => s.extensions.skills.items);
  const chatCommands = useView((s) => s.preferences.chatCommands);
  const candidates = useView((s) => s.fileCandidates);
  const workflowDraft = useView((s) => s.workflowDraft);
  const locale = useView((s) => s.locale);
  const savedRecipes = useView((s) => s.preferences.orchestration?.recipes);
  const agents = useView((s) => s.workbench.agents);
  const orchestrationEnabled = useView((s) => s.preferences.orchestration?.enabled !== false);
  const t = useT();
  const allRecipes = useMemo<readonly WorkflowRecipe[]>(() => {
    const saved = savedRecipes ?? [];
    const savedNames = new Set(saved.map((r) => r.name.toLowerCase()));
    const builtins = getBuiltinWorkflowRecipes(locale).filter(
      (b) => !savedNames.has(b.name.toLowerCase()),
    );
    return [...saved, ...builtins];
  }, [savedRecipes, locale]);
  const skillNames = useMemo(() => collectSkillNames(backendCommands, installedSkills), [backendCommands, installedSkills]);
  const commands = useMemo<readonly CommandView[]>(() => {
    const custom: CommandView[] = (chatCommands ?? []).map((c) => ({
      name: c.name,
      description: c.description?.trim() || c.prompt.replace(/\s+/gu, ' ').trim(),
      source: 'custom',
      prompt: c.prompt,
    }));
    return [...backendCommands, ...custom];
  }, [backendCommands, chatCommands]);
  const tabKey = useView((s) => s.tabs.active);
  const openTabItems = useView((s) => s.tabs.items);
  const browserAnnotationsByTab = useView((s) => s.browserAnnotationsByTab);
  const activeBrowserSelection = useView((s) => s.activeBrowserSelection);
  const activeBrowserSelectionExcludedKey = useView((s) => s.activeBrowserSelectionExcludedKey);
  const draftAnnotationKey = tabKey || '__default__';
  const pinnedBrowserAnnotations = browserAnnotationsByTab[draftAnnotationKey] ?? EMPTY_ANNOTATIONS;
  const activeBrowserIncluded =
    activeBrowserSelection !== undefined &&
    activeBrowserSelectionExcludedKey !== browserAnnotationKey(activeBrowserSelection);
  const effectiveBrowserAnnotations = useMemo(
    () =>
      dedupeBrowserAnnotations([
        ...pinnedBrowserAnnotations,
        ...(activeBrowserIncluded && activeBrowserSelection ? [activeBrowserSelection] : []),
      ]),
    [pinnedBrowserAnnotations, activeBrowserIncluded, activeBrowserSelection],
  );
  useEffect(() => {
    hydrateBrowserAnnotations();
  }, []);
  const [images, setImages] = useState<PromptImage[]>([]);
  const imageStash = useRef(new Map<string, PromptImage[]>());
  const [pastedTexts, setPastedTexts] = useState<PastedTextAttachment[]>([]);
  const pastedTextStash = useRef(new Map<string, PastedTextAttachment[]>());
  const draftStash = useRef(new Map<string, string>());
  const [text, setText] = useState(() => loadState().draft ?? '');
  const draftOwner = useRef(tabKey);
  const [caret, setCaret] = useState(0);
  const [selected, setSelected] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | undefined>();
  const [requestId, setRequestId] = useState(-1);
  const [toggledKey, setToggledKey] = useState<string | undefined>();
  const backends = useView((s) => s.backends);
  const storeModels = useView((s) => s.models);
  const providers = useView((s) => s.providers.items);
  const backendModelsCache = useView((s) => s.backendModelsCache);
  const [delegateOpen, setDelegateOpen] = useState(false);
  const [delegateTarget, setDelegateTarget] = useState<DelegateTarget | undefined>();
  const [delegateModel, setDelegateModel] = useState<ModelPickerSelection | undefined>();
  const [delegateModelFetch, setDelegateModelFetch] = useState<
    { readonly requestId: number; readonly backendId: string } | undefined
  >();
  const [delegatePermission, setDelegatePermission] = useState<SubSessionPermissionPreset>('workspace-write');
  const [delegateAutoReport, setDelegateAutoReport] = useState(true);
  const [promptAppCommand, setPromptAppCommand] = useState<ChatCommand | undefined>();
  const delegateStash = useRef(new Map<string, DelegateTarget | undefined>());
  const delegateModelStash = useRef(new Map<string, ModelPickerSelection | undefined>());
  const selectDelegateTarget = (target: DelegateTarget | undefined) => {
    if (target) {
      clearWorkflowDraft();
    }
    setDelegateTarget(target);
    setDelegateModel(
      target?.defaultModel
        ? {
            model: target.defaultModel,
            ...(target.defaultReasoningEffort ? { reasoningEffort: target.defaultReasoningEffort } : {}),
          }
        : undefined,
    );
    if (target?.defaultPermission) {
      setDelegatePermission(target.defaultPermission);
    } else if (target) {
      setDelegatePermission('workspace-write');
    }
    if (target && target.backendId !== backends.active) {
      const cached = backendModelsCache[target.backendId];
      if (!cached || cached.models.options.length === 0) {
        const fetchId = ++nextDelegateModelFetchId;
        setDelegateModelFetch({ requestId: fetchId, backendId: target.backendId });
        postToHost({ type: 'fetchBackendModels', payload: { requestId: fetchId, backendId: target.backendId } });
      } else {
        setDelegateModelFetch(undefined);
      }
    } else {
      setDelegateModelFetch(undefined);
    }
  };
  const cachedDelegateModels =
    delegateTarget && delegateTarget.backendId !== backends.active
      ? backendModelsCache[delegateTarget.backendId]
      : undefined;
  const delegateModelsLoading = Boolean(
    delegateTarget &&
      delegateModelFetch &&
      delegateModelFetch.backendId === delegateTarget.backendId &&
      (!cachedDelegateModels || cachedDelegateModels.requestId < delegateModelFetch.requestId),
  );
  const delegateModelOptions = useMemo<readonly ModelOption[]>(() => {
    if (!delegateTarget) return [];
    const targetBackendId = delegateTarget.backendId;
    const seen = new Set<string>();
    const list: ModelOption[] = [];
    for (const p of providers.filter((item) => item.boundBackendIds.includes(targetBackendId))) {
      for (const m of p.models) {
        const key = `${p.id}::${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          provider: p.id,
          model: m.id,
          name: m.name || m.id,
          group: p.name,
          efforts: (m.efforts ?? []).map((id) => ({ id, name: id })),
        });
      }
    }
    const runtimeOptions =
      targetBackendId === backends.active ? storeModels.options : (cachedDelegateModels?.models.options ?? []);
    for (const m of runtimeOptions) {
      const key = `${m.provider}::${m.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(m);
    }
    return list;
  }, [delegateTarget, backends.active, providers, storeModels.options, cachedDelegateModels]);
  useEffect(() => {
    if (!delegateTarget || !delegateModelFetch || delegateModelFetch.backendId !== delegateTarget.backendId) return;
    if (!cachedDelegateModels || cachedDelegateModels.requestId < delegateModelFetch.requestId) return;
    setDelegateModelFetch(undefined);
  }, [delegateTarget, delegateModelFetch, cachedDelegateModels]);
  const cycleDelegatePermission = () => {
    setDelegatePermission((prev) =>
      prev === 'read-only' ? 'workspace-write' : prev === 'workspace-write' ? 'danger-full-access' : 'read-only',
    );
  };
  const ref = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [composition, setComposition] = useState<CompositionState | undefined>(undefined);
  const [inputHeight, setInputHeight] = useState<number | undefined>(() => loadState().inputHeight);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const dragDepthRef = useRef(0);

  const highlightParts = useMemo(
    () => (text && text.length <= HIGHLIGHT_MAX_CHARS ? splitMentions(text, skillNames) : []),
    [text, skillNames],
  );
  const highlightSegments = useMemo(() => {
    const segments: { readonly part: (typeof highlightParts)[number]; readonly start: number }[] = [];
    let offset = 0;
    for (const part of highlightParts) {
      segments.push({ part, start: offset });
      offset += part.text.length;
    }
    return segments;
  }, [highlightParts]);
  const composingRange = useMemo(
    () => resolveCompositionRange(text, caret, composition),
    [text, caret, composition],
  );
  const showBackdrop = useMemo(() => highlightParts.some((part) => part.kind !== 'text'), [highlightParts]);

  const syncBackdropScroll = () => {
    const el = ref.current;
    const backdrop = backdropRef.current;
    if (!el || !backdrop) return;
    backdrop.scrollTop = el.scrollTop;
    backdrop.scrollLeft = el.scrollLeft;
  };

  const latestTextRef = useRef(text);
  latestTextRef.current = text;
  const draftSavePendingRef = useRef(false);

  useEffect(() => {
    // 超过上限的大草稿不写入 vscode.setState，避免同步跨进程序列化拖死 VS Code；小草稿防抖保存
    if (text.length > MAX_PERSISTED_DRAFT_CHARS) {
      draftSavePendingRef.current = false;
      saveState({ draft: undefined });
      return;
    }
    if (!text) {
      draftSavePendingRef.current = false;
      saveState({ draft: '' });
      return;
    }
    draftSavePendingRef.current = true;
    const timer = setTimeout(() => {
      draftSavePendingRef.current = false;
      saveState({ draft: text });
    }, DRAFT_SAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  useEffect(() => {
    return () => {
      if (!draftSavePendingRef.current) return;
      draftSavePendingRef.current = false;
      const latest = latestTextRef.current;
      if (latest.length <= MAX_PERSISTED_DRAFT_CHARS) {
        saveState({ draft: latest });
      }
    };
  }, []);

  useEffect(() => {
    const previous = draftOwner.current;
    draftOwner.current = tabKey;
    if (!previous || previous === tabKey) return;
    const hasPrevText = text.length > 0 && /\S/u.test(text);
    if (hasPrevText) {
      draftStash.current.set(previous, text);
    } else {
      draftStash.current.delete(previous);
    }
    const persistedDrafts = loadState().drafts ?? {};
    const { [tabKey]: persistedNext = '', ...rest } = persistedDrafts;
    const next = draftStash.current.get(tabKey) ?? persistedNext;
    draftStash.current.delete(tabKey);
    saveState({
      drafts: hasPrevText && text.length <= MAX_PERSISTED_DRAFT_CHARS ? { ...rest, [previous]: text } : rest,
    });
    setText(next);
    setComposition(undefined);
    imageStash.current.set(previous, images);
    setImages(imageStash.current.get(tabKey) ?? []);
    imageStash.current.delete(tabKey);
    pastedTextStash.current.set(previous, pastedTexts);
    setPastedTexts(pastedTextStash.current.get(tabKey) ?? []);
    pastedTextStash.current.delete(tabKey);
    delegateStash.current.set(previous, delegateTarget);
    setDelegateTarget(delegateStash.current.get(tabKey));
    delegateStash.current.delete(tabKey);
    delegateModelStash.current.set(previous, delegateModel);
    setDelegateModel(delegateModelStash.current.get(tabKey));
    delegateModelStash.current.delete(tabKey);
    const openKeys = new Set(openTabItems.map((item) => item.key));
    openKeys.add(tabKey);
    pruneStash(draftStash.current, openKeys);
    pruneStash(imageStash.current, openKeys);
    pruneStash(pastedTextStash.current, openKeys);
    pruneStash(delegateStash.current, openKeys);
    pruneStash(delegateModelStash.current, openKeys);
    setCaret(next.length);
  }, [tabKey]);

  useEffect(() => {
    const openKeys = new Set(openTabItems.map((item) => item.key));
    if (tabKey) openKeys.add(tabKey);
    pruneStash(draftStash.current, openKeys);
    pruneStash(imageStash.current, openKeys);
    pruneStash(pastedTextStash.current, openKeys);
    pruneStash(delegateStash.current, openKeys);
    pruneStash(delegateModelStash.current, openKeys);
  }, [openTabItems, tabKey]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const composerEl = composerRef.current;
    const isNarrowViewport = typeof window !== 'undefined' && window.innerWidth > 0 && window.innerWidth < 768;
    const max = isNarrowViewport
      ? Math.max(96, Math.min(MAX_HEIGHT, Math.round((window.visualViewport?.height ?? window.innerHeight) * 0.28)))
      : Math.max(MAX_HEIGHT, inputHeight ?? 0);
    const minFromDrag = isNarrowViewport ? 0 : (inputHeight ?? 0);
    el.style.maxHeight = `${max}px`;
    // 大文本必然超出最大可视高度：直接钳位到 max，跳过 height:auto 触发的 Blink 全量重排
    if (exceedsMaxHeightFast(text, max)) {
      el.style.height = `${max}px`;
      if (backdropRef.current) {
        backdropRef.current.scrollTop = el.scrollTop;
        backdropRef.current.scrollLeft = el.scrollLeft;
      }
      return;
    }
    const prevComposerHeight = composerEl?.offsetHeight ?? 0;
    const prevTextareaScrollTop = el.scrollTop;
    // 测量期间锁定外层输入卡片最小高度，避免 height:auto 临时收缩导致上方对话流滚动条被钳位上跳
    if (composerEl && prevComposerHeight > 0) {
      composerEl.style.minHeight = `${prevComposerHeight}px`;
    }
    try {
      el.style.height = 'auto';
      const nextHeight = Math.min(Math.max(el.scrollHeight, minFromDrag), max);
      el.style.height = `${nextHeight}px`;
      if (el.scrollTop !== prevTextareaScrollTop) {
        el.scrollTop = prevTextareaScrollTop;
      }
    } finally {
      if (composerEl && prevComposerHeight > 0) {
        composerEl.style.minHeight = '';
      }
      if (backdropRef.current) {
        backdropRef.current.scrollTop = el.scrollTop;
        backdropRef.current.scrollLeft = el.scrollLeft;
      }
    }
  }, [text, inputHeight, showBackdrop]);

  const commitHeight = (height: number | undefined) => {
    setInputHeight(height);
    saveState({ inputHeight: height });
  };

  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el || event.button !== 0) return;
    event.preventDefault();
    resizeCleanupRef.current?.();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const startY = event.clientY;
    const startHeight = el.getBoundingClientRect().height;
    let latest = startHeight;
    let moved = false;
    handle.setPointerCapture(pointerId);
    document.body.classList.add('resizing');
    const move = (e: globalThis.PointerEvent) => {
      latest = clampHeight(startHeight + (startY - e.clientY));
      moved = true;
      setInputHeight(latest);
    };
    const cleanup = (persist: boolean) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      handle.removeEventListener('lostpointercapture', end);
      document.body.classList.remove('resizing');
      try {
        if (handle.hasPointerCapture?.(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore detached handle
      }
      if (resizeCleanupRef.current === unmountCleanup) {
        resizeCleanupRef.current = null;
      }
      if (persist && moved) saveState({ inputHeight: latest });
    };
    const end = () => cleanup(true);
    const unmountCleanup = () => cleanup(false);
    resizeCleanupRef.current = unmountCleanup;
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('lostpointercapture', end);
  };

  const resizeByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const current = inputHeight ?? ref.current?.getBoundingClientRect().height ?? MIN_HEIGHT;
    commitHeight(clampHeight(current + (event.key === 'ArrowUp' ? RESIZE_STEP : -RESIZE_STEP)));
  };

  useEffect(() => {
    ref.current?.focus();
  }, [focusRequests, session.id]);

  useEffect(() => {
    if (!pendingPromptApp) return;
    setPromptAppCommand(pendingPromptApp);
    consumePendingPromptApp();
  }, [pendingPromptApp]);

  const handledPrefillRef = useRef(0);
  useEffect(() => {
    if (prefill.n === 0 || prefill.n === handledPrefillRef.current) return;
    // 若预填绑定在「新建会话标签切换之后」，需等待 tabs.active 切到新标签再应用，避免把旧草稿覆盖且在新标签变成空串
    if (prefill.afterTabChange && prefill.afterTabChange === tabKey) return;
    handledPrefillRef.current = prefill.n;
    if (shouldFoldLargePaste(prefill.text)) {
      if (prefill.mode === 'restore') {
        setPastedTexts((current) => [buildPastedAttachment(prefill.text), ...current]);
      } else if (prefill.mode === 'append') {
        setPastedTexts((current) => [...current, buildPastedAttachment(prefill.text)]);
      } else {
        setPastedTexts([buildPastedAttachment(prefill.text)]);
        setText('');
        setCaret(0);
      }
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      });
      return;
    }
    const current = ref.current?.value ?? '';
    const next =
      prefill.mode === 'restore' && current.trim()
        ? `${prefill.text}\n${current}`
        : prefill.mode === 'append' && current.trim()
          ? `${current.trimEnd()}\n\n${prefill.text}`
          : prefill.text;
    setText(next);
    setCaret(next.length);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(next.length, next.length);
    });
  }, [prefill, tabKey]);

  const handledPendingImages = useRef(0);
  useEffect(() => {
    if (pendingImages.n === 0 || pendingImages.n === handledPendingImages.current || pendingImages.images.length === 0) return;
    handledPendingImages.current = pendingImages.n;
    const incoming = pendingImages.images;
    setImages((current) => {
      const existing = new Set(current.map((i) => i.localId));
      const fresh = incoming.filter((i) => !existing.has(i.localId));
      return fresh.length ? [...current, ...fresh].slice(0, MAX_IMAGES) : current;
    });
  }, [pendingImages]);

  const trigger = dismissedFor === text ? undefined : triggerAt(text, caret);
  const fileQuery = trigger?.kind === 'file' ? trigger.token.query : undefined;

  useEffect(() => {
    if (fileQuery === undefined || !composerInteractive) return;
    const id = ++nextRequestId;
    setRequestId(id);
    const timer = setTimeout(() => {
      postToHost({ type: 'searchFiles', payload: { requestId: id, query: fileQuery } });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [fileQuery, composerInteractive]);

  type SlashEntry =
    | { readonly kind: 'command'; readonly command: CommandView; readonly item: CompletionItem }
    | { readonly kind: 'recipe'; readonly recipe: WorkflowRecipe; readonly item: CompletionItem }
    | { readonly kind: 'flow-shorthand'; readonly item: CompletionItem };

  const commandEntries = useMemo<readonly SlashEntry[]>(() => {
    if (trigger?.kind !== 'command') return [];
    const entries: SlashEntry[] = matchCommands(commands, trigger.query).map((c) => {
      const name = c.name.replace(/^\/+/u, '');
      return {
        kind: 'command',
        command: c,
        item: {
          key: `${c.source}:${c.name}`,
          icon: 'command',
          label: `/${name}`,
          ...(c.source === 'skill' ? { tag: 'skill' } : c.source === 'custom' ? { tag: t('settings.commands.badge') } : {}),
          ...(c.hint ? { hint: c.hint } : {}),
          detail: c.description,
        },
      };
    });
    if (orchestrationEnabled) {
      for (const recipe of matchCommands(allRecipes, trigger.query)) {
        entries.push({
          kind: 'recipe',
          recipe,
          item: {
            key: `recipe:${recipe.id}`,
            icon: 'command',
            label: `/${recipe.name}`,
            tag: t('composer.flowBadge'),
            detail: recipe.title,
          },
        });
      }
      const q = trigger.query.toLowerCase();
      if (q === '' || 'flow'.startsWith(q) || q.startsWith('flow')) {
        entries.push({
          kind: 'flow-shorthand',
          item: {
            key: 'flow:shorthand',
            icon: 'command',
            label: '/flow',
            tag: t('composer.flowBadge'),
            hint: 'claude > codex',
            detail: t('composer.flowShorthandHint'),
          },
        });
      }
    }
    return entries;
  }, [trigger?.kind, trigger?.kind === 'command' ? trigger.query : undefined, commands, allRecipes, orchestrationEnabled, t]);

  const items: CompletionItem[] = useMemo(() => {
    if (trigger?.kind === 'command') {
      return commandEntries.map((entry) => entry.item);
    }
    if (trigger?.kind === 'file' && candidates.requestId >= 0) {
      return candidates.items.map((c) => {
        const slash = c.path.lastIndexOf('/');
        return {
          key: `${c.kind}:${c.path}`,
          icon: c.kind,
          label: slash >= 0 ? c.path.slice(slash + 1) : c.path,
          ...(slash >= 0 ? { detail: c.path.slice(0, slash) } : {}),
        };
      });
    }
    return [];
  }, [trigger?.kind, commandEntries, candidates]);

  useEffect(() => setSelected(0), [items.length, trigger?.kind, fileQuery]);

  const complete =
    trigger?.kind === 'file'
      ? candidates.items.some((c) => c.kind === 'file' && c.path === trigger.token.query)
      : trigger?.kind === 'command' && commands.some((c) => c.source !== 'custom' && c.name.replace(/^\/+/u, '').toLowerCase() === trigger.query.toLowerCase());
  const menuOpen = trigger !== undefined && !complete && (items.length > 0 || trigger.kind === 'file');

  const replaceRange = (start: number, end: number, insertion: string) => {
    const next = text.slice(0, start) + insertion + text.slice(end);
    const position = start + insertion.length;
    setText(next);
    setCaret(position);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(position, position);
    });
  };

  const accept = (index: number) => {
    if (!trigger) return;
    if (trigger.kind === 'command') {
      const entry = commandEntries[index];
      if (!entry) return;
      if (entry.kind === 'recipe') {
        selectDelegateTarget(undefined);
        loadWorkflowRecipe(entry.recipe);
        replaceRange(0, caret, '');
        return;
      }
      if (entry.kind === 'flow-shorthand') {
        replaceRange(0, caret, '/flow ');
        return;
      }
      const command = entry.command;
      if (command.source === 'custom') {
        const normalizedName = command.name.replace(/^\/+/u, '').toLowerCase();
        const customDef = (chatCommands ?? []).find(
          (c) => c.name.replace(/^\/+/u, '').toLowerCase() === normalizedName,
        );
        if (customDef?.fields && customDef.fields.length > 0) {
          setDismissedFor(text);
          setPromptAppCommand(customDef);
          return;
        }
      }
      replaceRange(
        0,
        caret,
        command.prompt !== undefined ? command.prompt : `/${command.name.replace(/^\/+/u, '')} `,
      );
      return;
    }
    const candidate = candidates.items[index];
    if (!candidate) return;
    const mention = formatFileMention(candidate, trigger.token.quoted);
    if (!mention) return;
    replaceRange(trigger.start, caret, candidate.kind === 'file' ? `${mention} ` : mention);
  };

  const active = context.active;
  const includeActive = active ? context.includeActiveByDefault !== (toggledKey === active.key) : true;

  const addImages = async (files: readonly File[]) => {
    const targetTab = draftOwner.current;
    const added = await preparePromptImages(files, images.length, t);
    if (!added.length) return;
    if (targetTab && draftOwner.current !== targetTab) {
      imageStash.current.set(targetTab, [...(imageStash.current.get(targetTab) ?? []), ...added].slice(0, MAX_IMAGES));
      return;
    }
    setImages((current) => [...current, ...added].slice(0, MAX_IMAGES));
  };

  const remoteReadOnly = clientSurface === 'mobile-web' && clientScope === 'read-only';
  const readOnly = session.subagentOf !== undefined || remoteReadOnly;

  useEffect(() => {
    if (!composerInteractive || readOnly || !chatCommands || chatCommands.length === 0) return;
    const withShortcut = chatCommands.filter((cmd) => Boolean(cmd.shortcut?.trim()));
    if (withShortcut.length === 0) return;

    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      for (const cmd of withShortcut) {
        if (cmd.shortcut && matchesShortcut(event, cmd.shortcut)) {
          event.preventDefault();
          if (cmd.fields && cmd.fields.length > 0) {
            setPromptAppCommand(cmd);
          } else {
            setDismissedFor(undefined);
            setText(cmd.prompt);
            setCaret(cmd.prompt.length);
            requestAnimationFrame(() => {
              ref.current?.focus();
              ref.current?.setSelectionRange(cmd.prompt.length, cmd.prompt.length);
            });
          }
          return;
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [composerInteractive, readOnly, chatCommands]);
  const hasText = text.length > 0 && /\S/u.test(text);
  const hasWorkflowDraft = Boolean(workflowDraft && workflowDraft.steps.length > 0 && !delegateTarget);
  const canSend =
    composerInteractive &&
    !readOnly &&
    (delegateTarget || hasWorkflowDraft
      ? hasText || pastedTexts.length > 0 || effectiveBrowserAnnotations.length > 0
      : hasText || pastedTexts.length > 0 || images.length > 0 || pinnedBrowserAnnotations.length > 0);
  const dispatchWorkflow = (
    goalText: string,
    draft: {
      readonly mode: 'guided' | 'direct';
      readonly steps: readonly WorkflowStepSpec[];
      readonly recipeName?: string;
    },
  ) => {
    if (draft.mode === 'direct') {
      if (!goalText.trim()) return;
      postToHost({
        type: 'startSubSessionWorkflow',
        payload: {
          goal: goalText,
          steps: draft.steps.map((s) => ({
            ...s,
            label: s.label.trim() || s.backendId,
            ...(s.after ? { after: [...s.after] } : {}),
          })),
          ...(session.id ? { parentSessionId: session.id } : {}),
          ...(tabKey ? { parentTabKey: tabKey } : {}),
        },
      });
      setRightPanelOpen(true, 'canvas');
      setText('');
      setComposition(undefined);
      setPastedTexts([]);
      setCaret(0);
      setToggledKey(undefined);
      clearWorkflowDraft();
      clearBrowserAnnotations(draftAnnotationKey);
      return;
    }
    const enriched = compileGuidedOrchestrationPrompt(goalText, draft, backends.items);
    postToHost({
      type: 'sendMessage',
      payload: { text: enriched, includeActive, ...(images.length ? { images } : {}) },
    });
    setText('');
    setComposition(undefined);
    setPastedTexts([]);
    setCaret(0);
    setImages([]);
    setToggledKey(undefined);
    clearWorkflowDraft();
    clearBrowserAnnotations(draftAnnotationKey);
  };
  const send = () => {
    if (!canSend) return;
    const trimmed = hasText ? text.trim() : '';
    if (orchestrationEnabled && !delegateTarget && /^\/(?:flow|workflow)\s+/iu.test(trimmed)) {
      const flowMatch = /^\/(?:flow|workflow)\s+([^\n]+)(?:\n([\s\S]*))?$/iu.exec(trimmed);
      if (flowMatch) {
        const parsedSteps = parseFlowShorthand(flowMatch[1]!, backends.items, agents);
        if (parsedSteps && parsedSteps.length > 0) {
          const trailingTask = flowMatch[2]?.trim() ?? '';
          if (!trailingTask) {
            selectDelegateTarget(undefined);
            setWorkflowDraft({
              steps: parsedSteps,
              mode: workflowDraft?.mode ?? 'guided',
              ...(parsedSteps[0] ? { selectedStepId: parsedSteps[0].id } : {}),
            });
            setText('');
            setComposition(undefined);
            setCaret(0);
            requestAnimationFrame(() => ref.current?.focus());
            return;
          }
          const inlineParts = [...pastedTexts.map((p) => p.text), trailingTask];
          const inlineGoal = formatBrowserAnnotationsPrompt(
            inlineParts.join('\n\n'),
            effectiveBrowserAnnotations,
          );
          dispatchWorkflow(inlineGoal, {
            mode: workflowDraft?.mode ?? 'guided',
            steps: parsedSteps,
          });
          return;
        }
      }
    }
    const outgoingParts = [...pastedTexts.map((p) => p.text), ...(trimmed ? [trimmed] : [])];
    const baseText = outgoingParts.join('\n\n');
    const outgoingText = formatBrowserAnnotationsPrompt(baseText, effectiveBrowserAnnotations);
    if (delegateTarget) {
      if (!outgoingText.trim()) return;
      postToHost({
        type: 'startSubSession',
        payload: {
          backendId: delegateTarget.backendId,
          ...(delegateTarget.agentId ? { agentId: delegateTarget.agentId } : {}),
          ...(delegateModel?.model ? { model: delegateModel.model } : {}),
          ...(delegateModel?.reasoningEffort ? { reasoningEffort: delegateModel.reasoningEffort } : {}),
          prompt: outgoingText,
          permission: delegatePermission,
          autoReport: delegateAutoReport,
          ...(session.id ? { parentSessionId: session.id } : {}),
          ...(tabKey ? { parentTabKey: tabKey } : {}),
        },
      });
      setText('');
      setComposition(undefined);
      setPastedTexts([]);
      setCaret(0);
      setToggledKey(undefined);
      setDelegateTarget(undefined);
      setDelegateModel(undefined);
      clearBrowserAnnotations(draftAnnotationKey);
      return;
    }
    if (hasWorkflowDraft && workflowDraft) {
      dispatchWorkflow(outgoingText, workflowDraft);
      return;
    }
    postToHost({ type: 'sendMessage', payload: { text: outgoingText, includeActive, ...(images.length ? { images } : {}) } });
    setText('');
    setComposition(undefined);
    setPastedTexts([]);
    setCaret(0);
    setImages([]);
    setToggledKey(undefined);
    clearBrowserAnnotations(draftAnnotationKey);
  };
  const handleOpenOrchestrate = () => {
    selectDelegateTarget(undefined);
    if (!workflowDraft || workflowDraft.steps.length === 0) {
      const starter = allRecipes[0];
      if (starter) {
        loadWorkflowRecipe(starter);
      } else {
        const first = backends.items[0]?.id ?? 'claude';
        const second = backends.items[1]?.id ?? first;
        setWorkflowDraft({
          mode: 'guided',
          steps: [
            { id: 'step-1', label: backends.items[0]?.name ?? first, backendId: first },
            { id: 'step-2', label: backends.items[1]?.name ?? second, backendId: second, after: ['step-1'] },
          ],
          selectedStepId: 'step-1',
        });
      }
    }
    setRightPanelOpen(true, 'canvas');
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (menuOpen && !composing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length) setSelected((selected + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        if (items.length) {
          event.preventDefault();
          accept(selected);
          return;
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedFor(text);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !composing) {
      // 移动端虚拟键盘缺少 Shift+Enter，回车默认换行，通过发送按钮提交（桌面端仍为回车直接发送）
      const isCoarsePointer =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        Boolean(window.matchMedia('(pointer: coarse)')?.matches);
      if (clientSurface === 'mobile-web' || isCoarsePointer) {
        return;
      }
      event.preventDefault();
      send();
      return;
    }
  };

  const insertMobileTrigger = (symbol: '@' | '/') => {
    const el = ref.current;
    const pos = el?.selectionStart ?? text.length;
    const before = text.slice(0, pos);
    const after = text.slice(el?.selectionEnd ?? pos);
    const needsSpaceBefore = symbol === '@' && before.length > 0 && !/\s$/u.test(before);
    const nextText =
      symbol === '/' && before.trim().length === 0
        ? `/${after}`
        : `${before}${needsSpaceBefore ? ' ' : ''}${symbol}${after}`;
    const nextCaret =
      symbol === '/' && before.trim().length === 0
        ? 1
        : before.length + (needsSpaceBefore ? 1 : 0) + 1;
    setDismissedFor(undefined);
    setText(nextText);
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      const target = ref.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const syncCaret = () => setCaret(ref.current?.selectionStart ?? 0);
  const showStop = session.running && !readOnly;
  const showSend =
    !showStop || hasText || pastedTexts.length > 0 || images.length > 0 || pinnedBrowserAnnotations.length > 0;
  const isQueueSend =
    showStop && showSend && canSend && !delegateTarget && !(hasWorkflowDraft && workflowDraft?.mode === 'direct');
  const isHero = variant === 'hero';

  const isMobileRemote = useView((s) => s.clientSurface === 'mobile-web');
  const activeBackend = backends.items.find((b) => b.id === backends.active);
  const installedBackends = useMemo(
    () => backends.items.filter((b) => b.available !== false),
    [backends.items],
  );
  const canCompact = canBackendCompact(activeBackend, commands);
  const compactDisabled = !connected || readOnly || !session.id || session.running || session.compacting === true;

  const hasBrowserChips =
    pinnedBrowserAnnotations.length > 0 ||
    (activeBrowserSelection !== undefined &&
      !pinnedBrowserAnnotations.some((p) => browserAnnotationKey(p) === browserAnnotationKey(activeBrowserSelection)));
  const hasChipTray = Boolean(active || context.pinned.length > 0 || hasBrowserChips || pastedTexts.length > 0);

  const expandPastedText = (item: PastedTextAttachment) => {
    setPastedTexts((current) => current.filter((p) => p.id !== item.id));
    setText((prev) => {
      const next = prev.trim() ? `${prev.trimEnd()}\n\n${item.text}` : item.text;
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
      });
      setCaret(next.length);
      return next;
    });
  };

  return (
    <div
      data-testid="composer-dock"
      data-variant={variant}
      className={cn(
        'content-column relative z-10 flex flex-col pb-[env(safe-area-inset-bottom,0px)] max-md:pb-[calc(env(safe-area-inset-bottom,0px)+0.375rem)]',
        isHero ? 'min-h-0 flex-[1.15]' : 'shrink-0',
        isMobileRemote && 'pb-[calc(env(safe-area-inset-bottom,0px)+0.375rem)]',
      )}
    >
      <StatusDock />
      {session.subagentOf ? (
        <div className="mb-2 flex items-center gap-2 rounded-card bg-surface px-3 py-2 text-body-sm text-ink-2 shadow-card" data-testid="subagent-strip">
          <AgentIcon className="size-3.5 shrink-0 text-ink-3" />
          <span>{t('subagent.readOnlyHint')}</span>
          <button
            type="button"
            className="ml-auto font-medium text-ink hover:underline"
            onClick={() => postToHost({ type: 'switchSession', payload: { sessionId: session.subagentOf!.parentId } })}
          >
            {t('subagent.backToParent')}
          </button>
        </div>
      ) : null}
      <div className="relative">
        {menuOpen && trigger ? (
          <Completion
            items={items}
            selected={selected}
            onSelect={accept}
            onHover={setSelected}
            label={trigger.kind === 'command' ? t('completion.commands') : t('completion.files')}
            {...(trigger.kind === 'file' ? { empty: t('completion.noFiles') } : {})}
            {...(trigger.kind === 'file' && requestId !== candidates.requestId ? { loading: t('completion.searching') } : {})}
          />
        ) : null}
        <div
          ref={composerRef}
          className={cn(
            'composer @container/composer surface-glass relative mb-1 flex flex-col rounded-2xl border px-2.5 pt-2 pb-1.5 transition-[border-color,box-shadow,background-color] duration-150 dark:inset-shadow-[0_1px_rgb(255_255_255/4%)] max-md:mb-0.5 max-md:px-2 max-md:pt-1.5 max-md:pb-1.5',
            isHero
              ? 'border-line/85 shadow-raised dark:border-white/[0.09]'
              : 'border-black/8 shadow-[var(--shadow-composer)] dark:border-white/[0.07]',
            isDraggingFiles && 'border-brand/70 bg-accent-tint/25 ring-2 ring-brand/25',
          )}
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            dragDepthRef.current += 1;
            setIsDraggingFiles(true);
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
          }}
          onDragLeave={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setIsDraggingFiles(false);
          }}
          onDrop={(event) => {
            dragDepthRef.current = 0;
            setIsDraggingFiles(false);
            const files = extractImageFiles(event.dataTransfer.files);
            if (files.length === 0) return;
            event.preventDefault();
            void addImages(files);
          }}
        >
          {isDraggingFiles ? (
            <div
              data-testid="composer-drop-overlay"
              className="pointer-events-none absolute inset-1.5 z-10 flex items-center justify-center rounded-xl border border-dashed border-brand/60 bg-surface/85 backdrop-blur-xs"
            >
              <span className="inline-flex items-center gap-1.5 rounded-full bg-accent-tint px-3 py-1 text-body-sm font-medium text-accent-ink">
                <ImageIcon className="size-3.5" />
                <span>{t('composer.dropImages')}</span>
              </span>
            </div>
          ) : null}
          <div
            className="composer__resize max-md:hidden [@media(pointer:coarse)]:hidden"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('composer.resize')}
            title={t('composer.resize')}
            tabIndex={0}
            onPointerDown={startResize}
            onDoubleClick={() => commitHeight(undefined)}
            onKeyDown={resizeByKey}
            data-testid="composer-resize"
          />
          {hasWorkflowDraft ? (
            <WorkflowPipelineBar
              goalText={text.trim()}
              onClearDelegate={() => selectDelegateTarget(undefined)}
            />
          ) : delegateTarget ? (
            <div
              className="mx-1 mb-1.5 flex flex-wrap items-center gap-1.5 rounded-xl bg-accent-tint/55 px-2.5 py-1 text-caption"
              data-testid="composer-delegate-bar"
            >
              <button
                type="button"
                title={t('composer.delegateSwitch')}
                onClick={() => setDelegateOpen(true)}
                className="inline-flex min-w-0 items-center gap-1.5 rounded-control px-1 py-0.5 font-medium text-accent-ink transition-colors hover:bg-accent-tint"
              >
                <BackendLogo backend={{ id: delegateTarget.backendId, name: delegateTarget.label }} size="sm" />
                <span className="truncate">{t('composer.delegateTargetBadge', delegateTarget.label)}</span>
                <ChevronDownIcon className="size-3 shrink-0 opacity-75" />
              </button>
              <div className="ml-auto flex flex-wrap items-center gap-1">
                <ModelPicker
                  disabled={false}
                  value={delegateModel}
                  options={delegateModelOptions}
                  loading={delegateModelsLoading}
                  hideChannelSwitcher
                  placeholder={t('composer.delegateDefaultModel')}
                  testId="composer-delegate-model"
                  onSelect={(next) => setDelegateModel(next)}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="composer-delegate-permission"
                  onClick={cycleDelegatePermission}
                >
                  <ShieldIcon className="size-3" />
                  <span>
                    {delegatePermission === 'read-only'
                      ? t('composer.delegatePermReadOnly')
                      : delegatePermission === 'danger-full-access'
                        ? t('composer.delegatePermFull')
                        : t('composer.delegatePermWrite')}
                  </span>
                </Button>
                <Button
                  type="button"
                  variant={delegateAutoReport ? 'secondary' : 'ghost'}
                  size="xs"
                  aria-pressed={delegateAutoReport}
                  title={t('composer.delegateAutoReportTitle')}
                  data-testid="composer-delegate-autoreport"
                  onClick={() => setDelegateAutoReport((prev) => !prev)}
                >
                  <CornerDownLeftIcon className="size-3" />
                  <span>{t('composer.delegateAutoReport')}</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('composer.delegateClear')}
                  title={t('composer.delegateClear')}
                  data-testid="composer-delegate-clear"
                  onClick={() => selectDelegateTarget(undefined)}
                >
                  <CloseIcon className="size-3" />
                </Button>
              </div>
            </div>
          ) : null}
          {hasChipTray ? (
            <div className="flex flex-wrap items-center gap-1.5 px-1 pb-1.5" data-testid="composer-attachments-tray">
              <ContextChips
                className="contents"
                active={active}
                included={includeActive}
                onToggle={() => active && setToggledKey(toggledKey === active.key ? undefined : active.key)}
                pinned={context.pinned}
              />
              <BrowserAnnotationChips
                className="contents"
                pinned={pinnedBrowserAnnotations}
                {...(activeBrowserSelection ? { active: activeBrowserSelection } : {})}
                activeIncluded={activeBrowserIncluded}
                onRemovePinned={(id) => removeBrowserAnnotation(id, draftAnnotationKey)}
                onToggleActive={toggleActiveBrowserSelectionExcluded}
                onPinActive={(annotation) => addBrowserAnnotation(annotation, { tabKey: draftAnnotationKey })}
                onClearActive={() => clearActiveBrowserSelection(true)}
              />
              {pastedTexts.length ? (
                <div className="composer__pasted contents" data-testid="composer-pasted-texts">
                  {pastedTexts.map((item) => {
                    const sizeLabel = formatPastedSize(item.charCount);
                    const previewBody =
                      item.text.length > PASTED_PREVIEW_MAX_CHARS
                        ? `${item.text.slice(0, PASTED_PREVIEW_MAX_CHARS)}\n\u2026`
                        : item.text;
                    return (
                      <span
                        key={item.id}
                        data-testid="pasted-text-chip"
                        className="chip inline-flex h-6.5 max-w-full min-w-0 items-center gap-1 rounded-chip bg-field py-0.5 pr-1 pl-2 text-caption leading-4 text-ink-2 shadow-hairline transition-colors hover:bg-hover hover:text-ink"
                        title={t('composer.pastedTextTitle', item.lineCount, sizeLabel, item.preview)}
                      >
                        <Popover>
                          <PopoverTrigger asChild>
                            <button
                              type="button"
                              data-testid="pasted-text-preview-trigger"
                              className="flex min-w-0 items-center gap-1.5 text-left outline-none"
                            >
                              <FileIcon className="size-3 shrink-0 text-ink-3" />
                              <span className="chip__label min-w-0 truncate font-mono leading-4">
                                {t('composer.pastedText', item.lineCount, sizeLabel)}
                              </span>
                            </button>
                          </PopoverTrigger>
                          <PopoverContent
                            side="top"
                            align="start"
                            sideOffset={6}
                            data-testid="pasted-text-preview-popover"
                            className="w-80 max-w-[calc(100vw-24px)] p-3"
                          >
                            <div className="flex flex-col gap-2">
                              <div className="flex items-center justify-between gap-2 text-caption">
                                <span className="font-medium text-ink">{t('composer.pastedTextPreview')}</span>
                                <span className="font-mono text-micro text-ink-3">
                                  {t('composer.pastedText', item.lineCount, sizeLabel)}
                                </span>
                              </div>
                              <ScrollArea className="max-h-44 rounded-lg bg-inset/80 ring-1 ring-inset ring-line/60">
                                <pre className="m-0 p-2 font-mono text-caption leading-relaxed whitespace-pre-wrap break-all text-ink-2">
                                  {previewBody}
                                </pre>
                              </ScrollArea>
                              {item.text.length > PASTED_PREVIEW_MAX_CHARS ? (
                                <p className="m-0 text-micro text-ink-3">
                                  {t('composer.pastedTextTruncated', PASTED_PREVIEW_MAX_CHARS)}
                                </p>
                              ) : null}
                              <div className="flex items-center justify-end gap-1.5 border-t border-line/60 pt-2">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  onClick={() => setPastedTexts((current) => current.filter((p) => p.id !== item.id))}
                                >
                                  {t('composer.pastedTextRemove')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  data-testid="pasted-text-expand-btn"
                                  onClick={() => expandPastedText(item)}
                                >
                                  {t('composer.pastedTextExpand')}
                                </Button>
                              </div>
                            </div>
                          </PopoverContent>
                        </Popover>
                        <button
                          type="button"
                          className="chip__remove inline-flex size-5 shrink-0 items-center justify-center rounded-tight text-ink-3 transition-colors duration-100 hover:bg-line/70 hover:text-ink"
                          aria-label={t('composer.pastedTextRemove')}
                          onClick={() => setPastedTexts((current) => current.filter((p) => p.id !== item.id))}
                        >
                          <CloseIcon className="size-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}
          {images.length ? (
            <ImageThumbGroup
              images={images}
              size="small"
              className="composer__images flex flex-wrap gap-1.5 px-1 pb-1.5"
              testId="composer-images"
              onRemove={(image) => setImages((current) => current.filter((i) => i.localId !== image.localId))}
            />
          ) : null}
          <div className="composer__editor relative w-full">
            {showBackdrop ? (
              <div
                ref={backdropRef}
                aria-hidden="true"
                data-testid="composer-highlight-backdrop"
                className="composer__backdrop pointer-events-none absolute inset-0 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words border-0 px-1.5 pt-1 pb-1 leading-[1.5] text-ink"
              >
                {highlightSegments.map(({ part, start }, index) =>
                  part.kind === 'text' ? (
                    <Fragment key={index}>{renderSegmentWithComposing(part.text, start, composingRange)}</Fragment>
                  ) : (
                    <span
                      key={index}
                      data-token={part.kind}
                      className={cn(
                        'composer__token',
                        part.kind === 'skill' ? 'composer__token--skill' : 'composer__token--mention',
                      )}
                    >
                      {renderSegmentWithComposing(part.text, start, composingRange)}
                    </span>
                  ),
                )}
                {text.endsWith('\n') ? '\u200B' : null}
              </div>
            ) : null}
            <textarea
              ref={ref}
              className={cn(
                'composer__input relative z-[1] block w-full resize-none border-0 bg-transparent px-1.5 pt-1 pb-1 outline-none leading-[1.5] whitespace-pre-wrap break-words placeholder:truncate placeholder:text-ink-3',
                isHero ? 'min-h-[52px] max-md:min-h-10' : 'min-h-10 max-md:min-h-8',
                showBackdrop
                  ? 'text-transparent caret-ink selection:bg-brand/25 selection:text-transparent'
                  : 'text-ink',
              )}
              value={text}
              spellCheck={text.length < SPELLCHECK_MAX_CHARS}
              onChange={(event) => {
                setText(event.target.value);
                setCaret(event.target.selectionStart);
              }}
              onCompositionStart={(event) =>
                setComposition({ start: event.currentTarget.selectionStart ?? text.length, data: event.data ?? '' })
              }
              onCompositionUpdate={(event) => {
                const data = event.data ?? '';
                const sel = event.currentTarget.selectionStart ?? text.length;
                setComposition((prev) => ({
                  start: prev?.start ?? Math.max(0, sel - data.length),
                  data,
                }));
              }}
              onCompositionEnd={() => setComposition(undefined)}
              onBlur={() => setComposition(undefined)}
              onScroll={syncBackdropScroll}
              onSelect={syncCaret}
              onClick={syncCaret}
              onKeyDown={onKeyDown}
              onPaste={(event) => {
                const files = extractPastedImages(event.clipboardData);
                const pasted = event.clipboardData.getData('text/plain');
                if (pasted && isLargeText(pasted)) {
                  event.preventDefault();
                  if (/\S/u.test(pasted)) {
                    setPastedTexts((current) => [...current, buildPastedAttachment(pasted)]);
                  }
                  if (files.length > 0) void addImages(files);
                  return;
                }
                if (files.length > 0) {
                  if (!event.clipboardData.types.includes('text/plain')) event.preventDefault();
                  void addImages(files);
                }
              }}
              disabled={readOnly}
              placeholder={
                readOnly
                  ? remoteReadOnly
                    ? t('mobile.readOnlyBanner')
                    : t('subagent.readOnlyHint')
                  : composerInteractive
                    ? delegateTarget
                      ? t('composer.delegatePlaceholder', delegateTarget.label)
                      : session.running
                        ? t('composer.placeholderRunning')
                        : t('composer.placeholder')
                    : t('composer.placeholderOffline')
              }
              rows={1}
              aria-label={t('composer.label')}
              aria-autocomplete="list"
              aria-expanded={menuOpen}
              {...(menuOpen ? { 'aria-controls': 'composer-completion', 'aria-activedescendant': `completion-${selected}` } : {})}
            />
          </div>
          <div className="composer__toolbar flex min-w-0 items-center gap-1 pt-1.5 max-md:pt-1 @max-[440px]/composer:gap-0.5 [&>*]:flex-none [&>.model-picker]:min-w-0 [&>.model-picker]:flex-[0_1_auto]">
            <div className="relative flex items-center">
              <AgentDelegatePicker
                selected={delegateTarget}
                onSelect={selectDelegateTarget}
                open={delegateOpen}
                onOpenChange={setDelegateOpen}
                disabled={!composerInteractive || readOnly}
                hideTrigger
              >
                <AttachMenuButton
                  mode={clientSurface === 'mobile-web' ? 'mobile' : 'ide'}
                  disabled={!composerInteractive || readOnly}
                  testId="composer-attach-btn"
                  menuTestId="composer-attach-menu"
                  onPick={(kind) => postToHost({ type: 'pickFiles', payload: { kind } })}
                  onPickImage={() => imageInputRef.current?.click()}
                  onInsertTrigger={insertMobileTrigger}
                  onOpenDelegate={() => setDelegateOpen(true)}
                  {...(orchestrationEnabled ? { onOpenOrchestrate: handleOpenOrchestrate } : {})}
                />
              </AgentDelegatePicker>
              <input
                ref={imageInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                className="hidden"
                data-testid="composer-image-input"
                onChange={(event) => {
                  const picked = event.target.files ? [...event.target.files] : [];
                  event.target.value = '';
                  if (picked.length > 0) void addImages(picked);
                }}
              />
            </div>
            {activeBackend ? (
              <>
                <ComposerBackendPicker
                  backends={installedBackends}
                  activeBackend={activeBackend}
                  activeBackendId={backends.active}
                  sessionRunning={session.running}
                  connected={connected}
                  readOnly={readOnly}
                  onSelectBackend={(id) => {
                    if (id !== backends.active) {
                      postToHost({ type: 'selectBackend', payload: { id } });
                    }
                  }}
                />
                <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line/70 @max-[440px]/composer:hidden" />
              </>
            ) : null}
            <ModelPicker disabled={!composerInteractive || readOnly} />
            {session.planMode ? (
              <button
                type="button"
                className="toolbar-button plan-badge flex h-ctl-xs items-center gap-1.5 rounded-control bg-accent-tint px-2 text-body-sm leading-4 font-medium text-accent-ink transition-opacity duration-150 hover:opacity-85"
                title={t('composer.planTitle')}
                onClick={() => postToHost({ type: 'sendMessage', payload: { text: '/plan off' } })}
                data-testid="plan-badge"
              >
                <PlanIcon className="size-3.5" />
                <span className="toolbar-button__text leading-4">{t('composer.plan')}</span>
                <CloseIcon className="size-3" />
              </button>
            ) : null}
            <span className="composer__spacer min-w-0 flex-1!" />
            {session.contextUsage !== undefined && hasContextUsage(session.contextUsage, session.contextTokens) ? (
              <ContextRing
                usage={session.contextUsage}
                {...(session.contextTokens ? { tokens: session.contextTokens } : {})}
                {...(session.contextDetail ? { detail: session.contextDetail } : {})}
                canCompact={canCompact}
                compacting={session.compacting === true}
                compactDisabled={compactDisabled}
                onCompact={(instructions) =>
                  postToHost({
                    type: 'compactSession',
                    payload: instructions ? { instructions } : {},
                  })
                }
              />
            ) : null}
            <PermissionPicker disabled={!composerInteractive || readOnly} />
            {showStop ? (
              <button
                type="button"
                className={cn(
                  'send-button send-button--stop flex size-ctl-xs items-center justify-center rounded-full bg-red-tint text-red shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--red)_28%,transparent)] transition-[background-color,color,box-shadow,transform] duration-150 hover:bg-red hover:text-destructive-foreground active:scale-[0.94] max-md:size-ctl-sm',
                  showSend && 'send-button--secondary',
                )}
                onClick={() => postToHost({ type: 'interrupt', payload: {} })}
                aria-label={t('composer.stop')}
                title={t('composer.stopHint')}
              >
                <StopIcon className="size-2.5" />
              </button>
            ) : null}
            {showSend ? (
              <button
                type="button"
                data-send-mode={isQueueSend ? 'queue' : 'send'}
                className={cn(
                  'send-button flex items-center justify-center rounded-full transition-[background-color,color,box-shadow,transform,opacity] duration-150 enabled:active:scale-[0.94] disabled:cursor-default',
                  isQueueSend
                    ? 'h-ctl-xs gap-1 bg-brand px-2.5 text-brand-foreground shadow-xs inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-brand/90 max-md:h-ctl-sm'
                    : cn(
                        'size-ctl-xs max-md:size-ctl-sm',
                        canSend
                          ? 'bg-brand text-brand-foreground shadow-xs inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-brand/90'
                          : 'bg-field text-ink-3 shadow-hairline',
                      ),
                )}
                disabled={!canSend}
                onClick={send}
                aria-label={t('composer.send')}
                title={isQueueSend ? t('composer.queueSendTitle') : t('composer.sendTitle')}
              >
                <ArrowUpIcon className={isQueueSend ? 'size-3' : 'size-3.5'} strokeWidth={2.25} />
                {isQueueSend ? (
                  <span className="text-caption leading-none font-medium @max-[380px]/composer:hidden">
                    {t('composer.queueSend')}
                  </span>
                ) : null}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {afterComposer ? (
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto pt-3 pb-2">
          {afterComposer}
        </div>
      ) : null}
      <ComposerFooter onNewWorktree={onNewWorktree} />
      <PromptAppRunnerDialog
        open={Boolean(promptAppCommand)}
        command={promptAppCommand}
        onOpenChange={(open) => {
          if (!open) setPromptAppCommand(undefined);
        }}
        onFill={(renderedPrompt) => {
          setDismissedFor(undefined);
          setText(renderedPrompt);
          setCaret(renderedPrompt.length);
          requestAnimationFrame(() => {
            ref.current?.focus();
            ref.current?.setSelectionRange(renderedPrompt.length, renderedPrompt.length);
          });
        }}
        onSend={(renderedPrompt, command) => {
          const targetModel = command.model?.trim();
          if (targetModel) {
            const matchedOption = storeModels.options.find((o) => o.model === targetModel);
            const provider = targetModel.startsWith('group/')
              ? 'group'
              : (matchedOption?.provider ??
                storeModels.current?.provider ??
                storeModels.options[0]?.provider ??
                backends.active);
            if (provider) {
              postToHost({
                type: 'selectModel',
                payload: {
                  provider,
                  model: targetModel,
                  ...(command.reasoningEffort ? { reasoningEffort: command.reasoningEffort } : {}),
                },
              });
            }
          }
          setDismissedFor(undefined);
          setText('');
          setComposition(undefined);
          setPastedTexts([]);
          setCaret(0);
          postToHost({
            type: 'sendMessage',
            payload: { text: renderedPrompt, includeActive, ...(images.length ? { images } : {}) },
          });
          setImages([]);
          setToggledKey(undefined);
          clearBrowserAnnotations(draftAnnotationKey);
        }}
      />
    </div>
  );
}

export interface ComposerBackendPickerProps {
  readonly backends: readonly BackendView[];
  readonly activeBackend: { readonly id: string; readonly name: string; readonly available?: boolean };
  readonly activeBackendId: string;
  readonly selectedBackendId?: string;
  readonly agents?: readonly AgentProfile[];
  readonly selectedAgentId?: string;
  readonly sessionRunning?: boolean;
  readonly connected?: boolean;
  readonly readOnly?: boolean;
  readonly testId?: string;
  readonly itemTestIdPrefix?: string;
  readonly onSelectBackend: (id: string) => void;
  readonly onSelectAgent?: (agent: AgentProfile) => void;
}

/** 复用的会话框底层智能体选择器（GlideMenu 浮层），供主对话 Composer 与编排画布节点配置框共享。 */
export function ComposerBackendPicker({
  backends,
  activeBackend,
  activeBackendId,
  selectedBackendId,
  agents = [],
  selectedAgentId,
  sessionRunning = false,
  connected = false,
  readOnly = false,
  testId = 'home-backend',
  itemTestIdPrefix = 'home-backend',
  onSelectBackend,
  onSelectAgent,
}: ComposerBackendPickerProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const currentBackendId = selectedBackendId ?? activeBackendId;
  const selectedAgent = selectedAgentId ? agents.find((a) => a.id === selectedAgentId) : undefined;
  const displayName = selectedAgent ? selectedAgent.name : activeBackend.name;
  const canOpen = (backends.length > 0 || agents.length > 0) && !readOnly;

  if (!canOpen) {
    return (
      <span
        className="toolbar-button home__chip flex h-ctl-xs items-center gap-1.5 rounded-control px-2 text-body-sm leading-4 font-medium text-ink-2 @max-[480px]/composer:gap-1 @max-[480px]/composer:px-1.5"
        data-testid={testId}
        title={displayName}
      >
        <BackendLogo backend={activeBackend} size="sm" />
        <span className="max-w-28 truncate leading-4 @max-[480px]/composer:hidden">{displayName}</span>
        {activeBackend.available === false ? (
          <span className="size-1.5 shrink-0 rounded-full bg-orange" title={t('backend.missing')} />
        ) : null}
      </span>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="toolbar-button home__chip flex h-ctl-xs items-center gap-1.5 rounded-control px-2 text-body-sm leading-4 font-medium text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink @max-[480px]/composer:gap-1 @max-[480px]/composer:px-1.5"
          data-testid={testId}
          title={t('home.switchBackend')}
        >
          <BackendLogo backend={activeBackend} size="sm" />
          <span className="max-w-28 truncate leading-4 @max-[480px]/composer:hidden">{displayName}</span>
          {activeBackend.available === false ? (
            <span className="size-1.5 shrink-0 rounded-full bg-orange" title={t('backend.missing')} />
          ) : null}
          <ChevronDownIcon className="-ml-0.5 size-3 shrink-0 text-ink-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        aria-label={t('home.switchBackend')}
        onOpenAutoFocus={focusActiveMenuRow}
        className="w-56 max-w-[calc(100vw-24px)] overflow-hidden rounded-xl p-1.5 shadow-overlay"
      >
        <ScrollArea className="max-h-[min(22rem,60dvh)]">
          <div role="menu">
            <GlideMenu className="flex flex-col gap-0.5" highlightClassName="inset-x-0 rounded-lg bg-hover/85">
              {backends.map((backend) => {
                const isSelected = !selectedAgentId && backend.id === currentBackendId;
                const isActive = backend.id === activeBackendId;
                const isRunning = Boolean(backend.running || (isActive && sessionRunning));
                const isWarm = Boolean(backend.alive || (isActive && connected));
                return (
                  <button
                    key={backend.id}
                    type="button"
                    role="menuitem"
                    data-menu-row
                    aria-current={isSelected ? 'true' : undefined}
                    data-testid={`${itemTestIdPrefix}-${backend.id}`}
                    onClick={() => {
                      setOpen(false);
                      onSelectBackend(backend.id);
                    }}
                    className={cn(
                      'menu-item relative z-10 flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body-sm leading-4 transition-colors duration-100',
                      isSelected
                        ? 'menu-item--active bg-field/80 font-medium text-ink group-data-[gliding=true]/glide-menu:bg-transparent'
                        : 'text-ink-2 hover:text-ink',
                    )}
                  >
                    <BackendLogo backend={backend} size="sm" />
                    <span className="min-w-0 flex-1 truncate leading-4">{backend.name}</span>
                    {isRunning ? (
                      <span
                        aria-hidden="true"
                        title={t('header.runtime.running', backend.name)}
                        className="size-1.5 shrink-0 animate-pulse rounded-full bg-brand"
                      />
                    ) : isWarm ? (
                      <span
                        aria-hidden="true"
                        title={t('header.runtime.idle', backend.name)}
                        className="size-1.5 shrink-0 rounded-full bg-green/80"
                      />
                    ) : null}
                    {isSelected ? <CheckIcon className="size-3.5 shrink-0 text-ink" strokeWidth={2} /> : null}
                  </button>
                );
              })}
              {agents.length > 0 && onSelectAgent ? (
                <>
                  <div className="my-1 border-t border-line/65 px-2 pt-1.5 text-micro font-medium text-ink-3">
                    {t('wb.canvas.draftAgentsGroup')}
                  </div>
                  {agents.map((agent) => {
                    const isSelected = selectedAgentId === agent.id;
                    return (
                      <button
                        key={`agent:${agent.id}`}
                        type="button"
                        role="menuitem"
                        data-menu-row
                        aria-current={isSelected ? 'true' : undefined}
                        data-testid={`${itemTestIdPrefix}-agent-${agent.id}`}
                        onClick={() => {
                          setOpen(false);
                          onSelectAgent(agent);
                        }}
                        className={cn(
                          'menu-item relative z-10 flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body-sm leading-4 transition-colors duration-100',
                          isSelected
                            ? 'menu-item--active bg-field/80 font-medium text-ink group-data-[gliding=true]/glide-menu:bg-transparent'
                            : 'text-ink-2 hover:text-ink',
                        )}
                      >
                        <BackendLogo backend={{ id: agent.backendId, name: agent.name }} size="sm" />
                        <span className="min-w-0 flex-1 truncate leading-4">{agent.name}</span>
                        {isSelected ? <CheckIcon className="size-3.5 shrink-0 text-ink" strokeWidth={2} /> : null}
                      </button>
                    );
                  })}
                </>
              ) : null}
            </GlideMenu>
          </div>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  );
}

const STEP_PERMISSION_PRESETS: readonly SubSessionPermissionPreset[] = [
  'read-only',
  'workspace-write',
  'danger-full-access',
];

export interface WorkflowStepComposerProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly backendId: string;
  readonly agentId?: string;
  readonly modelValue?: ModelPickerSelection | undefined;
  readonly modelOptions: readonly ModelOption[];
  readonly loadingModels?: boolean;
  readonly onRefreshModels?: () => void;
  readonly permission: SubSessionPermissionPreset;
  readonly onSelectBackend: (backendId: string) => void;
  readonly onSelectAgent?: (agent: AgentProfile) => void;
  readonly onSelectModel: (selection: {
    readonly provider: string;
    readonly model: string;
    readonly reasoningEffort?: string;
  }) => void;
  readonly onSelectPermission: (preset: SubSessionPermissionPreset) => void;
  readonly onRun?: () => void;
  readonly canRun?: boolean;
  readonly runLabel?: string;
  readonly runTitle?: string;
  readonly minEditorHeight?: number;
  readonly maxEditorHeight?: number;
  readonly fillHeight?: boolean;
  readonly topSlot?: ReactNode;
}

/**
 * 复用主对话 Composer 样式、@ 文件补全、/ 命令补全、底层智能体/模型/权限工具栏与流光边框，
 * 用于编排画布节点配置等嵌入式提示词编辑场景。
 */
export function WorkflowStepComposer({
  value,
  onChange,
  placeholder,
  ariaLabel,
  backendId,
  agentId,
  modelValue,
  modelOptions,
  loadingModels = false,
  onRefreshModels,
  permission,
  onSelectBackend,
  onSelectAgent,
  onSelectModel,
  onSelectPermission,
  onRun,
  canRun = false,
  runLabel,
  runTitle,
  minEditorHeight = 64,
  maxEditorHeight = 180,
  fillHeight = false,
  topSlot,
}: WorkflowStepComposerProps) {
  const t = useT();
  const backends = useView((s) => s.backends);
  const agents = useView((s) => s.workbench.agents);
  const session = useView((s) => s.session);
  const connected = useView((s) => s.connection === 'connected');
  const backendCommands = useView((s) => s.commands);
  const installedSkills = useView((s) => s.extensions.skills.items);
  const chatCommands = useView((s) => s.preferences.chatCommands);
  const candidates = useView((s) => s.fileCandidates);

  const ref = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(value.length);
  const [selected, setSelected] = useState(0);
  const [dismissedFor, setDismissedFor] = useState<string | undefined>();
  const [requestId, setRequestId] = useState(-1);
  const [composition, setComposition] = useState<CompositionState | undefined>(undefined);

  const skillNames = useMemo(
    () => collectSkillNames(backendCommands, installedSkills),
    [backendCommands, installedSkills],
  );
  const commands = useMemo<readonly CommandView[]>(() => {
    const custom: CommandView[] = (chatCommands ?? []).map((c) => ({
      name: c.name,
      description: c.description?.trim() || c.prompt.replace(/\s+/gu, ' ').trim(),
      source: 'custom',
      prompt: c.prompt,
    }));
    return [...backendCommands, ...custom];
  }, [backendCommands, chatCommands]);

  const highlightParts = useMemo(
    () => (value && value.length <= HIGHLIGHT_MAX_CHARS ? splitMentions(value, skillNames) : []),
    [value, skillNames],
  );
  const highlightSegments = useMemo(() => {
    const segments: { readonly part: (typeof highlightParts)[number]; readonly start: number }[] = [];
    let offset = 0;
    for (const part of highlightParts) {
      segments.push({ part, start: offset });
      offset += part.text.length;
    }
    return segments;
  }, [highlightParts]);
  const composingRange = useMemo(
    () => resolveCompositionRange(value, caret, composition),
    [value, caret, composition],
  );
  const showBackdrop = useMemo(
    () => highlightParts.some((part) => part.kind !== 'text'),
    [highlightParts],
  );

  const syncBackdropScroll = () => {
    const el = ref.current;
    const backdrop = backdropRef.current;
    if (!el || !backdrop) return;
    backdrop.scrollTop = el.scrollTop;
    backdrop.scrollLeft = el.scrollLeft;
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (fillHeight) {
      el.style.height = '100%';
      el.style.maxHeight = 'none';
      syncBackdropScroll();
      return;
    }
    const clampedMax = Math.max(minEditorHeight, maxEditorHeight);
    el.style.maxHeight = `${clampedMax}px`;
    if (exceedsMaxHeightFast(value, clampedMax)) {
      el.style.height = `${clampedMax}px`;
      syncBackdropScroll();
      return;
    }
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, minEditorHeight), clampedMax);
    el.style.height = `${nextHeight}px`;
    syncBackdropScroll();
  }, [value, minEditorHeight, maxEditorHeight, showBackdrop, fillHeight]);

  const trigger = dismissedFor === value ? undefined : triggerAt(value, caret);
  const fileQuery = trigger?.kind === 'file' ? trigger.token.query : undefined;

  useEffect(() => {
    if (fileQuery === undefined) return;
    const id = ++nextRequestId;
    setRequestId(id);
    const timer = setTimeout(() => {
      postToHost({ type: 'searchFiles', payload: { requestId: id, query: fileQuery } });
    }, SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [fileQuery]);

  const matchedCommands = useMemo(
    () => (trigger?.kind === 'command' ? matchCommands(commands, trigger.query) : []),
    [trigger?.kind, trigger?.kind === 'command' ? trigger.query : undefined, commands],
  );

  const items: CompletionItem[] = useMemo(() => {
    if (trigger?.kind === 'command') {
      return matchedCommands.map((c) => {
        const name = c.name.replace(/^\/+/u, '');
        return {
          key: `${c.source}:${c.name}`,
          icon: 'command',
          label: `/${name}`,
          ...(c.source === 'skill'
            ? { tag: 'skill' }
            : c.source === 'custom'
              ? { tag: t('settings.commands.badge') }
              : {}),
          ...(c.hint ? { hint: c.hint } : {}),
          detail: c.description,
        };
      });
    }
    if (trigger?.kind === 'file' && candidates.requestId >= 0) {
      return candidates.items.map((c) => {
        const slash = c.path.lastIndexOf('/');
        return {
          key: `${c.kind}:${c.path}`,
          icon: c.kind,
          label: slash >= 0 ? c.path.slice(slash + 1) : c.path,
          ...(slash >= 0 ? { detail: c.path.slice(0, slash) } : {}),
        };
      });
    }
    return [];
  }, [trigger?.kind, matchedCommands, candidates, t]);

  useEffect(() => setSelected(0), [items.length, trigger?.kind, fileQuery]);

  const complete =
    trigger?.kind === 'file'
      ? candidates.items.some((c) => c.kind === 'file' && c.path === trigger.token.query)
      : trigger?.kind === 'command' &&
        commands.some(
          (c) =>
            c.source !== 'custom' &&
            c.name.replace(/^\/+/u, '').toLowerCase() === trigger.query.toLowerCase(),
        );
  const menuOpen = trigger !== undefined && !complete && (items.length > 0 || trigger.kind === 'file');

  const replaceRange = (start: number, end: number, insertion: string) => {
    const next = value.slice(0, start) + insertion + value.slice(end);
    const position = start + insertion.length;
    onChange(next);
    setCaret(position);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(position, position);
    });
  };

  const accept = (index: number) => {
    if (!trigger) return;
    if (trigger.kind === 'command') {
      const command = matchedCommands[index];
      if (!command) return;
      replaceRange(
        0,
        caret,
        command.prompt !== undefined ? command.prompt : `/${command.name.replace(/^\/+/u, '')} `,
      );
      return;
    }
    const candidate = candidates.items[index];
    if (!candidate) return;
    const mention = formatFileMention(candidate, trigger.token.quoted);
    if (!mention) return;
    replaceRange(trigger.start, caret, candidate.kind === 'file' ? `${mention} ` : mention);
  };

  const insertTrigger = (symbol: '@' | '/') => {
    const el = ref.current;
    const pos = el?.selectionStart ?? value.length;
    const before = value.slice(0, pos);
    const after = value.slice(el?.selectionEnd ?? pos);
    const needsSpaceBefore = symbol === '@' && before.length > 0 && !/\s$/u.test(before);
    const nextText =
      symbol === '/' && before.trim().length === 0
        ? `/${after}`
        : `${before}${needsSpaceBefore ? ' ' : ''}${symbol}${after}`;
    const nextCaret =
      symbol === '/' && before.trim().length === 0
        ? 1
        : before.length + (needsSpaceBefore ? 1 : 0) + 1;
    setDismissedFor(undefined);
    onChange(nextText);
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      const target = ref.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (menuOpen && !composing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (items.length) {
          setSelected((selected + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
        }
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        if (items.length) {
          event.preventDefault();
          accept(selected);
          return;
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissedFor(value);
        return;
      }
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !composing && onRun && canRun) {
      event.preventDefault();
      onRun();
    }
  };

  const syncCaret = () => setCaret(ref.current?.selectionStart ?? 0);
  const currentBackend =
    backends.items.find((b) => b.id === backendId) ?? { id: backendId, name: backendId };
  const selectableBackends = useMemo(
    () => backends.items.filter((b) => b.available !== false || b.id === backendId),
    [backends.items, backendId],
  );

  return (
    <div
      className={cn('relative', fillHeight && 'flex min-h-0 flex-1 flex-col')}
      data-testid="canvas-draft-mini-composer"
    >
      {menuOpen && trigger ? (
        <Completion
          items={items}
          selected={selected}
          onSelect={accept}
          onHover={setSelected}
          label={trigger.kind === 'command' ? t('completion.commands') : t('completion.files')}
          {...(trigger.kind === 'file' ? { empty: t('completion.noFiles') } : {})}
          {...(trigger.kind === 'file' && requestId !== candidates.requestId
            ? { loading: t('completion.searching') }
            : {})}
        />
      ) : null}
      <div
        className={cn(
          'composer @container/composer surface-glass relative flex flex-col rounded-2xl border border-black/8 px-2.5 pt-2 pb-1.5 shadow-[var(--shadow-composer)] transition-[border-color,box-shadow,background-color] duration-150 dark:border-white/[0.07] dark:inset-shadow-[0_1px_rgb(255_255_255/4%)]',
          fillHeight && 'min-h-0 flex-1',
        )}
      >
        {topSlot}
        <div className={cn('composer__editor relative w-full', fillHeight && 'min-h-0 flex-1')}>
          {showBackdrop ? (
            <div
              ref={backdropRef}
              aria-hidden="true"
              className="composer__backdrop pointer-events-none absolute inset-0 overflow-y-auto overflow-x-hidden border-0 px-1.5 pt-1 pb-1 leading-[1.5] whitespace-pre-wrap break-words text-ink"
            >
              {highlightSegments.map(({ part, start }, index) =>
                part.kind === 'text' ? (
                  <Fragment key={index}>{renderSegmentWithComposing(part.text, start, composingRange)}</Fragment>
                ) : (
                  <span
                    key={index}
                    data-token={part.kind}
                    className={cn(
                      'composer__token',
                      part.kind === 'skill' ? 'composer__token--skill' : 'composer__token--mention',
                    )}
                  >
                    {renderSegmentWithComposing(part.text, start, composingRange)}
                  </span>
                ),
              )}
              {value.endsWith('\n') ? '\u200B' : null}
            </div>
          ) : null}
          <textarea
            ref={ref}
            data-testid="canvas-draft-step-role"
            className={cn(
              'composer__input relative z-[1] block w-full resize-none border-0 bg-transparent px-1.5 pt-1 pb-1 leading-[1.5] whitespace-pre-wrap break-words outline-none placeholder:truncate placeholder:text-ink-3',
              fillHeight && 'h-full overflow-y-auto',
              showBackdrop
                ? 'text-transparent caret-ink selection:bg-brand/25 selection:text-transparent'
                : 'text-ink',
            )}
            style={fillHeight ? undefined : { minHeight: `${minEditorHeight}px` }}
            value={value}
            spellCheck={value.length < SPELLCHECK_MAX_CHARS}
            onChange={(event) => {
              onChange(event.target.value);
              setCaret(event.target.selectionStart);
            }}
            onCompositionStart={(event) =>
              setComposition({ start: event.currentTarget.selectionStart ?? value.length, data: event.data ?? '' })
            }
            onCompositionUpdate={(event) => {
              const data = event.data ?? '';
              const sel = event.currentTarget.selectionStart ?? value.length;
              setComposition((prev) => ({
                start: prev?.start ?? Math.max(0, sel - data.length),
                data,
              }));
            }}
            onCompositionEnd={() => setComposition(undefined)}
            onBlur={() => setComposition(undefined)}
            onScroll={syncBackdropScroll}
            onSelect={syncCaret}
            onClick={syncCaret}
            onKeyDown={onKeyDown}
            placeholder={placeholder}
            rows={2}
            aria-label={ariaLabel}
            aria-autocomplete="list"
            aria-expanded={menuOpen}
          />
        </div>
        <div className="composer__toolbar flex min-w-0 items-center gap-1 pt-1.5 @max-[440px]/composer:gap-0.5 [&>*]:flex-none [&>.model-picker]:min-w-0 [&>.model-picker]:flex-[0_1_auto]">
          <AttachMenuButton
            mode="prompt"
            testId="canvas-draft-attach-btn"
            menuTestId="canvas-draft-attach-menu"
            onInsertTrigger={insertTrigger}
          />
          <ComposerBackendPicker
            backends={selectableBackends}
            activeBackend={currentBackend}
            activeBackendId={backends.active}
            selectedBackendId={backendId}
            agents={agents}
            {...(agentId ? { selectedAgentId: agentId } : {})}
            sessionRunning={session.running}
            connected={connected}
            testId="canvas-draft-step-backend"
            itemTestIdPrefix="canvas-draft-step-backend"
            onSelectBackend={onSelectBackend}
            {...(onSelectAgent ? { onSelectAgent } : {})}
          />
          <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-line/70 @max-[440px]/composer:hidden" />
          <div className="model-picker flex min-w-0 items-center gap-0.5">
            <ModelPicker
              disabled={false}
              hideChannelSwitcher
              loading={loadingModels}
              value={modelValue}
              options={modelOptions}
              placeholder={t('model.default')}
              testId="canvas-draft-step-model"
              onSelect={onSelectModel}
            />
            {!loadingModels && modelOptions.length === 0 && onRefreshModels ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                data-testid="canvas-draft-refresh-models"
                aria-label={t('wb.changes.refresh')}
                title={t('wb.changes.refresh')}
                className="text-ink-3 hover:text-ink"
                onClick={onRefreshModels}
              >
                <RefreshIcon className="size-3" />
              </Button>
            ) : null}
          </div>
          <span className="composer__spacer min-w-0 flex-1!" />
          <PermissionPicker
            disabled={false}
            value={permission}
            options={STEP_PERMISSION_PRESETS}
            testId="canvas-draft-step-permission"
            onSelect={(preset) => onSelectPermission(preset as SubSessionPermissionPreset)}
          />
          {onRun ? (
            <button
              type="button"
              data-testid="canvas-draft-run"
              className={cn(
                'send-button flex h-ctl-xs items-center justify-center gap-1 rounded-full px-2.5 transition-[background-color,color,box-shadow,transform,opacity] duration-150 enabled:active:scale-[0.94] disabled:cursor-default',
                canRun
                  ? 'bg-brand text-brand-foreground shadow-xs inset-shadow-[0_1px_rgb(255_255_255/16%)] hover:bg-brand/90'
                  : 'bg-field text-ink-3 shadow-hairline',
              )}
              disabled={!canRun}
              onClick={onRun}
              aria-label={runLabel ?? t('wb.canvas.draftRun')}
              title={runTitle ?? t('wb.canvas.draftRunTitle')}
            >
              <ArrowUpIcon className="size-3" strokeWidth={2.25} />
              <span className="text-caption leading-none font-medium @max-[380px]/composer:hidden">
                {runLabel ?? t('wb.canvas.draftRun')}
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
