/**
 * 应用内全局命令面板（P1-6，Cmd/Ctrl+K）：
 * 基于官方 shadcn/ui `CommandDialog` 组合，覆盖跨 IDE（VS Code / JetBrains / Mobile Web / Electron Desktop）
 * 的高频快捷操作：新建会话/Worktree、切换右侧栏（文件/Git/终端）、切换会话、打开设置与主题快捷切换。
 */
import type { ThemePreset } from '@harness-deck/shared';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command';
import { useT, type MessageKey } from '../i18n.ts';
import { canBackendCompact } from '../lib/contextCompact.ts';
import {
  openSettingsPage,
  setActiveModule,
  setAppearanceLocal,
  setRightPanelOpen,
  setRightPanelTab,
  useView,
} from '../store.ts';
import type { ThemeMode } from '../theme.ts';
import { postToHost } from '../vscode.ts';
import {
  CalendarIcon,
  CollapseAllIcon,
  FilesIcon,
  GitBranchIcon,
  GlobeIcon,
  LayersIcon,
  LayoutDashboardIcon,
  MonitorIcon,
  MoonIcon,
  PaletteIcon,
  PlusIcon,
  RefreshIcon,
  SettingsIcon,
  StoreIcon,
  SunIcon,
  TerminalIcon,
  UsersIcon,
  WorkflowIcon,
} from './icons.tsx';

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onNewWorktree: () => void;
}

const PRESETS: readonly ThemePreset[] = ['default', 'grove', 'ocean', 'ember', 'iris'];

export function CommandPalette(props: CommandPaletteProps) {
  if (!props.open) return null;
  return <CommandPaletteInner {...props} />;
}

function CommandPaletteInner({ open, onOpenChange, onNewWorktree }: CommandPaletteProps) {
  const t = useT();
  const sessions = useView((s) => s.sessions);
  const session = useView((s) => s.session);
  const activeBackend = useView((s) => s.backends.items.find((b) => b.id === s.backends.active));
  const commands = useView((s) => s.commands);
  const appearance = useView((s) => s.appearance);
  const remoteReadOnly = useView((s) => s.clientSurface === 'mobile-web' && s.clientScope === 'read-only');
  const canCompactNow =
    !remoteReadOnly &&
    !session.subagentOf &&
    Boolean(session.id) &&
    !session.running &&
    !session.compacting &&
    canBackendCompact(activeBackend, commands);

  const run = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  const switchTheme = (theme: ThemeMode) => {
    setAppearanceLocal({ ...appearance, theme });
    postToHost({ type: 'setAppearance', payload: { theme } });
  };

  const switchPreset = (preset: ThemePreset) => {
    setAppearanceLocal({ ...appearance, preset });
    postToHost({ type: 'setAppearance', payload: { preset } });
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('cmdPalette.trigger')}
      description={t('cmdPalette.placeholder')}
      showCloseButton={false}
      className="dialog-glass max-w-[520px] rounded-2xl border p-0 shadow-overlay [&_[data-slot=command]]:bg-transparent [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-micro [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wider [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:text-ink-4 [&_[cmdk-item]]:rounded-lg [&_[cmdk-item]]:px-2.5 [&_[cmdk-item]]:py-2 [&_[cmdk-item]]:text-body-sm"
    >
      <CommandInput placeholder={t('cmdPalette.placeholder')} data-testid="command-palette-input" />
      <CommandList className="max-h-[340px] p-1">
        <CommandEmpty>{t('cmdPalette.empty')}</CommandEmpty>

        <CommandGroup heading={t('cmdPalette.groupActions')}>
          {!remoteReadOnly ? (
            <>
              <CommandItem
                onSelect={() =>
                  run(() => {
                    setActiveModule('sessions');
                    postToHost({ type: 'newSession', payload: {} });
                  })
                }
              >
                <PlusIcon className="size-3.5" />
                <span>{t('header.new')}</span>
              </CommandItem>
              <CommandItem onSelect={() => run(onNewWorktree)}>
                <GitBranchIcon className="size-3.5" />
                <span>{t('wb.sessions.worktreeSession')}</span>
              </CommandItem>
              {canCompactNow ? (
                <CommandItem
                  data-testid="command-palette-compact"
                  onSelect={() =>
                    run(() => {
                      setActiveModule('sessions');
                      postToHost({ type: 'compactSession', payload: {} });
                    })
                  }
                >
                  <CollapseAllIcon className="size-3.5" />
                  <span>{t('context.compact.paletteLabel')}</span>
                </CommandItem>
              ) : null}
            </>
          ) : null}
          <CommandItem
            onSelect={() =>
              run(() => {
                postToHost({ type: 'refreshSourceControl', payload: {} });
                setRightPanelTab('git');
                setRightPanelOpen(true);
              })
            }
          >
            <RefreshIcon className="size-3.5" />
            <span>{t('wb.changes.refresh')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => openSettingsPage())}>
            <SettingsIcon className="size-3.5" />
            <span>{t('cmdPalette.openSettings')}</span>
          </CommandItem>
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading={t('cmdPalette.groupPanels')}>
          <CommandItem onSelect={() => run(() => setActiveModule('overview'))}>
            <LayoutDashboardIcon className="size-3.5" />
            <span>{t('wb.nav.overview')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => setActiveModule('artifacts'))}>
            <LayersIcon className="size-3.5" />
            <span>{t('wb.nav.artifacts')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => setActiveModule('schedules'))}>
            <CalendarIcon className="size-3.5" />
            <span>{t('wb.nav.schedules')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => setActiveModule('marketplace'))}>
            <StoreIcon className="size-3.5" />
            <span>{t('wb.nav.marketplace')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => setActiveModule('agents'))}>
            <UsersIcon className="size-3.5" />
            <span>{t('wb.nav.agents')}</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              run(() => {
                setRightPanelTab('files');
                setRightPanelOpen(true);
              })
            }
          >
            <FilesIcon className="size-3.5" />
            <span>{t('cmdPalette.openFiles')}</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              run(() => {
                setRightPanelTab('git');
                setRightPanelOpen(true);
              })
            }
          >
            <GitBranchIcon className="size-3.5" />
            <span>{t('cmdPalette.openGit')}</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              run(() => {
                setRightPanelTab('terminal');
                setRightPanelOpen(true);
              })
            }
          >
            <TerminalIcon className="size-3.5" />
            <span>{t('cmdPalette.openTerminal')}</span>
            <CommandShortcut>Ctrl+J</CommandShortcut>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              run(() => {
                setRightPanelTab('browser');
                setRightPanelOpen(true);
              })
            }
          >
            <GlobeIcon className="size-3.5" />
            <span>{t('cmdPalette.openBrowser')}</span>
          </CommandItem>
          <CommandItem
            onSelect={() =>
              run(() => {
                setRightPanelTab('canvas');
                setRightPanelOpen(true);
              })
            }
          >
            <WorkflowIcon className="size-3.5" />
            <span>{t('cmdPalette.openCanvas')}</span>
          </CommandItem>
        </CommandGroup>

        {sessions.length > 0 ? (
          <>
            <CommandSeparator />
            <CommandGroup heading={t('cmdPalette.groupSessions')}>
              {sessions.slice(0, 12).map((session) => (
                <CommandItem
                  key={session.id}
                  onSelect={() =>
                    run(() => {
                      setActiveModule('sessions');
                      postToHost({ type: 'switchSession', payload: { sessionId: session.id } });
                    })
                  }
                >
                  <span className="truncate">{session.title}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </>
        ) : null}

        <CommandSeparator />

        <CommandGroup heading={t('cmdPalette.groupTheme')}>
          <CommandItem onSelect={() => run(() => switchTheme('light'))}>
            <SunIcon className="size-3.5" />
            <span>{t('settings.appearance.theme.light')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => switchTheme('dark'))}>
            <MoonIcon className="size-3.5" />
            <span>{t('settings.appearance.theme.dark')}</span>
          </CommandItem>
          <CommandItem onSelect={() => run(() => switchTheme('system'))}>
            <MonitorIcon className="size-3.5" />
            <span>{t('settings.appearance.theme.system')}</span>
          </CommandItem>
          {PRESETS.map((preset) => (
            <CommandItem key={preset} onSelect={() => run(() => switchPreset(preset))}>
              <PaletteIcon className="size-3.5" />
              <span>
                {t('settings.appearance.preset')} · {t(`settings.appearance.preset.${preset}` as MessageKey)}
              </span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
      <div
        aria-hidden="true"
        className="flex items-center justify-between gap-3 border-t border-line/60 bg-inset/45 px-3 py-1.5 text-micro text-ink-4"
      >
        <div className="flex items-center gap-3">
          <span className="inline-flex items-center gap-1">
            <kbd className="font-mono text-ink-3">↑↓</kbd>
            <span>{t('cmdPalette.hintNavigate')}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="font-mono text-ink-3">↵</kbd>
            <span>{t('cmdPalette.hintRun')}</span>
          </span>
        </div>
        <span className="inline-flex items-center gap-1">
          <kbd className="font-mono text-ink-3">Esc</kbd>
          <span>{t('cmdPalette.hintClose')}</span>
        </span>
      </div>
    </CommandDialog>
  );
}
