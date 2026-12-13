/**
 * transaction.ts: the one download service, and the wire's book of bank TransactionIDs.
 *
 * THE SERVICE (A36 D-A36.3). Exactly one BTF is ever requested: EOP / CH / ZIP / camt.053, message
 * version 08 (ZKB's `EOP_CH_camt.053_08_-_ZIP`). It is fixed in code, with no capture path: ZKB's test
 * platform defines only the versioned camt.053 BTFs and version 04 ends in November 2026, so 08 is the
 * one both accept. A caller may pass the BTF for clarity, but only this one; anything else is refused
 * before a request is built (`btf_refused`). Never camt.054 (REP), camt.052, PSR or HAC.
 *
 * THE BOOK (A36 D-A36.4 and D-A36.5; design rev 13, section 1.1 points 6 and 7). The receipt handle
 * is the bank's own TransactionID, not a token the wire or the core mints: the core receives it with
 * the downloaded container, persists it with the files, and hands it back for the receipt once the
 * commit is durable. The book records, per connection:
 *  - every TransactionID a VERIFIED initialisation response carried, whatever its return code, so a
 *    replayed initialisation (a genuine old response served again) is refused as
 *    `replayed_transaction`: the bank assigns each TransactionID once, so only a replay repeats one;
 *  - which transactions were fully downloaded, verified and handed over, and are awaiting their
 *    receipt. Only those may be receipted: a receipt is never sent for data the core did not get.
 * The book lives in memory, per wire instance. After a restart the bank re-offers anything not
 * receipted (a new transaction), and the core's payload-hash dedupe absorbs the repeat; a replay
 * across restarts is caught by the core's own record of TransactionIDs (A36 core half).
 */

import type { EbicsBtf } from '../types/core-contract.js';

/** The one BTF the wire requests (ZKB `EOP_CH_camt.053_08_-_ZIP`). */
export const STATEMENT_BTF: {
  readonly serviceName: string;
  readonly scope: string;
  readonly containerType: string;
  readonly msgName: string;
  readonly msgVersion: string;
} = Object.freeze({
  serviceName: 'EOP',
  scope: 'CH',
  containerType: 'ZIP',
  msgName: 'camt.053',
  msgVersion: '08',
});

/** Is `btf` absent or exactly the statement BTF (every field it names must match)? */
export function isStatementBtf(btf: EbicsBtf | undefined): boolean {
  if (btf === undefined) return true;
  if (btf.serviceName !== STATEMENT_BTF.serviceName || btf.msgName !== STATEMENT_BTF.msgName) return false;
  if (btf.scope !== undefined && btf.scope !== STATEMENT_BTF.scope) return false;
  if (btf.containerType !== undefined && btf.containerType !== STATEMENT_BTF.containerType) return false;
  if (btf.msgVersion !== undefined && btf.msgVersion !== STATEMENT_BTF.msgVersion) return false;
  return true;
}

/** A TransactionID is hexBinary of 16 octets (ebics_types_H005.xsd TransactionIDType). */
export function isTransactionId(value: string): boolean {
  return /^[0-9A-Fa-f]{32}$/.test(value);
}

/** The comparable form of a TransactionID (hexBinary is case-insensitive). */
export function normaliseTransactionId(value: string): string {
  return value.toUpperCase();
}

/** How many TransactionIDs are remembered per connection before the oldest is forgotten. */
const SEEN_LIMIT = 4096;

export class TransactionBook {
  private readonly seen = new Map<string, Set<string>>();
  /** connection -> normalised TransactionID -> the TransactionID exactly as the bank wrote it. */
  private readonly delivered = new Map<string, Map<string, string>>();

  /**
   * Record a TransactionID a verified initialisation response carried. Returns false when it was
   * recorded before for this connection: the response is a replay.
   */
  recordInitialisation(connection: string, transactionId: string): boolean {
    const id = normaliseTransactionId(transactionId);
    let set = this.seen.get(connection);
    if (set === undefined) {
      set = new Set();
      this.seen.set(connection, set);
    }
    if (set.has(id)) return false;
    set.add(id);
    if (set.size > SEEN_LIMIT) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    return true;
  }

  /** The transaction was downloaded, verified and handed to the core: it may now be receipted. */
  markDelivered(connection: string, transactionId: string): void {
    let map = this.delivered.get(connection);
    if (map === undefined) {
      map = new Map();
      this.delivered.set(connection, map);
    }
    map.set(normaliseTransactionId(transactionId), transactionId);
  }

  /** The TransactionID as the bank wrote it, when it awaits a receipt; else null. */
  deliveredAs(connection: string, transactionId: string): string | null {
    return this.delivered.get(connection)?.get(normaliseTransactionId(transactionId)) ?? null;
  }

  /** The receipt got a verified answer (any code): the transaction is closed on both sides. */
  close(connection: string, transactionId: string): void {
    this.delivered.get(connection)?.delete(normaliseTransactionId(transactionId));
  }
}
