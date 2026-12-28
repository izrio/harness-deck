/**
 * Black-box HTTP contract suite for Halo's local control plane (`ControlPlaneServer`).
 *
 * Verifies bearer token authorization enforcement, webhook signature pass-through,
 * JSON response shape contracts for core routes (`/v1/status`, `/v1/worktrees`,
 * `/v1/sessions`, `/v1/terminals`, `/v1/browser/*`, `/v1/hooks/git`), and error status
 * codes (400 / 401 / 404 / 405).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ControlPlaneServer, type ControlPlaneHandlers } from '../../src/cli/controlPlaneServer.ts';
import { assertShape, httpRequest } from './contractClient.ts';

function createContractHandlers(): ControlPlaneHandlers {
  const fakePngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

  return {
    getStatus: () => ({ running: true, activeBackend: 'claude', ports: [5173] }),
    listWorktrees: () => [{ path: '/repo', branch: 'main', portOffset: 0 }],
    createWorktree: (input) => ({ path: input.path ?? '/repo-wt', branch: input.branch ?? 'feat/contract' }),
    removeWorktree: (input) => ({ removed: true, path: input.path, force: Boolean(input.force) }),
    listSessions: () => [{ id: 'sess-1', title: 'Contract session', active: true }],
    createSession: (input) => ({ id: 'sess-2', backendId: input.backendId ?? 'claude' }),
    sendSessionMessage: (id, input) => ({ sent: true, id, length: input.text.length }),
    listTerminals: () => [{ id: 'term-1', title: 'dev' }],
    sendTerminalInput: (id, input) => ({ sent: true, id, appendNewline: Boolean(input.appendNewline) }),
    openBrowser: (input) => ({ opened: true, url: input.url, tabId: input.tabId ?? 'browser' }),
    screenshotBrowser: (input) => ({ tabId: input.tabId ?? 'browser', base64: fakePngBase64, written: false }),
    dispatchWebhook: (ruleId, input) => ({
      ok: true,
      accepted: true,
      triggeredRules: [ruleId],
      authenticatedByBearer: input.authenticatedByBearer,
    }),
    dispatchGitHook: () => ({ matched: 1, triggeredRuleIds: ['gh-contract'], skippedRuleIds: [] }),
  };
}

describe('ControlPlane black-box contract suite', () => {
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (disposers.length > 0) {
      await disposers.pop()!();
    }
  });

  async function startServer() {
    const server = new ControlPlaneServer(createContractHandlers(), {
      bindHost: '127.0.0.1',
      port: 0,
      hostKind: 'contract-test',
      skipDiscovery: true,
    });
    const discovery = await server.start();
    disposers.push(() => server.dispose());
    return discovery;
  }

  it('rejects unauthenticated and wrong-token requests with 401 envelope contract', async () => {
    const { url } = await startServer();

    const protectedPaths: Array<[string, string]> = [
      ['GET', '/v1/status'],
      ['GET', '/v1/worktrees'],
      ['GET', '/v1/sessions'],
      ['GET', '/v1/terminals'],
      ['POST', '/v1/browser/open'],
      ['POST', '/v1/browser/screenshot'],
      ['POST', '/v1/hooks/git'],
    ];

    for (const [method, path] of protectedPaths) {
      const unauth = await httpRequest(method, `${url}${path}`);
      expect(unauth.status).toBe(401);
      assertShape(unauth.json, { ok: 'boolean', error: 'string' });
      expect((unauth.json as { ok: boolean }).ok).toBe(false);

      const badToken = await httpRequest(method, `${url}${path}`, {
        headers: { Authorization: 'Bearer invalid-token' },
      });
      expect(badToken.status).toBe(401);
      assertShape(badToken.json, { ok: 'boolean', error: 'string' });
    }

    // Webhook without bearer or signature header is also rejected
    const unauthHook = await httpRequest('POST', `${url}/v1/webhooks/rule-1`, {
      body: { event: 'push' },
    });
    expect(unauthHook.status).toBe(401);
    assertShape(unauthHook.json, { ok: 'boolean', error: 'string' });
  });

  it('matches JSON response shape contracts for all core routes with valid Bearer token', async () => {
    const { url, token } = await startServer();
    const auth = { Authorization: `Bearer ${token}` };

    // /v1/status
    const status = await httpRequest('GET', `${url}/v1/status`, { headers: auth });
    expect(status.status).toBe(200);
    assertShape(status.json, {
      ok: 'boolean',
      data: {
        running: 'boolean',
        activeBackend: 'string',
        ports: ['arrayOf', 'number'],
      },
    });

    // /v1/worktrees GET / POST / DELETE
    const wtList = await httpRequest('GET', `${url}/v1/worktrees`, { headers: auth });
    expect(wtList.status).toBe(200);
    assertShape(wtList.json, {
      ok: 'boolean',
      data: ['arrayOf', { path: 'string', branch: 'string', portOffset: 'number' }],
    });

    const wtCreate = await httpRequest('POST', `${url}/v1/worktrees`, {
      headers: auth,
      body: { branch: 'feat/contract-wt' },
    });
    expect(wtCreate.status).toBe(200);
    assertShape(wtCreate.json, { ok: 'boolean', data: { path: 'string', branch: 'string' } });

    const wtDelete = await httpRequest('DELETE', `${url}/v1/worktrees`, {
      headers: auth,
      body: { path: '/repo-wt', force: true },
    });
    expect(wtDelete.status).toBe(200);
    assertShape(wtDelete.json, {
      ok: 'boolean',
      data: { removed: 'boolean', path: 'string', force: 'boolean' },
    });

    // /v1/sessions GET / POST / send
    const sessList = await httpRequest('GET', `${url}/v1/sessions`, { headers: auth });
    expect(sessList.status).toBe(200);
    assertShape(sessList.json, {
      ok: 'boolean',
      data: ['arrayOf', { id: 'string', title: 'string', active: 'boolean' }],
    });

    const sessCreate = await httpRequest('POST', `${url}/v1/sessions`, {
      headers: auth,
      body: { backendId: 'claude', prompt: 'hello' },
    });
    expect(sessCreate.status).toBe(200);
    assertShape(sessCreate.json, { ok: 'boolean', data: { id: 'string', backendId: 'string' } });

    const sessSend = await httpRequest('POST', `${url}/v1/sessions/sess-1/send`, {
      headers: auth,
      body: { text: 'ping' },
    });
    expect(sessSend.status).toBe(200);
    assertShape(sessSend.json, {
      ok: 'boolean',
      data: { sent: 'boolean', id: 'string', length: 'number' },
    });

    // /v1/terminals GET / send
    const termList = await httpRequest('GET', `${url}/v1/terminals`, { headers: auth });
    expect(termList.status).toBe(200);
    assertShape(termList.json, {
      ok: 'boolean',
      data: ['arrayOf', { id: 'string', title: 'string' }],
    });

    const termSend = await httpRequest('POST', `${url}/v1/terminals/term-1/send`, {
      headers: auth,
      body: { data: 'echo ok', appendNewline: true },
    });
    expect(termSend.status).toBe(200);
    assertShape(termSend.json, {
      ok: 'boolean',
      data: { sent: 'boolean', id: 'string', appendNewline: 'boolean' },
    });

    // /v1/browser/open & screenshot
    const bOpen = await httpRequest('POST', `${url}/v1/browser/open`, {
      headers: auth,
      body: { url: 'http://127.0.0.1:5173' },
    });
    expect(bOpen.status).toBe(200);
    assertShape(bOpen.json, {
      ok: 'boolean',
      data: { opened: 'boolean', url: 'string', tabId: 'string' },
    });

    const bShot = await httpRequest('POST', `${url}/v1/browser/screenshot`, {
      headers: auth,
      body: { tabId: 'browser' },
    });
    expect(bShot.status).toBe(200);
    assertShape(bShot.json, {
      ok: 'boolean',
      data: { tabId: 'string', base64: 'string', written: 'boolean' },
    });

    // /v1/hooks/git
    const gitHook = await httpRequest('POST', `${url}/v1/hooks/git`, {
      headers: auth,
      body: { hookEvent: 'post-commit', branch: 'main' },
    });
    expect(gitHook.status).toBe(200);
    assertShape(gitHook.json, {
      ok: 'boolean',
      data: {
        matched: 'number',
        triggeredRuleIds: ['arrayOf', 'string'],
        skippedRuleIds: ['arrayOf', 'string'],
      },
    });

    // /v1/webhooks/:ruleId with HMAC signature header (no bearer)
    const webhook = await httpRequest('POST', `${url}/v1/webhooks/ci-rule`, {
      headers: { 'X-Hub-Signature-256': 'sha256=deadbeef' },
      body: { action: 'completed' },
    });
    expect(webhook.status).toBe(200);
    assertShape(webhook.json, {
      ok: 'boolean',
      data: {
        ok: 'boolean',
        accepted: 'boolean',
        triggeredRules: ['arrayOf', 'string'],
        authenticatedByBearer: 'boolean',
      },
    });
    expect((webhook.json as { data: { authenticatedByBearer: boolean } }).data.authenticatedByBearer).toBe(false);
  });

  it('returns consistent 400 / 404 / 405 JSON error envelopes', async () => {
    const { url, token } = await startServer();
    const auth = { Authorization: `Bearer ${token}` };

    const notFound = await httpRequest('GET', `${url}/v1/does-not-exist`, { headers: auth });
    expect(notFound.status).toBe(404);
    assertShape(notFound.json, { ok: 'boolean', error: 'string' });

    const rootNotFound = await httpRequest('GET', `${url}/health`);
    expect(rootNotFound.status).toBe(404);
    assertShape(rootNotFound.json, { ok: 'boolean', error: 'string' });

    const methodNotAllowed = await httpRequest('POST', `${url}/v1/status`, { headers: auth });
    expect(methodNotAllowed.status).toBe(405);
    assertShape(methodNotAllowed.json, { ok: 'boolean', error: 'string' });

    const badJson = await httpRequest('POST', `${url}/v1/sessions`, {
      headers: { ...auth, 'content-type': 'application/json' },
      body: '{not-valid-json',
    });
    expect(badJson.status).toBe(400);
    assertShape(badJson.json, { ok: 'boolean', error: 'string' });

    const missingField = await httpRequest('POST', `${url}/v1/sessions/sess-1/send`, {
      headers: auth,
      body: {},
    });
    expect(missingField.status).toBe(400);
    assertShape(missingField.json, { ok: 'boolean', error: 'string' });

    const badHookEvent = await httpRequest('POST', `${url}/v1/hooks/git`, {
      headers: auth,
      body: { hookEvent: 'invalid-event' },
    });
    expect(badHookEvent.status).toBe(400);
    assertShape(badHookEvent.json, { ok: 'boolean', error: 'string' });
  });
});
