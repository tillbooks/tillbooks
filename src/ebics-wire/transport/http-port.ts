/**
 * The HTTP seam. Production is the synchronous worker+Atomics bridge (sync-http.ts, a later phase);
 * tests inject an in-process synchronous handler (the mock bank), so the whole protocol layer is
 * exercised with ZERO sockets. See design.md section 0.1 and section 6.
 *
 * The wire is synchronous by contract (the OSS seam returns plain unions, not Promises), so this
 * port is synchronous too: `post` blocks until the response bytes are back.
 */
export interface HttpPort {
  /** POST `body` to `url` and return the raw response bytes. Throws on transport failure. */
  post(url: string, body: Uint8Array, headers?: Record<string, string>): Uint8Array;
}
