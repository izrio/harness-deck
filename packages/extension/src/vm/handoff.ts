/**
 * 跨底层上下文交接（Context Handoff）与会话分叉的纯提示词组装工具。
 * 统一抽取源底层、工作区、截至目标回合的改动文件列表（authoredPaths）与精简对话脉络，
 * 使不同底层（如 Claude → DeepSeek / Codex / Pi）能无缝接力。
 */
import type { Item, TurnView } from '@harness-deck/shared';

export interface ContextHandoffInput {
  readonly items: readonly Item[];
  readonly turns?: readonly TurnView[];
  readonly cutoffTurns: number;
  readonly sourceBackendName?: string;
  readonly targetBackendName?: string;
  readonly workspacePath?: string;
  readonly note?: string;
  readonly isCrossBackend?: boolean;
}

export interface ContextHandoffResult {
  readonly contextBlock: string;
  readonly prompt: string;
  readonly authoredPaths: readonly string[];
  readonly includedTurns: number;
}

export function buildContextHandoffPrompt(input: ContextHandoffInput): ContextHandoffResult {
  const cutoff = Math.max(0, Math.floor(input.cutoffTurns));
  const transcriptParts: string[] = [];
  let seenTurns = 0;

  for (const item of input.items) {
    if (item.kind === 'user' && item.pending !== 'queued' && !item.queue) {
      seenTurns += 1;
      if (seenTurns > cutoff) break;
      const text = item.text.trim();
      if (text) {
        transcriptParts.push(`User (Turn ${seenTurns}):\n${text.slice(0, 2_000)}`);
      }
    } else if (item.kind === 'assistant' && seenTurns >= 1 && seenTurns <= cutoff && item.markdown) {
      const md = item.markdown.trim();
      if (md) {
        transcriptParts.push(`Assistant (Turn ${seenTurns}):\n${md.slice(0, 2_500)}`);
      }
    }
  }

  const pathSet = new Set<string>();
  for (const turn of input.turns ?? []) {
    if (turn.seq > cutoff) break;
    for (const p of turn.authoredPaths) {
      const clean = p.trim();
      if (clean) pathSet.add(clean);
    }
  }
  const authoredPaths = [...pathSet].slice(0, 40);

  const note = input.note?.trim();
  const isHandoff = Boolean(input.isCrossBackend || note);
  const headerLines: string[] = [];

  if (isHandoff) {
    headerLines.push(
      `[Context Handoff · Turns 1–${Math.min(seenTurns, cutoff)}]`,
    );
    if (input.sourceBackendName) {
      headerLines.push(
        input.targetBackendName && input.targetBackendName !== input.sourceBackendName
          ? `Source Agent: ${input.sourceBackendName} → Target Agent: ${input.targetBackendName}`
          : `Source Agent: ${input.sourceBackendName}`,
      );
    }
    if (input.workspacePath) {
      headerLines.push(`Workspace: ${input.workspacePath}`);
    }
    if (authoredPaths.length > 0) {
      headerLines.push(`Modified Files (${authoredPaths.length}):`);
      for (const p of authoredPaths) {
        headerLines.push(`- ${p}`);
      }
    }
  } else if (transcriptParts.length > 0) {
    headerLines.push(`[Forked conversation context up to turn ${cutoff}]`);
    if (authoredPaths.length > 0) {
      headerLines.push(`Modified Files: ${authoredPaths.join(', ')}`);
    }
  }

  const sections: string[] = [];
  if (headerLines.length > 0) {
    sections.push(headerLines.join('\n'));
  }
  if (transcriptParts.length > 0) {
    sections.push(transcriptParts.join('\n\n---\n\n'));
  }

  const contextBlock = sections.length > 0 ? `${sections.join('\n\n')}\n\n---\n\n` : '';
  const tailInstruction = note
    ? note
    : contextBlock
      ? isHandoff
        ? 'Please review the handed-off context and modified files above, briefly confirm your understanding, and tell me how you recommend proceeding (or wait for my next instruction).'
        : 'Please acknowledge the forked context above concisely and wait for my next instruction.'
      : 'Continuing from forked session.';

  return {
    contextBlock,
    prompt: `${contextBlock}${tailInstruction}`,
    authoredPaths,
    includedTurns: Math.min(seenTurns, cutoff),
  };
}
