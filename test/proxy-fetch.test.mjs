// Transport contract tests for proxy-fetch: a local-socket fake proxy plus a local http target server; the real network is never touched (RULES §9).
// The target is always http:// (no TLS is layered inside the tunnel): the tls.connect handshake for an https target needs a certificate, which cannot be
// self-signed in a test under the zero-dependency constraint, so that handshake is covered by code review and is a known untested path.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { createProxyFetch, parseProxyUrl } from '../lib/review/proxy-fetch.mjs';

// Track the connections the server accepts and the upstream connections the fake proxy opens; t.after destroys them all before close, so no handle is left hanging
function trackSockets(server) {
  const sockets = new Set();
  server._sockets = sockets;
  server.track = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    return socket;
  };
  server.on('connection', (socket) => server.track(socket));
  return server;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeAll(t, ...servers) {
  t.after(() => Promise.all(servers.map((server) =>
    new Promise((resolve) => {
      for (const socket of server._sockets) socket.destroy();
      server.close(() => resolve());
    }),
  )));
}

// Fake proxy: records the raw CONNECT text, answers 200 and then joins the two ends of the tunnel. The small CONNECT message arrives in a single packet in the test environment, so no reassembly is done.
function fakeProxy(seen, respond = 'HTTP/1.1 200 Connection established\r\n\r\n') {
  const server = trackSockets(net.createServer((socket) => {
    socket.once('data', (chunk) => {
      seen.connect = chunk.toString('latin1');
      if (!respond.startsWith('HTTP/1.1 2')) {
        socket.end(respond); // the rejection path closes after writing, so no half-open connection blocks closeAll
        return;
      }
      socket.write(respond);
      const upstream = server.track(net.connect(seen.targetPort, '127.0.0.1'));
      socket.pipe(upstream);
      upstream.pipe(socket);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    });
  }));
  return server;
}

// Fake target: records the method and the request body, and answers through responder
function fakeTarget(seen, responder) {
  return trackSockets(http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.method = req.method;
      seen.url = req.url;
      seen.headers = req.headers;
      seen.body = Buffer.concat(chunks).toString('utf8');
      responder(req, res);
    });
  }));
}

test('parseProxyUrl: accepts http/https only; socks, non-URLs and blank values are rejected without echoing the original value', () => {
  assert.equal(parseProxyUrl('http://127.0.0.1:8080').protocol, 'http:');
  assert.equal(parseProxyUrl(' https://proxy.example ').protocol, 'https:');
  for (const bad of ['socks5://user:pass@127.0.0.1:1080', '::::', '  ', 123]) {
    assert.throws(() => parseProxyUrl(bad), (err) => {
      assert.ok(err instanceof TypeError);
      assert.equal(err.message.includes('pass'), false);
      return true;
    });
  }
});

test('createProxyFetch: a CONNECT tunnel round trip — status / headers / JSON match what the target saw as method, path and request body', async (t) => {
  const seen = {};
  const target = fakeTarget(seen, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'X-Typesafe-Request-Id': 'req_proxy_1' });
    res.end(JSON.stringify({ ok: true }));
  });
  const proxy = fakeProxy(seen);
  await listen(target);
  await listen(proxy);
  closeAll(t, target, proxy);
  seen.targetPort = target.address().port;

  const fetchImpl = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
  const response = await fetchImpl(`http://127.0.0.1:${seen.targetPort}/v1/systemone`, {
    method: 'POST',
    headers: { authorization: 'Bearer jev_test_secret', 'content-type': 'application/json' },
    body: '{"a":1}',
    signal: new AbortController().signal,
  });
  assert.equal(response.status, 200);
  assert.equal(response.ok, true);
  assert.equal(response.headers.get('x-typesafe-request-id'), 'req_proxy_1'); // header names are case-insensitive
  assert.equal(response.headers.get('not-there'), null);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/v1/systemone');
  assert.equal(seen.headers.authorization, 'Bearer jev_test_secret');
  assert.equal(seen.body, '{"a":1}');
  assert.match(seen.connect, /^CONNECT 127\.0\.0\.1:\d+ HTTP\/1\.1\r\n/);
  await response.body.cancel(); // canceling after everything has been read neither throws nor hangs
});

test('createProxyFetch: with a username and password in the proxy address, CONNECT carries Proxy-Authorization', async (t) => {
  const seen = {};
  const target = fakeTarget(seen, (_req, res) => res.end('{}'));
  const proxy = fakeProxy(seen);
  await listen(target);
  await listen(proxy);
  closeAll(t, target, proxy);
  seen.targetPort = target.address().port;

  const fetchImpl = createProxyFetch(`http://user:p%40ss@127.0.0.1:${proxy.address().port}`);
  const response = await fetchImpl(`http://127.0.0.1:${seen.targetPort}/x`, { method: 'GET' });
  assert.equal(response.ok, true);
  const expected = Buffer.from('user:p@ss').toString('base64'); // the %40 in the URL is decoded back to @ and then encoded
  // header names are case-insensitive; the value (base64) must match exactly
  const authLine = seen.connect.split('\r\n').find((line) => line.toLowerCase().startsWith('proxy-authorization:'));
  assert.equal(authLine, `proxy-authorization: Basic ${expected}`);
  await response.body.cancel();
});

test('createProxyFetch: when the proxy refuses CONNECT (407) it throws and never touches the target', async (t) => {
  const seen = {};
  const target = fakeTarget(seen, (_req, res) => res.end('{}'));
  const proxy = fakeProxy(seen, 'HTTP/1.1 407 Proxy Authentication Required\r\ncontent-length: 0\r\n\r\n');
  await listen(target);
  await listen(proxy);
  closeAll(t, target, proxy);
  seen.targetPort = target.address().port;

  const fetchImpl = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
  await assert.rejects(fetchImpl(`http://127.0.0.1:${seen.targetPort}/x`, { method: 'GET' }), /407/);
  assert.equal(seen.method, undefined);
});

test('createProxyFetch: when the proxy cannot be reached it throws as a network error (jev classifies it as network_error and retries)', async () => {
  // Find a port nothing is listening on: listen to get a free one, then close it at once
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(() => resolve()));
  const fetchImpl = createProxyFetch(`http://127.0.0.1:${port}`);
  await assert.rejects(fetchImpl('http://127.0.0.1:1/x', { method: 'GET' }));
});

test('createProxyFetch: satisfies the whole fake Response shape jev.mjs needs (ok/status/headers.get/json/body.cancel)', async (t) => {
  // Aligned field by field with the fake response of makeScreen in test/jev.test.mjs, so the seam cannot silently fork
  const seen = {};
  const target = fakeTarget(seen, (_req, res) => res.end(JSON.stringify({ model: 'jev-1.13.0' })));
  const proxy = fakeProxy(seen);
  await listen(target);
  await listen(proxy);
  closeAll(t, target, proxy);
  seen.targetPort = target.address().port;

  const fetchImpl = createProxyFetch(`http://127.0.0.1:${proxy.address().port}`);
  const response = await fetchImpl(`http://127.0.0.1:${seen.targetPort}/v1/systemone`, { method: 'POST', body: '{}' });
  assert.equal(typeof response.ok, 'boolean');
  assert.equal(typeof response.status, 'number');
  assert.equal(typeof response.headers.get, 'function');
  assert.equal(typeof response.json, 'function');
  assert.equal(typeof response.body.cancel, 'function');
  assert.deepEqual(await response.json(), { model: 'jev-1.13.0' });
});
