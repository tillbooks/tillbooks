// The synchronous HTTPS bridge (design 0.1, R0) tested END TO END against a REAL local https server.
// This is the one seam the rest of the wire is built to avoid: worker_threads + Atomics.wait +
// node:https, blocking the calling thread until the bytes are back. These tests prove it round-trips
// bytes faithfully at any size, enforces TLS verification (never rejectUnauthorized:false), and fails
// honestly on timeout, all with zero external dependencies.
//
// The mock https server runs in ITS OWN worker thread. That is mandatory, not incidental: `post`
// freezes the calling (main) thread's event loop in Atomics.wait for the whole exchange, so a server
// on the main thread would never accept the connection and would deadlock. Production is the same
// shape (the bank is a separate remote process). See sync-http.ts "OPERATIONAL PROPERTY".

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';

import { loopbackTls } from './support/tls.mjs';
import { createSyncHttpPort } from '../../dist/ebics-wire/transport/sync-http.js';

const { certPath, keyPath, cert } = loopbackTls();
const serverWorkerUrl = new URL('./mock-bank/https-echo.worker.mjs', import.meta.url);

/** Start the echo https server in its own thread; resolves with its port and a terminate(). */
function startServer() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(serverWorkerUrl, { workerData: { certPath, keyPath } });
    worker.once('error', reject);
    worker.once('message', ({ port }) => {
      resolve({ port, terminate: () => worker.terminate() });
    });
  });
}

test('round-trips a request/response body byte-for-byte over real TLS', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    const res = port.post(`https://localhost:${srv.port}/prefix`, Buffer.from('<ebicsRequest/>', 'utf8'), {
      'Content-Type': 'text/xml',
    });
    assert.equal(Buffer.from(res).toString('utf8'), 'echo:<ebicsRequest/>');
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('preserves arbitrary binary bytes in both directions (no utf-8 mangling)', async () => {
  const payload = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    const res = Buffer.from(port.post(`https://localhost:${srv.port}/echo`, payload));
    assert.equal(res.length, payload.length);
    assert.ok(res.equals(payload), 'response bytes equal request bytes exactly');
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('handles a >1 MiB body without truncation (multi-segment reality, R7)', async () => {
  const big = Buffer.alloc(1_500_000);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) & 0xff;
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    const res = Buffer.from(port.post(`https://localhost:${srv.port}/echo`, big));
    assert.equal(res.length, big.length, 'no truncation of a large response');
    assert.ok(res.equals(big));
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('forwards request headers to the server', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    const res = port.post(`https://localhost:${srv.port}/headers`, Buffer.from('x'), {
      'Content-Type': 'text/xml; charset=UTF-8',
      'X-Ebics': 'H005',
    });
    const headers = JSON.parse(Buffer.from(res).toString('utf8'));
    assert.equal(headers['content-type'], 'text/xml; charset=UTF-8');
    assert.equal(headers['x-ebics'], 'H005');
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('REFUSES a self-signed peer when its CA is not pinned (never rejectUnauthorized:false, R10)', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort(); // no ca pinned -> platform anchors only
  try {
    assert.throws(
      () => port.post(`https://localhost:${srv.port}/echo`, Buffer.from('x')),
      /self.?signed|unable to verify|self signed certificate/i,
      'an unpinned self-signed cert must be rejected, proving verification is on',
    );
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('the certificate check is written out on the agent and switched off nowhere in the transport (R10)', () => {
  const read = (name) => readFileSync(new URL(`../../dist/ebics-wire/transport/${name}`, import.meta.url), 'utf8');
  // Comments may name the option; only code counts.
  const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const worker = code(read('sync-http.worker.js'));
  assert.match(worker, /new Agent\(\{[^}]*rejectUnauthorized: true/, 'the agent asks for the check itself, whatever the default is');
  for (const name of ['sync-http.worker.js', 'sync-http.js']) {
    assert.doesNotMatch(code(read(name)), /rejectUnauthorized:\s*(?!\s|true)/, `${name} never sets it to anything but true`);
  }
});

test('accepts the same peer once its CA is pinned through tls.ca', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    assert.equal(Buffer.from(port.post(`https://localhost:${srv.port}/fixed`, Buffer.from('x'))).toString(), 'ok');
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('refuses a non-https URL rather than silently downgrading to cleartext', async () => {
  const port = createSyncHttpPort();
  try {
    assert.throws(() => port.post('http://127.0.0.1:1/ebics', Buffer.from('x')), /refusing non-https/i);
  } finally {
    port.close();
  }
});

test('a synchronous throw in the worker becomes an honest error, not a process crash or a stall', async () => {
  // A header value containing CR/LF makes node:https throw synchronously (ERR_INVALID_CHAR) inside the
  // worker's handler. Without the handler try/catch this killed the worker (and then the host process
  // on the next tick) and stalled the parked main thread for the whole timeout (critic finding 1).
  // It must now come back promptly as a thrown Error, and the port must still work afterwards.
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] }, timeoutMs: 8000 });
  try {
    const started = process.hrtime.bigint();
    assert.throws(
      () => port.post(`https://localhost:${srv.port}/echo`, Buffer.from('x'), { 'X-Bad': 'a\r\nInjected: 1' }),
      /worker:/,
      'a synchronous worker throw is reported as an honest error',
    );
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 4000, `it fails fast, not after the full timeout (was ${elapsedMs.toFixed(0)}ms)`);
    // The worker survived (it replied instead of dying), so the next post still works.
    assert.equal(Buffer.from(port.post(`https://localhost:${srv.port}/echo`, Buffer.from('ok'))).toString(), 'ok');
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('maps a non-2xx HTTP response to an honest http_<status> error (not a bogus EBICS envelope)', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    assert.throws(() => port.post(`https://localhost:${srv.port}/status500`, Buffer.from('x')), /http_500/);
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('refuses to run under NODE_TLS_REJECT_UNAUTHORIZED=0 (R10 global kill-switch backstop)', () => {
  const prior = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  try {
    assert.throws(() => port.post('https://localhost:1/x', Buffer.from('x')), /NODE_TLS_REJECT_UNAUTHORIZED=0/);
  } finally {
    port.close();
    if (prior === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prior;
  }
});

test('throws transport_timeout when the bank never responds (does not hang forever)', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] }, timeoutMs: 400 });
  try {
    const started = process.hrtime.bigint();
    assert.throws(() => port.post(`https://localhost:${srv.port}/hang`, Buffer.from('x')), /transport_timeout/);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 5000, `timed out promptly (was ${elapsedMs.toFixed(0)}ms)`);
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('reuses one worker across sequential posts, and respawns after close()', async () => {
  const srv = await startServer();
  const port = createSyncHttpPort({ tls: { ca: [cert] } });
  const url = `https://localhost:${srv.port}/echo`;
  try {
    assert.equal(Buffer.from(port.post(url, Buffer.from('a'))).toString(), 'a');
    assert.equal(Buffer.from(port.post(url, Buffer.from('b'))).toString(), 'b');
    port.close(); // terminate the worker
    assert.equal(Buffer.from(port.post(url, Buffer.from('c'))).toString(), 'c', 'a fresh worker serves the next call');
  } finally {
    port.close();
    await srv.terminate();
  }
});

test('recovers on the next call after a timeout terminated the worker', async () => {
  const srv = await startServer();
  // A generous timeout: /hang never responds so it times out regardless, and the point of the test is
  // that the NEXT call on a freshly respawned worker succeeds, not that it is fast. It is deliberately
  // roomy because the full gate runs test files in PARALLEL: under that CPU contention, terminating a
  // worker mid-handshake and cold-spawning its replacement is slower than in isolation.
  const port = createSyncHttpPort({ tls: { ca: [cert] }, timeoutMs: 6000 });
  try {
    assert.throws(() => port.post(`https://localhost:${srv.port}/hang`, Buffer.from('x')), /transport_timeout/);
    assert.equal(
      Buffer.from(port.post(`https://localhost:${srv.port}/echo`, Buffer.from('y'))).toString(),
      'y',
      'a fresh worker serves the next call after a timeout',
    );
  } finally {
    port.close();
    await srv.terminate();
  }
});
