/**
 * D00 US-D00.54 (row use-draft-hint, R1): «Stammdaten geändert» on an open draft.
 *
 * A draft line that a fill stamped (`filled_price_minor`, `filled_tax_code`, `filled_account_id`, written by the
 * filler) shows a hint PER FIELD when the item's value moved away from what was filled, and only while the line's
 * own value still equals its filled value: a typed price, VAT code or account is the person's, never hinted and
 * never overwritten («alle übernehmen» skips it). Issued documents never show a hint.
 *
 * `masterdata.drafts` (company): `off` (default, D278: a one-person book shows no badge) answers none; `hint` answers the changes; `refresh` answers them with `apply: auto`
 * (the Studio takes them on open, through the same versioned write); `off` answers none.
 *
 * Taking a change (`document_item_changes_apply`) is versioned: the caller names the `version` the read answered
 * (the draft's stored version, US-A10.31, and a mark of every change shown), and the take reads both again inside its
 * transaction. The draft's part only grows, so a price that comes back never brings an old version back, and a key made
 * of the version never replays an older take. A draft or an item that moved meanwhile (a price the hint showed as 130.00 now 140.00) is refused
 * `draft_changed` (refetch, retry): the take never writes a value the person did not see (G0 code critic, 1).
 * A change on a line whose item is now archived or a draft is refused (`item_archived`, `item_draft`). The write
 * keeps the line ids, sets the new value and its filled stamp, recomputes the line and the draft totals, and posts
 * nothing. One call under one key writes once (a replay answers the first result).
 *
 * D00 G1 re-cut (19.12.2026, `g1-recut-design-1912.md` v2 points 2, 4, 5, 7): a line's stamp is fixed. The refill
 * prices for the line's STAMPED triple (unit, factor), never the name's live factor, and the price is written through
 * the one line writer (`updateLinePrice`, which refuses a price for another triple). When the item prices that unit
 * by name and the factor changed, no price for the stamped factor exists: the change is blocked `unit_factor_changed`
 * and carries a `restamp` offer (the live factor and its price). The person takes it explicitly: `restamp: [position]`
 * on the apply re-stamps the line and writes the new price in one write (`restampLine`), audited as one change.
 * The version hashes the stamp, so a factor change between the read and the take is `draft_changed`.
 */
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/index.js';
import { touchDraft, withRevision } from './documentRevisions.js';
import { isMandateInvoice } from '../retainers/voidDraft.js';
import { draftFollows, guardDraftLineChange } from './draftLineHooks.js';
import { bookToday } from './documentNumbering.js';
import { fillLineFromItem, type LineFillOk } from './lineFill.js';
import { filledUnitPrice, manualPrice, restampLine, updateLinePrice, type UnitPrice } from './lineWriter.js';
import { DRAFT_ACCOUNT_AGENT_ANSWER_KEY, agentMayNotAnswer } from './draftAccount.js';
import { takeAccount } from './writtenAccount.js';
import { DiscountRefused, storedDiscount, type DiscountColumns } from './lineDiscount.js';
import { holdParts } from './orderDiscount.js';
import { captureLinks, repointLinks } from './orderInvoiceLink.js';
import { decideLines, decisionOf, itemFactsOf, stampOfColumns, type LineDecision, type StoredLine } from './lineDecision.js';
import { priceDayOf } from './priceDay.js';
import { stockUnitOf, unitChanges, unitFactor, unitsOn } from './itemUnits.js';
import { keepsItsSize, readPriceLines } from './linePrice.js';
import { appendAuditLog } from '../ledger/auditLog.js';

export const DRAFT_HINT_MODES = ['hint', 'refresh', 'off'] as const;
export type DraftHintMode = (typeof DRAFT_HINT_MODES)[number];

/**
 * A take that no longer matches what the hint showed (a stale version, a guarded update that found 0 rows): thrown
 * inside the transaction so nothing of the call is kept and the refusal is not remembered under the key (R5).
 */
class DraftChanged extends Error {
  constructor(readonly documentId: string) {
    super('draft_changed');
  }
}

/** The refusal of a take only a person may do: thrown like the one above, so its key stays free for that person. */
class TakeIsAPersons extends Error {
  constructor(readonly detail: Record<string, unknown>) {
    super('human_only');
  }
}

export type ChangedField = 'unitPriceMinor' | 'taxCode' | 'accountId';

export interface ItemChange {
  lineId: string;
  position: number;
  itemId: string;
  field: ChangedField;
  from: number | string | null;
  to: number | string | null;
  /**
   * The filler refuses the item now, named by its refusal code: item_archived, item_draft, item_not_sold,
   * currency_mismatch (the contact's price is in another currency than the draft), tax_code_wrong_direction,
   * archived_tax_code, unit_factor_changed (G1 re-cut). `to` is then null: nothing can be taken for this line.
   */
  blocked: string | null;
  /**
   * G1 re-cut (v2 point 4): on a line blocked `unit_factor_changed`, what an explicit re-stamp would write: the unit's
   * live factor and the price resolved for it. Taken only when the apply names the position in `restamp`.
   */
  restamp?: { unit: string; unitNum: number; unitDen: number; priceMinor: number };
}

/**
 * What a take answers. Every applied and re-stamped line is named by `lineId` (the read's own): a caller mirrors the
 * change onto the line with that id. `position` is the stored position, for people; it is no key, because the caller's
 * list may have moved since the read.
 */
export type DocumentItemChangesApplyOk = {
  documentId: string;
  applied: { lineId: string; position: number; field: ChangedField; from: number | string | null; to: number | string | null }[];
  /** Only when the take re-stamped a line (G1 re-cut). */
  restamped?: { lineId: string; position: number; unit: string; unitNum: number; unitDen: number; from: number | string | null; to: number }[];
  version: string;
  /** The draft's own version after the take (`draftVersion` of every read). */
  draftVersion: number;
};

/** The resolver's priced value behind a change (engine-only, a symbol: never serialised to a caller). */
const PRICE: unique symbol = Symbol('till.g1.hintPrice');
/** The refill's frozen decision (E4, E5): the one line writer compares its write with it (guard 4). */
const DECISION: unique symbol = Symbol('till.g1.hintDecision');
type Priced = ItemChange & { [PRICE]?: UnitPrice; [DECISION]?: LineDecision };
const LEGACY_DECISION: LineDecision = Object.freeze({ kind: 'legacy' });

interface LineRow {
  id: string;
  position: number;
  item_id: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  supply_date: string | null;
  tax_code: string | null;
  optional: number | null;
  filled_price_minor: number | null;
  filled_tax_code: string | null;
  filled_account_id: string | null;
  /** D00 G1 (R1): the line's stamped unit; the refill prices per this unit (null: the stock unit). */
  unit?: string | null;
  unit_num?: number | null;
  unit_den?: number | null;
}

interface DocRow {
  id: string;
  status: string;
  type: string;
  contact_id: string | null;
  currency: string;
  supply_date: string | null;
  credited_document_id: string | null;
  draft_version: number;
}

function readDraft(ctx: WorkspaceContext, documentId: unknown): DocRow | undefined {
  if (typeof documentId !== 'string' || documentId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT id, status, type, contact_id, currency, supply_date, credited_document_id, draft_version FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as DocRow | undefined;
}

/**
 * The same locks `updateDocument` puts on a line change (security review on G0, finding 2): a derived Gutschrift's
 * lines come from the invoice it credits, a Mandat draft's lines are what its retainer draws, and every registered
 * draft-line hook may refuse. Null when the draft's lines may change.
 */
function lineLock(ctx: WorkspaceContext, doc: DocRow): Result | null {
  if (doc.credited_document_id !== null) {
    return err('credit_note_lines_derived', { documentId: doc.id, field: 'lines', creditedDocumentId: doc.credited_document_id });
  }
  if (doc.type === 'invoice' && isMandateInvoice(ctx, doc.id)) return err('mandate_invoice', { documentId: doc.id, field: 'lines' });
  return guardDraftLineChange(ctx, doc.id, 'rewrite');
}

function readLines(ctx: WorkspaceContext, documentId: string): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT id, position, item_id, quantity_milli, unit_price_minor, supply_date, tax_code, optional, filled_price_minor, filled_tax_code, filled_account_id, unit, unit_num, unit_den
         FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position`,
    )
    .all(ctx.workspaceId, documentId) as LineRow[];
}

/**
 * The version of the hint: the draft's own stored version (`document.draft_version`, a counter that only grows), then a
 * mark of the changes shown (line, field, new value, refusal, re-stamp). The mark is there because an ITEM moves without
 * a write on the draft: a new value that moved since the read (the item's price went from 130.00 to 140.00) is another
 * version, so the take refuses instead of writing a value the person never saw.
 */
function versionOf(doc: DocRow, changes: readonly ItemChange[]): string {
  if (changes.length === 0) return String(doc.draft_version);
  const h = createHash('sha256');
  for (const c of changes) h.update(JSON.stringify([c.lineId, c.field, c.to, c.blocked, c.restamp ?? null]));
  return `${doc.draft_version}.${h.digest('hex').slice(0, 12)}`;
}

/**
 * «gilt ab» (US-D00.37): whether a line counts another number than its unit holds on the line's day, held against the
 * stamp itself, whatever unit the price is in and whoever typed it. Asked only of a unit with a dated change: the day of a
 * draft moves on by itself. A line from an order or an offer keeps what was agreed.
 */
function staleStamp(ctx: WorkspaceContext, doc: DocRow, l: LineRow, today: () => string): boolean {
  if (l.item_id === null || typeof l.unit !== 'string' || typeof l.unit_num !== 'number' || typeof l.unit_den !== 'number' || !unitsOn(ctx) || unitChanges(ctx, l.item_id, l.unit).length === 0) return false;
  const live = unitFactor(ctx, l.item_id, l.unit, { at: priceDayOf({ supplyDate: l.supply_date }, { supplyDate: doc.supply_date, documentDate: today }) });
  if (live === undefined || (live.num === l.unit_num && live.den === l.unit_den)) return false;
  return !sizeAgreed(ctx, doc, l);
}

/** Whether the size of a line was agreed in another record (`keepsItsSize`): no hint offers another one. */
function sizeAgreed(ctx: WorkspaceContext, doc: DocRow, l: LineRow): boolean {
  const row = readPriceLines(ctx, doc.id).find((r) => r.id === l.id);
  return row === undefined || keepsItsSize(ctx, row);
}

/**
 * What a fill of each filled line would give NOW, through THE filler (security review on G0, finding 1): the price
 * comes from the resolver for the draft's contact at the line's date in the draft's currency, the VAT code passes
 * the filler's direction and active checks. A field the person typed goes in as typed, so only the filled fields
 * are re-derived. Per field, a change is listed only while the line still holds its filled value.
 */
/** `explain`: the prices are taken in this act, so each carries its steps (D04.2). */
function changesOf(ctx: WorkspaceContext, doc: DocRow, lines: readonly LineRow[], explain = false): Priced[] {
  const item = ctx.store.db.prepare('SELECT revenue_account_id FROM item WHERE workspace_id = ? AND id = ?');
  const out: Priced[] = [];
  let day: string | undefined;
  for (const l of lines) {
    if (l.item_id === null) continue;
    let priceOpen = l.filled_price_minor !== null && l.unit_price_minor === l.filled_price_minor;
    const codeOpen = l.filled_tax_code !== null && l.tax_code === l.filled_tax_code;
    const accountOpen = l.filled_account_id !== null;
    const outdated = staleStamp(ctx, doc, l, () => (day ??= bookToday(ctx)));
    if (!priceOpen && !codeOpen && !accountOpen && !outdated) continue;
    day ??= bookToday(ctx);
    const scope = { supplyDate: doc.supply_date, documentDate: day };
    // G1 re-cut v4.4 (E4, E5): the refill goes through THE decider against the stored line (`lineDecision.ts`). E4
    // names no unit, so the stored stamp is kept (B1, B3: a label too) and the price is resolved for exactly it; E5,
    // the re-stamp offer, names the unit at its live factor (B7). The filler reads the decision, never `line.unit`.
    const stamp =
      typeof l.unit === 'string' && l.unit.length > 0 && typeof l.unit_num === 'number' && typeof l.unit_den === 'number'
        ? { unit: l.unit, unitNum: l.unit_num, unitDen: l.unit_den }
        : null;
    const stored: StoredLine = {
      id: l.id,
      itemId: l.item_id,
      stamp: stampOfColumns(l.unit, l.unit_num, l.unit_den),
      priceMinor: l.unit_price_minor,
      quantityMilli: l.quantity_milli,
      currency: doc.currency,
    };
    const refillAt = (restampTo: { unitNum: number; unitDen: number } | undefined) => {
      const payload = {
        id: l.id,
        itemId: l.item_id as string,
        fillFromItem: true,
        quantityMilli: l.quantity_milli,
        supplyDate: l.supply_date,
        description: 'kept', // the text is not hinted: a placeholder keeps the filler from reading the text setting
        ...(restampTo !== undefined && stamp !== null ? { unit: stamp.unit, unitNum: restampTo.unitNum, unitDen: restampTo.unitDen } : {}),
        ...(priceOpen ? {} : { unitPriceMinor: l.unit_price_minor }),
        ...(codeOpen ? {} : { taxCode: l.tax_code }),
      };
      // The hint reads the draft in its own currency: no currency changes here (v4.5, the census asks every update).
      const decided = decideLines(ctx, [stored], [payload as Record<PropertyKey, unknown>], { idKey: 'id', context: 'update', scope, currencyChanges: false });
      if (!decided.ok) return decided.result;
      const { id: _id, ...line } = decided.lines[0] as typeof payload;
      void _id;
      return fillLineFromItem(
        ctx,
        line as unknown as Parameters<typeof fillLineFromItem>[1],
        l.position,
        {
          verb: 'document',
          legacyContactId: doc.contact_id,
          contactId: doc.contact_id,
          currency: doc.currency,
          supplyDate: doc.supply_date,
          documentDate: day as string,
          mode: 'preview',
          ...(explain ? { explain } : {}),
        },
      );
    };
    /** The re-stamp as an entry carries it: the unit's factor on the line's day and the price a NEW line in it would take (a fill, US-D00.37); a typed price stays. */
    const offerRestamp = (entry: Priced): void => {
      if (stamp === null) return;
      const named = itemFactsOf(ctx, l.item_id as string, stamp.unit, priceDayOf({ supplyDate: l.supply_date }, scope)).named;
      const live = named !== null && named !== 'unknown' && named.kind === 'unit' ? { num: named.num, den: named.den } : undefined;
      if (live === undefined) return;
      const target = { unit: stamp.unit, unitNum: live.num, unitDen: live.den };
      if (!priceOpen) {
        const kept = decideLines(ctx, [stored], [{ id: l.id, itemId: l.item_id as string, quantityMilli: l.quantity_milli, supplyDate: l.supply_date, ...target, unitPriceMinor: l.unit_price_minor }], { idKey: 'id', context: 'update', scope, currencyChanges: false });
        const decision = kept.ok ? decisionOf(kept.lines[0]) : undefined;
        if (decision?.kind !== 'decided') return;
        entry.restamp = { ...target, priceMinor: l.unit_price_minor };
        entry[PRICE] = manualPrice(target, stockUnitOf(ctx, l.item_id as string), l.unit_price_minor);
        entry[DECISION] = decision;
        return;
      }
      const fresh = refillAt({ unitNum: live.num, unitDen: live.den });
      const now = fresh.ok ? (fresh as unknown as LineFillOk).line : undefined;
      const up = now !== undefined ? filledUnitPrice(now) : null;
      const decision = now !== undefined ? decisionOf(now) : undefined;
      if (up !== null && decision !== undefined && up.unit === stamp.unit && up.num === live.num && up.den === live.den) {
        entry.restamp = { ...target, priceMinor: up.minor };
        entry[PRICE] = up;
        entry[DECISION] = decision;
      }
    };
    const base = { lineId: l.id, position: l.position, itemId: l.item_id } as const;
    if (outdated) {
      const entry: Priced = { ...base, field: 'unitPriceMinor', from: l.unit_price_minor, to: null, blocked: 'unit_factor_changed' };
      offerRestamp(entry);
      out.push(entry);
      // One thing at a time, as for every blocked price: the line's code and account are named once its size is settled.
      continue;
    }
    let refill = refillAt(undefined);
    if (!refill.ok && priceOpen && (refill as { error?: unknown }).error === 'unit_factor_changed' && sizeAgreed(ctx, doc, l)) {
      // The size was agreed in the order or the offer, and the price is per that size: it stands, there is nothing to take or to
      // say about it. The line's code and account are still compared, over the price as it stands.
      priceOpen = false;
      if (!codeOpen && !accountOpen) continue;
      refill = refillAt(undefined);
    }
    if (!refill.ok) {
      // The filler refuses the item now: one entry per open field, nothing takeable.
      const code = String((refill as { error?: unknown }).error);
      if (priceOpen) {
        const entry: Priced = { ...base, field: 'unitPriceMinor', from: l.filled_price_minor, to: null, blocked: code };
        // Rule 7 / point 4: the item prices this unit for its new factor. Offer the re-stamp.
        if (code === 'unit_factor_changed') offerRestamp(entry);
        out.push(entry);
      } else if (codeOpen) out.push({ ...base, field: 'taxCode', from: l.filled_tax_code, to: null, blocked: code });
      continue;
    }
    const now = (refill as unknown as LineFillOk).line;
    if (priceOpen && typeof now.unitPriceMinor === 'number' && now.unitPriceMinor !== l.filled_price_minor) {
      const up = filledUnitPrice(now);
      out.push({
        ...base,
        field: 'unitPriceMinor',
        from: l.filled_price_minor,
        to: now.unitPriceMinor,
        blocked: null,
        ...(up !== null ? { [PRICE]: up } : {}),
        [DECISION]: decisionOf(now) ?? LEGACY_DECISION,
      });
    }
    if (codeOpen && typeof now.taxCode === 'string' && now.taxCode !== l.filled_tax_code) {
      out.push({ ...base, field: 'taxCode', from: l.filled_tax_code, to: now.taxCode, blocked: null });
    }
    const account = (item.get(ctx.workspaceId, l.item_id) as { revenue_account_id: string | null } | undefined)?.revenue_account_id ?? null;
    if (accountOpen && account !== null && account !== l.filled_account_id) {
      out.push({ ...base, field: 'accountId', from: l.filled_account_id, to: account, blocked: null });
    }
  }
  return out;
}

/** A change as the caller reads it (the engine's priced value stays inside). */
function shown(c: Priced): ItemChange {
  const { [PRICE]: _p, [DECISION]: _d, ...rest } = c;
  void _p;
  void _d;
  return rest;
}

/** The read: a draft's item changes, its version and how the company takes them (§H-TENANT). */
export function documentItemChanges(ctx: WorkspaceContext, input: { documentId?: unknown }): Result {
  const doc = readDraft(ctx, input.documentId);
  if (doc === undefined) return err('not_found', { documentId: input.documentId });
  const mode = getSetting<DraftHintMode>(ctx, 'masterdata.drafts');
  const lines = readLines(ctx, doc.id);
  // An issued document, the mode off and a draft whose lines are locked (lineLock) show nothing.
  if (doc.status !== 'draft' || mode === 'off' || lineLock(ctx, doc) !== null) return ok({ documentId: doc.id, version: versionOf(doc, []), draftVersion: doc.draft_version, mode, apply: 'manual', changes: [] });
  const changes = changesOf(ctx, doc, lines);
  return ok({ documentId: doc.id, version: versionOf(doc, changes), draftVersion: doc.draft_version, mode, apply: mode === 'refresh' ? 'auto' : 'manual', changes: changes.map(shown) });
}

type ApplyInput = { documentId?: unknown; version?: unknown; lineIds?: unknown; positions?: unknown; restamp?: unknown; idempotencyKey?: unknown };

interface Picked {
  version: string;
  lineIds: string[] | undefined;
  positions: number[] | undefined;
  restamp: number[];
}

/**
 * The ids of the lines a take names, undefined for all of them. `lineIds` names them by id, `positions` by place; both
 * together must name the same lines. An id that is no line of the draft is refused.
 */
function linesNamed(documentId: string, lines: readonly LineRow[], input: Picked): { ok: true; ids: Set<string> | undefined } | { ok: false; result: Result } {
  const byPlace = input.positions === undefined ? undefined : new Set(lines.filter((l) => input.positions?.includes(l.position)).map((l) => l.id));
  if (input.lineIds === undefined) return { ok: true, ids: byPlace };
  const known = new Set(lines.map((l) => l.id));
  const unknown = input.lineIds.find((id) => !known.has(id));
  if (unknown !== undefined) return { ok: false, result: err('line_id_unknown', { documentId, field: 'lineIds', id: unknown, reason: 'the id names no line of this draft' }) };
  const ids = new Set(input.lineIds);
  if (byPlace !== undefined && (byPlace.size !== ids.size || [...byPlace].some((id) => !ids.has(id)))) {
    return { ok: false, result: err('invalid_input', { field: 'lineIds', reason: 'lineIds and positions name different lines: send lineIds alone' }) };
  }
  return { ok: true, ids };
}

/** The lines of a draft as `storedDiscount` reads them. */
function discountRows(ctx: WorkspaceContext, documentId: string): (DiscountColumns & { id: string; quantity_milli: number; unit_price_minor: number; line_total_minor: number; price_open: number | null })[] {
  return ctx.store.db
    .prepare('SELECT id, quantity_milli, unit_price_minor, line_total_minor, price_open, discount_kind, discount_value, discount_qty FROM document_line WHERE workspace_id = ? AND document_id = ?')
    .all(ctx.workspaceId, documentId) as ReturnType<typeof discountRows>;
}

/** The write: take the named changes (default every one) through the versioned draft update. Posts nothing. */
export function applyDocumentItemChanges(
  ctx: WorkspaceContext,
  input: ApplyInput,
): Result<DocumentItemChangesApplyOk> {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.version !== 'string' || input.version.length === 0) return err('invalid_input', { field: 'version' });
  if (input.positions !== undefined && (!Array.isArray(input.positions) || input.positions.some((p) => !Number.isSafeInteger(p) || (p as number) < 1))) {
    return err('invalid_input', { field: 'positions' });
  }
  if (input.lineIds !== undefined && (!Array.isArray(input.lineIds) || input.lineIds.some((id) => typeof id !== 'string' || id.length === 0))) {
    return err('invalid_input', { field: 'lineIds' });
  }
  if (input.restamp !== undefined && (!Array.isArray(input.restamp) || input.restamp.some((p) => !Number.isSafeInteger(p) || (p as number) < 1))) {
    return err('invalid_input', { field: 'restamp' });
  }
  const key = input.idempotencyKey;
  const named: Picked = {
    version: input.version,
    lineIds: input.lineIds as string[] | undefined,
    positions: input.positions as number[] | undefined,
    restamp: (input.restamp as number[] | undefined) ?? [],
  };
  try {
    // D315: a taken change is an entry of the draft's history like any other.
    return withRevision(ctx, String(input.documentId ?? ''), 'item_changes', () => applyUnderKey(ctx, key, named, input.documentId)) as Result<DocumentItemChangesApplyOk>;
  } catch (e) {
    // A guarded update found 0 rows: the transaction rolled back everything this call wrote.
    // D04.3a: a price below the discount of its line: nothing of the call stands, and its key stays free.
    if (e instanceof DiscountRefused) return { ...e.result, documentId: input.documentId } as unknown as Err;
    if (e instanceof TakeIsAPersons) return err('human_only', e.detail);
    if (e instanceof DraftChanged) return err('draft_changed', { documentId: e.documentId, reason: 'the draft or its items moved since the hint was read: refetch and retry' });
    throw e;
  }
}

function applyUnderKey(ctx: WorkspaceContext, key: string, named: Picked, documentId: unknown): Result<DocumentItemChangesApplyOk> {
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'document_item_changes_apply', (): Result<DocumentItemChangesApplyOk> => {
    const doc = readDraft(ctx, documentId);
    if (doc === undefined) return err('not_found', { documentId });
    if (doc.status !== 'draft') return err('illegal_transition', { from: doc.status, to: doc.status, reason: 'document_immutable' });
    if (getSetting<DraftHintMode>(ctx, 'masterdata.drafts') === 'off') return err('setting_off', { setting: 'masterdata.drafts', value: 'off' });
    const locked = lineLock(ctx, doc);
    if (locked !== null) return locked as Err;
    // Recomputed under the write lock: the lines AND each change's new value must be what the hint showed.
    const lines = readLines(ctx, doc.id);
    const changes = changesOf(ctx, doc, lines, true);
    if (versionOf(doc, changes) !== named.version) throw new DraftChanged(doc.id);
    const chosen = linesNamed(doc.id, lines, named);
    if (!chosen.ok) return chosen.result as Err;
    // G1 re-cut (v2 point 4): a re-stamp is an explicit choice per line, on a line blocked `unit_factor_changed`.
    const restamps: Priced[] = [];
    for (const position of named.restamp) {
      const c = changes.find((x) => x.position === position && x.blocked === 'unit_factor_changed' && x.restamp !== undefined && x[PRICE] !== undefined);
      if (c === undefined) return err('invalid_input', { field: 'restamp', position, reason: 'only a line blocked unit_factor_changed can be re-stamped' });
      restamps.push(c);
    }
    const restamped = new Set(restamps.map((c) => c.lineId));
    const picked = changes.filter((c) => (chosen.ids === undefined || chosen.ids.has(c.lineId)) && !restamped.has(c.lineId));
    const blocked = picked.find((c) => c.blocked !== null);
    if (blocked !== undefined) return err(blocked.blocked as string, { documentId: doc.id, position: blocked.position, itemId: blocked.itemId });
    // V7 (US-A11.38): to take the item's new account is to answer which account the draft books on, so it is a person's too.
    // Under `refresh` the company has answered for everybody.
    if (picked.some((c) => c.field === 'accountId') && getSetting<DraftHintMode>(ctx, 'masterdata.drafts') !== 'refresh' && agentMayNotAnswer(ctx)) {
      throw new TakeIsAPersons({ field: 'accountId', positions: picked.filter((c) => c.field === 'accountId').map((c) => c.position), settingKey: DRAFT_ACCOUNT_AGENT_ANSWER_KEY, reason: 'a person says which account a draft books on; take the other changes without these lines' });
    }
    const setCode = ctx.store.db.prepare('UPDATE document_line SET tax_code = ?, filled_tax_code = ? WHERE workspace_id = ? AND id = ? AND tax_code = filled_tax_code');
    const at = ctx.clock.now();
    // D04.3a: a line that bills an order line with a discount is priced at its gross here; its part is laid once every line stands.
    const held = holdParts(ctx, doc.id);
    const parted = new Set([...held.values()].map((h) => h.lineId));
    const discounts = new Map(parted.size === 0 ? [] : discountRows(ctx, doc.id).map((r) => [r.id, storedDiscount(r)] as const));
    const links = held.size === 0 ? [] : captureLinks(ctx, doc.id).filter((l) => held.has(l.id));
    for (const c of picked) {
      let changed: number;
      if (c.field === 'unitPriceMinor') {
        // The one line writer: the price must be the resolver's price for exactly the line's stamped triple.
        const price = c[PRICE];
        if (price === undefined) throw new DraftChanged(doc.id);
        changed = updateLinePrice(ctx, c.lineId, c[DECISION] ?? LEGACY_DECISION, price, doc.currency, parted.has(c.lineId));
      } else if (c.field === 'taxCode') {
        changed = setCode.run(c.to, c.to, ctx.workspaceId, c.lineId).changes;
      } else {
        changed = takeAccount(ctx, c.lineId, c.to as string);
      }
      if (changed !== 1) throw new DraftChanged(doc.id);
      // US-D00.54: who took what, on which line, from what to what; the same row whether a person or `refresh` took it.
      appendAuditLog(
        { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
        {
          entityKind: 'document_line',
          entityId: c.lineId,
          action: `item change: ${c.field} ${String(c.from)} -> ${String(c.to)} (document ${doc.id}, position ${c.position})`,
          actor: ctx.actor,
          at,
        },
      );
    }
    for (const c of restamps) {
      const line = lines.find((l) => l.id === c.lineId) as LineRow;
      const to = c.restamp as NonNullable<ItemChange['restamp']>;
      if (restampLine(ctx, c.lineId, c[DECISION] ?? LEGACY_DECISION, c[PRICE] as UnitPrice, priceDayOf({ supplyDate: line.supply_date }, { supplyDate: doc.supply_date, documentDate: () => bookToday(ctx) }), doc.currency, parted.has(c.lineId)) !== 1) throw new DraftChanged(doc.id);
      // Audited as one change: the line, its old and new factor, its old and new price.
      appendAuditLog(
        { store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId },
        {
          entityKind: 'document_line',
          entityId: c.lineId,
          action: `restamp: ${to.unit} ${line.unit_num}/${line.unit_den} -> ${to.unitNum}/${to.unitDen}, price ${String(c.from)} -> ${to.priceMinor} (document ${doc.id}, position ${c.position})`,
          actor: ctx.actor,
          at,
        },
      );
    }
    if ([...picked.filter((c) => c.field === 'unitPriceMinor'), ...restamps].some((c) => parted.has(c.lineId))) {
      repointLinks(ctx, doc.id, links, [], { held, said: (lineId) => ({ discount: discounts.get(lineId) ?? null, asBefore: true, silent: false }) });
    }
    const total = ctx.store.db
      .prepare('SELECT COALESCE(SUM(line_total_minor), 0) AS t FROM document_line WHERE workspace_id = ? AND document_id = ? AND COALESCE(optional, 0) = 0')
      .get(ctx.workspaceId, doc.id) as { t: number };
    ctx.store.db.prepare('UPDATE document SET subtotal_minor = ?, total_minor = ? WHERE workspace_id = ? AND id = ?').run(total.t, total.t, ctx.workspaceId, doc.id);
    touchDraft(ctx, doc.id);
    // Another factor is another quantity: what comes with the goods is counted again.
    const warnings = restamps.length > 0 ? draftFollows(ctx, doc.id, { born: false, isNew: () => false, decided: () => false }) : [];
    const now = readDraft(ctx, doc.id) as DocRow;
    return ok<DocumentItemChangesApplyOk>({
      documentId: doc.id,
      applied: picked.map(({ lineId, position, field, from, to }) => ({ lineId, position, field, from, to })),
      ...(restamps.length > 0
        ? {
            restamped: restamps.map((c) => {
              const { priceMinor, ...stamp } = c.restamp as NonNullable<ItemChange['restamp']>;
              return { lineId: c.lineId, position: c.position, ...stamp, from: c.from, to: priceMinor };
            }),
          }
        : {}),
      version: versionOf(now, changesOf(ctx, now, readLines(ctx, doc.id))),
      draftVersion: now.draft_version,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  });
}

