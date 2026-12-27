/**
 * A07 US-A07.17 (vat-box): THE BOXES NO BOOKING REACHES. Subsidies, donations, the Meldeverfahren, the value of land, a
 * correction of the input tax: the ESTV's form asks for them and no tax code stands behind them. A person enters the
 * figure with a note, and the return, its totals, its file and its settlement carry it.
 *
 * AN AMOUNT IS ENTERED IN THE DIRECTION OF ITS BOX: a Vorsteuerkorrektur of 1'976 francs is 1'976, and the return writes
 * it the way the form does. What each box does to the totals (sources with their wording: spec A07 §13):
 *
 *   205            nothing: it says how much of Ziffer 200 comes from an option.
 *   225, 280       Ziffer 200 and Ziffer 289 both rise, so 299 and the tax stay. The bookings give 200 without them.
 *   235            is NOT offered. A discount the bookings took off the turnover needs no declaration (MWST-Info 15 Ziff.
 *                  1.3: it «erübrigt sich»), and one they did not lowers 299 and the tax, which its own booking with the
 *                  tax code does. No figure typed here could be right in both cases.
 *   410            raises the input tax.
 *   415, 420       lower the input tax (effektiv); the form shows them with a minus, the file wants the plain amount
 *                  (eCH-0217 v2.0.0 Kap. 6.2.3: payableTax = tax - 400 - 405 - 410 + 415 + 420).
 *   415 (Saldo)    raises the tax due (Kap. 6.2.5: + inputTaxCorrections; MWST-Info 12 Ziff. 18.1.4).
 *   900, 910       nothing: they are not in Ziffer 200.
 *
 * A figure here books nothing. `vat.entered_boxes` (off by default) only decides whether a new one may be entered: a
 * figure that stands is part of its return whatever the setting says later.
 */

import type { WorkspaceContext } from '../context.js';
import { err, ok, type Result } from '../result.js';
import { judgedWrite } from './judgedWrite.js';
import { getSetting } from '../settings/settings.js';
import { readyPeriodMode, readyReturnOn, readyReturnRefusal } from '../ledger/readyReturn.js';
import { taxedByFlatRate } from './flatRate.js';

export { VAT_BOX_ENTRY_SCHEMA_SQL } from './boxEntrySchema.js';

export const VAT_ENTERED_BOXES_KEY = 'vat.entered_boxes';
export const VAT_BOX_NOTE_MAX = 200;
/** 100 billion francs: the sum of a box stays an exact integer. */
export const VAT_BOX_AMOUNT_MAX = 10_000_000_000_000;
/** `descriptionVariousDeduction` of the file (eCH-0217 v2.0.0, XSD): Ziffer 280 must say what it is, in 50 characters. */
export const VAT_BOX_280_NOTE_MAX = 50;

const EFFEKTIV_BOXES: readonly string[] = ['205', '225', '280', '410', '415', '420', '900', '910'];
/** MWST-Info 12 Ziff. 18.1.3 to 18.1.5: no 205, no Vorsteuer (410, 420), and a 415 of its own. */
const SALDO_BOXES: readonly string[] = ['225', '280', '415', '900', '910'];
/** The Saldo form before 2025 had other boxes (470, 471) and its file no element for 415: nothing is entered there. */
const SALDO_BOXES_FROM = '2025-01-01';

/** The boxes a person may fill for a period that starts on `periodStart` under `method`. */
export function enterableBoxes(method: string, periodStart: string): readonly string[] {
  if (method === 'effektiv') return EFFEKTIV_BOXES;
  return taxedByFlatRate(method) && periodStart >= SALDO_BOXES_FROM ? SALDO_BOXES : [];
}

export interface VatBoxEntry {
  readonly id: string;
  readonly period: string;
  readonly code: string;
  /** In the direction of the box, never the form's sign. */
  readonly amountMinor: number;
  readonly note: string;
  readonly enteredBy: string;
  readonly enteredAt: string;
}

const STANDING = `
  SELECT b.id, b.period_label AS period, b.code, b.amount_minor AS amountMinor, b.note, b.actor AS enteredBy, b.recorded_at AS enteredAt
    FROM vat_box_entry b
   WHERE b.workspace_id = ? AND b.action = 'add'
     AND NOT EXISTS (SELECT 1 FROM vat_box_entry r WHERE r.workspace_id = b.workspace_id AND r.removes_id = b.id)`;

/**
 * The figures that stand for the periods beginning inside `[start, end]`. By the FIRST day, so a running quarter read up to
 * today, a whole year and the first part of a period a method switch cut all carry the figure once.
 */
export function enteredBoxesOf(ctx: WorkspaceContext, start: string, end: string): VatBoxEntry[] {
  return ctx.store.db
    .prepare(`${STANDING} AND b.period_start >= ? AND b.period_start <= ? ORDER BY b.code, b.recorded_at, b.rowid`)
    .all(ctx.workspaceId, start, end) as unknown as VatBoxEntry[];
}

/** The sum per Ziffer. */
export function boxSums(entries: readonly VatBoxEntry[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) out.set(e.code, (out.get(e.code) ?? 0) + e.amountMinor);
  return out;
}

/** The boxes that are part of Ziffer 200 as well. */
export const BOXES_IN_200: readonly string[] = ['225', '280'];

/** Which column of the form a box fills, and the sign in front of it there. */
export function boxSign(code: string, saldo: boolean): { readonly base: 0 | 1; readonly tax: 0 | 1 | -1 } {
  if (code === '410') return { base: 0, tax: 1 };
  if (code === '420') return { base: 0, tax: -1 };
  if (code === '415') return { base: 0, tax: saldo ? 1 : -1 };
  return { base: 1, tax: 0 };
}

/** What Ziffer 280 is, for the file: the notes, each once. */
export function describe280(entries: readonly Pick<VatBoxEntry, 'code' | 'note'>[]): string {
  return [...new Set(entries.filter((e) => e.code === '280').map((e) => e.note))].join('; ');
}

/** The filing period a figure is entered for, as `vat_periods` lists it. */
export interface BoxPeriod {
  readonly label: string;
  readonly method: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly filed: boolean;
}

/** One line, no invisible character: the note stands on the return and, for 280, in the file (`xs:token`). */
const clean = (v: unknown): string => (typeof v === 'string' ? v.replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim() : '');

/**
 * Is the return open that carries a figure of `periodStart`: not filed, and not ready under `refuse` (A03 §3b). Asked of the
 * seal on its first month, never of the label: a figure counts by its first day, so after a change of method it stands in a
 * period with another name, and that one may be filed.
 */
function closedTo(ctx: WorkspaceContext, periodStart: string, label: string): Result | null {
  const sealed = ctx.store.db
    .prepare("SELECT 1 FROM period_lock WHERE workspace_id = ? AND period = ? AND kind = 'hard' AND reason = 'vat_filed'")
    .get(ctx.workspaceId, periodStart.slice(0, 7));
  if (sealed !== undefined) return err('period_filed', { period: label });
  const ready = readyReturnOn(ctx, periodStart);
  return ready !== null && readyPeriodMode(ctx) === 'refuse' ? readyReturnRefusal(ready) : null;
}

export interface VatBoxAddInput {
  period: unknown;
  code: unknown;
  amountMinor: unknown;
  note: unknown;
  idempotencyKey: unknown;
}

/** Enter one figure. `periodOf` resolves the label through the filing calendar (`abrechnung.ts`, which reads this file). */
export function addVatBox(ctx: WorkspaceContext, input: VatBoxAddInput, periodOf: (label: string) => Result<{ period: BoxPeriod }>): Result {
  const key = input?.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'vat_box_add');
  if (replayed !== undefined) return replayed;
  if (!getSetting<boolean>(ctx, VAT_ENTERED_BOXES_KEY)) {
    return err('vat_boxes_off', {
      setting: VAT_ENTERED_BOXES_KEY,
      sentence: {
        en: 'Entering figures into the VAT return is switched off. The settings of the VAT return switch it on.',
        'de-CH': 'Beträge in der MWST-Abrechnung selbst einzutragen, ist ausgeschaltet. Du schaltest es in den Einstellungen der MWST ein.',
      },
    });
  }
  return judgedWrite(ctx, key, 'vat_box_add', () => {
    const found = periodOf(typeof input.period === 'string' ? input.period : '');
    if (!found.ok) return found;
    const p = found.period;
    const boxes = enterableBoxes(p.method, p.periodStart);
    const code = input.code;
    if (typeof code !== 'string' || !boxes.includes(code)) return err('box_not_on_form', { code: code ?? null, period: p.label, method: p.method, boxes: [...boxes] });
    const amountMinor = input.amountMinor;
    if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor === 0 || Math.abs(amountMinor) > VAT_BOX_AMOUNT_MAX) {
      return err('invalid_input', { field: 'amountMinor', expected: 'integer Rappen, not 0', max: VAT_BOX_AMOUNT_MAX });
    }
    const note = clean(input.note);
    if (note === '') return err('invalid_input', { field: 'note', reason: 'required' });
    if (note.length > VAT_BOX_NOTE_MAX) return err('invalid_input', { field: 'note', maxLength: VAT_BOX_NOTE_MAX });
    const closed = closedTo(ctx, p.periodStart, p.label);
    if (closed !== null) return closed;
    if (code === '280') {
      const said = describe280([...enteredBoxesOf(ctx, p.periodStart, p.periodEnd), { code, note }]);
      if (said.length > VAT_BOX_280_NOTE_MAX) return err('invalid_input', { field: 'note', reason: 'box_280_description', maxLength: VAT_BOX_280_NOTE_MAX, description: said });
    }
    const at = ctx.clock.now();
    const id = ctx.ids.next('vatbox');
    ctx.store.db
      .prepare(
        `INSERT INTO vat_box_entry (id, workspace_id, action, period_label, period_start, code, amount_minor, note, removes_id, idempotency_key, actor, recorded_at)
         VALUES (?, ?, 'add', ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(id, ctx.workspaceId, p.label, p.periodStart, code, amountMinor, note, key, ctx.actor, at);
    ctx.audit.record({ entityKind: 'vat_box_entry', entityId: id, action: 'create', actor: ctx.actor, at });
    return ok({ id, period: p.label, code, amountMinor, note });
  });
}

/** Take one figure away again. The row stays, and a second row says who took it away and when. */
export function removeVatBox(ctx: WorkspaceContext, input: { id: unknown; idempotencyKey: unknown }): Result {
  const key = input?.idempotencyKey;
  if (typeof key !== 'string' || key.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'vat_box_remove');
  if (replayed !== undefined) return replayed;
  const wanted = input.id;
  if (typeof wanted !== 'string') return err('invalid_input', { field: 'id' });
  return judgedWrite(ctx, key, 'vat_box_remove', () => {
    const row = ctx.store.db.prepare(`${STANDING} AND b.id = ?`).get(ctx.workspaceId, wanted) as unknown as VatBoxEntry | undefined;
    if (row === undefined) return err('not_found', { id: wanted });
    const { periodStart } = ctx.store.db.prepare('SELECT period_start AS periodStart FROM vat_box_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, row.id) as { periodStart: string };
    const closed = closedTo(ctx, periodStart, row.period);
    if (closed !== null) return closed;
    const at = ctx.clock.now();
    ctx.store.db
      .prepare(
        `INSERT INTO vat_box_entry (id, workspace_id, action, period_label, period_start, code, amount_minor, note, removes_id, idempotency_key, actor, recorded_at)
         SELECT ?, workspace_id, 'remove', period_label, period_start, code, amount_minor, note, id, ?, ?, ? FROM vat_box_entry WHERE workspace_id = ? AND id = ?`,
      )
      .run(ctx.ids.next('vatbox'), key, ctx.actor, at, ctx.workspaceId, row.id);
    ctx.audit.record({ entityKind: 'vat_box_entry', entityId: row.id, action: 'archive', actor: ctx.actor, at });
    return ok({ id: row.id, period: row.period, code: row.code, amountMinor: row.amountMinor, removed: true });
  });
}
