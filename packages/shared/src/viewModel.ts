/**
 * 界面视图模型。由 Extension Host 从底层（dsh 或 ACP 代理）及宿主状态投影得到，Webview 只负责渲染。
 * 这里的类型是插件自己的，不直接暴露任何底层的原始事件结构（docs/DESIGN.md D8）。
 */

export type { ImageMediaType, WorkbenchModule } from './limits.ts';
export type * from './viewModel/common.ts';
export type * from './viewModel/chat.ts';
export type * from './viewModel/backends.ts';
export type * from './viewModel/providers.ts';
export type * from './viewModel/settings.ts';
export type * from './viewModel/extensions.ts';
export type * from './viewModel/sourceControl.ts';
export type * from './viewModel/workbench.ts';
export type * from './viewModel/orchestration.ts';
export type * from './viewModel/remote.ts';
export type * from './viewModel/remoteStorage.ts';
export type * from './viewModel/browser.ts';
export type * from './viewModel/plugins.ts';
export type * from './viewModel/ports.ts';
export type * from './viewModel/circle.ts';
export type * from './viewModel/memory.ts';
