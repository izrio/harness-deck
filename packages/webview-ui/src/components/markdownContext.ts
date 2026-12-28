import { createContext, useContext } from 'react';

/** 标识当前渲染的 Markdown 块是否仍处于流式增量输出阶段（仅末尾未完成块为 true）。 */
export const MarkdownStreamingContext = createContext(false);

export function useMarkdownStreaming(): boolean {
  return useContext(MarkdownStreamingContext);
}
