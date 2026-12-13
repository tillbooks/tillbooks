/**
 * THE synchronous HTTPS bridge (design.md 0.1, risk R0): the single most load-bearing seam in the
 * runtime, and the one the rest of the wire is built to avoid depending on.
 *
 * WHY THIS EXISTS. The OSS seam's `EbicsWire` is SYNCHRONOUS by contract (transport-https.ts:91-96):
 * it returns a plain union, not a Promise, because TILL core is synchronous end-to-end over SQLite
 * and the money-path transaction discipline depends on it. But Node has no synchronous HTTPS. So the
 * whole protocol layer stays synchronous, and the ONE place that must block the calling thread until
 * the bytes are back is isolated here, behind the `HttpPort` interface every protocol test injects
 * around.
 *
 * HOW IT WORKS. A worker thread (`sync-http.worker.ts`) performs the real async `node:https` request.
 * The main thread blocks in `Atomics.wait` on a SharedArrayBuffer word; the worker posts the response
 * bytes onto a dedicated MessagePort and then `Atomics.notify`s. The woken main thread drains the
 * bytes with `receiveMessageOnPort`, a synchronous read that never runs the event loop, so a
 * response of any size crosses the thread boundary without the fixed-size-buffer problem a bare
 * SharedArrayBuffer would impose. Zero external dependencies: `worker_threads` + `Atomics` + `https`.
 *
 * TLS posture (R10). `minVersion` TLSv1.2, and `rejectUnauthorized` is NEVER set to false, here or in
 * the worker. Trust is Node's bundled root store; a pinned `tls.ca` is CONCATENATED onto those roots
 * (Node's `ca` option otherwise REPLACES them), so a private/test CA ADDS trust rather than dropping
 * the public roots the real bank chains to. A self-signed peer is trusted only by pinning its cert.
 * The global `NODE_TLS_REJECT_UNAUTHORIZED=0` kill-switch is refused outright (see ensureWorker).
 *
 * SERIALITY. The wire calls `post` strictly one at a time (it is synchronous; the caller is blocked
 * for the whole exchange), so one reused worker and one signal word are safe: there is never a second
 * in-flight request to confuse the correlation.
 *
 * OPERATIONAL PROPERTY (and a testing trap). While `post` runs, the CALLING thread's event loop is
 * frozen: it is parked in `Atomics.wait` until the worker returns the bytes. In production the peer is
 * the remote bank, so this is invisible. But it means a test CANNOT run its mock https server on the
 * same thread that calls `post` (the frozen main thread would never accept the connection and the two
 * would deadlock): the test bank must live on another thread or process. This is a property of a
 * synchronous wire, not a defect. It is also why the core is built to stay off this path in tests by
 * injecting an in-process `HttpPort` instead (design 0.1 / section 6).
 */

import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { URL } from 'node:url';

import type { HttpPort } from './http-port.js';

/** The sync bridge's `HttpPort`, plus `close()` so a caller (a test, a shutting-down CLI) can free
 *  the worker thread deterministically. The wire itself only ever calls `post`. */
export interface SyncHttpPort extends HttpPort {
  /** Terminate the worker thread. Idempotent. The next `post` transparently respawns it. */
  close(): void;
}

export interface SyncHttpOptions {
  tls?: {
    /** Only ever tightened above the default; never lowered. */
    minVersion?: 'TLSv1.2' | 'TLSv1.3';
    /** Extra trust anchors (a private CA, a self-signed test bank), as PEM or DER. CONCATENATED onto
     *  Node's bundled root store (so it ADDS trust, never replacing the public roots) and never
     *  disables verification. */
    ca?: Array<string | Uint8Array>;
  };
  /** Per-request ceiling. On breach the worker is terminated (so a late response cannot leak into the
   *  next call) and `post` throws. Default 60s: one EBICS request/response, not a whole ceremony. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/** Bound the defensive drain after a successful wake (see `post`): 100 * 1ms = 100ms hard ceiling. */
const DRAIN_ATTEMPTS = 100;

const WORKER_URL = new URL('./sync-http.worker.js', import.meta.url);

type WorkerResponse =
  | { ok: true; status: number; body: ArrayBuffer }
  | { ok: false; error: string };

/**
 * Create a synchronous HTTPS port. The worker thread is spawned LAZILY on the first `post`, so
 * constructing the port is free and a wire that never reaches the network (an honest degradation
 * before any byte is sent) never starts a thread.
 */
export function createSyncHttpPort(options: SyncHttpOptions = {}): SyncHttpPort {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minVersion = options.tls?.minVersion;
  const ca = options.tls?.ca;

  let worker: Worker | null = null;
  let responsePort: MessagePort | null = null;
  let signal: Int32Array | null = null;

  function ensureWorker(): { worker: Worker; responsePort: MessagePort; signal: Int32Array } {
    if (worker !== null && responsePort !== null && signal !== null) {
      return { worker, responsePort, signal };
    }
    // R10 backstop: this global env flag disables TLS verification for the WHOLE process, which would
    // silently defeat the pinned-anchor posture. Refuse loudly rather than open an unverified socket.
    if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
      throw new Error('sync-http: NODE_TLS_REJECT_UNAUTHORIZED=0 disables TLS verification globally; refusing (R10)');
    }
    const sab = new SharedArrayBuffer(4);
    const sig = new Int32Array(sab);
    const channel = new MessageChannel();
    const w = new Worker(WORKER_URL, {
      workerData: {
        responsePort: channel.port2,
        signal: sig,
        ...(ca !== undefined ? { ca } : {}),
        ...(minVersion !== undefined ? { minVersion } : {}),
      },
      transferList: [channel.port2],
    });
    // A catastrophic worker crash must NOT bubble to an uncaught 'error' that kills the host process
    // (critic finding 1). The worker already replies {ok:false} on any handler throw, so this fires
    // only on a genuine thread death; sink it and mark the worker dead so the next post respawns.
    // (The parked main thread cannot observe this mid-post; its timeout is the backstop.)
    w.on('error', () => {
      if (worker === w) {
        worker = null;
        responsePort = null;
        signal = null;
      }
    });
    // Don't let the worker or its port keep the process alive when it is idle. During a `post` the
    // main thread is blocked in Atomics.wait (not idle), so the process cannot exit mid-request.
    w.unref();
    channel.port1.unref();
    worker = w;
    responsePort = channel.port1;
    signal = sig;
    return { worker: w, responsePort: channel.port1, signal: sig };
  }

  function close(): void {
    if (worker !== null) {
      void worker.terminate();
      worker = null;
    }
    if (responsePort !== null) {
      responsePort.close();
      responsePort = null;
    }
    signal = null;
  }

  function post(url: string, body: Uint8Array, headers?: Record<string, string>): Uint8Array {
    const w = ensureWorker();

    // Reset the signal word before we ask for work, so a stale 1 from a prior (terminated) run can
    // never make Atomics.wait return early.
    Atomics.store(w.signal, 0, 0);

    // Copy the body into a standalone ArrayBuffer we can transfer without detaching the caller's
    // buffer (which may be a view onto a larger, still-in-use allocation, or a SharedArrayBuffer).
    const ab = new ArrayBuffer(body.byteLength);
    new Uint8Array(ab).set(body);
    w.worker.postMessage({ url, headers: headers ?? {}, body: ab }, [ab]);

    const waited = Atomics.wait(w.signal, 0, 0, timeoutMs);
    if (waited === 'timed-out') {
      // Terminate rather than reuse: the worker may still be mid-request, and a response arriving
      // after this point would land on the next call's port read. A fresh worker is spawned next post.
      close();
      throw new Error(`sync-http: transport_timeout after ${timeoutMs}ms (${url})`);
    }

    // The worker enqueues the response BEFORE it notifies, and notify->wait synchronizes the two
    // threads, so the message is available now. The bounded drain guards only the pathological case
    // where the cross-thread enqueue is not yet observable the instant wait returns.
    let received = receiveMessageOnPort(w.responsePort);
    for (let i = 0; received === undefined && i < DRAIN_ATTEMPTS; i += 1) {
      Atomics.wait(w.signal, 0, Atomics.load(w.signal, 0), 1); // yield ~1ms without a busy spin
      received = receiveMessageOnPort(w.responsePort);
    }
    if (received === undefined) {
      close();
      throw new Error(`sync-http: woke with no response message (${url})`);
    }

    const response = received.message as WorkerResponse;
    if (!response.ok) throw new Error(`sync-http: ${response.error}`);
    return Buffer.from(response.body);
  }

  return { post, close };
}
