/** 右侧栏内置终端与内置浏览器控制交互消息。 */

import { z } from 'zod';
import { empty } from './primitives.ts';

export const terminalBrowserMessages = [
  /** 右侧栏内置终端会话管理（P1-4）。 */
  z.object({
    type: z.literal('terminalCreate'),
    payload: z.object({
      cwd: z.string().max(4_096).optional(),
      title: z.string().max(120).optional(),
      cols: z.number().int().min(20).max(400).optional(),
      rows: z.number().int().min(5).max(200).optional(),
    }),
  }),
  z.object({
    type: z.literal('terminalInput'),
    payload: z.object({ id: z.string().min(1).max(100), data: z.string().max(64_000) }),
  }),
  z.object({
    type: z.literal('terminalResize'),
    payload: z.object({
      id: z.string().min(1).max(100),
      cols: z.number().int().min(20).max(400),
      rows: z.number().int().min(5).max(200),
    }),
  }),
  z.object({ type: z.literal('terminalClose'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({ type: z.literal('terminalCloseAll'), payload: empty }),
  z.object({
    type: z.literal('terminalRename'),
    payload: z.object({ id: z.string().min(1).max(100), title: z.string().max(120) }),
  }),
  z.object({ type: z.literal('terminalRestart'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({ type: z.literal('terminalClear'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  z.object({ type: z.literal('terminalSelect'), payload: z.object({ id: z.string().min(1).max(100) }) }),
  /** 手动刷新多 worktree 活跃开发端口聚合视图（F7）。 */
  z.object({ type: z.literal('refreshPorts'), payload: empty }),
  /** 右侧栏内置浏览器控制与交互（支持多浏览器标签实例隔离 + CDP 实时画面 + AI MCP 连接）。 */
  z.object({
    type: z.literal('browserSelectTab'),
    payload: z.object({ tabId: z.string().min(1).max(120) }),
  }),
  z.object({
    type: z.literal('browserCloseTab'),
    payload: z.object({ tabId: z.string().min(1).max(120) }),
  }),
  z.object({
    type: z.literal('browserLaunch'),
    payload: z.object({
      tabId: z.string().min(1).max(120).optional(),
      url: z.string().max(4_096).optional(),
      cdpUrl: z.string().max(1_024).optional(),
      executablePath: z.string().max(1_024).optional(),
      width: z.number().int().min(320).max(2_560).optional(),
      height: z.number().int().min(240).max(2_000).optional(),
      deviceScaleFactor: z.number().min(1).max(3).optional(),
      disableScreencast: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('browserStop'),
    payload: z.object({ tabId: z.string().min(1).max(120).optional() }),
  }),
  z.object({
    type: z.literal('browserNavigate'),
    payload: z.object({
      tabId: z.string().min(1).max(120).optional(),
      url: z.string().min(1).max(4_096),
    }),
  }),
  z.object({ type: z.literal('browserBack'), payload: empty }),
  z.object({ type: z.literal('browserForward'), payload: empty }),
  z.object({ type: z.literal('browserReload'), payload: empty }),
  z.object({
    type: z.literal('browserResize'),
    payload: z.object({
      width: z.number().int().min(320).max(2_560),
      height: z.number().int().min(240).max(2_000),
      preset: z.enum(['responsive', 'desktop', 'tablet', 'mobile']).optional(),
      deviceScaleFactor: z.number().min(1).max(3).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserMouse'),
    payload: z.object({
      action: z.enum(['move', 'down', 'up', 'wheel']),
      x: z.number().min(0).max(10_000),
      y: z.number().min(0).max(10_000),
      button: z.enum(['left', 'middle', 'right', 'none']).optional(),
      buttons: z.number().int().min(0).max(63).optional(),
      clickCount: z.number().int().min(1).max(3).optional(),
      deltaX: z.number().min(-5_000).max(5_000).optional(),
      deltaY: z.number().min(-5_000).max(5_000).optional(),
      modifiers: z.number().int().min(0).max(15).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserKey'),
    payload: z.object({
      action: z.enum(['down', 'up', 'char']),
      key: z.string().max(64),
      code: z.string().max(64).optional(),
      text: z.string().max(256).optional(),
      modifiers: z.number().int().min(0).max(15).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserSetAiEnabled'),
    payload: z.object({ enabled: z.boolean() }),
  }),
  z.object({ type: z.literal('browserClearConsole'), payload: empty }),
  z.object({
    type: z.literal('browserRequestFrame'),
    payload: z.object({ tabId: z.string().min(1).max(120).optional() }),
  }),
  z.object({
    type: z.literal('browserFrameAck'),
    payload: z.object({
      timestamp: z.number().nonnegative().optional(),
    }),
  }),
  z.object({
    type: z.literal('browserInspectAt'),
    payload: z.object({
      x: z.number().min(0).max(10_000),
      y: z.number().min(0).max(10_000),
      select: z.boolean().optional(),
      intent: z.enum(['inspect', 'annotate']).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserSelectElement'),
    payload: z.object({
      selector: z.string().min(1).max(2_048),
      scrollIntoView: z.boolean().optional(),
      implicit: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('browserClearSelection'),
    payload: z.object({}),
  }),
  z.object({
    type: z.literal('browserEditElementStyle'),
    payload: z.object({
      selector: z.string().min(1).max(2_048),
      property: z.string().min(1).max(128),
      value: z.string().max(1_024),
    }),
  }),
  z.object({
    type: z.literal('browserGetDomChildren'),
    payload: z.object({
      selector: z.string().min(1).max(2_048),
    }),
  }),
  z.object({
    type: z.literal('browserHoverElement'),
    payload: z.object({
      selector: z.string().max(2_048).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserDeleteElement'),
    payload: z.object({
      selector: z.string().min(1).max(2_048),
    }),
  }),
  z.object({
    type: z.literal('browserSearchDom'),
    payload: z.object({
      query: z.string().min(1).max(512),
    }),
  }),
  z.object({
    type: z.literal('browserFindInPage'),
    payload: z.object({
      query: z.string().max(512),
      caseSensitive: z.boolean().optional(),
      direction: z.enum(['next', 'prev']).optional(),
      clear: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('browserCaptureElementScreenshot'),
    payload: z.object({
      requestId: z.string().min(1).max(128),
      rect: z.object({
        x: z.number().finite(),
        y: z.number().finite(),
        width: z.number().finite().positive(),
        height: z.number().finite().positive(),
      }),
    }),
  }),
  z.object({
    type: z.literal('browserEvalConsole'),
    payload: z.object({
      expression: z.string().min(1).max(8_192),
      selectedSelector: z.string().min(1).max(2_048).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserGetConsoleObject'),
    payload: z.object({
      requestId: z.string().min(1).max(128),
      objectId: z.string().min(1).max(512),
    }),
  }),
  z.object({
    type: z.literal('browserConsoleComplete'),
    payload: z.object({
      requestId: z.string().min(1).max(128),
      expression: z.string().max(4_096),
      selectedSelector: z.string().min(1).max(2_048).optional(),
    }),
  }),
  z.object({
    type: z.literal('browserSetConsoleOptions'),
    payload: z.object({
      preserveLog: z.boolean(),
    }),
  }),
  z.object({ type: z.literal('browserClearNetwork'), payload: empty }),
  z.object({
    type: z.literal('browserGetNetworkBody'),
    payload: z.object({
      requestId: z.string().min(1).max(256),
    }),
  }),
  z.object({
    type: z.literal('browserClipboard'),
    payload: z.object({
      action: z.enum(['copy', 'cut', 'paste', 'selectAll']),
      text: z.string().max(500_000).optional(),
    }),
  }),
  /** Chrome 扩展接管桥接控制消息（P1-4）。 */
  z.object({
    type: z.literal('setChromeRelayEnabled'),
    payload: z.object({ enabled: z.boolean() }),
  }),
  z.object({ type: z.literal('regenerateChromeRelayToken'), payload: empty }),
  z.object({ type: z.literal('openChromeExtensionFolder'), payload: empty }),
] as const;
