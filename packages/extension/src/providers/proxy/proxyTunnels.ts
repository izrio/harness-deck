/**
 * 零第三方依赖底层代理隧道：HTTP CONNECT、SOCKS5（RFC 1928/1929）、TLS 升级、直连套接字与交接错误兜底。
 */
import net from 'node:net';
import tls from 'node:tls';

const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

export function proxyAuthHeader(proxyUrl: URL): string | undefined {
  if (!proxyUrl.username && !proxyUrl.password) return undefined;
  const creds = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`;
  return `Basic ${Buffer.from(creds, 'utf8').toString('base64')}`;
}

interface SocketHandoffState {
  error?: Error;
  readonly listener: (err: Error) => void;
}

const socketHandoffGuards = new WeakMap<net.Socket, SocketHandoffState>();

/**
 * 隧道握手 Promise resolve 后到调用方挂载监听之间存在微任务窗口；
 * 挂载临时 error 监听器兜底，避免期间对端 TCP RST 触发未捕获的 `error` 事件导致进程崩溃。
 */
export function guardSocketHandoff<T extends net.Socket>(socket: T): T {
  if (socketHandoffGuards.has(socket)) return socket;
  const state: SocketHandoffState = {
    listener: (err: Error) => {
      state.error = err;
    },
  };
  socketHandoffGuards.set(socket, state);
  socket.on('error', state.listener);
  return socket;
}

export function claimHandoffSocket(socket: net.Socket): void {
  const state = socketHandoffGuards.get(socket);
  if (state) {
    socketHandoffGuards.delete(socket);
    socket.removeListener('error', state.listener);
    if (state.error) {
      socket.destroy();
      throw state.error;
    }
  }
  if (socket.destroyed) {
    throw new Error('Proxy tunnel socket closed before request handoff');
  }
}

export function upgradeSocketToTls(
  socket: net.Socket,
  targetHost: string,
  timeoutMs: number,
  rejectUnauthorized?: boolean,
  signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise<tls.TLSSocket>((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy();
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    let settled = false;
    const tlsSocket = tls.connect({
      socket,
      ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
    });
    const timer = setTimeout(() => {
      finishError(new Error(`TLS handshake timed out (${targetHost})`));
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      finishError(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      tlsSocket.removeListener('secureConnect', onSecureConnect);
      tlsSocket.removeListener('error', finishError);
      tlsSocket.removeListener('close', onClose);
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.destroy();
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = () => finishError(new Error('TLS socket closed during handshake'));
    const onSecureConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      tlsSocket.setTimeout(0);
      resolve(guardSocketHandoff(tlsSocket));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    tlsSocket.once('secureConnect', onSecureConnect);
    tlsSocket.once('error', finishError);
    tlsSocket.once('close', onClose);
  });
}

/**
 * 直接用原始 `net.connect` / `tls.connect` 建立 HTTP CONNECT 隧道（绕过 VS Code `@vscode/proxy-agent`
 * 对全局 `http.request` 的劫持），并在需要时完成目标主机 TLS 握手。
 */
export function connectViaHttpProxyTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  isSecure: boolean,
  timeoutMs: number,
  rejectUnauthorized?: boolean,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }
    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/gu, '');
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80;
    const authority = net.isIP(targetHost) === 6 ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;
    const proxyAuth = proxyAuthHeader(proxyUrl);

    let settled = false;
    let rawBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const rawSocket: net.Socket =
      proxyUrl.protocol === 'https:'
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            ...(net.isIP(proxyHost) === 0 ? { servername: proxyHost } : {}),
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    const timer = setTimeout(() => {
      finishError(new Error(`Proxy CONNECT timed out (${proxyHost}:${proxyPort})`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      finishError(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rawSocket.removeListener('connect', onConnected);
      rawSocket.removeListener('secureConnect', onConnected);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', finishError);
      rawSocket.removeListener('close', onClose);
    };

    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const onClose = () => {
      finishError(new Error(`Proxy closed connection during CONNECT (${proxyHost}:${proxyPort})`));
    };

    const onConnected = () => {
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...(proxyAuth ? [`Proxy-Authorization: ${proxyAuth}`] : []),
        'Proxy-Connection: Keep-Alive',
        '',
        '',
      ];
      rawSocket.write(lines.join('\r\n'));
    };

    const onData = (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      const headerEnd = rawBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (rawBuf.length > MAX_CONNECT_HEADER_BYTES) {
          finishError(new Error('HTTP proxy CONNECT response header too large'));
        }
        return;
      }
      const headerText = rawBuf.subarray(0, headerEnd).toString('latin1');
      const leftover = rawBuf.subarray(headerEnd + 4);
      const statusLine = headerText.split('\r\n', 1)[0] ?? '';
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/u.exec(statusLine);
      const status = match ? Number(match[1]) : 0;
      if (status < 200 || status >= 300) {
        finishError(new Error(`HTTP proxy CONNECT failed with status ${status || 'invalid'}`));
        return;
      }

      settled = true;
      cleanup();
      if (leftover.length > 0) {
        rawSocket.pause();
        rawSocket.unshift(leftover);
      }

      if (!isSecure) {
        rawSocket.setTimeout(0);
        resolve(guardSocketHandoff(rawSocket));
        return;
      }

      void upgradeSocketToTls(rawSocket, targetHost, timeoutMs, rejectUnauthorized, signal).then(resolve, reject);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    rawSocket.once(proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect', onConnected);
    rawSocket.on('data', onData);
    rawSocket.once('error', finishError);
    rawSocket.once('close', onClose);
  });
}

function ipv6ToBytes(ip: string): Buffer | undefined {
  const clean = ip.replace(/^\[|\]$/gu, '').split('%')[0] ?? '';
  const halves = clean.split('::');
  if (halves.length > 2) return undefined;
  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.') && i === tokens.length - 1) {
        const octets = tok.split('.').map((n) => Number(n));
        if (octets.length !== 4 || octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return undefined;
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/u.test(tok)) return undefined;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0] ?? '');
  const right = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return undefined;
  if (missing < 0) return undefined;
  const groups = [...left, ...Array<number>(missing).fill(0), ...right];
  if (groups.length !== 8) return undefined;
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    buf.writeUInt16BE(groups[i]!, i * 2);
  }
  return buf;
}

/**
 * 零第三方依赖 SOCKS5（RFC 1928 / RFC 1929）隧道建连，默认由代理侧解析域名（等同 `socks5h`），
 * 并在需要时完成目标主机 TLS 握手。
 */
export function connectViaSocks5Tunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  isSecure: boolean,
  timeoutMs: number,
  rejectUnauthorized?: boolean,
  signal?: AbortSignal,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('The operation was aborted'));
      return;
    }

    const proxyHost = proxyUrl.hostname.replace(/^\[|\]$/gu, '');
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : 1080;
    const hasAuth = Boolean(proxyUrl.username || proxyUrl.password);
    const usernameBuf = hasAuth ? Buffer.from(decodeURIComponent(proxyUrl.username), 'utf8') : undefined;
    const passwordBuf = hasAuth ? Buffer.from(decodeURIComponent(proxyUrl.password), 'utf8') : undefined;
    if ((usernameBuf && usernameBuf.length > 255) || (passwordBuf && passwordBuf.length > 255)) {
      reject(new Error('SOCKS5 credentials exceed 255 bytes'));
      return;
    }

    let settled = false;
    let step: 'greeting' | 'auth' | 'connect' = 'greeting';
    let rawBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    const rawSocket = net.connect({ host: proxyHost, port: proxyPort });
    const timer = setTimeout(() => {
      finishError(new Error(`SOCKS5 proxy connect timed out (${proxyHost}:${proxyPort})`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => {
      finishError(signal?.reason instanceof Error ? signal.reason : new Error('The operation was aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      rawSocket.removeListener('connect', onConnected);
      rawSocket.removeListener('data', onData);
      rawSocket.removeListener('error', finishError);
      rawSocket.removeListener('close', onClose);
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      rawSocket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = () => {
      finishError(new Error(`SOCKS5 proxy closed connection during handshake (${proxyHost}:${proxyPort})`));
    };

    const sendConnectRequest = () => {
      const ipVer = net.isIP(targetHost);
      let addrPart: Buffer;
      if (ipVer === 4) {
        const octets = targetHost.split('.').map((n) => Number(n));
        addrPart = Buffer.from([0x01, octets[0]!, octets[1]!, octets[2]!, octets[3]!]);
      } else if (ipVer === 6) {
        const ip6 = ipv6ToBytes(targetHost);
        if (ip6) {
          addrPart = Buffer.concat([Buffer.from([0x04]), ip6]);
        } else {
          const hostBuf = Buffer.from(targetHost, 'utf8');
          addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
        }
      } else {
        const hostBuf = Buffer.from(targetHost, 'utf8');
        if (hostBuf.length > 255) {
          finishError(new Error('Target hostname exceeds 255 bytes for SOCKS5'));
          return;
        }
        addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
      }
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(targetPort, 0);
      rawSocket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));
    };

    const onConnected = () => {
      rawSocket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    };

    const onData = (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      while (!settled) {
        if (step === 'greeting') {
          if (rawBuf.length < 2) return;
          const ver = rawBuf[0]!;
          const method = rawBuf[1]!;
          rawBuf = rawBuf.subarray(2);
          if (ver !== 0x05) {
            finishError(new Error(`Invalid SOCKS5 greeting version: ${ver}`));
            return;
          }
          if (method === 0x02 && usernameBuf && passwordBuf) {
            step = 'auth';
            rawSocket.write(
              Buffer.concat([
                Buffer.from([0x01, usernameBuf.length]),
                usernameBuf,
                Buffer.from([passwordBuf.length]),
                passwordBuf,
              ]),
            );
            continue;
          }
          if (method === 0x00) {
            step = 'connect';
            sendConnectRequest();
            continue;
          }
          finishError(new Error(`SOCKS5 proxy rejected authentication method (0x${method.toString(16)})`));
          return;
        }

        if (step === 'auth') {
          if (rawBuf.length < 2) return;
          const status = rawBuf[1]!;
          rawBuf = rawBuf.subarray(2);
          if (status !== 0x00) {
            finishError(new Error(`SOCKS5 proxy authentication failed (status ${status})`));
            return;
          }
          step = 'connect';
          sendConnectRequest();
          continue;
        }

        // step === 'connect'
        if (rawBuf.length < 4) return;
        const ver = rawBuf[0]!;
        const rep = rawBuf[1]!;
        const atyp = rawBuf[3]!;
        if (ver !== 0x05) {
          finishError(new Error(`Invalid SOCKS5 reply version: ${ver}`));
          return;
        }
        if (rep !== 0x00) {
          finishError(new Error(`SOCKS5 CONNECT failed with reply code 0x${rep.toString(16)}`));
          return;
        }
        let headerLen = 0;
        if (atyp === 0x01) {
          headerLen = 10;
        } else if (atyp === 0x04) {
          headerLen = 22;
        } else if (atyp === 0x03) {
          if (rawBuf.length < 5) return;
          headerLen = 4 + 1 + rawBuf[4]! + 2;
        } else {
          finishError(new Error(`Unsupported SOCKS5 address type: 0x${atyp.toString(16)}`));
          return;
        }
        if (rawBuf.length < headerLen) return;

        const leftover = rawBuf.subarray(headerLen);
        settled = true;
        cleanup();
        if (leftover.length > 0) {
          rawSocket.pause();
          rawSocket.unshift(leftover);
        }

        if (!isSecure) {
          rawSocket.setTimeout(0);
          resolve(guardSocketHandoff(rawSocket));
          return;
        }

        void upgradeSocketToTls(rawSocket, targetHost, timeoutMs, rejectUnauthorized, signal).then(resolve, reject);
        return;
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    rawSocket.once('connect', onConnected);
    rawSocket.on('data', onData);
    rawSocket.once('error', finishError);
    rawSocket.once('close', onClose);
  });
}

export function connectDirectSocket(
  targetHost: string,
  targetPort: number,
  isSecure: boolean,
  timeoutMs: number,
  family?: 4 | 6,
  rejectUnauthorized?: boolean,
): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    let settled = false;
    const socket: net.Socket = isSecure
      ? tls.connect({
          host: targetHost,
          port: targetPort,
          ...(family ? { family } : {}),
          ...(net.isIP(targetHost) === 0 ? { servername: targetHost } : {}),
          ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
        })
      : net.connect({
          host: targetHost,
          port: targetPort,
          ...(family ? { family } : {}),
        });

    const timer = setTimeout(() => {
      finishError(new Error(`WebSocket connect timed out (${targetHost}:${targetPort})`));
    }, timeoutMs);
    timer.unref?.();

    const readyEvent = isSecure ? 'secureConnect' : 'connect';
    const cleanup = () => {
      clearTimeout(timer);
      socket.removeListener(readyEvent, onReady);
      socket.removeListener('error', finishError);
      socket.removeListener('close', onClose);
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onClose = () => finishError(new Error(`Socket closed during connect (${targetHost}:${targetPort})`));
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.setTimeout(0);
      resolve(guardSocketHandoff(socket));
    };

    socket.once(readyEvent, onReady);
    socket.once('error', finishError);
    socket.once('close', onClose);
  });
}
