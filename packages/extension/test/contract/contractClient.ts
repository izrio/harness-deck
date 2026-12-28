/**
 * Zero-dependency black-box HTTP, SSE, and JSON shape assertion helpers for contract tests.
 *
 * Uses `node:http` / `node:https` directly so contract tests can control arbitrary request
 * headers (including `Host` for multi-tenant subdomain routing tests) without fetch restrictions.
 */
import { request as nodeHttpRequest } from 'node:http';
import { request as nodeHttpsRequest } from 'node:https';

export interface ContractHttpOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Buffer | Record<string, unknown> | readonly unknown[];
  readonly timeoutMs?: number;
}

export interface ContractHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly json: unknown;
}

export interface SseEvent {
  readonly event?: string;
  readonly data: string;
  readonly json?: unknown;
}

export interface CollectedSseResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly events: readonly SseEvent[];
  readonly raw: string;
}

export type PrimitiveSchema =
  | 'string'
  | 'number'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null'
  | 'any';

export type ShapeSchema =
  | PrimitiveSchema
  | `${PrimitiveSchema}|${string}`
  | readonly ['arrayOf', ShapeSchema]
  | { readonly [key: string]: ShapeSchema };

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function encodeBody(
  body: ContractHttpOptions['body'],
  headers: Record<string, string>,
): Buffer | undefined {
  if (body === undefined) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
  if (!hasContentType) {
    headers['content-type'] = 'application/json';
  }
  return Buffer.from(JSON.stringify(body), 'utf8');
}

export function httpRequest(
  method: string,
  url: string,
  options: ContractHttpOptions = {},
): Promise<ContractHttpResponse> {
  const parsed = new URL(url);
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const payload = encodeBody(options.body, headers);
  if (payload !== undefined) {
    const hasLength = Object.keys(headers).some((k) => k.toLowerCase() === 'content-length');
    if (!hasLength) {
      headers['content-length'] = String(payload.byteLength);
    }
  }
  const requestFn = parsed.protocol === 'https:' ? nodeHttpsRequest : nodeHttpRequest;

  return new Promise<ContractHttpResponse>((resolve, reject) => {
    const req = requestFn(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: method.toUpperCase(),
        headers,
        timeout: options.timeoutMs ?? 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json: tryParseJson(text),
          });
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Contract HTTP request timed out: ${method} ${url}`));
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

export function parseSseEvents(raw: string): SseEvent[] {
  const normalized = raw.replace(/\r\n/gu, '\n');
  const blocks = normalized.split('\n\n');
  const events: SseEvent[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName: string | undefined;
    const dataLines: string[] = [];

    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        const value = line.slice('data:'.length);
        dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
      }
    }

    if (eventName === undefined && dataLines.length === 0) continue;
    const data = dataLines.join('\n');
    const json = data && data !== '[DONE]' ? tryParseJson(data) : undefined;
    events.push({
      ...(eventName !== undefined ? { event: eventName } : {}),
      data,
      ...(json !== undefined ? { json } : {}),
    });
  }

  return events;
}

export async function collectSseEvents(
  url: string,
  init: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: ContractHttpOptions['body'];
    readonly timeoutMs?: number;
  } = {},
): Promise<CollectedSseResponse> {
  const headers: Record<string, string> = {
    accept: 'text/event-stream',
    ...(init.headers ?? {}),
  };
  const resp = await httpRequest(init.method ?? 'POST', url, {
    headers,
    body: init.body,
    timeoutMs: init.timeoutMs,
  });
  return {
    status: resp.status,
    headers: resp.headers,
    events: parseSseEvents(resp.text),
    raw: resp.text,
  };
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesPrimitive(value: unknown, kind: string): boolean {
  switch (kind) {
    case 'any':
      return true;
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      throw new Error(`assertShape: unknown schema type "${kind}"`);
  }
}

/**
 * Validates `value` against a structural JSON contract schema, throwing an Error
 * that pinpoints the exact failing field path (e.g. `$.data[0].branch`).
 */
export function assertShape(value: unknown, schema: ShapeSchema, path = '$'): void {
  if (typeof schema === 'string') {
    const alternatives = schema.split('|').map((part) => part.trim());
    if (alternatives.some((alt) => matchesPrimitive(value, alt))) {
      return;
    }
    throw new Error(`${path}: expected ${schema}, got ${describeType(value)}`);
  }

  if (Array.isArray(schema)) {
    const [marker, itemSchema] = schema;
    if (marker !== 'arrayOf') {
      throw new Error(`${path}: unsupported tuple schema "${String(marker)}"`);
    }
    if (!Array.isArray(value)) {
      throw new Error(`${path}: expected array, got ${describeType(value)}`);
    }
    for (let i = 0; i < value.length; i += 1) {
      assertShape(value[i], itemSchema, `${path}[${i}]`);
    }
    return;
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${path}: expected object, got ${describeType(value)}`);
  }

  const record = value as Record<string, unknown>;
  const objSchema = schema as Readonly<Record<string, ShapeSchema>>;
  for (const [rawKey, fieldSchema] of Object.entries(objSchema)) {
    const optional = rawKey.endsWith('?');
    const key = optional ? rawKey.slice(0, -1) : rawKey;
    const hasKey = Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;
    if (!hasKey) {
      if (optional) continue;
      throw new Error(`${path}.${key}: missing required field (expected ${formatSchema(fieldSchema)})`);
    }
    assertShape(record[key], fieldSchema, `${path}.${key}`);
  }
}

function formatSchema(schema: ShapeSchema): string {
  if (typeof schema === 'string') return schema;
  if (Array.isArray(schema)) return `arrayOf(${formatSchema(schema[1])})`;
  return 'object';
}
