/**
 * D236 Einkauf (REQ), REQUESTS FOR QUOTATION: ask several suppliers for the same lines, compare their prices
 * line by line, order where it is cheapest, and close (or keep) the other requests.
 *
 * Decision e10: an RFQ is NOT a new document type. It is a D02 draft PO; asking another supplier copies the
 * draft's lines into a second draft through D02's own `poUpsert`, and the link between them lives in this
 * module's own tables (`po_rfq_group`, `po_rfq_member`, keyed by PO id), so the PO engine stays untouched.
 * Rows: ek-rfq-alternatives and ek-rfq-compare (`purchasing.alternatives`, off by default), ek-rfq-close-others
 * (`purchasing.alternatives_on_order`, `cancel` by default), ek-rfq-print (`purchasing.rfq_documents`: the
 * title seam `poDocumentTitle` a PO document reads; the PO document itself is row ek-send-pdf).
 *
 * NO MONEY PATH: a draft posts nothing and nothing here sends. Comparison is in CHF base Rappen
 * (`unit_price_base_rappen`), so suppliers in different currencies compare on one scale. §H-TENANT on every
 * query; commit-on-ok transactions with an idempotency key, so a refusal writes zero rows.
 */

import { copiedQty } from '../purchase/lineCopy.js';
import { copiedPlace, placesNotCopied } from '../purchase/linePlaces.js';
import { factorOf, priceOf, valueAt } from '../purchase/orderUnit.js';
import type { MainUnitPrice } from '../purchase/orderUnit.js';
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { poUpsert, poCancel } from '../purchase/purchaseOrders.js';
import type { PoLineInput } from '../purchase/purchaseOrders.js';
import { itemNameOf } from '../purchase/poShared.js';
import { priceIsUnknown } from '../purchase/poLineMath.js';
import { getSetting } from '../settings/settings.js';

class TxAbort extends Error {
  constructor(readonly result: Result) {
    super('tx_abort');
  }
}

function runTx(ctx: WorkspaceContext, verb: string, idempotencyKey: string | undefined, run: () => Result): Result {
  const guarded = (): Result => {
    const r = run();
    if (!r.ok) throw new TxAbort(r);
    return r;
  };
  try {
    return typeof idempotencyKey === 'string' && idempotencyKey.length > 0
      ? ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, verb, guarded)
      : ctx.store.tx(guarded);
  } catch (e) {
    if (e instanceof TxAbort) return e.result;
    throw e;
  }
}

interface PoRow {
  id: string;
  number: string;
  status: string;
  supplier_contact_id: string;
  currency: string;
  total_base_rappen: number;
  /** The receiving place; null when the order names none. */
  location_id: string | null;
  /** `blanket`: an agreement; null or `order`: an ordinary order. */
  kind: string | null;
}

interface LineRow {
  id: string;
  item_id: string | null;
  description: string | null;
  qty: number;
  unit_price_rappen: number;
  unit_price_base_rappen: number;
  tax_code: string | null;
  project_id: string | null;
  // D236 (ek-ch-unit-precision): the exact price and quantity, so a copy or a re-written line keeps them.
  unit_price_micro: number | null;
  price_unit: number | null;
  qty_milli: number | null;
  line_total_base_rappen: number | null;
  // ek-line-unit: the unit the line counts in, so a copy never reads cartons as pieces.
  purchase_unit: string | null;
  purchase_factor: number | null;
  price_source: string | null;
  // D354 buy-places: where the line goes; null is the place of the order.
  location_id: string | null;
  // The agreement line a call-off line draws on, so a re-written line keeps drawing on that one.
  blanket_line_id: string | null;
}

/** The exact price and quantity of a stored line for a re-written or copied line (never the whole-Rappen unit). */
function exactLine(l: LineRow): { qtyMilli: number; unitPriceMicro?: number; priceUnknown?: boolean; priceUnit?: number; purchaseUnit?: string | null; purchaseFactor?: number } {
  return {
    qtyMilli: l.qty_milli ?? l.qty * 1000,
    ...(priceIsUnknown(l) ? { priceUnknown: true } : { unitPriceMicro: l.unit_price_micro ?? l.unit_price_rappen * 10_000 }),
    ...(l.price_unit !== null && l.price_unit !== 1 ? { priceUnit: l.price_unit } : {}),
    ...(l.purchase_factor !== null ? { purchaseUnit: l.purchase_unit, purchaseFactor: l.purchase_factor } : {}),
  };
}

function readPo(ctx: WorkspaceContext, poId: unknown): PoRow | undefined {
  if (typeof poId !== 'string' || poId.length === 0) return undefined;
  return ctx.store.db
    .prepare('SELECT id, number, status, supplier_contact_id, currency, total_base_rappen, location_id, kind FROM purchase_order WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, poId) as PoRow | undefined;
}

function readLines(ctx: WorkspaceContext, poId: string): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT id, item_id, description, qty, unit_price_rappen, unit_price_base_rappen, tax_code, project_id,
              unit_price_micro, price_unit, qty_milli, line_total_base_rappen, purchase_unit, purchase_factor, price_source, location_id, blanket_line_id
         FROM po_line WHERE workspace_id = ? AND po_id = ? ORDER BY sort, id`,
    )
    .all(ctx.workspaceId, poId) as LineRow[];
}

function groupOf(ctx: WorkspaceContext, poId: string): { id: string; origin_po_id: string; ordered_po_id: string | null; closed_at: string | null } | undefined {
  return ctx.store.db
    .prepare(
      `SELECT g.id, g.origin_po_id, g.ordered_po_id, g.closed_at FROM po_rfq_member m
         JOIN po_rfq_group g ON g.workspace_id = m.workspace_id AND g.id = m.group_id
        WHERE m.workspace_id = ? AND m.po_id = ?`,
    )
    .get(ctx.workspaceId, poId) as { id: string; origin_po_id: string; ordered_po_id: string | null; closed_at: string | null } | undefined;
}

function members(ctx: WorkspaceContext, groupId: string): { po_id: string; role: string }[] {
  return ctx.store.db
    .prepare('SELECT po_id, role FROM po_rfq_member WHERE workspace_id = ? AND group_id = ? ORDER BY created_at, po_id')
    .all(ctx.workspaceId, groupId) as { po_id: string; role: string }[];
}

/** The key a line is compared by across the alternatives: its item, else its text. */
function lineKey(l: LineRow): string {
  return l.item_id !== null ? `item:${l.item_id}` : `text:${(l.description ?? '').trim().toLowerCase()}`;
}

function alternativesOn(ctx: WorkspaceContext): boolean {
  return getSetting<boolean>(ctx, 'purchasing.alternatives') === true;
}

// --- ek-rfq-print: the title seam ------------------------------------------------------------------

/**
 * The title a PO document carries: `Anfrage` for a draft while `purchasing.rfq_documents` is on, else
 * `Bestellung`. A draft is never titled "Bestellung" on paper: under the default (off) a draft has no
 * document at all, and the PO document (row ek-send-pdf) reads this to decide.
 */
export function poDocumentTitle(ctx: WorkspaceContext, poId: string): 'Anfrage' | 'Bestellung' | null {
  const po = readPo(ctx, poId);
  if (po === undefined) return null;
  if (po.status === 'draft') return getSetting<boolean>(ctx, 'purchasing.rfq_documents') === true ? 'Anfrage' : null;
  return 'Bestellung';
}

// --- po_alternative_create ---------------------------------------------------------------------------

export interface AlternativeCreateInput {
  poId?: string;
  supplierContactId?: string;
  /** US-D00.46: override a `refuse` block of the receiving warehouse for this request's lines, with a reason. */
  overrideBlock?: boolean | null;
  overrideReason?: string | null;
  idempotencyKey?: string;
}

export function poAlternativeCreate(ctx: WorkspaceContext, input: AlternativeCreateInput): Result {
  const run = (): Result => {
    if (!alternativesOn(ctx)) return err('alternatives_off', { setting: 'purchasing.alternatives' });
    const po = readPo(ctx, input.poId);
    if (po === undefined) return err('not_found', { poId: input.poId });
    if (po.status !== 'draft') return err('invalid_transition', { poId: po.id, from: po.status, reason: 'only_a_draft_is_a_request' });
    const supplier = input.supplierContactId;
    if (typeof supplier !== 'string' || supplier.length === 0) return err('invalid_input', { field: 'supplierContactId' });
    if (ctx.store.db.prepare('SELECT id FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, supplier) === undefined) {
      return err('invalid_reference', { supplierContactId: supplier });
    }
    const existing = groupOf(ctx, po.id);
    if (existing !== undefined && existing.closed_at !== null) return err('alternatives_closed', { poId: po.id });
    const groupId = existing?.id ?? ctx.ids.next('rfqgroup');
    const now = ctx.clock.now();
    const asked = existing === undefined ? [] : members(ctx, groupId).map((m) => readPo(ctx, m.po_id)?.supplier_contact_id);
    if (supplier === po.supplier_contact_id || asked.includes(supplier)) return err('supplier_already_asked', { supplierContactId: supplier });

    // Copy the lines: an item line takes the other supplier's own price (D02 resolves it); a free-text line
    // keeps the asked price as the starting figure the supplier's answer replaces.
    const lines = readLines(ctx, po.id);
    if (lines.length === 0) return err('invalid_line', { reason: 'no_lines' });
    // The places of an agreement stay with it: what is asked for here is an ordinary order (D02 section 7h).
    const agreement = po.kind === 'blanket';
    const copy: PoLineInput[] = lines.map((l) => {
      // The same goods in the other supplier's unit (`lineCopy.ts`): 2 cartons of 12 are 24 pieces to one who prices per piece.
      const base: PoLineInput = copiedQty(ctx, { itemId: l.item_id, qtyMilli: exactLine(l).qtyMilli, purchaseUnit: l.purchase_unit, purchaseFactor: l.purchase_factor }, supplier, false);
      if (l.description !== null) base.description = l.description;
      if (l.item_id !== null) base.itemId = l.item_id;
      else {
        const exact = exactLine(l);
        if (exact.unitPriceMicro !== undefined) Object.assign(base, { unitPriceMicro: exact.unitPriceMicro, priceCurrency: po.currency });
        if (exact.priceUnit !== undefined) base.priceUnit = exact.priceUnit;
      }
      if (l.project_id !== null) base.projectId = l.project_id;
      // The copy goes to the same place, so its block is read; only this call can lift it (US-D00.46).
      base.overrideBlock = input.overrideBlock ?? null;
      base.overrideReason = input.overrideReason ?? null;
      return { ...base, ...(agreement ? {} : copiedPlace(ctx, l)) };
    });
    const key = input.idempotencyKey;
    const made = ctx.store.innerWrite('po_alternative_create', () =>
      poUpsert(ctx, {
        supplierContactId: supplier,
        lines: copy,
        // The same goods for the same place: what is on order counts there, whoever delivers it (US-D00.45).
        ...(po.location_id === null ? {} : { locationId: po.location_id }),
        note: `Alternative zu ${po.number}`,
        sourceDocumentType: 'po_alternative',
        sourceDocumentId: po.id,
        ...(key ? { idempotencyKey: `${key}:po` } : {}),
      }, po.id, false, agreement ? [] : placesNotCopied(ctx, lines)),
    );
    if (!made.ok) return made;
    const altId = (made as unknown as { poId: string }).poId;
    if (existing === undefined) {
      ctx.store.db
        .prepare('INSERT INTO po_rfq_group (id, workspace_id, origin_po_id, ordered_po_id, created_at, created_by, closed_at) VALUES (?, ?, ?, NULL, ?, ?, NULL)')
        .run(groupId, ctx.workspaceId, po.id, now, ctx.actor ?? null);
      ctx.store.db
        .prepare("INSERT INTO po_rfq_member (workspace_id, group_id, po_id, role, created_at) VALUES (?, ?, ?, 'origin', ?)")
        .run(ctx.workspaceId, groupId, po.id, now);
    }
    ctx.store.db
      .prepare("INSERT INTO po_rfq_member (workspace_id, group_id, po_id, role, created_at) VALUES (?, ?, ?, 'alternative', ?)")
      .run(ctx.workspaceId, groupId, altId, now);
    const warnings = (made as unknown as { warnings?: unknown[] }).warnings;
    return ok({ groupId, alternativePoId: altId, originPoId: existing?.origin_po_id ?? po.id, ...(warnings !== undefined ? { warnings } : {}) });
  };
  return runTx(ctx, 'po_alternative_create', input.idempotencyKey, run);
}

// --- po_alternatives_compare -------------------------------------------------------------------------

interface Offer {
  poId: string;
  /** CHF base, per main unit of the item, in whole Rappen (display; the comparison is exact). Null: no price yet. */
  unitPriceBaseRappen: number | null;
  lineTotalBaseRappen: number | null;
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  perMain: MainUnitPrice | null;
}

/** Strictly cheaper per main unit, compared exactly (cross-multiplied, never on a rounded unit). */
function cheaper(a: MainUnitPrice, b: MainUnitPrice): boolean {
  return BigInt(a.micro) * BigInt(b.mainMilli) < BigInt(b.micro) * BigInt(a.mainMilli);
}

export function poAlternativesCompare(ctx: WorkspaceContext, input: { poId?: string }): Result {
  const po = readPo(ctx, input.poId);
  if (po === undefined) return err('not_found', { poId: input.poId });
  const group = groupOf(ctx, po.id);
  if (group === undefined) return ok({ groupId: null, members: [], lines: [] });
  const ms = members(ctx, group.id)
    .map((m) => ({ m, po: readPo(ctx, m.po_id) }))
    .filter((x): x is { m: { po_id: string; role: string }; po: PoRow } => x.po !== undefined);
  const byKey = new Map<string, { itemId: string | null; description: string | null; qty: number; offers: Offer[] }>();
  for (const { po: p } of ms) {
    if (p.status === 'cancelled') continue;
    for (const l of readLines(ctx, p.id)) {
      const k = lineKey(l);
      // Compared per MAIN unit: 1 carton of 12 at 60.00 is 5.00 a piece beside an offer of 4.90 a piece. An item line only;
      // a free-text line has no main unit and compares as it reads.
      const factor = l.item_id === null ? 1 : factorOf(l.purchase_factor);
      const mainMilli = (l.qty_milli ?? l.qty * 1000) * factor;
      const row = byKey.get(k) ?? { itemId: l.item_id, description: l.description, qty: factor === 1 ? l.qty : mainMilli / 1000, offers: [] };
      const known = !priceIsUnknown(l);
      const lineTotalBaseRappen = l.line_total_base_rappen ?? l.unit_price_base_rappen * l.qty;
      row.offers.push({
        poId: p.id,
        unitPriceBaseRappen: !known ? null : factor === 1 ? l.unit_price_base_rappen : valueAt(priceOf(lineTotalBaseRappen, mainMilli), 1000),
        lineTotalBaseRappen: known ? lineTotalBaseRappen : null,
        purchaseUnit: factor > 1 ? l.purchase_unit : null,
        purchaseFactor: factor > 1 ? factor : null,
        perMain: known ? { micro: lineTotalBaseRappen * 10_000, mainMilli } : null,
      });
      byKey.set(k, row);
    }
  }
  const lines = [...byKey].map(([key, row]) => {
    // The cheapest offer by unit price in CHF base; a tie keeps the first asked (the origin first). An offer without a price
    // is no cheap offer: it is not compared, and a line nobody priced has no cheapest one.
    const cheapest = row.offers.reduce<Offer | null>((best, o) => (o.perMain !== null && (best === null || best.perMain === null || cheaper(o.perMain, best.perMain)) ? o : best), null);
    return { key, itemName: itemNameOf(ctx, row.itemId), ...row, offers: row.offers.map(({ perMain: _perMain, ...o }) => o), cheapestPoId: cheapest?.poId ?? null };
  });
  const supplierName = (id: string) => (ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as { name: string } | undefined)?.name ?? null;
  return ok({
    groupId: group.id,
    orderedPoId: group.ordered_po_id,
    closed: group.closed_at !== null,
    members: ms.map(({ m, po: p }) => ({
      poId: p.id,
      number: p.number,
      status: p.status,
      role: m.role,
      supplierContactId: p.supplier_contact_id,
      supplierName: supplierName(p.supplier_contact_id),
      currency: p.currency,
      totalBaseRappen: p.total_base_rappen,
      unpricedLines: readLines(ctx, p.id).filter(priceIsUnknown).length,
    })),
    lines,
  });
}

// --- po_rfq_list -------------------------------------------------------------------------------------

/** The comparison groups, newest first: open ones only unless `includeClosed`. Each is compared in full. */
export function poRfqList(ctx: WorkspaceContext, input: { includeClosed?: boolean } = {}): Result {
  const rows = ctx.store.db
    .prepare(`SELECT id, origin_po_id FROM po_rfq_group WHERE workspace_id = ? ${input.includeClosed === true ? '' : 'AND closed_at IS NULL'} ORDER BY created_at DESC, id DESC`)
    .all(ctx.workspaceId) as { id: string; origin_po_id: string }[];
  const groups = rows.map((g) => {
    const cmp = poAlternativesCompare(ctx, { poId: g.origin_po_id });
    return cmp.ok ? (cmp as unknown as Record<string, unknown>) : null;
  });
  return ok({ groups: groups.filter((g): g is Record<string, unknown> => g !== null).map(({ ok: _ok, ...g }) => g) });
}

// --- po_alternative_choose ---------------------------------------------------------------------------

export interface AlternativeChooseInput {
  /** The request to order (whole mode), or any member of the group (cheapest_per_line). */
  poId?: string;
  /** `whole` (default): order this request as it is. `cheapest_per_line`: each line stays only on the cheapest request. */
  mode?: string;
  /** What happens to the other drafts: `cancel` or `keep`; absent reads `purchasing.alternatives_on_order`. */
  others?: string;
  idempotencyKey?: string;
}

/**
 * ek-rfq-compare + ek-rfq-close-others: close the comparison. The chosen draft(s) stay drafts (a person sends
 * them through `po_send`, P8); the others are cancelled through D02's own `poCancel` or kept. Under
 * `cheapest_per_line` every request keeps only the lines it is cheapest for (a draft edit through `poUpsert`),
 * and a request left with no line is cancelled whatever `others` says (an empty draft orders nothing).
 */
export function poAlternativeChoose(ctx: WorkspaceContext, input: AlternativeChooseInput): Result {
  const run = (): Result => {
    if (!alternativesOn(ctx)) return err('alternatives_off', { setting: 'purchasing.alternatives' });
    const po = readPo(ctx, input.poId);
    if (po === undefined) return err('not_found', { poId: input.poId });
    const group = groupOf(ctx, po.id);
    if (group === undefined) return err('no_alternatives', { poId: po.id });
    if (group.closed_at !== null) return err('alternatives_closed', { poId: po.id });
    const mode = input.mode === 'cheapest_per_line' ? 'cheapest_per_line' : input.mode === undefined || input.mode === 'whole' ? 'whole' : null;
    if (mode === null) return err('invalid_input', { field: 'mode', allowed: ['whole', 'cheapest_per_line'] });
    const others = input.others ?? getSetting<string>(ctx, 'purchasing.alternatives_on_order');
    if (others !== 'cancel' && others !== 'keep') return err('invalid_input', { field: 'others', allowed: ['cancel', 'keep'] });
    const key = input.idempotencyKey;
    const drafts = members(ctx, group.id)
      .map((m) => readPo(ctx, m.po_id))
      .filter((p): p is PoRow => p !== undefined && p.status === 'draft');
    if (!drafts.some((d) => d.id === po.id)) return err('invalid_transition', { poId: po.id, from: po.status });

    const cancelled: string[] = [];
    const kept: string[] = [];
    const cancel = (id: string, i: number): Result | null => {
      const r = ctx.store.innerWrite('po_alternative_choose', () => poCancel(ctx, { poId: id, ...(key ? { idempotencyKey: `${key}:cancel:${i}` } : {}) }));
      if (!r.ok) return r;
      cancelled.push(id);
      return null;
    };

    if (mode === 'whole') {
      let i = 0;
      for (const d of drafts) {
        if (d.id === po.id) continue;
        if (others === 'cancel') {
          const bad = cancel(d.id, i);
          if (bad !== null) return bad;
        } else kept.push(d.id);
        i += 1;
      }
    } else {
      const compared = poAlternativesCompare(ctx, { poId: po.id }) as unknown as { lines: { key: string; cheapestPoId: string | null; offers: { poId: string }[] }[] };
      // A line nobody priced stays on the request asked first.
      const winner = new Map(compared.lines.map((l) => [l.key, l.cheapestPoId ?? l.offers[0]?.poId]));
      let i = 0;
      for (const d of drafts) {
        const lines = readLines(ctx, d.id);
        const keep = lines.filter((l) => winner.get(lineKey(l)) === d.id);
        if (keep.length === 0) {
          const bad = cancel(d.id, i);
          if (bad !== null) return bad;
        } else if (keep.length < lines.length) {
          const edited = ctx.store.innerWrite('po_alternative_choose', () =>
            poUpsert(ctx, {
              poId: d.id,
              lines: keep.map((l) => {
                const b: PoLineInput = exactLine(l);
                if (l.item_id !== null) b.itemId = l.item_id;
                if (l.description !== null) b.description = l.description;
                if (l.tax_code !== null) b.taxCode = l.tax_code;
                if (l.project_id !== null) b.projectId = l.project_id;
                // The order's own line written again: it stays where it goes, whatever the setting says by now.
                if (l.location_id !== null) b.locationId = l.location_id;
                // A call-off goes on drawing on the agreement line it named, not on the first one of its item.
                if (l.blanket_line_id !== null) b.blanketLineId = l.blanket_line_id;
                return b;
              }),
              ...(key ? { idempotencyKey: `${key}:edit:${i}` } : {}),
            }, undefined, true),
          );
          if (!edited.ok) return edited;
          kept.push(d.id);
        } else kept.push(d.id);
        i += 1;
      }
    }
    const ordered = mode === 'whole' ? po.id : null;
    ctx.store.db
      .prepare('UPDATE po_rfq_group SET ordered_po_id = ?, closed_at = ? WHERE workspace_id = ? AND id = ?')
      .run(ordered, ctx.clock.now(), ctx.workspaceId, group.id);
    return ok({ groupId: group.id, orderedPoId: ordered, keptPoIds: mode === 'whole' ? [po.id, ...kept] : kept, cancelledPoIds: cancelled });
  };
  return runTx(ctx, 'po_alternative_choose', input.idempotencyKey, run);
}
