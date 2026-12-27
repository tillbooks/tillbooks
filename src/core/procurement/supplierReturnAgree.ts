/**
 * D353 (A55, US-A55.8): the three verbs of an agreement before the goods leave. `supplier_return_ask` notes that we
 * asked, `supplier_return_agree` what the supplier said yes to (their number, a smaller quantity, a price per unit),
 * `supplier_return_decline` their no. All three act on a DRAFT of goods only, move nothing and transmit nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok } from '../result.js';
import type { Result } from '../result.js';
import { runTx } from '../purchase/poShared.js';
import { AGREEMENT_KEY, agreementMode, declineStands } from './supplierReturnAgreement.js';
import type { AgreementState } from './supplierReturnAgreement.js';
import { detailOf, readReturn, readReturnLines, recordEvent, rewriteGoodsLines } from './supplierReturn.js';
import type { ReturnRow } from './supplierReturn.js';

const WRITE_CAP = 'manage_master_data';
const TEXT_MAX = 500;
/** Their return number is one line of the paper. */
const REF_MAX = 60;
const MICRO_MAX = 1_000_000_000_000_000;

interface AgreementInput {
  returnId?: string;
  idempotencyKey?: string;
}

/** A text of the caller, trimmed; empty is none. */
/** A price per unit in words: 1.50, 0.0499. */
const priceText = (micro: number): string => (micro / 1_000_000).toFixed(6).replace(/0{1,4}$/, '');

function textOf(value: unknown, field: string, max = TEXT_MAX): { refusal: Result } | { text: string | null } {
  if (value === undefined || value === null) return { text: null };
  if (typeof value !== 'string') return { refusal: err('invalid_input', { field }) };
  const text = value.trim();
  if (text.length > max) return { refusal: err('text_too_long', { field, max }) };
  return { text: text === '' ? null : text };
}

/** The common frame: the right, the key, a draft of goods, and the setting on. `from`: the states the act may start from. */
function onDraft(ctx: WorkspaceContext, verb: string, input: AgreementInput, from: readonly (AgreementState | null)[], act: (r: ReturnRow, now: string) => Result | null): Result {
  const capable = ctx.capabilities.assert(WRITE_CAP);
  if (!capable.ok) return capable;
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey === '') return err('invalid_input', { field: 'idempotencyKey' });
  return runTx(ctx, verb, input.idempotencyKey, () => {
    if (agreementMode(ctx) === 'off') return err('setting_off', { setting: AGREEMENT_KEY });
    const r = readReturn(ctx, input.returnId);
    if (r === undefined) return err('not_found', { returnId: input.returnId });
    if (r.kind !== 'goods') return err('invalid_transition', { returnId: r.id, reason: 'no_goods' });
    const state = r.agreement_state ?? null;
    if (r.status !== 'draft' || !from.includes(state)) return err('invalid_transition', { returnId: r.id, status: r.status, agreement: state });
    const period = ctx.periods.assertOpen(r.return_date);
    if (!period.ok) return period;
    return declineStands(ctx, r) ?? act(r, ctx.clock.now()) ?? ok(detailOf(ctx, r.id));
  });
}

function mark(ctx: WorkspaceContext, returnId: string, state: AgreementState, ref: string | null, note: string | null, now: string): void {
  ctx.store.db
    .prepare('UPDATE supplier_return SET agreement_state = ?, agreement_ref = ?, agreement_note = ?, agreement_at = ?, agreement_by = ?, updated_at = ? WHERE workspace_id = ? AND id = ?')
    .run(state, ref, note, now, ctx.actor ?? null, now, ctx.workspaceId, returnId);
}

/** We asked the supplier. Asked again, what they said before falls away: the draft is what was asked for, at the order's price. */
export function supplierReturnAsk(ctx: WorkspaceContext, input: AgreementInput & { note?: unknown }): Result {
  return onDraft(ctx, 'supplier_return_ask', input, [null, 'agreed', 'declined'], (r, now) => {
    const note = textOf(input.note, 'note');
    if ('refusal' in note) return note.refusal;
    if (r.agreement_state === 'agreed') {
      const back = rewriteGoodsLines(ctx, r, JSON.parse(r.agreement_asked_json ?? '[]'), new Map(), now);
      if (back !== null) return back;
    }
    mark(ctx, r.id, 'asked', null, note.text, now);
    recordEvent(ctx, r.id, 'asked', note.text, now);
    return null;
  });
}

export interface AgreedLineInput {
  grLineId?: unknown;
  /** What they take back, at most what was asked; 0: not this line. Left out: all of it. */
  qty?: unknown;
  /** The net credit per unit of the line (Rappen x 10'000). Left out: the price of the order. */
  unitPriceMicro?: unknown;
}

/**
 * The supplier takes the goods back. What they agreed is written into the draft: a smaller quantity replaces the one
 * asked for (kept as `askedQty`), a line they do not take leaves, an agreed price is the credit we expect from now on.
 */
export function supplierReturnAgree(ctx: WorkspaceContext, input: AgreementInput & { supplierRef?: unknown; note?: unknown; lines?: AgreedLineInput[] | null }): Result {
  return onDraft(ctx, 'supplier_return_agree', input, [null, 'asked', 'declined'], (r, now) => {
    const ref = textOf(input.supplierRef, 'supplierRef', REF_MAX);
    if ('refusal' in ref) return ref.refusal;
    const note = textOf(input.note, 'note');
    if ('refusal' in note) return note.refusal;
    if (input.lines !== undefined && input.lines !== null && !Array.isArray(input.lines)) return err('invalid_input', { field: 'lines' });
    const stored = readReturnLines(ctx, r.id);
    const said = new Map<string, AgreedLineInput>();
    for (const l of (input.lines ?? []) as AgreedLineInput[]) {
      const id = typeof l?.grLineId === 'string' ? l.grLineId : '';
      const line = stored.find((s) => s.gr_line_id === id);
      if (line === undefined) return err('invalid_reference', { field: 'grLineId', grLineId: l?.grLineId });
      if (said.has(id)) return err('invalid_input', { field: 'lines', reason: 'duplicate_line', grLineId: id });
      if (l.qty !== undefined && (typeof l.qty !== 'number' || !Number.isInteger(l.qty) || l.qty < 0)) return err('invalid_input', { field: 'qty', grLineId: id });
      if (typeof l.qty === 'number' && l.qty > line.qty) return err('agreed_qty_above_asked', { grLineId: id, asked: line.qty, agreed: l.qty });
      const micro = l.unitPriceMicro;
      if (micro !== undefined && micro !== null && (typeof micro !== 'number' || !Number.isInteger(micro) || micro < 0 || micro > MICRO_MAX)) return err('invalid_input', { field: 'unitPriceMicro', grLineId: id });
      said.set(id, l);
    }
    const agreed = stored.map((l) => {
      const s = said.get(l.gr_line_id as string);
      return { line: l, qty: typeof s?.qty === 'number' ? s.qty : l.qty, unitMicro: typeof s?.unitPriceMicro === 'number' ? s.unitPriceMicro : null };
    });
    const taken = agreed.filter((a) => a.qty > 0);
    if (taken.length === 0) return err('nothing_agreed', { returnId: r.id });
    const refused = rewriteGoodsLines(
      ctx,
      r,
      taken.map((a) => ({ grLineId: a.line.gr_line_id as string, qty: a.qty, reasonCode: a.line.reason_code })),
      new Map(taken.map((a) => [a.line.gr_line_id as string, { askedQty: a.line.qty, unitMicro: a.unitMicro }])),
      now,
    );
    if (refused !== null) return refused;
    mark(ctx, r.id, 'agreed', ref.text, note.text, now);
    ctx.store.db
      .prepare('UPDATE supplier_return SET agreement_asked_json = ? WHERE workspace_id = ? AND id = ?')
      .run(JSON.stringify(stored.map((l) => ({ grLineId: l.gr_line_id, qty: l.qty, reasonCode: l.reason_code }))), ctx.workspaceId, r.id);
    // The trail keeps what had been asked for and the price they promised, also after they are asked again.
    const less = agreed
      .filter((a) => a.qty !== a.line.qty || a.unitMicro !== null)
      .map((a) => `${a.line.description ?? a.line.line_no}: ${a.qty === a.line.qty ? a.qty : `${a.line.qty} → ${a.qty}`}${a.unitMicro === null ? '' : ` à ${priceText(a.unitMicro)}`}`);
    recordEvent(ctx, r.id, 'agreed', [ref.text, note.text, ...less].filter((s) => s !== null).join('; ') || null, now);
    return null;
  });
}

/** The supplier does not take the goods back. The draft stays; it is sent only over that no. */
export function supplierReturnDecline(ctx: WorkspaceContext, input: AgreementInput & { reason?: unknown }): Result {
  return onDraft(ctx, 'supplier_return_decline', input, [null, 'asked'], (r, now) => {
    const reason = textOf(input.reason, 'reason');
    if ('refusal' in reason) return reason.refusal;
    mark(ctx, r.id, 'declined', null, reason.text, now);
    recordEvent(ctx, r.id, 'declined', reason.text, now);
    return null;
  });
}
