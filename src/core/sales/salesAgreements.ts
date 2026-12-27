/**
 * D03 US-D03.43 (D350, row orders-call): a total quantity agreed with a customer at an agreed price, called off over time
 * («Abrufauftrag»).
 *
 *  - `sales_agreement_save` writes an agreement, its days, its header and its lines, new or changed.
 *  - `sales_agreement_call_off` makes a draft order from chosen lines and quantities at the agreed price, through the one
 *    door every order is made by, so the VAT code, the customer and the items are judged on the day of the call-off.
 *  - `sales_agreement_close` ends an agreement, or opens it again.
 *  - `sales_agreement_list` says per line what was agreed, called off, delivered and billed.
 *
 * An agreement reserves no goods, posts nothing and is billed only through its orders. What was taken is counted from the
 * orders (`agreementDraw.ts`), never stored. A changed price is for later call-offs: an order keeps the price it was made
 * with. §H-TENANT on every query; a refusal writes nothing and is never remembered under the key.
 */
import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { appendAuditLog } from '../ledger/auditLog.js';
import { bookToday, isCalendarDay } from '../time/day.js';
import { isPaymentTermsDays } from '../setup/paymentTerms.js';
import { documentCurrencyFor } from './contact.js';
import { customerLeavesRecord } from './customerRecordWas.js';
import { auditedReason, createSalesOrder, nextNumber, orderView, SalesOrderAbort } from './salesOrders.js';
import type { CreateSalesOrderInput, SoLineInput } from './salesOrders.js';
import { fillLines } from './lineFill.js';
import type { FilledLine } from './lineFill.js';
import { copiedLine, decideLines, stampOfColumns, unitLabelOf, type StoredLine } from './lineDecision.js';
import { isMore, whole } from './unitMath.js';
import { callOffOn, CALL_OFF_OVER_SETTING, CALL_OFF_SETTING, drawnOf, judgeOverAgreed, lineStanding, openOf, overAgreed, type AgreementLineRow, type OverAgreed } from './agreementDraw.js';
import { getSetting } from '../settings/settings.js';

interface AgreementRow {
  id: string;
  number: string;
  contact_id: string;
  currency: string;
  valid_from: string | null;
  valid_to: string | null;
  title: string | null;
  customer_reference: string | null;
  payment_terms_days: number | null;
  notes: string | null;
  created_at: string;
  created_by: string | null;
  closed_at: string | null;
  closed_by: string | null;
  closed_reason: string | null;
}

/** The most lines one agreement keeps. */
const MOST_LINES = 200;
const TEXTS = [
  { field: 'title', column: 'title', max: 20000 },
  { field: 'customerReference', column: 'customer_reference', max: 100 },
  { field: 'notes', column: 'notes', max: 20000 },
] as const;

const settingOff = (ctx: WorkspaceContext): Result | null => (callOffOn(ctx) ? null : err('setting_off', { setting: CALL_OFF_SETTING }));

const readAgreement = (ctx: WorkspaceContext, id: unknown): AgreementRow | undefined =>
  typeof id !== 'string' ? undefined : (ctx.store.db.prepare('SELECT * FROM sales_agreement WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as AgreementRow | undefined);

const readAgreementLines = (ctx: WorkspaceContext, agreementId: string): AgreementLineRow[] =>
  ctx.store.db.prepare('SELECT * FROM sales_agreement_line WHERE workspace_id = ? AND agreement_id = ? ORDER BY sort').all(ctx.workspaceId, agreementId) as AgreementLineRow[];

const head = (ctx: WorkspaceContext, a: AgreementRow) => ({
  id: a.id,
  number: a.number,
  contactId: a.contact_id,
  contactName: (ctx.store.db.prepare('SELECT name FROM contact WHERE workspace_id = ? AND id = ?').pluck().get(ctx.workspaceId, a.contact_id) as string | undefined) ?? null,
  currency: a.currency,
  validFrom: a.valid_from,
  validTo: a.valid_to,
  title: a.title,
  customerReference: a.customer_reference,
  paymentTermsDays: a.payment_terms_days,
  notes: a.notes,
  createdAt: a.created_at,
  createdBy: a.created_by,
  closed: a.closed_at === null ? null : { at: a.closed_at, by: a.closed_by, reason: a.closed_reason },
});

const lineView = (ctx: WorkspaceContext, l: AgreementLineRow) => ({
  id: l.id,
  itemId: l.item_id,
  description: l.description,
  quantityMilli: l.qty,
  ...(l.unit !== null && l.unit_num !== null ? { unit: l.unit, unitNum: l.unit_num, unitDen: l.unit_den } : {}),
  ...unitLabelOf(ctx, l.item_id, l.unit, l.unit_num),
  unitPriceMinor: l.unit_price_rappen,
  taxCode: l.tax_code,
  ...lineStanding(ctx, l),
});

function agreementView(ctx: WorkspaceContext, id: string): { agreement: unknown; lines: unknown[]; orders: unknown[] } {
  const lines = readAgreementLines(ctx, id);
  const orders = ctx.store.db
    .prepare(
      `SELECT DISTINCT o.id, o.number, o.order_date AS orderDate, o.status, o.rowid AS r FROM sales_order o
         JOIN so_line l ON l.workspace_id = o.workspace_id AND l.sales_order_id = o.id
         JOIN sales_agreement_line a ON a.workspace_id = l.workspace_id AND a.id = l.agreement_line_id
        WHERE o.workspace_id = ? AND a.agreement_id = ? ORDER BY o.order_date, r`,
    )
    .all(ctx.workspaceId, id) as { id: string; number: string; orderDate: string; status: string }[];
  return {
    agreement: head(ctx, readAgreement(ctx, id) as AgreementRow),
    lines: lines.map((l) => lineView(ctx, l)),
    orders: orders.map((o) => ({ id: o.id, number: o.number, orderDate: o.orderDate, status: o.status })),
  };
}

const audit = (ctx: WorkspaceContext, id: string, action: string, at: string): void => {
  appendAuditLog({ store: ctx.store, ids: ctx.ids, workspaceId: ctx.workspaceId }, { entityKind: 'sales_agreement', entityId: id, action, actor: ctx.actor, at });
};

const asKey = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** One write under its key: a replay, then the judged act; a refusal thrown inside takes everything back and is not kept. */
function act(ctx: WorkspaceContext, verb: string, key: unknown, body: (write: (run: () => Result) => Result) => Result): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  if (!asKey(key)) return err('invalid_input', { field: 'idempotencyKey' });
  try {
    return ctx.store.tx(() => {
      const replay = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, verb);
      return replay ?? body((run) => ctx.store.rememberIdempotent(ctx.workspaceId, key, verb, run));
    });
  } catch (e) {
    if (e instanceof SalesOrderAbort) return e.result;
    throw e;
  }
}

/** A line agreed in a unit of the item, as the decider reads a stored one: it keeps the size it was agreed in. */
const agreedLine = (l: AgreementLineRow): StoredLine => ({
  id: l.id,
  itemId: l.item_id,
  stamp: stampOfColumns(l.unit, l.unit_num, l.unit_den),
  priceMinor: l.unit_price_rappen,
  quantityMilli: l.qty,
});

// --- save --------------------------------------------------------------------------------------

interface AgreementLineInput {
  agreementLineId?: unknown;
  itemId?: unknown;
  description?: unknown;
  quantityMilli?: unknown;
  unit?: unknown;
  unitPriceMinor?: unknown;
  taxCode?: unknown;
}

export interface SaveAgreementInput {
  agreementId?: unknown;
  contactId?: unknown;
  currency?: unknown;
  validFrom?: unknown;
  validTo?: unknown;
  title?: unknown;
  customerReference?: unknown;
  paymentTermsDays?: unknown;
  notes?: unknown;
  lines?: unknown;
  idempotencyKey?: unknown;
}

/** The header a call states, over what is stored. */
function headerOf(ctx: WorkspaceContext, input: SaveAgreementInput, was: AgreementRow | null): Result | { row: Pick<AgreementRow, 'contact_id' | 'currency' | 'valid_from' | 'valid_to' | 'title' | 'customer_reference' | 'payment_terms_days' | 'notes'> } {
  const contactId = input.contactId === undefined && was !== null ? was.contact_id : input.contactId;
  if (typeof contactId !== 'string') return err('invalid_input', { field: 'contactId' });
  if (was === null || contactId !== was.contact_id) {
    if (ctx.store.db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, contactId) === undefined) return err('invalid_reference', { field: 'contactId', contactId });
  }
  const currency = input.currency ?? was?.currency ?? documentCurrencyFor(ctx, contactId);
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return err('invalid_input', { field: 'currency', reason: 'an ISO 4217 code' });
  const days = { validFrom: was?.valid_from ?? null, validTo: was?.valid_to ?? null };
  for (const field of ['validFrom', 'validTo'] as const) {
    const day = input[field];
    if (day === undefined) continue;
    if (day !== null && (typeof day !== 'string' || !isCalendarDay(day))) return err('invalid_input', { field, reason: 'a day, YYYY-MM-DD' });
    days[field] = day;
  }
  if (days.validFrom !== null && days.validTo !== null && days.validTo < days.validFrom) return err('invalid_input', { field: 'validTo', reason: 'before validFrom' });
  const texts: Record<string, string | null> = { title: was?.title ?? null, customer_reference: was?.customer_reference ?? null, notes: was?.notes ?? null };
  for (const t of TEXTS) {
    const v = input[t.field];
    if (v === undefined) continue;
    if (v !== null && typeof v !== 'string') return err('invalid_input', { field: t.field, reason: 'a text' });
    if (v !== null && v.length > t.max) return err('invalid_input', { field: t.field, maxLength: t.max });
    texts[t.column] = v === null || v.trim() === '' ? null : v.trim();
  }
  const terms = input.paymentTermsDays === undefined ? (was?.payment_terms_days ?? null) : input.paymentTermsDays;
  if (terms !== null && !isPaymentTermsDays(terms)) return err('invalid_input', { field: 'paymentTermsDays', reason: 'whole days from 0 to 365' });
  return {
    row: {
      contact_id: contactId,
      currency,
      valid_from: days.validFrom,
      valid_to: days.validTo,
      title: texts.title ?? null,
      customer_reference: texts.customer_reference ?? null,
      payment_terms_days: terms as number | null,
      notes: texts.notes ?? null,
    },
  };
}

type NewLine = Omit<AgreementLineRow, 'id' | 'agreement_id' | 'sort'> & { id: string | null };

/** The lines a call states, judged and priced as order lines of today: an omitted price is the customer's price of today. */
function linesOf(ctx: WorkspaceContext, asked: unknown, stored: readonly AgreementLineRow[], scope: { contactId: string; currency: string }): Result | { lines: NewLine[] } {
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MOST_LINES) return err('invalid_input', { field: 'lines', reason: 'at least one line', max: MOST_LINES });
  const lines: NewLine[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of (asked as AgreementLineInput[]).entries()) {
    const l = raw ?? {};
    const at = { position: index + 1 };
    const was = l.agreementLineId === undefined ? undefined : stored.find((s) => s.id === l.agreementLineId);
    if (l.agreementLineId !== undefined && (was === undefined || seen.has(was.id))) return err('invalid_input', { ...at, field: 'agreementLineId', agreementLineId: l.agreementLineId });
    if (was !== undefined) seen.add(was.id);
    const itemId = l.itemId === undefined ? (was?.item_id ?? null) : l.itemId;
    const unit = l.unit === undefined ? (was !== undefined && itemId === was.item_id ? was.unit : undefined) : l.unit;
    const sameUnit = was !== undefined && itemId === was.item_id && (unit ?? null) === was.unit;
    const line = {
      itemId,
      description: l.description === undefined ? was?.description : l.description,
      quantityMilli: l.quantityMilli === undefined ? was?.qty : l.quantityMilli,
      ...(unit === undefined || unit === null ? {} : { unit }),
      // The factor the line was agreed with stays its factor; another unit takes today's.
      ...(sameUnit && was.unit !== null && was.unit_num !== null ? { unitNum: was.unit_num, unitDen: was.unit_den } : {}),
      ...(l.unitPriceMinor !== undefined ? { unitPriceMinor: l.unitPriceMinor } : sameUnit ? { unitPriceMinor: was.unit_price_rappen } : {}),
      ...(typeof l.taxCode === 'string' ? { taxCode: l.taxCode } : {}),
    };
    // With its size a line goes to the decider as the stored one: the box may hold another number by now.
    const kept = 'unitNum' in line ? [agreedLine(was as AgreementLineRow)] : [];
    const decided = decideLines(ctx, kept, [{ ...line, ...(kept.length === 0 ? {} : { agreementLineId: was?.id }) }] as unknown as Record<PropertyKey, unknown>[], { idKey: 'agreementLineId', context: 'create', scope: { documentDate: () => bookToday(ctx) } });
    if (!decided.ok) return at.position === 1 ? decided.result : ({ ...decided.result, position: at.position } as Result);
    const filled = fillLines(ctx, decided.lines as unknown as SoLineInput[], { verb: 'sales_order', legacyContactId: scope.contactId, contactId: scope.contactId, currency: scope.currency, supplyDate: null, documentDate: bookToday(ctx) });
    if (!filled.ok) return { ...filled, position: at.position } as Result;
    const f = (filled as unknown as { lines: FilledLine[] }).lines[0] as FilledLine;
    if (typeof f.unitPriceMinor !== 'number' || !Number.isSafeInteger(f.unitPriceMinor) || f.unitPriceMinor < 0) return err('invalid_input', { ...at, field: 'unitPriceMinor', reason: 'a price of zero or more' });
    const next: NewLine = {
      id: was?.id ?? null,
      item_id: f.itemId ?? null,
      description: f.description ?? null,
      qty: f.quantityMilli as number,
      unit: f.unit ?? (typeof unit === 'string' ? unit : null),
      unit_num: f.unitNum ?? null,
      unit_den: f.unitDen ?? null,
      unit_price_rappen: f.unitPriceMinor,
      tax_code: l.taxCode === undefined ? (was?.tax_code ?? null) : ((l.taxCode as string | null) || null),
    };
    if (was !== undefined) {
      const { called } = drawnOf(ctx, was);
      if (called.num > 0n) {
        const other = next.item_id !== was.item_id ? 'itemId' : next.unit !== was.unit || next.unit_num !== was.unit_num || next.unit_den !== was.unit_den ? 'unit' : null;
        if (other !== null) return err('agreement_line_in_use', { ...at, field: other, agreementLineId: was.id });
        // Less than was called off is no agreement; one that is already over may stay as it is.
        if (next.qty < was.qty && isMore(called, whole(next.qty))) return err('below_called_off', { ...at, agreementLineId: was.id, minQuantityMilli: lineStanding(ctx, was).calledQty });
      }
    }
    lines.push(next);
  }
  const gone = stored.find((s) => !seen.has(s.id) && drawnOf(ctx, s).called.num > 0n);
  if (gone !== undefined) return err('agreement_line_in_use', { field: 'lines', agreementLineId: gone.id });
  return { lines };
}

export function saveSalesAgreement(ctx: WorkspaceContext, input: SaveAgreementInput): Result {
  return act(ctx, 'sales_agreement_save', input.idempotencyKey, (write) => {
    const was = input.agreementId === undefined ? null : readAgreement(ctx, input.agreementId);
    if (was === undefined) return err('not_found', { agreementId: input.agreementId });
    if (was !== null && was.closed_at !== null) return err('invalid_transition', { from: 'closed', to: 'changed', agreementId: was.id });
    const stored = was === null ? [] : readAgreementLines(ctx, was.id);
    const header = headerOf(ctx, input, was);
    if ('ok' in header) return header;
    const row = header.row;
    const inUse = stored.some((s) => drawnOf(ctx, s).called.num > 0n);
    // Orders were made for this customer in this currency: another one is another agreement.
    if (was !== null && inUse && row.contact_id !== was.contact_id) return err('agreement_line_in_use', { field: 'contactId', agreementId: was.id });
    if (was !== null && row.currency !== was.currency) {
      if (inUse) return err('agreement_line_in_use', { field: 'currency', agreementId: was.id });
      if (input.lines === undefined) return err('invalid_input', { field: 'lines', reason: 'the prices in the new currency' });
    }
    let lines: NewLine[] | null = null;
    if (was === null || input.lines !== undefined) {
      const judged = linesOf(ctx, input.lines, was !== null && row.currency !== was.currency ? [] : stored, { contactId: row.contact_id, currency: row.currency });
      if ('ok' in judged) return judged;
      lines = judged.lines;
    }
    return write(() => {
      const at = ctx.clock.now();
      const id = was?.id ?? ctx.ids.next('soagr');
      if (was === null) {
        ctx.store.db
          .prepare(
            `INSERT INTO sales_agreement (id, workspace_id, number, contact_id, currency, valid_from, valid_to, title, customer_reference, payment_terms_days, notes, created_at, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, ctx.workspaceId, nextNumber(ctx, 'sales_agreement', bookToday(ctx, at).slice(0, 4)), row.contact_id, row.currency, row.valid_from, row.valid_to, row.title, row.customer_reference, row.payment_terms_days, row.notes, at, ctx.actor);
      } else {
        customerLeavesRecord(ctx, 'sales_agreement', id, row.contact_id);
        ctx.store.db
          .prepare('UPDATE sales_agreement SET contact_id = ?, currency = ?, valid_from = ?, valid_to = ?, title = ?, customer_reference = ?, payment_terms_days = ?, notes = ? WHERE workspace_id = ? AND id = ?')
          .run(row.contact_id, row.currency, row.valid_from, row.valid_to, row.title, row.customer_reference, row.payment_terms_days, row.notes, ctx.workspaceId, id);
      }
      const changed = was === null ? [] : changesOf(was, row);
      if (lines !== null) {
        const kept = new Set(lines.map((l) => l.id));
        for (const s of stored) {
          if (kept.has(s.id)) continue;
          ctx.store.db.prepare('UPDATE so_line SET agreement_line_id = NULL WHERE workspace_id = ? AND agreement_line_id = ?').run(ctx.workspaceId, s.id);
          ctx.store.db.prepare('DELETE FROM sales_agreement_line WHERE workspace_id = ? AND id = ?').run(ctx.workspaceId, s.id);
          changed.push(`line ${s.sort} removed`);
        }
        const insert = ctx.store.db.prepare(
          `INSERT INTO sales_agreement_line (id, workspace_id, agreement_id, item_id, description, qty, unit, unit_num, unit_den, unit_price_rappen, tax_code, sort)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const update = ctx.store.db.prepare(
          'UPDATE sales_agreement_line SET item_id = ?, description = ?, qty = ?, unit = ?, unit_num = ?, unit_den = ?, unit_price_rappen = ?, tax_code = ?, sort = ? WHERE workspace_id = ? AND id = ?',
        );
        for (const [i, l] of lines.entries()) {
          const old = stored.find((s) => s.id === l.id);
          const values = [l.item_id, l.description, l.qty, l.unit, l.unit_num, l.unit_den, l.unit_price_rappen, l.tax_code] as const;
          if (old === undefined) {
            insert.run(ctx.ids.next('soagrl'), ctx.workspaceId, id, ...values, i + 1);
            if (was !== null) changed.push(`line ${i + 1} added`);
          } else {
            update.run(...values, i + 1, ctx.workspaceId, old.id);
            if (old.qty !== l.qty) changed.push(`line ${i + 1} quantity ${old.qty} > ${l.qty}`);
            if (old.unit_price_rappen !== l.unit_price_rappen) changed.push(`line ${i + 1} price ${old.unit_price_rappen} > ${l.unit_price_rappen}`);
            if (old.item_id !== l.item_id || old.unit !== l.unit || old.tax_code !== l.tax_code || old.description !== l.description) changed.push(`line ${i + 1} changed`);
          }
        }
      }
      if (was === null) audit(ctx, id, 'create', at);
      else if (changed.length > 0) audit(ctx, id, `update: ${changed.join('; ')}`, at);
      return ok({ ...agreementView(ctx, id), changed: was === null || changed.length > 0 });
    });
  });
}

function changesOf(was: AgreementRow, row: Partial<AgreementRow>): string[] {
  const out: string[] = [];
  for (const k of ['contact_id', 'currency', 'valid_from', 'valid_to', 'payment_terms_days'] as const) if (was[k] !== row[k]) out.push(`${k} ${was[k] ?? 'none'} > ${row[k] ?? 'none'}`);
  for (const k of ['title', 'customer_reference', 'notes'] as const) if (was[k] !== row[k]) out.push(`${k} changed`);
  return out;
}

// --- call off ----------------------------------------------------------------------------------

export interface CallOffInput {
  agreementId?: unknown;
  lines?: unknown;
  wantedOn?: string | null;
  expectedOn?: string | null;
  deliveryAddress?: string | null;
  customerReference?: string | null;
  notes?: string | null;
  allowMoreThanAgreed?: unknown;
  /** D343: beside `allowMoreThanAgreed`, the reason is meant for the customer's own state too. */
  overrideCustomer?: unknown;
  overrideReason?: unknown;
  idempotencyKey?: unknown;
}

export function callOffSalesAgreement(ctx: WorkspaceContext, input: CallOffInput): Result {
  return act(ctx, 'sales_agreement_call_off', input.idempotencyKey, (write) => {
    const agreement = readAgreement(ctx, input.agreementId);
    if (agreement === undefined) return err('not_found', { agreementId: input.agreementId ?? null });
    if (agreement.closed_at !== null) return err('invalid_transition', { from: 'closed', to: 'called_off', agreementId: agreement.id });
    const stored = readAgreementLines(ctx, agreement.id);
    if (!Array.isArray(input.lines) || input.lines.length === 0) return err('invalid_input', { field: 'lines', reason: 'at least one line' });
    const picked: { line: AgreementLineRow; qty: number }[] = [];
    for (const [index, raw] of (input.lines as { agreementLineId?: unknown; quantityMilli?: unknown }[]).entries()) {
      const line = stored.find((s) => s.id === raw?.agreementLineId);
      if (line === undefined || picked.some((p) => p.line.id === line.id)) return err('invalid_input', { position: index + 1, field: 'agreementLineId', agreementLineId: raw?.agreementLineId ?? null });
      const qty = raw.quantityMilli;
      if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty <= 0) return err('invalid_qty', { position: index + 1, field: 'quantityMilli', qty: qty ?? null });
      picked.push({ line, qty });
    }
    // A line agreed in a unit of the item is copied, as every other stored line that goes on into an order is.
    const lines: Record<PropertyKey, unknown>[] = [];
    for (const [i, { line, qty }] of picked.entries()) {
      const base = {
        itemId: line.item_id,
        description: line.description,
        quantityMilli: qty,
        unitPriceMinor: line.unit_price_rappen,
        ...given('unit', line.unit),
        ...given('unitNum', line.unit_num),
        ...given('unitDen', line.unit_den),
        ...given('taxCode', line.tax_code),
      };
      if (line.item_id === null || line.unit_num === null) {
        lines.push(base);
        continue;
      }
      const copied = copiedLine(ctx, base as Record<PropertyKey, unknown>, agreedLine(line), { quantityMilli: qty, priceMinor: line.unit_price_rappen });
      if (!copied.ok) return { ...copied.result, position: i + 1 } as Result;
      lines.push(copied.line);
    }
    return write(() => {
      const at = ctx.clock.now();
      const today = bookToday(ctx, at);
      const made = createSalesOrder(ctx, {
        contactId: agreement.contact_id,
        currency: agreement.currency,
        ...given('title', agreement.title),
        ...given('customerReference', input.customerReference ?? agreement.customer_reference),
        ...given('paymentTermsDays', agreement.payment_terms_days),
        ...given('expectedOn', input.expectedOn),
        ...given('wantedOn', input.wantedOn),
        ...given('deliveryAddress', input.deliveryAddress),
        ...given('notes', input.notes),
        ...given('overrideReason', input.overrideReason),
        lines: lines as unknown as SoLineInput[],
      } as CreateSalesOrderInput, { customer: input });
      if (!made.ok) throw new SalesOrderAbort(made);
      const { salesOrder, warnings } = made as unknown as { salesOrder: { id: string; number: string }; warnings?: unknown[] };
      const written = ctx.store.db.prepare('SELECT id, item_id, qty, unit_price_rappen, unit_num, unit_den FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(ctx.workspaceId, salesOrder.id) as {
        id: string;
        item_id: string | null;
        qty: number;
        unit_price_rappen: number;
        unit_num: number | null;
        unit_den: number | null;
      }[];
      const link = ctx.store.db.prepare('UPDATE so_line SET agreement_line_id = ? WHERE workspace_id = ? AND id = ?');
      for (const [i, { line, qty }] of picked.entries()) {
        const w = written[i];
        // The order says what was agreed, or there is no order.
        if (w === undefined || written.length !== picked.length || w.item_id !== line.item_id || w.qty !== qty || w.unit_price_rappen !== line.unit_price_rappen || w.unit_num !== line.unit_num || w.unit_den !== line.unit_den) {
          throw new SalesOrderAbort(err('agreement_not_carried', { agreementLineId: line.id, position: i + 1 }));
        }
        link.run(line.id, ctx.workspaceId, w.id);
      }
      const over: OverAgreed[] = overAgreed(ctx, salesOrder.id, today);
      const refusal = judgeOverAgreed(ctx, salesOrder.id, over, input);
      if (refusal !== null) throw new SalesOrderAbort(refusal);
      // By its number, never its id: a restored copy gives the order another id, and its log would name one of the source book.
      audit(ctx, agreement.id, `call_off: ${salesOrder.number}`, at);
      const said = [...(warnings ?? []), ...(over.length === 0 ? [] : [{ code: 'more_than_agreed', over }])];
      const { agreement: standing, lines: agreementLines } = agreementView(ctx, agreement.id);
      return ok({ ...(orderView(ctx, salesOrder.id, today) as unknown as Record<string, unknown>), agreement: standing, agreementLines, ...(said.length === 0 ? {} : { warnings: said }) });
    });
  });
}

/** A field a call hands on only when it says something. */
const given = <T>(field: string, value: T | null | undefined): Record<string, T> => (value === null || value === undefined ? {} : { [field]: value });

// --- close and read ----------------------------------------------------------------------------

export function closeSalesAgreement(ctx: WorkspaceContext, input: { agreementId?: unknown; reopen?: unknown; reason?: unknown; idempotencyKey?: unknown }): Result {
  return act(ctx, 'sales_agreement_close', input.idempotencyKey, (write) => {
    const agreement = readAgreement(ctx, input.agreementId);
    if (agreement === undefined) return err('not_found', { agreementId: input.agreementId ?? null });
    if (input.reopen !== undefined && typeof input.reopen !== 'boolean') return err('invalid_input', { field: 'reopen', reason: 'true or false' });
    const reopen = input.reopen === true;
    if ((agreement.closed_at === null) === reopen) return err('invalid_transition', { from: reopen ? 'open' : 'closed', to: reopen ? 'open' : 'closed', agreementId: agreement.id });
    let reason: string | null = null;
    if (input.reason !== undefined && input.reason !== null) {
      const text = auditedReason(input.reason);
      if (typeof text !== 'string') return text;
      reason = text;
    }
    return write(() => {
      const at = ctx.clock.now();
      ctx.store.db
        .prepare('UPDATE sales_agreement SET closed_at = ?, closed_by = ?, closed_reason = ? WHERE workspace_id = ? AND id = ?')
        .run(reopen ? null : at, reopen ? null : ctx.actor, reopen ? null : reason, ctx.workspaceId, agreement.id);
      audit(ctx, agreement.id, `${reopen ? 'reopen' : 'close'}${reason === null ? '' : `: ${reason}`}`, at);
      return ok(agreementView(ctx, agreement.id));
    });
  });
}

export function listSalesAgreements(ctx: WorkspaceContext, input: { agreementId?: unknown; contactId?: unknown; open?: unknown } = {}): Result {
  const off = settingOff(ctx);
  if (off !== null) return off;
  if (input.agreementId !== undefined) {
    const a = readAgreement(ctx, input.agreementId);
    return a === undefined ? err('not_found', { agreementId: input.agreementId }) : ok({ ...agreementView(ctx, a.id), callOffOver: getSetting<string>(ctx, CALL_OFF_OVER_SETTING) });
  }
  if (input.open !== undefined && typeof input.open !== 'boolean') return err('invalid_input', { field: 'open', reason: 'true or false' });
  const rows = (ctx.store.db.prepare('SELECT * FROM sales_agreement WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC').all(ctx.workspaceId) as AgreementRow[])
    .filter((a) => input.contactId === undefined || a.contact_id === input.contactId)
    .filter((a) => input.open === undefined || (a.closed_at === null) === input.open);
  return ok({
    agreements: rows.map((a) => {
      const lines = readAgreementLines(ctx, a.id);
      return { ...head(ctx, a), lines: lines.length, openLines: lines.filter((l) => openOf(l, drawnOf(ctx, l).called).num > 0n).length };
    }),
  });
}
