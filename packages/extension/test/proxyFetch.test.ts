import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  createProxyAwareFetch,
  createProxyAwareWebSocket,
  describeFetchError,
  matchesWindowsProxyOverride,
  parseProcNetRouteGateway,
  parseWindowsInternetSettingsProxy,
  resetWslWindowsProxyCache,
  selectWindowsSystemProxyUrl,
} from '../src/providers/proxyFetch.ts';

function listenServer(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  if ('closeAllConnections' in server && typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('proxyFetch（WSL2 容错、压缩解压、重定向与错误展开）', () => {
  const servers: net.Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await closeServer(s);
    }
  });

  it('parseProcNetRouteGateway 正确解析小端十六进制默认网关 IPv4', () => {
    const sample = [
      'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t01A01BAC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t00A01BAC\t00000000\t0001\t0\t0\t0\t00F0FFFF\t0\t0\t0',
    ].join('\n');
    expect(parseProcNetRouteGateway(sample)).toBe('172.27.160.1');
    expect(parseProcNetRouteGateway('Iface\tDestination\tGateway\n')).toBeUndefined();
  });

  it('describeFetchError 展开嵌套 cause 与 AggregateError 详情', () => {
    const inner = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' });
    const wrapped = new TypeError('fetch failed', { cause: inner });
    expect(describeFetchError(wrapped)).toBe('fetch failed (connect ECONNREFUSED 127.0.0.1:7890)');

    const agg = new AggregateError(
      [
        Object.assign(new Error('2606:4700::1'), { code: 'ENETUNREACH' }),
        Object.assign(new Error('1.1.1.1'), { code: 'ETIMEDOUT' }),
      ],
      '',
    );
    const wrappedAgg = new TypeError('fetch failed', { cause: agg });
    expect(describeFetchError(wrappedAgg)).toContain('ENETUNREACH');
    expect(describeFetchError(wrappedAgg)).toContain('ETIMEDOUT');
  });

  it('通过 HTTP 代理自动解压 gzip 与 brotli 响应并跟随 302 重定向', async () => {
    const proxy = http.createServer((req, res) => {
      const target = req.url ?? '';
      if (target.endsWith('/redirect')) {
        res.writeHead(302, { Location: 'http://market.example.test/final-gzip' });
        res.end();
        return;
      }
      if (target.endsWith('/final-gzip')) {
        const body = zlib.gzipSync(Buffer.from(JSON.stringify({ ok: true, enc: 'gzip' })));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
        res.end(body);
        return;
      }
      if (target.endsWith('/br')) {
        const body = zlib.brotliCompressSync(Buffer.from(JSON.stringify({ ok: true, enc: 'br' })));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'br' });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    servers.push(proxy);
    const proxyPort = await listenServer(proxy);

    const fetchImpl = createProxyAwareFetch(() => `http://127.0.0.1:${proxyPort}`, {
      isElectron: false,
      isWsl: false,
    });

    const redirected = await fetchImpl('http://market.example.test/redirect');
    expect(redirected.status).toBe(200);
    expect(await redirected.json()).toEqual({ ok: true, enc: 'gzip' });

    const brotli = await fetchImpl('http://market.example.test/br');
    expect(brotli.status).toBe(200);
    expect(await brotli.json()).toEqual({ ok: true, enc: 'br' });
  });

  it('WSL 环境下代理不可达时自动回退直连，且原生 fetch 失败时回退 IPv4 Node 直连', async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ direct: true }));
    });
    servers.push(upstream);
    const upstreamPort = await listenServer(upstream);

    // 1. 原生 fetch 在 WSL 下模拟抛出 IPv6 黑洞错误 -> 自动回退 IPv4 Node 直连成功
    let baseFetchCalls = 0;
    const directFallbackFetch = createProxyAwareFetch(() => undefined, {
      isElectron: false,
      isWsl: true,
      baseFetch: async () => {
        baseFetchCalls++;
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('ENETUNREACH'), { code: 'ENETUNREACH' }),
        });
      },
    });
    const res = await directFallbackFetch(`http://127.0.0.1:${upstreamPort}/health`);
    expect(baseFetchCalls).toBe(1);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ direct: true });

    // 2. Electron 宿主下若系统/VS Code 代理不可达（如 127.0.0.1:7890 未启动），自动回退直连
    const electronFallbackFetch = createProxyAwareFetch(() => 'http://127.0.0.1:7890', {
      isElectron: true,
      isWsl: false,
      baseFetch: async () => {
        throw new Error('Failed to establish a socket connection to proxies: PROXY 127.0.0.1:7890');
      },
    });
    const electronRes = await electronFallbackFetch(`http://127.0.0.1:${upstreamPort}/health`);
    expect(electronRes.status).toBe(200);
    expect(await electronRes.json()).toEqual({ direct: true });
  });

  it('createProxyAwareWebSocket 支持 HTTP CONNECT 代理隧道，并在代理不可达时自动回退直连（兼容 WSL2 宿主机代理修复）', async () => {
    // 启动真实 WebSocket 服务端（回显消息）
    const wsHttp = http.createServer();
    const wss = new WebSocketServer({ server: wsHttp });
    wss.on('connection', (sock) => {
      sock.on('message', (data) => sock.send(`echo:${String(data)}`));
    });
    servers.push(wsHttp);
    const wsPort = await listenServer(wsHttp);

    // 启动真实 HTTP CONNECT 代理服务端，校验 Basic 认证与转发隧道
    const connectRequests: { readonly authority: string; readonly proxyAuth?: string }[] = [];
    const proxy = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxy.on('connect', (req, clientSocket, head) => {
      connectRequests.push({
        authority: req.url ?? '',
        ...(typeof req.headers['proxy-authorization'] === 'string'
          ? { proxyAuth: req.headers['proxy-authorization'] }
          : {}),
      });
      const [host, portStr] = (req.url ?? '').split(':');
      const upstream = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    servers.push(proxy);
    const proxyPort = await listenServer(proxy);

    const exchangeEcho = (factory: (url: string) => import('ws').default, url: string, msg: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const ws = factory(url);
        ws.once('open', () => ws.send(msg));
        ws.once('message', (data) => {
          ws.close();
          resolve(String(data));
        });
        ws.once('error', reject);
      });

    // 1. 代理可用时通过 HTTP CONNECT 隧道建连并携带 Proxy-Authorization
    const viaProxy = createProxyAwareWebSocket(() => `http://user:pass@127.0.0.1:${proxyPort}`, {
      isWsl: false,
      bypassLoopback: false,
    });
    expect(await exchangeEcho(viaProxy, `ws://127.0.0.1:${wsPort}`, 'hello-proxy')).toBe('echo:hello-proxy');
    expect(connectRequests).toHaveLength(1);
    expect(connectRequests[0]).toEqual({
      authority: `127.0.0.1:${wsPort}`,
      proxyAuth: `Basic ${Buffer.from('user:pass', 'utf8').toString('base64')}`,
    });

    // 2. 代理不可达（模拟本地 127.0.0.1:7890 未启动）时自动回退直连，避免报 Failed to establish a socket connection to proxies
    const deadServer = net.createServer();
    const deadPort = await new Promise<number>((resolve, reject) => {
      deadServer.once('error', reject);
      deadServer.listen(0, '127.0.0.1', () => {
        const port = (deadServer.address() as AddressInfo).port;
        deadServer.close(() => resolve(port));
      });
    });
    const fallbackDirect = createProxyAwareWebSocket(() => `http://127.0.0.1:${deadPort}`, {
      isWsl: false,
      bypassLoopback: false,
      proxyConnectTimeoutMs: 1_000,
    });
    expect(await exchangeEcho(fallbackDirect, `ws://127.0.0.1:${wsPort}`, 'hello-direct')).toBe('echo:hello-direct');

    // 3. WSL2 NAT：回环代理首次建连失败后自动改试宿主机网关 IP（用 0177.0.0.1 让 URL 归一化回 127.0.0.1，
    // 这样无需依赖 macOS/Windows 上不可绑定的 127.0.0.2 环回别名即可验证回退分支）
    const wslProxy = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    let wslProxyAttempts = 0;
    let wslProxyHits = 0;
    wslProxy.on('connect', (req, clientSocket, head) => {
      wslProxyAttempts += 1;
      if (wslProxyAttempts === 1) {
        // 第一次通过原回环代理地址建连失败，触发 WSL2 宿主机网关 IP 回退
        clientSocket.destroy();
        return;
      }
      wslProxyHits += 1;
      const [host, portStr] = (req.url ?? '').split(':');
      const upstream = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });
    servers.push(wslProxy);
    const wslProxyPort = await listenServer(wslProxy);
    const viaWslHost = createProxyAwareWebSocket(() => `http://127.0.0.1:${wslProxyPort}`, {
      isWsl: true,
      wslHostIp: () => '0177.0.0.1',
      bypassLoopback: false,
      proxyConnectTimeoutMs: 1_000,
    });
    expect(await exchangeEcho(viaWslHost, `ws://127.0.0.1:${wsPort}`, 'hello-wsl-host')).toBe('echo:hello-wsl-host');
    expect(wslProxyAttempts).toBe(2);
    expect(wslProxyHits).toBe(1);

    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });

  it('parseWindowsInternetSettingsProxy 与 ProxyOverride 正确解析 Windows 系统代理注册表输出', () => {
    const simpleReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7897',
      '    ProxyOverride    REG_SZ    localhost;127.*;192.168.*;*.corp.local;<local>',
    ].join('\r\n');
    const simpleCfg = parseWindowsInternetSettingsProxy(simpleReg);
    expect(simpleCfg.enabled).toBe(true);
    expect(selectWindowsSystemProxyUrl(simpleCfg, new URL('https://oauth2.googleapis.com/token'))?.toString()).toBe(
      'http://127.0.0.1:7897/',
    );
    expect(selectWindowsSystemProxyUrl(simpleCfg, new URL('https://git.corp.local/api'))).toBeUndefined();
    expect(selectWindowsSystemProxyUrl(simpleCfg, new URL('http://intranet/status'))).toBeUndefined();
    expect(selectWindowsSystemProxyUrl(simpleCfg, new URL('http://192.168.1.50:8080/'))).toBeUndefined();
    expect(matchesWindowsProxyOverride('192.168.1.50', simpleCfg.proxyOverride)).toBe(true);
    expect(matchesWindowsProxyOverride('oauth2.googleapis.com', simpleCfg.proxyOverride)).toBe(false);

    const perProtoReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892',
    ].join('\n');
    const perProtoCfg = parseWindowsInternetSettingsProxy(perProtoReg);
    expect(selectWindowsSystemProxyUrl(perProtoCfg, new URL('https://oauth2.googleapis.com/token'))?.toString()).toBe(
      'http://127.0.0.1:7891/',
    );
    expect(selectWindowsSystemProxyUrl(perProtoCfg, new URL('http://example.com/'))?.toString()).toBe(
      'http://127.0.0.1:7890/',
    );

    const socksOnlyReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    socks=127.0.0.1:10808',
    ].join('\n');
    const socksOnlyCfg = parseWindowsInternetSettingsProxy(socksOnlyReg);
    expect(selectWindowsSystemProxyUrl(socksOnlyCfg, new URL('https://oauth2.googleapis.com/token'))?.toString()).toBe(
      'socks5://127.0.0.1:10808',
    );

    const disabledReg = [
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    127.0.0.1:7897',
    ].join('\n');
    expect(parseWindowsInternetSettingsProxy(disabledReg)).toEqual({ enabled: false });
  });

  it('WSL2 未显式配置代理时自动使用探测到的 Windows 系统代理，支持 NAT 网关切换并在双失败时给出清晰诊断', async () => {
    let proxyAttempts = 0;
    let proxyHits = 0;
    const wslProxy = http.createServer((req, res) => {
      proxyAttempts += 1;
      if (proxyAttempts === 1) {
        // 第一次通过原回环代理地址建连失败，触发 WSL2 宿主机网关 IP 回退
        req.socket.destroy();
        return;
      }
      proxyHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ via: 'wsl-windows-proxy', url: req.url }));
    });
    servers.push(wslProxy);
    const wslProxyPort = await listenServer(wslProxy);

    // 1. 原回环代理首次失败，自动切换到 WSL2 宿主机网关 IP（0177.0.0.1 归一化为 127.0.0.1，避免绑定 127.0.0.2）成功
    const autoWslFetch = createProxyAwareFetch(() => undefined, {
      isElectron: false,
      isWsl: true,
      wslHostIp: () => '0177.0.0.1',
      detectWslProxy: async () => new URL(`http://127.0.0.1:${wslProxyPort}`),
      proxyConnectTimeoutMs: 1_000,
    });
    const okRes = await autoWslFetch('http://oauth2.googleapis.test/token');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ via: 'wsl-windows-proxy', url: 'http://oauth2.googleapis.test/token' });
    expect(proxyAttempts).toBe(2);
    expect(proxyHits).toBe(1);

    // 2. 自动探测到的 Windows 代理和直连全部失败时，报错同时包含尝试过的 WSL2 代理地址与直连错误
    const deadServer = net.createServer();
    const deadPort = await new Promise<number>((resolve, reject) => {
      deadServer.once('error', reject);
      deadServer.listen(0, '127.0.0.1', () => {
        const port = (deadServer.address() as AddressInfo).port;
        deadServer.close(() => resolve(port));
      });
    });
    const dualFailFetch = createProxyAwareFetch(() => undefined, {
      isElectron: false,
      isWsl: true,
      wslHostIp: () => '0177.0.0.1',
      detectWslProxy: async () => new URL(`http://127.0.0.1:${deadPort}`),
      proxyConnectTimeoutMs: 500,
      baseFetch: async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        });
      },
    });
    await expect(dualFailFetch(`http://127.0.0.1:${deadPort}/token`, { signal: AbortSignal.timeout(2_000) })).rejects.toThrow(
      /fetch failed/u,
    );
    const dualFailNonLoopback = createProxyAwareFetch(() => undefined, {
      isElectron: false,
      isWsl: true,
      wslHostIp: () => '0177.0.0.1',
      bypassLoopback: false,
      detectWslProxy: async () => new URL(`http://127.0.0.1:${deadPort}`),
      proxyConnectTimeoutMs: 500,
      baseFetch: async () => {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        });
      },
    });
    await expect(dualFailNonLoopback(`http://127.0.0.1:${deadPort}/token`)).rejects.toThrow(
      /WSL2 Windows proxy \(127\.0\.0\.1:\d+ -> 127\.0\.0\.1:\d+\) failed/u,
    );
  });

  it('支持零依赖 SOCKS5 代理隧道（含账密认证）用于 HTTP fetch 与 WebSocket', async () => {
    const upstreamHttp = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, transport: 'socks5-http' }));
    });
    const wss = new WebSocketServer({ server: upstreamHttp });
    wss.on('connection', (sock) => {
      sock.on('message', (data) => sock.send(`socks5-echo:${String(data)}`));
    });
    servers.push(upstreamHttp);
    const upstreamPort = await listenServer(upstreamHttp);

    // 最小化 RFC 1928 + RFC 1929 SOCKS5 mock 服务端
    const socksLog: { readonly user?: string; readonly pass?: string; readonly host: string; readonly port: number }[] = [];
    const socksServer = net.createServer((client) => {
      let stage: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting';
      let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let authUser: string | undefined;
      let authPass: string | undefined;

      const onData = (chunk: Buffer) => {
        if (stage === 'tunnel') return;
        buf = Buffer.concat([buf, chunk]);
        while (buf.length > 0) {
          if (stage === 'greeting') {
            if (buf.length < 2) return;
            const nMethods = buf[1]!;
            if (buf.length < 2 + nMethods) return;
            const methods = buf.subarray(2, 2 + nMethods);
            buf = buf.subarray(2 + nMethods);
            if (methods.includes(0x02)) {
              stage = 'auth';
              client.write(Buffer.from([0x05, 0x02]));
            } else {
              stage = 'connect';
              client.write(Buffer.from([0x05, 0x00]));
            }
            continue;
          }
          if (stage === 'auth') {
            if (buf.length < 2) return;
            const uLen = buf[1]!;
            if (buf.length < 2 + uLen + 1) return;
            const pLen = buf[2 + uLen]!;
            if (buf.length < 2 + uLen + 1 + pLen) return;
            authUser = buf.subarray(2, 2 + uLen).toString('utf8');
            authPass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString('utf8');
            buf = buf.subarray(3 + uLen + pLen);
            stage = 'connect';
            client.write(Buffer.from([0x01, 0x00]));
            continue;
          }
          if (stage === 'connect') {
            if (buf.length < 4) return;
            const atyp = buf[3]!;
            let host = '';
            let offset = 4;
            if (atyp === 0x01) {
              if (buf.length < 10) return;
              host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
              offset = 8;
            } else if (atyp === 0x03) {
              if (buf.length < 5) return;
              const dLen = buf[4]!;
              if (buf.length < 5 + dLen + 2) return;
              host = buf.subarray(5, 5 + dLen).toString('utf8');
              offset = 5 + dLen;
            } else {
              client.destroy();
              return;
            }
            const port = buf.readUInt16BE(offset);
            const leftover = buf.subarray(offset + 2);
            stage = 'tunnel';
            client.removeListener('data', onData);
            socksLog.push({ ...(authUser ? { user: authUser } : {}), ...(authPass ? { pass: authPass } : {}), host, port });
            const upstream = net.connect(port, host === 'remote.example.test' ? '127.0.0.1' : host, () => {
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
              if (leftover.length > 0) upstream.write(leftover);
              upstream.pipe(client);
              client.pipe(upstream);
            });
            upstream.on('error', () => client.destroy());
            client.on('error', () => upstream.destroy());
            return;
          }
        }
      };
      client.on('data', onData);
    });
    const socksPort = await new Promise<number>((resolve, reject) => {
      socksServer.once('error', reject);
      socksServer.listen(0, '127.0.0.1', () => resolve((socksServer.address() as AddressInfo).port));
    });

    try {
      const fetchViaSocks = createProxyAwareFetch(() => `socks5://alice:s3cr3t@127.0.0.1:${socksPort}`, {
        isElectron: false,
        isWsl: false,
      });
      const res = await fetchViaSocks(`http://remote.example.test:${upstreamPort}/ping`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, transport: 'socks5-http' });
      expect(socksLog[0]).toEqual({
        user: 'alice',
        pass: 's3cr3t',
        host: 'remote.example.test',
        port: upstreamPort,
      });

      const wsFactory = createProxyAwareWebSocket(() => `socks5h://127.0.0.1:${socksPort}`, {
        isWsl: false,
        bypassLoopback: false,
        proxyConnectTimeoutMs: 1_500,
      });
      const echo = await new Promise<string>((resolve, reject) => {
        const ws = wsFactory(`ws://127.0.0.1:${upstreamPort}`);
        ws.once('open', () => ws.send('hi'));
        ws.once('message', (data) => {
          ws.close();
          resolve(String(data));
        });
        ws.once('error', reject);
      });
      expect(echo).toBe('socks5-echo:hi');
      expect(socksLog).toHaveLength(2);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => socksServer.close(() => resolve()));
    }
  });

  it('HTTPS 目标经 HTTP CONNECT 代理时真正复用隧道套接字发起 TLS 握手（不触发本地 DNS 旁路）', async () => {
    let connectAuthority = '';
    let receivedTlsClientHello = false;
    let receivedSni = false;

    const proxy = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxy.on('connect', (req, clientSocket) => {
      connectAuthority = req.url ?? '';
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.once('data', (chunk: Buffer) => {
        // TLS Record Header: 0x16 (Handshake), 0x03 (SSL/TLS major)
        if (chunk.length >= 2 && chunk[0] === 0x16 && chunk[1] === 0x03) {
          receivedTlsClientHello = true;
        }
        if (chunk.includes(Buffer.from('oauth2.googleapis.test', 'ascii'))) {
          receivedSni = true;
        }
        clientSocket.destroy();
      });
    });
    servers.push(proxy);
    const proxyPort = await listenServer(proxy);

    const fetchViaConnect = createProxyAwareFetch(() => `http://127.0.0.1:${proxyPort}`, {
      isElectron: false,
      isWsl: false,
      proxyConnectTimeoutMs: 1_500,
    });

    await expect(fetchViaConnect('https://oauth2.googleapis.test/token')).rejects.toThrow();
    expect(connectAuthority).toBe('oauth2.googleapis.test:443');
    expect(receivedTlsClientHello).toBe(true);
    expect(receivedSni).toBe(true);
  });

  it('HTTP 代理转发 POST URLSearchParams 表单体不丢内容，且调用方主动取消时不触发直连回退', async () => {
    let capturedBody = '';
    const upstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    servers.push(upstream);
    const upstreamPort = await listenServer(upstream);

    const proxy = http.createServer((req, res) => {
      const target = new URL(req.url!);
      const fwd = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers: req.headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 200, upRes.headers);
          upRes.pipe(res);
        },
      );
      req.pipe(fwd);
    });
    servers.push(proxy);
    const proxyPort = await listenServer(proxy);

    const fetchViaHttpProxy = createProxyAwareFetch(() => `http://127.0.0.1:${proxyPort}`, {
      isElectron: false,
      isWsl: false,
      bypassLoopback: false,
    });

    const params = new URLSearchParams({ grant_type: 'authorization_code', code: 'abc123' });
    const res = await fetchViaHttpProxy(`http://127.0.0.1:${upstreamPort}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params,
    });
    expect(res.status).toBe(200);
    expect(capturedBody).toBe('grant_type=authorization_code&code=abc123');

    // 调用方主动取消时不得静默回退到 baseFetch
    let baseFetchCalled = false;
    const abortController = new AbortController();
    const fetchWithAbort = createProxyAwareFetch(() => `http://127.0.0.1:${proxyPort}`, {
      isElectron: false,
      isWsl: false,
      bypassLoopback: false,
      baseFetch: async () => {
        baseFetchCalled = true;
        return new Response('should-not-run');
      },
    });
    abortController.abort(new Error('user-cancelled'));
    await expect(
      fetchWithAbort(`http://127.0.0.1:${upstreamPort}/token`, { signal: abortController.signal }),
    ).rejects.toThrow('user-cancelled');
    expect(baseFetchCalled).toBe(false);
  });

  it('SOCKS5 隧道建立后对端立即复位连接时安全拒绝而非触发未捕获 socket error', async () => {
    const socksServer = net.createServer((socket) => {
      let step = 0;
      socket.on('data', () => {
        if (step === 0) {
          step = 1;
          socket.write(Buffer.from([0x05, 0x00]));
        } else if (step === 1) {
          step = 2;
          // 返回成功应答后立即 RST，考验隧道 handoff 窗口期的 error 守卫
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]));
          socket.resetAndDestroy();
        }
      });
    });
    servers.push(socksServer);
    const socksPort = await listenServer(socksServer);

    const fetchViaSocks = createProxyAwareFetch(() => `socks5h://127.0.0.1:${socksPort}`, {
      isElectron: false,
      isWsl: false,
      bypassLoopback: false,
      proxyConnectTimeoutMs: 1_500,
      baseFetch: async () => {
        throw new Error('direct-disabled');
      },
    });

    await expect(fetchViaSocks('http://127.0.0.1:1/test')).rejects.toThrow();
  });

  it('当 VS Code @vscode/proxy-agent 劫持 http.request / https.request 与 fetch 时，WSL2 代理回退直连仍通过 ClientRequest 绕过代理成功', async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, bypassedProxyAgent: true }));
    });
    servers.push(upstream);
    const upstreamPort = await listenServer(upstream);

    const deadServer = net.createServer();
    const deadPort = await new Promise<number>((resolve, reject) => {
      deadServer.once('error', reject);
      deadServer.listen(0, '127.0.0.1', () => {
        const port = (deadServer.address() as AddressInfo).port;
        deadServer.close(() => resolve(port));
      });
    });

    // 模拟 VS Code Remote-WSL 下 @vscode/proxy-agent（http.proxySupport = "override"）劫持 http.request / https.request 与 fetch
    const httpReqSpy = vi.spyOn(http, 'request').mockImplementation(() => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' });
    });
    const httpsReqSpy = vi.spyOn(https, 'request').mockImplementation(() => {
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' });
    });

    try {
      const wslFetch = createProxyAwareFetch(() => undefined, {
        isElectron: false,
        isWsl: true,
        bypassLoopback: false,
        wslHostIp: () => '0177.0.0.1',
        detectWslProxy: async () => new URL(`http://127.0.0.1:${deadPort}`),
        proxyConnectTimeoutMs: 500,
        baseFetch: async () => {
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' }),
          });
        },
      });

      const res = await wslFetch(`http://127.0.0.1:${upstreamPort}/checkin`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, bypassedProxyAgent: true });
      expect(httpReqSpy).not.toHaveBeenCalled();
      expect(httpsReqSpy).not.toHaveBeenCalled();
    } finally {
      httpReqSpy.mockRestore();
      httpsReqSpy.mockRestore();
      resetWslWindowsProxyCache();
    }
  });

  it('describeFetchError 在外层消息已包含底层 cause 文本时不重复拼接括号后缀', () => {
    const cause = new Error('Proxy CONNECT timed out (172.21.144.1:7890)');
    const outer = new Error(
      'WSL2 Windows proxy (127.0.0.1:7890 -> 172.21.144.1:7890) failed: Proxy CONNECT timed out (172.21.144.1:7890); direct connection failed: ETIMEDOUT',
      { cause },
    );
    const described = describeFetchError(outer);
    expect(described).toBe(outer.message);
  });
});
