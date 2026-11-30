// This file owns: the proxied transport for the Jev pre-screen — it opens a CONNECT tunnel through the configured http(s) proxy, sends the request over it,
// and wraps the reply in the minimal Response that the fetchImpl seam in jev.mjs needs (status/ok/headers.get/json/body.cancel).
// Not responsible for: validating the proxy address in the config (lib/config.mjs), or the deadline and retries (jev.mjs has its own).
// Why not NODE_USE_ENV_PROXY: it only reads env at process start (per the official undici docs; Node ≥22.21 only),
// so setting it while running has no effect; env inheritance is unreliable for a detached runner (which is why the key in D15 also travels through config.json — D24), and
// a proxy env passed down through spawn would leak into the app-server child process and change the network behavior of the main dispatch chain.
// The zero-dependency constraint (RULES §1) rules out undici's ProxyAgent, so this is implemented on the stdlib: http.request sends CONNECT,
// tls.connect wraps the target TLS over the tunnel, and the createConnection option of http(s).request takes over the tunnel socket (for the scope of the proxy see decisions D26).
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';

const abortError = () => Object.assign(new Error('Jev proxy aborted'), { name: 'AbortError' });

/**
 * Validates the proxy address and returns the URL; throws TypeError when it is invalid. The ExecutorError version for the config layer lives in lib/config.mjs;
 * this one covers standalone callers. The error never carries the original value: a proxy address may contain a username and password (RULES §8: strings of the API key/token kind are never echoed).
 */
export function parseProxyUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('Jev proxy address must be a non-blank string');
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new TypeError('Jev proxy address is not a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`Jev proxy address only supports http:// or https://; received ${parsed.protocol}`);
  }
  return parsed;
}

// Waits for the socket's ready event ('connect'/'secureConnect'); when the signal fires, the socket is destroyed with an error so that the wait
// ends at once with an AbortError instead of hanging past the deadline. once rejects automatically on 'error', and destroy(err) guarantees that 'error' is emitted.
async function settled(socket, event, signal) {
  if (!signal) {
    await once(socket, event);
    return;
  }
  const ready = once(socket, event);
  const fire = () => socket.destroy(abortError());
  if (signal.aborted) fire();
  else signal.addEventListener('abort', fire, { once: true });
  try {
    await ready;
  } finally {
    signal.removeEventListener('abort', fire);
  }
}

// ① Connect to the proxy itself (plain TCP for an http proxy, TLS first for an https proxy) → ② open the tunnel with CONNECT (http.request
// handles response parsing, and only a 2xx emits 'connect' for the tunnel socket) → ③ when the target is https, wrap the target TLS over the tunnel.
// With createConnection and no agent, the connection is taken over directly, the same way tunnel-agent does it (it is handed back to req within the same tick,
// so no socket error slips through a gap to the runner).
async function tunnel(proxy, target, signal) {
  const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
  if (signal?.aborted) throw abortError();

  const proxySocket = proxy.protocol === 'https:'
    ? tls.connect({ host: proxy.hostname, port: proxyPort, servername: proxy.hostname })
    : net.connect({ host: proxy.hostname, port: proxyPort });
  try {
    await settled(proxySocket, proxy.protocol === 'https:' ? 'secureConnect' : 'connect', signal);
  } catch (err) {
    proxySocket.destroy();
    throw err;
  }

  const connectHeaders = { host: `${target.hostname}:${targetPort}` };
  if (proxy.username !== '' || proxy.password !== '') {
    const credentials = Buffer.from(
      `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
    ).toString('base64');
    connectHeaders['proxy-authorization'] = `Basic ${credentials}`;
  }
  const connectReq = http.request({
    host: proxy.hostname,
    port: proxyPort,
    method: 'CONNECT',
    path: `${target.hostname}:${targetPort}`,
    headers: connectHeaders,
    setHost: false, // Host is written by hand above: for CONNECT the Host is the target address
    createConnection: () => proxySocket,
  });
  connectReq.end();
  // Measured (2026-10-28, Node 22.22.3): a non-2xx reply to CONNECT also arrives as a 'connect' event (statusCode comes back as
  // 407 or the like), not as 'response'; and node then closes that connection. Success must be judged by the status code, not merely by whether the socket is there.
  const handshake = await Promise.race([
    once(connectReq, 'connect').then(([res, socket]) => ({ res, socket })),
    once(connectReq, 'response').then(([res]) => ({ res, socket: undefined })),
  ]);
  const connectStatus = handshake.res.statusCode ?? 0;
  if (handshake.socket === undefined || connectStatus < 200 || connectStatus >= 300) {
    // The failure cases are cleaned up the same way: a 'connect' event carrying a non-2xx (node has already closed it), or a 'response' event (the socket may still be open)
    handshake.res.destroy?.();
    handshake.socket?.destroy();
    proxySocket.destroy();
    throw new Error(`proxy refused CONNECT: HTTP ${connectStatus}`);
  }
  if (target.protocol !== 'https:') return handshake.socket;

  const secure = tls.connect({ socket: handshake.socket, servername: target.hostname });
  try {
    await settled(secure, 'secureConnect', signal);
  } catch (err) {
    secure.destroy();
    throw err;
  }
  return secure;
}

// Wraps the reply in the minimal Response jev.mjs needs: no streaming, the whole body is read into memory (Jev requests and responses are a few KB each).
function toResponse(res, connection) {
  const headers = new Map();
  for (const [name, value] of Object.entries(res.headers)) {
    headers.set(name.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value ?? ''));
  }
  const text = new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    // A half-finished response is classified as an AbortError, so jev.mjs records deadline_exceeded instead of invalid_response
    res.on('aborted', () => reject(abortError()));
    res.on('error', reject);
  });
  // After cancel, text rejects: if nobody calls json() (the error paths in jev only cancel and never read the body), that
  // rejection must not become an unhandledRejection in the runner; a silent handler is attached, and json() still receives the very same rejection.
  text.catch(() => {});
  // The runner is a long-lived process: once the response closes (fully read or canceled), the tunnel is closed so that no half-open connection is left behind
  res.on('close', () => connection.destroy());
  return {
    status: res.statusCode ?? 0,
    ok: res.statusCode >= 200 && res.statusCode < 300,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    json: async () => JSON.parse(await text),
    body: { cancel: async () => { res.destroy(); } },
  };
}

/** Builds a fetchImpl that goes through the HTTP proxy; an invalid proxyUrl throws immediately. Every call opens a new tunnel (connections are not reused). */
export function createProxyFetch(proxyUrl) {
  const proxy = parseProxyUrl(proxyUrl);
  return async function proxiedFetch(url, init = {}) {
    const target = new URL(String(url));
    const connection = await tunnel(proxy, target, init.signal);
    const headers = { ...init.headers };
    if (typeof init.body === 'string' && !('content-length' in headers) && !('Content-Length' in headers)) {
      headers['content-length'] = String(Buffer.byteLength(init.body));
    }
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(String(target), {
      method: init.method ?? 'GET',
      headers,
      createConnection: () => connection,
      signal: init.signal, // supported natively by ClientRequest: an abort destroys the request and raises an AbortError
    });
    if (init.body !== undefined) req.write(init.body);
    req.end();
    const [res] = await once(req, 'response');
    return toResponse(res, connection);
  };
}
