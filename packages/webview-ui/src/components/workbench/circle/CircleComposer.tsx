/**
 * 协作圈智能悬浮输入框：
 * - 保留既有 `circle-*` data-testid 与 `surface-glass` 外观，兼容现有 Webview 测试
 * - 输入 `@` 按光标前缀实时过滤成员 AI 与已启用云端 Bot，支持键盘上下选择 / Enter / Tab 插入
 * - 输入 `/` 或点击 Playbooks 按钮展开 5 个协作模板，自动匹配可用的 `@handle` 预填结构化提示词
 * - 多仓场景下可携带 `repoKey` 定向派单
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ChangeEvent, type SyntheticEvent } from 'react';
import type { CircleBotView, CircleMemberView, CircleMemberOnlineStatus } from '@harness-deck/shared';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useT, type Translate } from '../../../i18n.ts';
import { cn } from '../../../lib/utils.ts';
import { GitBranchIcon, SendIcon, SparklesIcon } from '../../icons.tsx';
import { CircleAvatar } from './CircleAvatar.tsx';

type TextKey = Parameters<Translate>[0];

export interface CircleComposerProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSend: (content: string, repoKey?: string) => void;
  readonly members: readonly CircleMemberView[];
  readonly bots: readonly CircleBotView[];
  readonly repoKeys: readonly string[];
  readonly quickMentionHandles: readonly string[];
  readonly onInsertQuickMention: (handle: string) => void;
  readonly selectedRepoKey?: string;
  readonly onSelectRepoKey: (repoKey: string | undefined) => void;
}

interface MentionOption {
  readonly kind: 'member' | 'bot';
  readonly handle: string;
  readonly displayName: string;
  readonly avatar?: string;
  readonly onlineStatus?: CircleMemberOnlineStatus;
  readonly trustLevel?: string;
}

interface PlaybookItem {
  readonly command: string;
  readonly titleKey: TextKey;
  readonly descKey: TextKey;
  readonly preferredHandles: readonly string[];
  readonly fallbackMemberAi?: boolean;
}

const PLAYBOOKS: readonly PlaybookItem[] = [
  {
    command: '/contract-check',
    titleKey: 'circle.playbook.contractCheck',
    descKey: 'circle.playbook.contractCheckDesc',
    preferredHandles: ['api-contract-guard'],
  },
  {
    command: '/code-review',
    titleKey: 'circle.playbook.codeReview',
    descKey: 'circle.playbook.codeReviewDesc',
    preferredHandles: ['daily-code-scan'],
  },
  {
    command: '/ci-rescue',
    titleKey: 'circle.playbook.ciRescue',
    descKey: 'circle.playbook.ciRescueDesc',
    preferredHandles: ['ci-red-rescue'],
  },
  {
    command: '/handoff',
    titleKey: 'circle.playbook.handoff',
    descKey: 'circle.playbook.handoffDesc',
    preferredHandles: [],
    fallbackMemberAi: true,
  },
  {
    command: '/retro',
    titleKey: 'circle.playbook.retro',
    descKey: 'circle.playbook.retroDesc',
    preferredHandles: ['nightly-retro'],
  },
];

const AUTO_REPO = '__auto__';
const MENTION_TOKEN = /(?:^|\s)@([a-zA-Z0-9_.-]*)$/u;

function resolveCaret(el: HTMLTextAreaElement): number {
  // 非聚焦状态下的程序化 change（如测试）不会移动光标，按末尾处理以触发 @ 补全
  if (document.activeElement !== el && el.selectionStart === 0 && el.value.length > 0) {
    return el.value.length;
  }
  return el.selectionStart ?? el.value.length;
}

function focusWithCaret(el: HTMLTextAreaElement | null, caret: number): void {
  if (!el) return;
  el.focus();
  el.setSelectionRange(caret, caret);
}

const ONLINE_DOT_CLASS: Readonly<Record<CircleMemberOnlineStatus, string>> = {
  online: 'bg-green',
  dnd: 'bg-orange',
  offline: 'bg-field ring-1 ring-line',
};

export function CircleComposer({
  value,
  onChange,
  onSend,
  members,
  bots,
  repoKeys,
  quickMentionHandles,
  onInsertQuickMention,
  selectedRepoKey,
  onSelectRepoKey,
}: CircleComposerProps) {
  const t = useT();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [caret, setCaret] = useState(value.length);
  const [activeIndex, setActiveIndex] = useState(0);
  const [dismissed, setDismissed] = useState<{ readonly value: string; readonly caret: number } | undefined>();
  const [playbookMenuForced, setPlaybookMenuForced] = useState(false);

  const safeCaret = Math.min(Math.max(caret, 0), value.length);
  const beforeCaret = value.slice(0, safeCaret);
  const mentionMatch = MENTION_TOKEN.exec(beforeCaret);
  const mentionQuery = mentionMatch?.[1];
  const mentionStart = mentionMatch && mentionQuery !== undefined ? safeCaret - mentionQuery.length - 1 : undefined;

  const trimmed = value.trim();
  const slashQuery =
    !value.includes('\n') && /^\/[a-z0-9-]*$/iu.test(trimmed) ? trimmed.slice(1) : undefined;
  const isDismissed = dismissed?.value === value && dismissed.caret === safeCaret;
  const menuMode = !isDismissed
    ? mentionStart !== undefined
      ? 'mention'
      : slashQuery !== undefined || playbookMenuForced
        ? 'playbook'
        : undefined
    : undefined;

  const mentionOptions = useMemo(() => {
    const byHandle = new Map<string, MentionOption>();
    for (const member of members) {
      byHandle.set(member.handle.toLowerCase(), {
        kind: 'member',
        handle: member.handle,
        displayName: member.displayName,
        ...(member.avatar ? { avatar: member.avatar } : {}),
        onlineStatus: member.onlineStatus,
        trustLevel: member.trustLevel,
      });
    }
    for (const bot of bots) {
      if (!bot.enabled) continue;
      byHandle.set(bot.handle.toLowerCase(), {
        kind: 'bot',
        handle: bot.handle,
        displayName: bot.name,
      });
    }
    return [...byHandle.values()];
  }, [members, bots]);

  const availableHandles = useMemo(() => {
    const handles = new Set<string>();
    for (const member of members) handles.add(member.handle.toLowerCase());
    for (const bot of bots) if (bot.enabled) handles.add(bot.handle.toLowerCase());
    return handles;
  }, [members, bots]);

  const filteredMentions = useMemo(() => {
    const query = mentionQuery?.toLowerCase() ?? '';
    return mentionOptions
      .filter(
        (option) =>
          !query ||
          option.handle.toLowerCase().includes(query) ||
          option.displayName.toLowerCase().includes(query),
      )
      .slice(0, 8);
  }, [mentionOptions, mentionQuery]);

  const filteredPlaybooks = useMemo(() => {
    const query = (playbookMenuForced ? '' : slashQuery ?? '').toLowerCase();
    if (!query) return PLAYBOOKS;
    return PLAYBOOKS.filter(
      (playbook) =>
        playbook.command.slice(1).includes(query) ||
        t(playbook.titleKey).toLowerCase().includes(query) ||
        t(playbook.descKey).toLowerCase().includes(query),
    );
  }, [playbookMenuForced, slashQuery, t]);

  const menuCount = menuMode === 'mention' ? filteredMentions.length : menuMode === 'playbook' ? filteredPlaybooks.length : 0;
  const selectedIndex = Math.min(activeIndex, Math.max(0, menuCount - 1));

  useEffect(() => {
    setActiveIndex(0);
  }, [menuMode, mentionQuery, slashQuery, playbookMenuForced]);

  const resolveDefaultHandle = (playbook: PlaybookItem): string | undefined => {
    for (const candidate of playbook.preferredHandles) {
      if (availableHandles.has(candidate.toLowerCase())) return candidate;
    }
    if (playbook.fallbackMemberAi) {
      return members.find((member) => member.handle.toLowerCase().endsWith('-ai'))?.handle;
    }
    return undefined;
  };

  const insertMention = (option: MentionOption): void => {
    if (mentionStart === undefined) return;
    const next = `${value.slice(0, mentionStart)}@${option.handle} ${value.slice(safeCaret)}`;
    const nextCaret = mentionStart + option.handle.length + 2;
    onChange(next);
    setCaret(nextCaret);
    setDismissed(undefined);
    setPlaybookMenuForced(false);
    queueMicrotask(() => focusWithCaret(textareaRef.current, nextCaret));
  };

  const applyPlaybook = (playbook: PlaybookItem): void => {
    const handle = resolveDefaultHandle(playbook);
    const lines = [
      `${handle ? `@${handle} ` : ''}${playbook.command}`,
      `${t(playbook.titleKey)}：${t(playbook.descKey)}`,
      ...(selectedRepoKey ? [`repo: ${selectedRepoKey}`] : []),
    ];
    const next = lines.join('\n');
    onChange(next);
    setCaret(next.length);
    setDismissed(undefined);
    setPlaybookMenuForced(false);
    queueMicrotask(() => focusWithCaret(textareaRef.current, next.length));
  };

  const submit = (): void => {
    const content = value.trim();
    if (!content) return;
    onSend(content, selectedRepoKey);
  };

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    onChange(event.target.value);
    setCaret(resolveCaret(event.target));
    setDismissed(undefined);
    setPlaybookMenuForced(false);
  };

  const handleSelect = (event: SyntheticEvent<HTMLTextAreaElement>): void => {
    setCaret(event.currentTarget.selectionStart ?? event.currentTarget.value.length);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // CJK IME 组合输入期间不要拦截 Enter（确认候选词）或方向键，避免误发送/误选菜单。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (menuMode && menuCount > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setActiveIndex((index) => (index + 1) % menuCount);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setActiveIndex((index) => (index - 1 + menuCount) % menuCount);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (menuMode === 'mention') {
          const option = filteredMentions[selectedIndex];
          if (option) insertMention(option);
        } else {
          const playbook = filteredPlaybooks[selectedIndex];
          if (playbook) applyPlaybook(playbook);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed({ value, caret: safeCaret });
        setPlaybookMenuForced(false);
        return;
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div
      data-testid="circle-floating-composer"
      className="composer surface-glass relative flex flex-col gap-1.5 rounded-2xl border border-line/55 px-3 py-2 shadow-[var(--shadow-composer)] transition-[border-color,box-shadow] duration-150"
    >
      {menuMode ? (
        <div
          data-testid={menuMode === 'mention' ? 'circle-mention-menu' : 'circle-playbook-menu'}
          role="listbox"
          className="absolute inset-x-0 bottom-full z-20 mb-1.5 overflow-hidden rounded-xl bg-surface/95 ring-1 ring-inset ring-line/55 backdrop-blur-md"
        >
          <div className="border-b border-line/55 px-2.5 py-1.5 text-micro font-medium text-ink-3">
            {t(menuMode === 'mention' ? 'circle.composer.mentionSection' : 'circle.composer.playbookSection')}
          </div>
          <div className="max-h-60 overflow-auto p-1">
            {menuMode === 'mention'
              ? filteredMentions.map((option, index) => (
                  <button
                    key={option.handle}
                    type="button"
                    role="option"
                    aria-selected={index === selectedIndex}
                    data-testid={`circle-mention-option-${option.handle}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => insertMention(option)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors',
                      index === selectedIndex ? 'bg-accent-tint/50' : 'hover:bg-field/70',
                    )}
                  >
                    <span className="relative inline-flex shrink-0">
                      <CircleAvatar
                        name={option.displayName}
                        handle={option.handle}
                        {...(option.avatar ? { avatar: option.avatar } : {})}
                        kind={
                          option.kind === 'bot'
                            ? 'cloud_bot'
                            : option.handle.toLowerCase().endsWith('-ai')
                              ? 'local_ai'
                              : 'human'
                        }
                        size="xs"
                      />
                      {option.onlineStatus ? (
                        <span
                          aria-label={option.onlineStatus}
                          className={cn(
                            'absolute -right-0.5 -bottom-0.5 size-2 rounded-full ring-1 ring-surface',
                            ONLINE_DOT_CLASS[option.onlineStatus],
                          )}
                        />
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-caption font-medium text-ink">
                        {option.displayName}
                      </span>
                      <span className="block truncate font-mono text-micro text-ink-3">
                        @{option.handle}
                      </span>
                    </span>
                    <span className="shrink-0 rounded-md bg-field/85 px-1.5 py-0.5 text-micro text-ink-2">
                      {option.kind === 'bot' ? 'Bot' : option.trustLevel}
                    </span>
                  </button>
                ))
              : filteredPlaybooks.map((playbook, index) => (
                  <button
                    key={playbook.command}
                    type="button"
                    role="option"
                    aria-selected={index === selectedIndex}
                    data-testid={`circle-playbook-option-${playbook.command.slice(1)}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => applyPlaybook(playbook)}
                    className={cn(
                      'flex w-full flex-col gap-0.5 rounded-lg px-2.5 py-1.5 text-left transition-colors',
                      index === selectedIndex ? 'bg-accent-tint/50' : 'hover:bg-field/70',
                    )}
                  >
                    <span className="truncate text-caption font-medium text-ink">
                      <span className="mr-1.5 font-mono text-brand">{playbook.command}</span>
                      {t(playbook.titleKey)}
                    </span>
                    <span className="truncate text-micro text-ink-3">{t(playbook.descKey)}</span>
                  </button>
                ))}
            {menuCount === 0 ? (
              <div className="px-2.5 py-2 text-micro text-ink-3">{t('circle.composer.hint')}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      {quickMentionHandles.length > 0 ? (
        <div
          data-testid="circle-quick-mentions"
          className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {quickMentionHandles.map((handle) => (
            <Button
              key={handle}
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => onInsertQuickMention(handle)}
              className="shrink-0 rounded-lg bg-field/85 px-2 text-micro font-normal text-ink-2 ring-1 ring-inset ring-line/50 hover:bg-field dark:bg-inset/85"
            >
              @{handle}
            </Button>
          ))}
        </div>
      ) : null}

      <Textarea
        ref={textareaRef}
        rows={1}
        data-testid="circle-composer-input"
        value={value}
        onChange={handleChange}
        onSelect={handleSelect}
        onClick={handleSelect}
        onKeyDown={handleKeyDown}
        placeholder={t('circle.composer.placeholder')}
        className="min-h-[2rem] max-h-40 resize-none border-0 bg-transparent px-1 py-1.5 text-body-sm shadow-none focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent"
      />

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          {repoKeys.length > 0 ? (
            <Select
              value={selectedRepoKey ?? AUTO_REPO}
              onValueChange={(next) => onSelectRepoKey(next === AUTO_REPO ? undefined : next)}
            >
              <SelectTrigger
                size="xs"
                data-testid="circle-composer-repo-select"
                className="max-w-36 border-line/55 bg-field/55 text-ink-2 dark:bg-inset/55"
              >
                <GitBranchIcon className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
                <SelectValue placeholder={t('circle.composer.repoAuto')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={AUTO_REPO}>{t('circle.composer.repoAuto')}</SelectItem>
                {repoKeys.map((repoKey) => (
                  <SelectItem key={repoKey} value={repoKey}>
                    {repoKey}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="circle-composer-playbook-btn"
            aria-expanded={menuMode === 'playbook'}
            onClick={() => {
              setPlaybookMenuForced((prev) => !prev);
              setDismissed(undefined);
            }}
            className="text-ink-2"
          >
            <SparklesIcon className="size-3" />
            <span>{t('circle.composer.playbookBtn')}</span>
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <span className="hidden text-micro text-ink-3 sm:inline">{t('circle.composer.hint')}</span>
          <Button
            type="button"
            variant="default"
            size="icon-xs"
            disabled={!value.trim()}
            data-testid="circle-composer-send"
            aria-label={t('circle.composer.send')}
            title={t('circle.composer.send')}
            onClick={submit}
            className="shrink-0 rounded-lg"
          >
            <SendIcon className="size-3" />
          </Button>
        </div>
      </div>
    </div>
  );
}
