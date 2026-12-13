/**
 * D263 Phase 1: `GET /healthz`, the liveness probe a monitor, a load balancer, the container
 * HEALTHCHECK and the server upgrade (`ops/instance/till-server`) all ask.
 *
 * NO AUTHENTICATION AND NO DATA. It answers before the served-mode subject is read and before the
 * rate limiter, so a monitor needs no account. That is only safe because the answer carries nothing:
 * `{"ok":true}` or `{"ok":false}`, no version, no workspace, no count, no path, no error text. A
 * version string would tell a scanner which advisories apply; it stays behind the door
 * (`delivery_status`).
 *
 * WHAT "HEALTHY" MEANS: the listener answers AND the book is readable. One read of `sqlite_master`
 * through the open store proves the file is open, its header parses and the page cache answers. It
 * takes no write lock, so a probe never competes with the one writer (D106). A store that throws
 * (file gone, disk error, closed) answers 503.
 *
 * HELD (D263 unit 3): while an upgrade holds the book, the answer is `{"ok":true,"held":true}`. The
 * process is healthy and reads work; writes are refused at the store. `till-server` reads the flag to
 * prove the new version started held; it says nothing a scanner can use.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import type { SqliteStore } from '../core/store/sqlite-store.js';

export const HEALTHZ_PATH = '/healthz';

/** True when the book can be read right now. Never throws. */
export function bookIsReadable(store: Pick<SqliteStore, 'db'>): boolean {
  try {
    const row = store.db.prepare('SELECT COUNT(*) AS n FROM sqlite_master').get() as { n?: unknown } | undefined;
    return typeof row?.n === 'number';
  } catch {
    return false;
  }
}

/** Serve `/healthz` for GET and HEAD; anything else on the path is 405. Always handles the request. */
export function serveHealthz(
  req: IncomingMessage,
  res: ServerResponse,
  store: Pick<SqliteStore, 'db'> & Partial<Pick<SqliteStore, 'isHeld'>>,
): void {
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { ...headers, allow: 'GET, HEAD' });
    res.end(JSON.stringify({ ok: false }));
    req.resume();
    return;
  }
  const ok = bookIsReadable(store);
  res.writeHead(ok ? 200 : 503, headers);
  const held = ok && store.isHeld?.() === true;
  res.end(req.method === 'HEAD' ? undefined : JSON.stringify(held ? { ok, held: true } : { ok }));
}
