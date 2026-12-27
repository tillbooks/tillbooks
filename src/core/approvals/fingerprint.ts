/**
 * A44 S1, US-A44.126 (FR8.08): THE FINGERPRINT OF A DOCUMENT, the version an approver saw.
 *
 * One digest per kind over exactly the fields the kind declares (`KIND_DEFS[].fingerprintFields`, spec §4.1): a
 * field the kind does not declare never changes it, so a formatting-only edit (a note, a text, a workflow stamp)
 * keeps the approval; any declared field that moves changes it, and S2's decide transaction refuses
 * `approval_version_mismatch` on a difference (§4.2b).
 *
 *  - `canonicalFingerprint(kind, facts)` is pure: the kind's declared fields picked from `facts` (a missing one
 *    counts as null), serialised with sorted keys (`canonicalJson`), hashed with SHA-256, prefixed `a44f1:`.
 *  - `documentFingerprint(ctx, kind, documentId)` reads the document's current row and hashes it. The supplier bill
 *    REUSES the bill's own `approvalFingerprintOf` (`vbf2:`, the approval-race repair, `vendorBill.ts`), which
 *    already hashes what approving would post: one bill, one fingerprint, never a second one beside it.
 *
 * S1 reads four kinds by document (`DOCUMENT_KINDS`); every other kind is fingerprinted by its adapter when its
 * step builds it (docs/planning/a44-step1-questions.md Q6). §H-TENANT on every read.
 */

import { createHash } from 'node:crypto';
import { poNetKnown } from '../purchase/purchaseOrders.js';
import { requisitionBaseRappen, unpricedNeedsApproval } from '../procurement/requisitionAmount.js';
import type { WorkspaceContext } from '../context.js';
import { canonicalJson } from '../store/idempotencyArgs.js';
import { approvalFingerprintOf, billApprovalAmount } from '../purchase/vendorBill.js';
import { readVendorBillRow } from '../purchase/reads.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { kindDef, type ApprovalKind, type DocumentKind } from './kinds.js';

/** The prefix of an engine fingerprint (the bill keeps its own `vbf2:`). */
export const FINGERPRINT_PREFIX = 'a44f1:';

// The kinds whose document S1 reads by id, and the verb that reads each on its own, live in the leaf `./kinds.ts`
// (the access map reads them without importing this module).
export { DOCUMENT_KINDS, DOCUMENT_READ_VERB, isDocumentKind, type DocumentKind } from './kinds.js';

/** The pure digest of `facts` under `kind`'s declared fields. */
export function canonicalFingerprint(kind: ApprovalKind, facts: Readonly<Record<string, unknown>>): string {
  const picked: Record<string, unknown> = {};
  for (const field of kindDef(kind).fingerprintFields) picked[field] = facts[field] ?? null;
  return FINGERPRINT_PREFIX + createHash('sha256').update(canonicalJson({ kind, fields: picked })).digest('hex');
}

/** The document facts the route and the fingerprint read: its amount in the base currency, who entered it. */
export interface DocumentFacts {
  kind: DocumentKind;
  documentId: string;
  /** The amount the kind's TILL-Standard row compares, in Rappen of the base currency; null when it cannot be known. */
  amountBaseMinor: number | null;
  /** The document's own currency. */
  currency: string;
  /** Why the amount is null (`missing_fx_rate`), else null. */
  amountGap: string | null;
  /** Who entered the document, and who submitted it where the kind records it. */
  createdBy: string | null;
  submittedBy: string | null;
  /** The document's status as its own table says it. */
  status: string;
  /**
   * L1 (critic 20.12.2026): the document is past its approval (`already_approved`: the bill's `approved_at`, the run's
   * `released_at`, the order's `approval_status`, an approved requisition) or out of the flow (`closed`: no longer a
   * draft or a pending request), read from the same fields the site reads; null while it may still wait.
   */
  decided: DocumentDecided;
  fingerprint: string;
}

export type DocumentDecided = 'already_approved' | 'closed' | null;

type Row = Record<string, unknown>;

const baseCurrency = baseCurrencyOf;

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/** A posting-plan refusal the preview words as a missing rate (the Studio's «Kurs fehlt»). */
const RATE_GAPS: readonly string[] = ['needs_fx_rate', 'invalid_fx_rate'];

function billFacts(ctx: WorkspaceContext, documentId: string): DocumentFacts | null {
  const bill = readVendorBillRow(ctx, documentId);
  if (bill === undefined) return null;
  const row = bill as unknown as Row;
  // H1 (critic 20.12.2026): the very amount the posting chokepoint compares (payable less a retention, the bill's rate
  // or the table rate of the bill date), from the one function `postBillRow` calls. Never a second computation here.
  const compared = billApprovalAmount(ctx, bill);
  const amount = compared.ok ? compared.amountBaseMinor : null;
  const gap = compared.ok ? null : RATE_GAPS.includes(compared.error) ? 'missing_fx_rate' : compared.error;
  return {
    kind: 'vendor_bill',
    documentId: bill.id,
    amountBaseMinor: amount,
    currency: String(row['currency']),
    amountGap: gap,
    createdBy: str(row['created_by']),
    submittedBy: str(row['created_by']),
    status: String(row['status']),
    decided: (row['approved_at'] ?? null) !== null ? 'already_approved' : String(row['status']) !== 'draft' ? 'closed' : null,
    fingerprint: approvalFingerprintOf(ctx, bill),
  };
}

function runFacts(ctx: WorkspaceContext, documentId: string): DocumentFacts | null {
  const db = ctx.store.db;
  const run = db.prepare('SELECT * FROM payment_batch WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as Row | undefined;
  if (run === undefined) return null;
  const items = db
    .prepare('SELECT vendor_bill_id, amount_minor, currency, creditor_iban FROM payment_batch_item WHERE workspace_id = ? AND batch_id = ? ORDER BY seq, rowid')
    .all(ctx.workspaceId, documentId) as Row[];
  const base = baseCurrency(ctx);
  const currency = str(items[0]?.['currency']) ?? base;
  const sum = items.reduce((n, it) => n + Number(it['amount_minor']), 0);
  return {
    kind: 'payment_run',
    documentId,
    // Today a run in a foreign currency needs a release whatever its sum (`needsRelease`): no CHF amount exists.
    amountBaseMinor: currency === base ? sum : null,
    currency,
    amountGap: currency === base ? null : 'foreign_currency',
    createdBy: str(run['created_by']),
    submittedBy: str(run['created_by']),
    status: String(run['status']),
    decided: (run['released_at'] ?? null) !== null ? 'already_approved' : String(run['status']) !== 'draft' ? 'closed' : null,
    fingerprint: canonicalFingerprint('payment_run', {
      items: items.map((it) => ({ bill: it['vendor_bill_id'], amount: it['amount_minor'], iban: it['creditor_iban'] })),
      currency,
      debtorAccount: run['bank_account_id'] ?? null,
      executionDate: run['execution_date'] ?? null,
      fileHash: null,
    }),
  };
}

function orderFacts(ctx: WorkspaceContext, documentId: string): DocumentFacts | null {
  const db = ctx.store.db;
  const po = db.prepare('SELECT * FROM purchase_order WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as Row | undefined;
  if (po === undefined) return null;
  // A line nobody has a price for: the amount cannot be known, and `po_submit` and `po_send` refuse the order.
  const known = poNetKnown(ctx, documentId) !== null;
  const lines = db
    .prepare('SELECT item_id, qty_milli, qty, unit_price_rappen, unit_price_micro, tax_code, project_id FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort, id')
    .all(ctx.workspaceId, documentId) as Row[];
  // D354 buy-places: hashed only where a line names one, so the fingerprint of every other order stays what it was.
  const places = (db.prepare('SELECT location_id FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort, id').all(ctx.workspaceId, documentId) as Row[]).map((l) => l['location_id'] || null);
  return {
    kind: 'purchase_order',
    documentId,
    amountBaseMinor: known ? Number(po['total_base_rappen']) : null,
    currency: String(po['currency']),
    amountGap: known ? null : 'price_unknown',
    createdBy: str(po['created_by']),
    submittedBy: str(po['submitted_by']),
    status: String(po['status']),
    // `poNeedsApproval` reads `approval_status`; past `po_send` (no longer a draft) nothing asks for it again.
    decided: po['approval_status'] === 'approved' ? 'already_approved' : String(po['status']) !== 'draft' ? 'closed' : null,
    fingerprint: canonicalFingerprint('purchase_order', {
      supplier: po['supplier_contact_id'],
      currency: po['currency'],
      rate: po['fx_rate'],
      lines,
      totalBaseRappen: po['total_base_rappen'],
      deliveryAddress: { kind: po['deliver_to_kind'], contact: po['deliver_to_contact_id'], text: po['deliver_to_text'], location: po['location_id'], ...(places.some((p) => p !== null) ? { lines: places } : {}) },
    }),
  };
}

/** A requisition's status past its approval, or out of the flow (`REQUISITION_STATUSES`, `requisition.ts`). */
const REQUISITION_DECIDED: Readonly<Record<string, DocumentDecided>> = {
  approved: 'already_approved',
  partially_converted: 'already_approved',
  converted: 'already_approved',
  rejected: 'closed',
  cancelled: 'closed',
  closed: 'closed',
};

function requisitionFacts(ctx: WorkspaceContext, documentId: string): DocumentFacts | null {
  const db = ctx.store.db;
  const req = db.prepare('SELECT * FROM requisition WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as Row | undefined;
  if (req === undefined) return null;
  const lines = db
    .prepare('SELECT item_id, qty_milli, estimated_unit_cost_rappen, estimated_total_rappen, price_unknown FROM requisition_line WHERE workspace_id = ? AND requisition_id = ? ORDER BY line_no, id')
    .all(ctx.workspaceId, documentId) as Row[];
  const currency = String(req['currency'] ?? baseCurrency(ctx));
  const total = Number(req['total_estimated_rappen']);
  // A line nobody has a price for: the value is not known and the request waits, whatever the limit. It is hashed only
  // where it is set, so the fingerprint of every other request stays what it was.
  const unknown = lines.some((l) => l['price_unknown'] === 1) && unpricedNeedsApproval(ctx);
  const base = unknown ? null : requisitionBaseRappen(ctx, { currency, total_estimated_rappen: total });
  return {
    kind: 'requisition',
    documentId,
    amountBaseMinor: base,
    currency,
    amountGap: unknown ? 'price_unknown' : base === null ? 'missing_fx_rate' : null,
    createdBy: str(req['created_by']),
    submittedBy: str(req['requester_id']) ?? str(req['created_by']),
    status: String(req['status']),
    decided: REQUISITION_DECIDED[String(req['status'])] ?? null,
    fingerprint: canonicalFingerprint('requisition', {
      lines: lines.map(({ price_unknown: unpriced, ...l }) => (unpriced === 1 ? { ...l, price_unknown: 1 } : l)),
      estimatedTotalRappen: req['total_estimated_rappen'],
      costCenter: req['cost_center_id'],
      requester: req['requester_id'],
    }),
  };
}

/** The facts of a document of this workspace, or null when there is none by that id. */
export function documentFacts(ctx: WorkspaceContext, kind: DocumentKind, documentId: string): DocumentFacts | null {
  switch (kind) {
    case 'vendor_bill':
      return billFacts(ctx, documentId);
    case 'payment_run':
      return runFacts(ctx, documentId);
    case 'purchase_order':
      return orderFacts(ctx, documentId);
    case 'requisition':
      return requisitionFacts(ctx, documentId);
  }
}

/** The fingerprint of a document of this workspace as it is now, or null when there is none by that id. */
export function documentFingerprint(ctx: WorkspaceContext, kind: DocumentKind, documentId: string): string | null {
  return documentFacts(ctx, kind, documentId)?.fingerprint ?? null;
}
