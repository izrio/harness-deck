import { describe, expect, it } from 'vitest';
import {
  discoverMcpOAuthMetadata,
  McpOAuthStore,
  parseWwwAuthenticateHeader,
  refreshMcpOAuthToken,
  startMcpLoopbackOAuth,
} from '../src/extensions/mcpOAuth.ts';
import { probeMcpServer } from '../src/extensions/mcpProber.ts';
import type { SecretStore } from '../src/host/HostPlatform.ts';
import type { FetchLike } from '../src/providers/proxyFetch.ts';

function memorySecrets(): SecretStore {
  const map = new Map<string, string>();
  return {
    get: async (k) => map.get(k),
    store: async (k, v) => {
      map.set(k, v);
    },
    delete: async (k) => {
      map.delete(k);
    },
    onDidChange: () => () => {},
  };
}

describe('mcpOAuth', () => {
  it('parses WWW-Authenticate Bearer header with resource_metadata and scope', () => {
    const parsed = parseWwwAuthenticateHeader(
      'Bearer realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/v1", scope="read write"',
    );
    expect(parsed).toEqual({
      scheme: 'Bearer',
      realm: 'mcp',
      resourceMetadata: 'https://mcp.example.com/.well-known/oauth-protected-resource/v1',
      scope: 'read write',
    });
  });

  it('discovers OAuth endpoints via RFC 9728 and RFC 8414', async () => {
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
            scopes_supported: ['mcp:tools', 'mcp:read'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'https://auth.example.com/oauth/authorize',
            token_endpoint: 'https://auth.example.com/oauth/token',
            registration_endpoint: 'https://auth.example.com/oauth/register',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const meta = await discoverMcpOAuthMetadata({
      serverUrl: 'https://mcp.example.com/mcp',
      fetchImpl: fetchMock,
    });
    expect(meta).toEqual({
      resource: 'https://mcp.example.com/mcp',
      authorizationServer: 'https://auth.example.com',
      authorizationEndpoint: 'https://auth.example.com/oauth/authorize',
      tokenEndpoint: 'https://auth.example.com/oauth/token',
      registrationEndpoint: 'https://auth.example.com/oauth/register',
      scope: 'mcp:tools mcp:read',
    });
  });

  it('completes loopback OAuth 2.1 flow with DCR + PKCE + state verification', async () => {
    let seenTokenBody = '';
    const fetchMock: FetchLike = async (input, init) => {
      const url = String(input);
      if (url.includes('/.well-known/oauth-protected-resource')) {
        return new Response(
          JSON.stringify({
            resource: 'https://mcp.example.com/mcp',
            authorization_servers: ['https://auth.example.com'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
            registration_endpoint: 'https://auth.example.com/register',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://auth.example.com/register') {
        return new Response(JSON.stringify({ client_id: 'dcr-client-123' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === 'https://auth.example.com/token') {
        seenTokenBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            access_token: 'tok-access-xyz',
            refresh_token: 'tok-refresh-abc',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'mcp:tools',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const handle = startMcpLoopbackOAuth({
      serverName: 'Example MCP',
      serverUrl: 'https://mcp.example.com/mcp',
      fetchImpl: fetchMock,
      onPhase: (phase, authUrl) => {
        if (phase === 'waiting_browser' && authUrl) {
          const parsed = new URL(authUrl);
          const redirectUri = parsed.searchParams.get('redirect_uri')!;
          const state = parsed.searchParams.get('state')!;
          expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
          expect(parsed.searchParams.get('client_id')).toBe('dcr-client-123');
          void fetch(`${redirectUri}?code=auth-code-999&state=${encodeURIComponent(state)}`);
        }
      },
    });

    const token = await handle.promise;
    expect(token.accessToken).toBe('tok-access-xyz');
    expect(token.refreshToken).toBe('tok-refresh-abc');
    expect(token.clientId).toBe('dcr-client-123');
    expect(seenTokenBody).toContain('grant_type=authorization_code');
    expect(seenTokenBody).toContain('code=auth-code-999');
    expect(seenTokenBody).toContain('code_verifier=');
  });

  it('refreshes expiring token and injects Authorization header via McpOAuthStore', async () => {
    const secrets = memorySecrets();
    const store = new McpOAuthStore(secrets);
    await store.save('linear', {
      accessToken: 'old-token',
      tokenType: 'Bearer',
      refreshToken: 'ref-1',
      expiresAt: Date.now() - 1_000,
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'cid-1',
      resource: 'https://mcp.example.com',
      updatedAt: Date.now() - 10_000,
    });

    const fetchMock: FetchLike = async () =>
      new Response(
        JSON.stringify({ access_token: 'fresh-token', expires_in: 3600 }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const refreshed = await refreshMcpOAuthToken({
      record: (await store.get('linear'))!,
      fetchImpl: fetchMock,
    });
    expect(refreshed?.accessToken).toBe('fresh-token');

    const [augmented] = await store.applyToServers(
      [
        {
          id: 'linear',
          name: 'linear',
          transport: 'http',
          url: 'https://mcp.example.com',
          enabled: true,
          agents: ['claude'],
        },
      ],
      fetchMock,
    );
    expect(augmented?.headers?.Authorization).toBe('Bearer fresh-token');
  });

  it('returns auth_required with authChallenge when mcpProber encounters HTTP 401', async () => {
    const fetchMock: FetchLike = async () =>
      new Response('Unauthorized', {
        status: 401,
        headers: {
          'WWW-Authenticate': 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"',
        },
      });
    const status = await probeMcpServer(
      {
        id: 'linear',
        name: 'linear',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        enabled: true,
        agents: ['claude'],
      },
      { fetchImpl: fetchMock },
    );
    expect(status.status).toBe('auth_required');
    expect(status.authChallenge).toContain('resource_metadata=');
  });

  it('rejects unsafe non-HTTPS OAuth endpoints and overrides stale explicit Authorization headers', async () => {
    const evilFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'vscode://evil.ext/exec',
            token_endpoint: 'https://auth.example.com/token',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    await expect(
      discoverMcpOAuthMetadata({
        serverUrl: 'https://mcp.example.com/mcp',
        fetchImpl: evilFetch,
      }),
    ).rejects.toThrow(/Unsafe OAuth authorization_endpoint URL protocol/u);

    await expect(
      discoverMcpOAuthMetadata({
        serverUrl: 'http://insecure.example.com/mcp',
        fetchImpl: evilFetch,
      }),
    ).rejects.toThrow(/Unsafe OAuth server URL protocol/u);

    const secrets = memorySecrets();
    const store = new McpOAuthStore(secrets);
    await store.save('linear', {
      accessToken: 'oauth-fresh',
      tokenType: 'Bearer',
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'cid-1',
      resource: 'https://mcp.example.com',
      updatedAt: Date.now(),
    });
    const [augmented] = await store.applyToServers(
      [
        {
          id: 'linear',
          name: 'linear',
          transport: 'http',
          url: 'https://mcp.example.com',
          headers: { authorization: 'Bearer stale-manual-token', 'X-Custom': '1' },
          enabled: true,
          agents: ['claude'],
        },
      ],
      evilFetch,
    );
    expect(augmented?.headers).toEqual({
      'X-Custom': '1',
      Authorization: 'Bearer oauth-fresh',
    });
  });

  it('keeps loopback OAuth server alive after invalid state callback (HTTP 400)', async () => {
    let authUrl = '';
    const fetchMock: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes('/.well-known/oauth-authorization-server')) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'https://auth.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://auth.example.com/token') {
        return new Response(
          JSON.stringify({ access_token: 'tok-ok', token_type: 'Bearer' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    let notifyUrl: ((u: string) => void) | undefined;
    const urlReady = new Promise<string>((resolve) => {
      notifyUrl = resolve;
    });
    const handle = startMcpLoopbackOAuth({
      serverName: 'Test MCP',
      serverUrl: 'https://mcp.example.com/mcp',
      clientId: 'cid-test',
      fetchImpl: fetchMock,
      onPhase: (phase, u) => {
        if (phase === 'waiting_browser' && u) {
          authUrl = u;
          notifyUrl?.(u);
        }
      },
    });
    await urlReady;
    const parsed = new URL(authUrl);
    const redirectUri = parsed.searchParams.get('redirect_uri')!;
    const realState = parsed.searchParams.get('state')!;

    // 1. 伪造/错误 state 的回调返回 400，但不能终止正在进行的授权流程
    const badRes = await fetch(`${redirectUri}?code=bad&state=wrong-state`);
    expect(badRes.status).toBe(400);

    // 2. 随后正确 state 的回调仍能正常完成授权
    const okRes = await fetch(`${redirectUri}?code=good-code&state=${encodeURIComponent(realState)}`);
    expect(okRes.status).toBe(200);
    const token = await handle.promise;
    expect(token.accessToken).toBe('tok-ok');
  });
});
