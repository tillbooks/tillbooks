/**
 * The worker half of the synchronous HTTPS bridge (design.md 0.1, R0).
 *
 * The main thread is blocked in `Atomics.wait` while this worker performs the ACTUAL asynchronous
 * `node:https` request. When the response is in, the worker posts the bytes back over a dedicated
 * MessagePort (so the main thread can drain them synchronously with `receiveMessageOnPort`, without
 * ever running its event loop), then wakes the main thread with `Atomics.notify`. See `sync-http.ts`
 * for the main-thread protocol; the two files are one unit.
 *
 * TLS posture (R10, non-negotiable): `minVersion` is TLSv1.2, and `rejectUnauthorized` is set to true
 * on the agent, so the check does not rest on a default the environment could change. It is NEVER set
 * to false. A pinned CA is CONCATENATED onto Node's bundled root store (its `ca` option otherwise
 * REPLACES the store), so a private/test anchor ADDS trust rather than dropping the public roots. A
 * self-signed peer is trusted ONLY by pinning its certificate, never by disabling verification.
 */

import { request as httpsRequest, Agent } from 'node:https';
import type { RequestOptions } from 'node:https';
import { rootCertificates } from 'node:tls';
import { parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { URL } from 'node:url';

/** Refuse a response larger than this, rather than let a misbehaving peer exhaust worker memory while
 *  the main thread sits parked. Far above any real EBICS response (a segment caps near 1 MiB). */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** The init payload the main thread hands the worker once, at construction. */
interface WorkerInit {
  /** The port the worker posts each response onto; the main thread drains it with receiveMessageOnPort. */
  responsePort: MessagePort;
  /** The Int32Array-over-SharedArrayBuffer the worker notifies to wake the blocked main thread. */
  signal: Int32Array;
  /** Extra trust anchors (self-signed test bank, a private CA), as PEM. Never disables verification. */
  ca?: Array<string | Uint8Array>;
  /** TLS floor; only ever tightened. Defaults to TLSv1.2. */
  minVersion?: 'TLSv1.2' | 'TLSv1.3';
}

/** One request message from the main thread. */
interface RequestMessage {
  url: string;
  headers: Record<string, string>;
  /** The request body. Transferred, so the worker owns these bytes. */
  body: ArrayBuffer;
}

/** The response the worker posts back (transferring `body`). */
type ResponseMessage =
  | { ok: true; status: number; body: ArrayBuffer }
  | { ok: false; error: string };

if (parentPort === null) {
  throw new Error('sync-http.worker: no parentPort (must run as a worker_threads Worker)');
}

const init = workerData as WorkerInit;
const responsePort = init.responsePort;
const signal = init.signal;
const minVersion = init.minVersion ?? 'TLSv1.2';
const ca = init.ca;

/**
 * ONE reusable HTTPS agent per worker. Building the SecureContext (and, with a pinned CA, parsing
 * ~150 bundled roots + the pinned anchor) is done ONCE here, not per request: doing it inline on
 * every `https.request` rebuilt the whole trust store each call and measurably slowed handshakes.
 * `keepAlive` also lets the multi-phase EBICS transactions (init + transfer + receipt) reuse one
 * connection to the bank. `ca` is concatenated onto Node's bundled roots so a pinned anchor ADDS
 * trust (Node's `ca` otherwise REPLACES the store). `rejectUnauthorized` is true, written out (R10).
 */
const agent = new Agent({
  keepAlive: true,
  minVersion,
  rejectUnauthorized: true,
  // Absent a pinned ca, leave `ca` unset so Node uses its default store as-is.
  ...(ca !== undefined ? { ca: [...rootCertificates, ...ca] as RequestOptions['ca'] } : {}),
});

/** Wake the main thread: it is parked in Atomics.wait(signal, 0, 0). */
function wake(): void {
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
}

/** Post the response, then wake. Order matters: the message must be enqueued BEFORE the notify so a
 *  woken main thread finds it waiting (sync-http.ts still drains defensively). */
function reply(message: ResponseMessage, transfer: ArrayBuffer[]): void {
  responsePort.postMessage(message, transfer);
  wake();
}

parentPort.on('message', (msg: RequestMessage) => {
  // A synchronous throw anywhere below (e.g. httpsRequest throws ERR_INVALID_CHAR for a header value
  // with CR/LF) must become an honest {ok:false} reply, NOT an uncaught exception that kills the
  // worker and then, on the next tick, the host process (critic finding 1). It also turns what would
  // be a full-timeout stall (a dead worker the parked main thread waits out) into an instant answer.
  try {
    handle(msg);
  } catch (err) {
    reply({ ok: false, error: `worker: ${err instanceof Error ? err.message : String(err)}` }, []);
  }
});

function handle(msg: RequestMessage): void {
  let url: URL;
  try {
    url = new URL(msg.url);
  } catch {
    reply({ ok: false, error: `invalid url: ${msg.url}` }, []);
    return;
  }
  if (url.protocol !== 'https:') {
    // The wire is HTTPS-only by contract (D108 outbound posture, transport-https.ts:27). Never fall
    // back to cleartext http, even for a local test: that would be a silent downgrade.
    reply({ ok: false, error: `refusing non-https url: ${url.protocol}` }, []);
    return;
  }

  const body = Buffer.from(msg.body);
  const options: RequestOptions = {
    method: 'POST',
    // The reusable agent carries the TLS floor, the trust anchors and the certificate check (built
    // once, above). Nothing in this file switches that check off (R10).
    agent,
    headers: { ...msg.headers, 'Content-Length': String(body.length) },
  };

  const req = httpsRequest(url, options, (res) => {
    const status = res.statusCode ?? 0;
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    res.on('data', (chunk: Buffer) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_RESPONSE_BYTES) {
        aborted = true;
        req.destroy();
        reply({ ok: false, error: `response exceeds ${MAX_RESPONSE_BYTES} bytes` }, []);
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => {
      if (aborted) return;
      // A non-2xx is an HTTP-level failure (proxy/auth/error page), never a valid EBICS envelope. Name
      // it honestly: the wire's read path degrades and BTU treats it as an unknown outcome (a throw).
      if (status < 200 || status >= 300) {
        reply({ ok: false, error: `http_${status}` }, []);
        return;
      }
      const buf = Buffer.concat(chunks);
      // Copy into a standalone ArrayBuffer so the transfer hands over exactly the response bytes
      // (a pooled Buffer's .buffer can be larger and shared).
      const out = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      reply({ ok: true, status, body: out }, [out]);
    });
    res.on('error', (err: Error) => {
      if (!aborted) reply({ ok: false, error: `response: ${err.message}` }, []);
    });
  });

  req.on('error', (err: Error) => reply({ ok: false, error: `request: ${err.message}` }, []));
  req.end(body);
}
