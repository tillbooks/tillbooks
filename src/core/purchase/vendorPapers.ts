/**
 * D342 (buy-proof, A18 US-A18.25): the papers a supplier owes before it is paid (an insurance certificate, a proof of
 * social insurance, a permit), each with the day it is valid until.
 *
 * `creditor_payments.vendor_papers` decides what they do: `off` (default) nothing, `warn` the bill says what is owed,
 * `hold` the bill also stays out of every payment run until the paper is there. The hold is WORKED OUT on every read, never
 * stored: a certificate that runs out holds the next run without anybody setting a hold, and the new one frees it again. It
 * is said through the bill's own `holdReason`, the one door a run asks, so no run has a second rule.
 *
 * One bill can be let through, with a reason where `bills.hold_reason` asks for one (`set_vendor_bill_hold` with `hold: false`), kept as an append-only row.
 */
import { normalizeText } from '../text/normalize.js';
import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, optionalText, requireString } from '../ledger/inputGuards.js';
import { bookToday } from '../time/day.js';
import { getSetting } from '../settings/settings.js';
import { resolveContactRef } from '../sales/contact.js';

export type VendorPaperRule = 'off' | 'warn' | 'hold';
export type VendorPaperState = 'ok' | 'missing' | 'expired';

export interface VendorPaper {
  paperId: string;
  vendorId: string;
  name: string;
  /** When the supplier was asked for it. */
  askedAt: string;
  state: VendorPaperState;
  receivedOn: string | null;
  /** The last day it counts; null on a paper that never runs out. */
  validUntil: string | null;
  note: string | null;
}

interface PaperRow {
  id: string;
  contact_id: string;
  name: string;
  created_at: string;
  received_on: string | null;
  valid_until: string | null;
  note: string | null;
}

const nameKey = (name: string): string => normalizeText(name, 'NFC').toLocaleLowerCase('de-CH');
const STATE_RANK: Record<VendorPaperState, number> = { ok: 2, expired: 1, missing: 0 };
const countsLonger = (a: VendorPaper, b: VendorPaper): boolean =>
  STATE_RANK[a.state] !== STATE_RANK[b.state] ? STATE_RANK[a.state] > STATE_RANK[b.state] : a.state !== 'missing' && (a.validUntil ?? '9999-12-31') > (b.validUntil ?? '9999-12-31');

/** The supplier a contact stands for today: itself, or the one it was merged into. */
function supplierNow(ctx: WorkspaceContext, vendorId: string): string {
  return resolveContactRef(ctx, vendorId)?.id ?? vendorId;
}

export function vendorPaperRule(ctx: WorkspaceContext): VendorPaperRule {
  return getSetting<VendorPaperRule>(ctx, 'creditor_payments.vendor_papers');
}

/** The papers asked for, each with its newest receipt that had arrived by `asOf`. §H-TENANT. */
function papersOn(ctx: WorkspaceContext, asOf: string, vendorId?: string): VendorPaper[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT p.id, p.contact_id, p.name, p.created_at, r.received_on, r.valid_until, r.note
         FROM vendor_paper p
         LEFT JOIN vendor_paper_receipt r ON r.rowid = (
           SELECT x.rowid FROM vendor_paper_receipt x WHERE x.workspace_id = p.workspace_id AND x.paper_id = p.id AND x.received_on <= ?
            ORDER BY x.received_on DESC, x.rowid DESC LIMIT 1)
        WHERE p.workspace_id = ? AND p.dropped_at IS NULL AND (? IS NULL OR p.contact_id = ?)
        ORDER BY p.contact_id, p.name COLLATE NOCASE`,
    )
    .all(asOf, ctx.workspaceId, vendorId ?? null, vendorId ?? null) as PaperRow[];
  const papers: VendorPaper[] = rows.map((r) => ({
    paperId: r.id,
    vendorId: r.contact_id,
    name: r.name,
    askedAt: r.created_at,
    state: r.received_on === null ? 'missing' : r.valid_until !== null && r.valid_until < asOf ? 'expired' : 'ok',
    receivedOn: r.received_on,
    validUntil: r.valid_until,
    note: r.note,
  }));
  // After a merge one supplier can hold the same paper twice: it is one paper, and the receipt that counts longest counts.
  const one = new Map<string, VendorPaper>();
  for (const p of papers) {
    const key = JSON.stringify([p.vendorId, nameKey(p.name)]);
    const have = one.get(key);
    if (have === undefined) one.set(key, p);
    else one.set(key, { ...(countsLonger(p, have) ? p : have), askedAt: p.askedAt < have.askedAt ? p.askedAt : have.askedAt });
  }
  return [...one.values()];
}

/** What the supplier of one bill owes today, and whether that holds the bill. Nothing while the setting is off. */
export function papersOwedFor(ctx: WorkspaceContext, bill: { id: string; contact_id: string }): { owed: VendorPaper[]; holds: boolean; waivedReason: string | null } {
  const rule = vendorPaperRule(ctx);
  if (rule === 'off') return { owed: [], holds: false, waivedReason: null };
  // A posted bill keeps the supplier it was booked on; the papers follow a merge, so they are asked of the one left.
  const owed = papersOn(ctx, bookToday(ctx), supplierNow(ctx, bill.contact_id)).filter((p) => p.state !== 'ok');
  if (owed.length === 0 || rule === 'warn') return { owed, holds: false, waivedReason: null };
  const waiver = ctx.store.db
    .prepare('SELECT reason, created_at FROM vendor_paper_waiver WHERE workspace_id = ? AND vendor_bill_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(ctx.workspaceId, bill.id) as { reason: string; created_at: string } | undefined;
  // Who let the bill through decided about the papers asked for by then; one asked for later holds it again.
  const holds = waiver === undefined || owed.some((p) => p.askedAt > waiver.created_at);
  return { owed, holds, waivedReason: holds ? null : waiver.reason };
}

/** The hold in words, as a run refuses with it. */
export function papersHoldText(owed: readonly VendorPaper[]): string {
  return `Unterlagen fehlen: ${owed.map((p) => (p.state === 'expired' ? `${p.name} (abgelaufen)` : p.name)).join(', ')}`;
}

/** Let one bill through although papers are owed. Inside the caller's transaction; append-only. */
export function waivePapersForBill(ctx: WorkspaceContext, billId: string, reason: string): void {
  ctx.store.db
    .prepare('INSERT INTO vendor_paper_waiver (id, workspace_id, vendor_bill_id, reason, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(ctx.ids.next('vpw'), ctx.workspaceId, billId, reason, ctx.actor, ctx.clock.now());
}

export interface SetVendorPaperInput {
  vendorId: string;
  /** The paper's name; the same name (in any case) is the same paper. */
  name: string;
  /** The paper arrived; today unless `receivedOn` says when. `receivedOn` or `validUntil` alone say it too. */
  received?: boolean;
  receivedOn?: string;
  /** The last day it is valid. */
  validUntil?: string;
  note?: string;
  idempotencyKey: string;
}

/** Ask a supplier for a paper, and record it when it is there. Every receipt is one append-only row. */
export function setVendorPaper(ctx: WorkspaceContext, input: SetVendorPaperInput): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard =
    requireString(input.vendorId, 'vendorId') ??
    requireString(input.name, 'name') ??
    optionalDate(input.receivedOn, 'receivedOn') ??
    optionalDate(input.validUntil, 'validUntil') ??
    optionalText(input.note, 'note') ??
    requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const name = input.name.trim();
  if (name === '' || name.length > 120) return err('invalid_input', { field: 'name', reason: 'one to 120 characters' });
  const today = bookToday(ctx);
  if (input.received !== undefined && typeof input.received !== 'boolean') return err('invalid_input', { field: 'received' });
  const arrived = input.received === true || input.receivedOn !== undefined || input.validUntil !== undefined;
  const receivedOn = input.receivedOn ?? today;
  if (arrived && receivedOn > today) return err('invalid_input', { field: 'receivedOn', reason: 'in the future' });
  if (input.validUntil !== undefined && input.validUntil < receivedOn) return err('invalid_input', { field: 'validUntil', reason: 'before it arrived' });
  if (input.note !== undefined && !arrived) return err('invalid_input', { field: 'note', reason: 'the note belongs to a paper that arrived' });
  const vendorId = supplierNow(ctx, input.vendorId);
  const verb = 'set_vendor_paper';
  const scopedKey = JSON.stringify([verb, input.vendorId, input.idempotencyKey]);
  return ctx.store.tx(() => {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, verb);
    if (replayed !== undefined) return replayed;
    const db = ctx.store.db;
    const vendor = db.prepare('SELECT party_role FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, vendorId) as { party_role: string } | undefined;
    if (vendor === undefined) return err('not_found', { vendorId: input.vendorId });
    if (vendor.party_role !== 'vendor' && vendor.party_role !== 'both') return err('needs_vendor', { vendorId: input.vendorId });
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, verb, () => {
      const at = ctx.clock.now();
      // Compared here and not by SQLite, whose NOCASE knows no umlauts.
      const asked = db.prepare('SELECT id, name FROM vendor_paper WHERE workspace_id = ? AND contact_id = ? AND dropped_at IS NULL ORDER BY rowid').all(ctx.workspaceId, vendorId) as { id: string; name: string }[];
      const known = asked.find((p) => nameKey(p.name) === nameKey(name));
      const paperId = known?.id ?? ctx.ids.next('vpaper');
      if (known === undefined) {
        db.prepare('INSERT INTO vendor_paper (id, workspace_id, contact_id, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(paperId, ctx.workspaceId, vendorId, name, ctx.actor, at);
      }
      if (arrived) {
        db.prepare('INSERT INTO vendor_paper_receipt (id, workspace_id, paper_id, received_on, valid_until, note, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ctx.ids.next('vpr'), ctx.workspaceId, paperId, receivedOn, input.validUntil ?? null, input.note?.trim() || null, ctx.actor, at);
      }
      ctx.audit.record({ entityKind: 'contact', entityId: vendorId, action: arrived ? 'vendor_paper_received' : 'vendor_paper_asked', actor: ctx.actor, at });
      return ok({ paperId, paper: papersOn(ctx, today, vendorId).find((p) => p.paperId === paperId) });
    });
  });
}

/** Stop asking a supplier for a paper. Its receipts stay. */
export function dropVendorPaper(ctx: WorkspaceContext, input: { paperId: string; idempotencyKey: string }): Result {
  const capable = ctx.capabilities.assert('pay');
  if (!capable.ok) return capable;
  const guard = requireString(input.paperId, 'paperId') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const verb = 'drop_vendor_paper';
  const scopedKey = JSON.stringify([verb, input.paperId, input.idempotencyKey]);
  return ctx.store.tx(() => {
    const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, scopedKey, verb);
    if (replayed !== undefined) return replayed;
    const paper = ctx.store.db.prepare('SELECT contact_id, name, dropped_at FROM vendor_paper WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.paperId) as
      | { contact_id: string; name: string; dropped_at: string | null }
      | undefined;
    if (paper === undefined || paper.dropped_at !== null) return err('not_found', { paperId: input.paperId });
    return ctx.store.rememberIdempotent(ctx.workspaceId, scopedKey, verb, () => {
      const at = ctx.clock.now();
      const same = (ctx.store.db.prepare('SELECT id, name FROM vendor_paper WHERE workspace_id = ? AND contact_id = ? AND dropped_at IS NULL').all(ctx.workspaceId, paper.contact_id) as { id: string; name: string }[])
        .filter((p) => nameKey(p.name) === nameKey(paper.name));
      const drop = ctx.store.db.prepare('UPDATE vendor_paper SET dropped_at = ?, dropped_by = ? WHERE workspace_id = ? AND id = ?');
      for (const p of same) drop.run(at, ctx.actor, ctx.workspaceId, p.id);
      ctx.audit.record({ entityKind: 'contact', entityId: paper.contact_id, action: 'vendor_paper_dropped', actor: ctx.actor, at });
      return ok({ paperId: input.paperId, vendorId: paper.contact_id, name: paper.name });
    });
  });
}

/** What suppliers owe and what is there, on a day (default today). */
export function listVendorPapers(ctx: WorkspaceContext, input: { vendorId?: string; asOf?: string } = {}): Result {
  const guard = optionalText(input.vendorId, 'vendorId') ?? optionalDate(input.asOf, 'asOf');
  if (guard) return guard;
  const asOf = input.asOf ?? bookToday(ctx);
  const papers = papersOn(ctx, asOf, input.vendorId === undefined ? undefined : supplierNow(ctx, input.vendorId));
  return ok({ asOf, rule: vendorPaperRule(ctx), papers, owed: papers.filter((p) => p.state !== 'ok').length });
}
