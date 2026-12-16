/**
 * 从第三方服务商的 `/models`（或 `/v1/models`）端点实时拉取与解析模型列表。
 */
import { formatTokenLimit, type ProviderModelItem } from '@harness-deck/shared';
import { createProxyAwareFetch, type FetchLike } from './proxyFetch.ts';

export type FetchImpl = FetchLike;

export interface FetchModelsParams {
  readonly apiKey?: string;
  readonly anthropicUrl?: string;
  readonly openaiChatUrl?: string;
  readonly openaiResponsesUrl?: string;
  readonly fetchImpl?: FetchImpl;
  readonly timeoutMs?: number;
}

/**
 * 从服务商的 `/models`（或 `/v1/models`）端点实时拉取模型列表。
 */
export async function fetchRemoteProviderModels(params: FetchModelsParams): Promise<ProviderModelItem[]> {
  const fetchFn = params.fetchImpl ?? createProxyAwareFetch();
  const candidates: { base: string; isAnthropic: boolean }[] = [];
  if (params.openaiChatUrl?.trim()) candidates.push({ base: params.openaiChatUrl.trim(), isAnthropic: false });
  if (params.openaiResponsesUrl?.trim()) {
    candidates.push({ base: params.openaiResponsesUrl.trim(), isAnthropic: false });
  }
  if (params.anthropicUrl?.trim()) candidates.push({ base: params.anthropicUrl.trim(), isAnthropic: true });

  if (candidates.length === 0) {
    throw new Error('Missing endpoint URL');
  }

  const key = params.apiKey?.trim();
  const urlsToTry: { url: string; headers: Record<string, string> }[] = [];
  const seenUrls = new Set<string>();

  for (const { base, isAnthropic } of candidates) {
    const clean = base.replace(/\/+$/u, '');
    const paths = /\/v\d+$/iu.test(clean) ? [`${clean}/models`] : [`${clean}/v1/models`, `${clean}/models`];
    for (const url of paths) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      const parsed = new URL(url);
      const headers: Record<string, string> = { accept: 'application/json' };
      if (isAnthropic) {
        headers['anthropic-version'] = '2023-06-01';
      }
      if (key) {
        if (isAnthropic) {
          headers['x-api-key'] = key;
          if (parsed.hostname !== 'api.anthropic.com') {
            headers['authorization'] = `Bearer ${key}`;
          }
        } else {
          headers['authorization'] = `Bearer ${key}`;
        }
      }
      urlsToTry.push({ url, headers });
    }
  }

  let lastError = 'HTTP request failed';
  for (const attempt of urlsToTry) {
    try {
      const res = await fetchFn(attempt.url, {
        method: 'GET',
        headers: attempt.headers,
        signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status} (${attempt.url})`;
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      const json = (await res.json()) as unknown;
      const parsedModels = extractModelsFromJson(json);
      if (parsedModels.length > 0) return parsedModels;
      lastError = 'No models returned by endpoint';
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(lastError);
}

export function extractModelsFromJson(raw: unknown): ProviderModelItem[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as { data?: unknown; models?: unknown };
  const arr = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : Array.isArray(raw)
        ? raw
        : [];
  const seen = new Set<string>();
  const out: ProviderModelItem[] = [];

  for (const item of arr) {
    if (typeof item === 'string' && item.trim()) {
      const id = item.trim();
      if (!seen.has(id)) {
        seen.add(id);
        out.push({ id });
      }
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, unknown>;
    const rawId = typeof m.id === 'string' ? m.id : typeof m.name === 'string' ? m.name : '';
    const id = rawId.trim().replace(/^models\//u, '');
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const displayName =
      typeof m.display_name === 'string' && m.display_name.trim()
        ? m.display_name.trim()
        : typeof m.name === 'string' && m.name.trim() && m.name.trim() !== id
          ? m.name.trim()
          : undefined;

    const rawCtx =
      typeof m.context_length === 'number'
        ? m.context_length
        : typeof m.context_window === 'number'
          ? m.context_window
          : typeof m.input_token_limit === 'number'
            ? m.input_token_limit
            : undefined;
    const rawMaxOut =
      typeof m.max_output_tokens === 'number'
        ? m.max_output_tokens
        : typeof m.max_completion_tokens === 'number'
          ? m.max_completion_tokens
          : typeof m.output_token_limit === 'number'
            ? m.output_token_limit
            : undefined;

    const ctxStr = formatTokenLimit(rawCtx);
    const maxOutStr = formatTokenLimit(rawMaxOut);
    const modalities = Array.isArray(m.input_modalities)
      ? m.input_modalities
      : Array.isArray((m.architecture as { input_modalities?: unknown } | undefined)?.input_modalities)
        ? (m.architecture as { input_modalities: unknown[] }).input_modalities
        : [];
    const vision =
      m.vision === true ||
      m.supports_vision === true ||
      modalities.some((mod) => typeof mod === 'string' && /image|vision/iu.test(mod));

    out.push({
      id,
      ...(displayName ? { name: displayName } : {}),
      ...(ctxStr ? { contextWindow: ctxStr } : {}),
      ...(maxOutStr ? { maxOutputTokens: maxOutStr } : {}),
      ...(vision ? { vision: true } : {}),
    });
  }
  return out;
}
