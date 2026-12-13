/**
 * untrusted.ts: the untrusted-bytes folder (A36 section 4.2, "The wire keeps the last 20 raw untrusted
 * responses beside the keystore file (never E00, SQLite or a backup), to tell a verifier bug from
 * interference").
 *
 * An `untrusted_response` is the one failure that means either someone other than the bank answered,
 * or TILL's own verifier is wrong. Nothing from such a response is ever used, so the raw bytes are the
 * only evidence that can tell the two apart once a fixed TILL version reads them again. The same holds
 * for an answer refused as a `protocol_error` (critic W4): an unsigned-by-design answer to HEV, INI, HIA
 * or HPB the strict reader will not read is exactly where a mismatch with ZKB would show first at the
 * test platform (R1a). Both are kept here, in a folder the host names (beside the keystore file), as
 * private files (0600 in a 0700 folder), and only the newest `keep` (default 20) survive, each at most
 * `maxBytes` (default 4 MiB; a longer answer keeps its head and says `-truncated` in its name). They
 * never enter the books, E00, SQLite or a backup.
 *
 * Keeping is best effort by design: a full disk or a missing folder must never turn an untrusted
 * response into a crash, and a failure to keep changes nothing about what was refused.
 */

import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface UntrustedEntry {
  orderType: string;
  phase: string;
  detail: string;
  bytes: Uint8Array;
}

export interface UntrustedKeeper {
  keep(entry: UntrustedEntry): void;
}

const FILE_PATTERN = /^\d{8}T\d{9}Z-\d{6}-[A-Za-z0-9_-]+\.xml$/;

/** One kept answer holds at most this much (a genuine EBICS answer is about 1.4 MiB at most). */
export const MAX_KEPT_BYTES = 4 * 1024 * 1024;

function safeLabel(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'unknown';
}

/** A keeper writing into `dir`, pruning to the newest `keep` files. */
export function untrustedFolder(dir: string, opts: { keep?: number; clock?: () => Date; maxBytes?: number } = {}): UntrustedKeeper {
  const limit = opts.keep ?? 20;
  const maxBytes = opts.maxBytes ?? MAX_KEPT_BYTES;
  const clock = opts.clock ?? (() => new Date());
  let counter = 0;
  return {
    keep(entry) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const stamp = clock().toISOString().replace(/[-:.]/g, '');
        counter = (counter + 1) % 1_000_000;
        const truncated = entry.bytes.length > maxBytes;
        const detail = truncated ? `${safeLabel(entry.detail)}-truncated` : safeLabel(entry.detail);
        const name = `${stamp}-${String(counter).padStart(6, '0')}-${safeLabel(entry.orderType)}-${safeLabel(entry.phase)}-${detail}.xml`;
        writeFileSync(join(dir, name), truncated ? entry.bytes.subarray(0, maxBytes) : entry.bytes, { mode: 0o600, flag: 'wx' });
        const files = readdirSync(dir)
          .filter((f) => FILE_PATTERN.test(f))
          .sort();
        for (const old of files.slice(0, Math.max(0, files.length - limit))) rmSync(join(dir, old), { force: true });
      } catch {
        // Best effort: see the header.
      }
    },
  };
}
